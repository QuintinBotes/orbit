/**
 * What every step shares: safe points (cancellation, pause, hard budget
 * caps), transitions through run-store with the lease and an optimistic
 * expectation, terminal outcomes that stop workers and always end in a
 * written report, and decisions recorded through storage/decisions.ts.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { OrbitError, isOrbitError } from '../../core/errors.ts';
import { atomicWriteJson, readJsonIfExists } from '../../core/fsx.ts';
import { sha256 } from '../../core/hash.ts';
import { REPO_INSTRUCTION_FILES, type RepoInstruction } from '../../adapters/prompt.ts';
import { gitEnv } from '../../evidence/git.ts';
import { clipAtWord } from '../../core/text.ts';
import { orbitHint } from '../../core/invocation.ts';
import { isSessionRefusal } from '../../adapters/types.ts';
import { classifyFailure, decideRetry } from '../../recovery/backoff.ts';
import { providerFamily } from '../../policy/config.ts';
import { listWorkers } from '../../storage/workers.ts';
import { appendEvent } from '../../storage/events.ts';
import { recordDecision, type DecisionRecord } from '../../storage/decisions.ts';
import { heartbeatController } from '../../storage/controllers.ts';
import { authBlocker, blockRunOnCredentials, type BlockedCredentialState } from '../../recovery/credentials.ts';
import { folderFormRunsAt, runWorktreeRoot, type RunContext } from '../context.ts';
import { isTerminal, type RunState } from '../states.ts';
import type { FailureClass } from '../failure-class.ts';
import type { BudgetPhase } from '../../scheduling/types.ts';
import { markProgress, transition, type TransitionRequest } from '../run-store.ts';
import { frozenPolicyForceHelps } from '../resume.ts';
import { raiseOutputCap, stopActiveWorkers } from '../workers.ts';
import { closeMootBaselineQuestions } from './baseline-questions.ts';
import { releaseRunWorktrees, retainRunWorktrees } from '../worktree-cleanup.ts';
import { finalizeRun } from '../report.ts';
import { findVerifiedCandidate, heldSentence, offerAdvice, writeOfferBody } from '../verified-candidate.ts';
import { blockingQuestions } from '../gates.ts';
import { listQuestions, withdrawQuestion } from '../../inquisition/store.ts';
import { detectToolchains } from '../../isolation/toolchains.ts';
import { applyInterviewAnswers } from '../../inquisition/interview-answers.ts';
import { applyAmendmentAnswers } from '../../inquisition/amendment-answers.ts';
import { applySpendAnswer, atCostCap, removeSpendFiles, requestSpend, spendWaitingSentence } from '../spend-request.ts';

export interface StepResult {
  /** The run changed state or recorded progress. */
  progressed: boolean;
  /** Waiting on something outside the controller (a worker, CI, a person). */
  waiting?: string;
  /** Nothing more to do for this run in this controller (terminal, paused, cancelled). */
  done?: boolean;
}

export const WAIT = (why: string): StepResult => ({ progressed: false, waiting: why });
export const MOVED: StepResult = { progressed: true };
export const DONE: StepResult = { progressed: true, done: true };

export interface MoveOptions {
  patch?: TransitionRequest['patch'];
  data?: unknown;
  /** See TransitionRequest.expectedContractHash. */
  expectedContractHash?: string;
  /** For a move that ends the run: see TransitionRequest.cause. */
  cause?: FailureClass;
}

/** One transition, with the lease and an optimistic check that the run is still where this step found it. */
export function move(ctx: RunContext, to: RunState, reason: string, opts: MoveOptions = {}): StepResult {
  const from = ctx.run.state;
  ctx.run = transition(ctx.db, { runId: ctx.run.id, to, ownerId: ctx.ownerId, reason, actor: ctx.ownerId, expectedFrom: from, ...(opts.patch ? { patch: opts.patch } : {}), ...(opts.expectedContractHash ? { expectedContractHash: opts.expectedContractHash } : {}), ...(opts.data === undefined ? {} : { data: opts.data }), ...(opts.cause ? { cause: opts.cause } : {}) }, ctx.clock);
  heartbeatController(ctx.db, ctx.ownerId, ctx.clock, { progress: true });
  ctx.log.info('transition', { from, to, reason: reason.slice(0, 300) });
  return isTerminal(to) ? DONE : MOVED;
}

export function progress(ctx: RunContext, kind: string, detail: unknown): void {
  markProgress(ctx.db, ctx.run.id, kind, detail, ctx.clock);
  heartbeatController(ctx.db, ctx.ownerId, ctx.clock, { progress: true });
}

/** Stages whose workers are admitted and charged in the closing phase, which may spend the reserve. */
const CLOSING_STATES: ReadonlySet<RunState> = new Set(['REVIEWING', 'DELIVERING']);

/**
 * The budget phase a stage spends from: the closing phase (which may use the reserve) for review and delivery, ordinary
 * work otherwise. A stage that interrupted another (an inquiry, a recovery) spends from the one it returns to.
 */
export function budgetPhaseOf(state: RunState, resumeState: RunState | null = null): BudgetPhase {
  const stage = (state === 'INQUISITION' || state === 'RECOVERING') && resumeState !== null ? resumeState : state;
  return CLOSING_STATES.has(stage) ? 'final' : 'work';
}

/** Whether a non-Claude implementer worked in this run. A session that failed part way may have edited the tree, so any counts (issue #235). */
export function partnerImplemented(ctx: RunContext): boolean {
  return listWorkers(ctx.db, { runId: ctx.run.id, role: 'implementer' }).some((w) => providerFamily(w.provider) !== 'claude');
}

export function note(ctx: RunContext, type: string, data: unknown): void {
  ctx.db.tx(() => appendEvent(ctx.db, ctx.run.id, type, ctx.ownerId, data, ctx.clock.now()));
}

export function decide(ctx: RunContext, input: { id?: string; kind: string; summary: string; data?: unknown }): DecisionRecord {
  return recordDecision(ctx.db, ctx.runDir, { ...input, runId: ctx.run.id, summary: clipAtWord(input.summary, 1000) }, ctx.clock, { actor: ctx.ownerId });
}

/**
 * A terminal outcome. Workers are stopped first (spec section 14: budget
 * exhaustion stops workers and preserves artifacts), then the transition,
 * then the final report and the learning hook, which never change the
 * outcome. BLOCKED keeps nothing running either: it waits for a person.
 *
 * The transition records why the run ended as a failure class, from the outcome and data given here and the run's
 * events (failure-class.ts). `cause` names the class for an end those records carry no marker for.
 *
 * A run that would end EXHAUSTED while it holds a candidate that passed verification ends BLOCKED instead and offers
 * that candidate (issue #169, verified-candidate.ts): the outcome names it beside `decided: 'EXHAUSTED'`, and the reason
 * says why the run stopped, what it holds, and how to deliver or discard it. A run that stops BLOCKED while it holds one
 * offers it too (`decided: 'BLOCKED'`), and the block keeps its own way forward.
 *
 * A run that would end EXHAUSTED because its charged cost reached its cost cap ends BLOCKED instead and asks a person for
 * more spend (issue #254, spend-request.ts). Such an end is one that names cost_usd, or `costRefusal`: a session the
 * cost cap refused. `spendRefused` is the end a person's refusal of that request causes, which asks nothing again.
 */
export async function finishRun(ctx: RunContext, to: Extract<RunState, 'SUCCEEDED' | 'BLOCKED' | 'EXHAUSTED' | 'IMPOSSIBLE' | 'CANCELLED'>, reason: string, opts: { data?: Record<string, unknown>; outcome?: Record<string, unknown>; frozenAdvice?: string; resumable?: boolean; cause?: FailureClass; costRefusal?: boolean; spendRefused?: boolean } = {}): Promise<StepResult> {
  let advice = '';
  const stopped = reason;
  if (to === 'BLOCKED') {
    // A block whose cause lives in the frozen policy cannot be cleared by editing the config and resuming: say so. A block
    // that knows better than the generic advice (a missing target, which a fix of the config may not even be) brings its own.
    // `resumable`: the step knows from its records that a resume can clear this, whatever the reason's text names.
    const setting = opts.resumable === true ? null : frozenPolicyCause(reason, typeof opts.data?.code === 'string' ? opts.data.code : undefined);
    if (setting !== null) {
      advice = opts.frozenAdvice ?? frozenPolicyAdvice(ctx.run.id, setting);
      reason = withSentence(reason, advice);
      opts = { ...opts, outcome: { ...(opts.outcome ?? {}), frozen_policy: { setting } } };
    }
  }
  const unstoppable = await stopActiveWorkers(ctx, `run ${to.toLowerCase()}: ${reason}`.slice(0, 300));
  if (unstoppable.length > 0) note(ctx, 'workers.stop-failed', { workers: unstoppable });
  ctx.refresh();
  // After the workers are stopped and charged, so the request names what was really spent.
  const costEnd = to === 'EXHAUSTED' && opts.spendRefused !== true && (opts.costRefusal === true || opts.data?.counter === 'cost_usd' || opts.data?.cost_refusal === true);
  if (costEnd && !ctx.run.cancelRequested) {
    const named = opts.data?.phase;
    const phase: BudgetPhase = named === 'work' || named === 'final' ? named : budgetPhaseOf(ctx.run.state, ctx.run.resumeState);
    if (atCostCap(ctx, phase, { refusal: opts.costRefusal === true || opts.data?.cost_refusal === true })) {
      const request = requestSpend(ctx, phase);
      advice = spendWaitingSentence(request);
      reason = withSentence(reason, advice);
      opts = { ...opts, data: { ...(opts.data ?? {}), counter: 'cost_usd', spend_question: request.question_id }, outcome: { ...(opts.outcome ?? {}), spend_request: request }, cause: 'budget' };
      to = 'BLOCKED';
    }
  }
  // After the cancellation is read: a cancelled run is offered nothing, so it records the end the step decided. A run that
  // stops BLOCKED holding a verified candidate offers it too, beside the block's own way forward.
  // Only from a verified policy: a block on a tampered or unreadable snapshot reads nothing from it, the offered commands included.
  const offered = (to === 'EXHAUSTED' || to === 'BLOCKED') && !ctx.run.cancelRequested && ctx.policyVerified ? findVerifiedCandidate(ctx.db, ctx.run, ctx.snapshot) : null;
  if (offered) {
    // The candidate and the way forward are the advice: a long reason gives way before them on the run row.
    advice = `${heldSentence(offered)} ${offerAdvice(offered, to === 'EXHAUSTED')}`;
    reason = withSentence(reason, advice);
    opts = { ...opts, outcome: { ...(opts.outcome ?? {}), decided: to, verified_candidate: offered } };
    to = 'BLOCKED';
  }
  const outcome = { state: to, reason, ...(opts.outcome ?? {}), ...(unstoppable.length > 0 ? { workers_not_stopped: unstoppable } : {}) };
  // A durable cancellation outranks every other outcome: only CANCELLED is reachable once it is recorded.
  const target = ctx.run.cancelRequested && to !== 'CANCELLED' ? 'CANCELLED' : to;
  if (target === 'SUCCEEDED') closeMootBaselineQuestions(ctx);
  // A cancelled run asks nothing more: its questions are withdrawn, so status does not list them as open.
  if (target === 'CANCELLED') closeQuestionsOfCancelledRun(ctx);
  const why = target === to ? reason : `cancelled by request (the step had decided ${to}: ${reason})`;
  const result = move(ctx, target, why, { patch: { outcomeReason: cappedReason(why, target === to ? advice : ''), outcomeJson: JSON.stringify(target === to ? outcome : { ...outcome, state: target, decided: to }) }, data: opts.data, ...(opts.cause ? { cause: opts.cause } : {}) });
  // A run that ended no longer waits for spend: its inbox file goes.
  if (target !== 'BLOCKED') removeSpendFiles(ctx.db, ctx.run.id);
  // SUCCEEDED and CANCELLED release their checkouts: the result lives in the branch and the candidate refs. EXHAUSTED and
  // IMPOSSIBLE keep theirs, on record, for the person who continues by hand; orbit gc removes them after retention.
  // BLOCKED keeps its too: a person resumes from it. Settled before the report is written: a release saves an unsaved
  // implementer edit as a candidate, and the report names the newest one, and a retention is what the report names too.
  if (target === 'SUCCEEDED' || target === 'CANCELLED') await releaseRunWorktrees(ctx);
  else if (target === 'EXHAUSTED' || target === 'IMPOSSIBLE') await retainRunWorktrees(ctx);
  // The pull request body the delivery command names, written with the outcome that names it.
  if (offered && target === 'BLOCKED') writeOfferBody(ctx.runDir, ctx.run.id, offered, ctx.contract, stopped);
  await finalizeRun(ctx);
  return result;
}

/** Withdraw every question still open when the run is cancelled: nobody is left to answer it. */
function closeQuestionsOfCancelledRun(ctx: RunContext): void {
  for (const q of listQuestions(ctx.db, ctx.run.id).filter(q => q.status === 'open' || q.status === 'assumed')) withdrawQuestion(ctx.db, q.id, 'the run was cancelled', ctx.clock);
}

/** The longest outcome reason a run row keeps; outcome_json keeps the whole text. */
const OUTCOME_REASON_MAX = 2000;

/**
 * `why` as the run row keeps it: cut to the cap, but never in the advice that ends it (the way forward of a frozen-policy
 * block), which is what a person who reads only the row needs. Several checks with long log paths make the evidence
 * longer than the cap, so it is the evidence that gives way.
 */
function cappedReason(why: string, advice: string): string {
  if (why.length <= OUTCOME_REASON_MAX) return why;
  if (advice === '' || !why.endsWith(advice) || advice.length > OUTCOME_REASON_MAX / 2) return clipAtWord(why, OUTCOME_REASON_MAX);
  const head = why.slice(0, why.length - advice.length - 1);
  return `${clipAtWord(head, OUTCOME_REASON_MAX - advice.length - 1).replace(/\.\.\.$/, '')}... ${advice}`;
}

/**
 * The policy setting a block comes from, when the cause is fixed in the run's frozen policy snapshot rather than in
 * the environment: the run keeps the policy it started with, so editing .orbit/config.yaml cannot clear it and
 * `orbit resume` would only block again. Null for blocks a person can clear outside the policy (a login, CI).
 */
export function frozenPolicyCause(reason: string, code?: string): string | null {
  if (code === 'POLICY_TAMPERED' || /^POLICY_TAMPERED\b/.test(reason)) return 'the policy snapshot (it no longer matches its recorded hash)';
  if (code === 'CONFIG_INVALID' || /^CONFIG_INVALID\b/.test(reason)) return 'the configuration the run started with';
  const eligible = /providers\.([\w-]+)\.data_policy_eligible is not true/.exec(reason);
  if (eligible) return `providers.${eligible[1]}.data_policy_eligible`;
  const notOffered = /providers\.([\w-]+)\.model "[^"]*" is not offered/.exec(reason);
  if (notOffered) return `providers.${notOffered[1]}.model`;
  const noModel = /"([\w-]+)" has no model qualified for review|no model of "([\w-]+)" is qualified for review/.exec(reason);
  if (noModel) return `providers.${noModel[1] ?? noModel[2]}.model (or a refreshed model catalog: orbit models refresh)`;
  if (/no proposed path lies inside the policy scope|the policy allows no paths/.test(reason)) return 'scope.allowed_paths';
  if (/execution needs isolation; the policy selects none/.test(reason)) return 'isolation.provider';
  // Workers loading a plugin the policy does not allow (at run start, or a session refused after it started): the allowance is a policy key.
  // agents.allow_managed_plugins admits only managed plugins, so it is named only when doctor's fix line offers it.
  if (/plugin\(s\)[^.;]*\bthe policy does not allow/.test(reason)) return /agents\.allow_managed_plugins/.test(reason) ? 'agents.allowed_plugins or agents.allow_managed_plugins' : 'agents.allowed_plugins';
  if (/differs from the frozen policy mode/.test(reason)) return 'mode';
  // A misconfigured check at PREFLIGHT or CONTRACTING (environment-block.ts baselineBlockReason, missingTargetBlockReason): its command is in the policy.
  const misconfigured = /^[Cc]hecks? ([\w.-]+(?:, [\w.-]+)*) (?:is|are) misconfigured\b/.exec(reason);
  if (misconfigured) return misconfigured[1]!.split(', ').map((id) => `checks.${id}.command`).join(', ');
  return null;
}

/** `next` as its own sentence after `reason`, which may or may not end with a full stop. */
export function withSentence(reason: string, next: string): string {
  const r = reason.trimEnd();
  return `${/[.!?]$/.test(r) ? r : `${r}.`} ${next}`;
}

/** What to do about a frozen-policy block: the config change applies only to a new run. */
export function frozenPolicyAdvice(runId: string, setting: string): string {
  const advice = `This comes from the run's frozen policy (${setting}): a run keeps the policy it started with, so editing .orbit/config.yaml does not change it and resuming would block again. Fix the config, then cancel this run (orbit cancel ${runId}) and start a new run with orbit run.`;
  return frozenPolicyForceHelps(setting) ? `${advice} If what you fixed is outside the policy (for example orbit models refresh), resume with orbit resume ${runId} --force.` : advice;
}

export async function blockOnAuth(ctx: RunContext, provider: string, state: BlockedCredentialState, detail: string | null): Promise<StepResult> {
  // The workers get the controller's host environment, so that is where an exported key would override a login.
  const blocker = authBlocker({ provider, state, detail, runId: ctx.run.id, env: ctx.deps.hostEnv ?? process.env });
  await stopActiveWorkers(ctx, blocker.message.slice(0, 300));
  const out = blockRunOnCredentials(ctx.db, ctx.clock, ctx.ownerId, ctx.run.id, blocker);
  ctx.refresh();
  if (out.outcome === 'cancel-pending') return finishRun(ctx, 'CANCELLED', 'cancelled by request');
  if (out.outcome === 'blocked') await finalizeRun(ctx);
  return DONE;
}

/**
 * The checks every step makes before acting. Returns a result when the step
 * must not continue: the run ended, was cancelled (made CANCELLED here),
 * paused, or hit a hard cap on wall time or cost (made EXHAUSTED).
 */
export async function safePoint(ctx: RunContext): Promise<StepResult | null> {
  if (ctx.signal.aborted) return { progressed: false, done: true };
  const run = ctx.refresh();
  if (isTerminal(run.state)) return { progressed: false, done: true };
  if (run.cancelRequested) return finishRun(ctx, 'CANCELLED', 'cancelled by request');
  if (run.paused) return { progressed: false, done: true, waiting: 'paused' };
  applyAnsweredAmendments(ctx);
  const held = await holdForSpend(ctx);
  if (held) return held;
  if (ctx.ledger) {
    ctx.ledger.syncWall();
    for (const counter of ['wall_ms', 'cost_usd'] as const) {
      const s = ctx.ledger.state(counter);
      if (s.used >= s.hard_cap) {
        return finishRun(ctx, 'EXHAUSTED', `${counter === 'wall_ms' ? 'wall time' : 'model cost'} hard cap reached (${round(s.used)} of ${round(s.hard_cap)})`, { data: { counter, used: s.used, hard_cap: s.hard_cap } });
      }
    }
  }
  return null;
}

/**
 * What a run's spend request (issue #254) means for it now. An approval is applied and the run goes on. A refusal ends
 * it EXHAUSTED. Without either (a forced resume of the block, an answer that is neither), nothing was granted: it blocks
 * and asks again before any session starts. Null when the run goes on.
 */
export async function holdForSpend(ctx: RunContext): Promise<StepResult | null> {
  if (!ctx.policyVerified || !ctx.ledger) return null;
  const spend = applySpendAnswer(ctx, ctx.run.id);
  if (!spend || spend.status === 'approved') return null;
  const r = spend.request;
  const spent = `$${r.spent_usd.toFixed(2)} spent of the $${r.cap_usd.toFixed(2)} cap`;
  if (spend.status === 'refused') {
    return finishRun(ctx, 'EXHAUSTED', `model cost cap reached (${spent}) and ${spend.question!.answeredBy} refused more spend`, { data: { counter: 'cost_usd' }, spendRefused: true });
  }
  return finishRun(ctx, 'EXHAUSTED', `model cost cap reached (${spent}) and no more spend is approved`, { data: { counter: 'cost_usd', phase: r.phase } });
}

/**
 * A person's answer to a contract amendment's approval question takes effect before any step reasons about the
 * contract: `orbit decide` applies it, and this applies one whose application was interrupted or failed there.
 */
function applyAnsweredAmendments(ctx: RunContext): void {
  if (!ctx.policyVerified || !ctx.contract) return;
  const interview = applyInterviewAnswers(ctx.db, ctx.run.id, ctx.runDir, ctx.snapshot, ctx.clock);
  if (interview) {
    ctx.contract = interview;
    ctx.refresh();
  }
  const waiting = ctx.db.get("SELECT 1 AS x FROM amendments a JOIN questions q ON q.id = 'q-amd-' || a.id WHERE a.run_id = ? AND a.status = 'pending-approval' AND q.status = 'answered' LIMIT 1", ctx.run.id);
  if (!waiting) return;
  const applied = applyAmendmentAnswers({ db: ctx.db, clock: ctx.clock, runId: ctx.run.id, runDir: ctx.runDir }, { snapshot: ctx.snapshot });
  if (applied.contract) ctx.contract = applied.contract;
  if (applied.changed) ctx.refresh();
}

function round(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** Map an error a step could not handle to an outcome, or rethrow it for the loop's bounded retry. */
export async function outcomeForError(ctx: RunContext, err: unknown): Promise<StepResult | null> {
  if (!isOrbitError(err)) return null;
  switch (err.code) {
    case 'BUDGET_EXHAUSTED':
      return finishRun(ctx, 'EXHAUSTED', err.message, { data: { ...(err.details ?? {}) } });
    case 'AUTH_EXPIRED':
    case 'AUTH_MISSING': {
      const provider = typeof err.details?.provider === 'string' ? err.details.provider : 'claude';
      return blockOnAuth(ctx, provider, err.code === 'AUTH_MISSING' ? 'missing' : 'expired', err.message);
    }
    case 'POLICY_TAMPERED':
    case 'POLICY_DENIED':
    case 'SCOPE_VIOLATION':
    case 'ISOLATION_UNAVAILABLE':
    case 'CONFIG_INVALID':
    case 'CONTRACT_INVALID':
    case 'PROVIDER_UNAVAILABLE':
      return finishRun(ctx, 'BLOCKED', `${err.code}: ${err.message}`, { data: { code: err.code } });
    default:
      return null;
  }
}

/**
 * Criteria an open material question blocks keep the run from delivery and success (spec section 10): the
 * independent work was verified, the rest waits for a person. BLOCKED, naming the questions, or null.
 */
export async function blockOnOpenQuestions(ctx: RunContext, stage: string, opts: { detail?: string; outcome?: Record<string, unknown> } = {}): Promise<StepResult | null> {
  const { criteria, questions } = blockingQuestions(ctx.db, ctx.run.id);
  if (criteria.length === 0) return null;
  const listed = questions.slice(0, 5).map((q) => `${q.id}: ${q.question}`).join(' | ');
  const detail = opts.detail ? ` ${opts.detail}` : '';
  return finishRun(ctx, 'BLOCKED', `${criteria.join(', ')} ${criteria.length === 1 ? 'waits' : 'wait'} for a decision before ${stage}; open questions: ${listed}.${detail} Answer with orbit decide ${ctx.run.id} <question-id> <answer>, then orbit resume ${ctx.run.id}`, {
    outcome: { ...(opts.outcome ?? {}), blocked_criteria: criteria, questions: questions.map((q) => q.id) },
  });
}

export function assertContract(ctx: RunContext): NonNullable<RunContext['contract']> {
  if (!ctx.contract) throw new OrbitError('CONTRACT_INVALID', `run ${ctx.run.id} reached ${ctx.run.state} without a contract`);
  return ctx.contract;
}

/**
 * What a worker running dotnet itself must know about its sandbox (docs/decisions/0009-toolchain-profiles.md, addendum):
 * srt refuses MSBuild worker nodes their named pipe under /tmp, as it does a check's, and the dotnet CLI asks for one
 * node per processor, so a build without -m:1 fails, on macOS only after MSBuild's ten 30 s node retries. Orbit does not
 * change the worker's processor count (DOTNET_PROCESSOR_COUNT would reach the test host), so the worker is told. dotnet
 * format meets the same refusal through the build host it loads the project with (evidence/dotnet-format.ts), which no
 * switch avoids, so the worker is told which form of it runs.
 */
const DOTNET_WORKER_BUILDS =
  '- .NET: pass -m:1 to every dotnet build, test, publish, pack, restore, clean or msbuild you start, and run a project with dotnet run --no-build after such a build (dotnet run hands -m:1 to the program); this sandbox refuses MSBuild worker nodes, so without -m:1 such a command fails, on macOS only after about five minutes; ';
export const DOTNET_WORKER_NOTE = `${DOTNET_WORKER_BUILDS}dotnet format loads the project through a build host whose named pipe this sandbox refuses too, so of dotnet format only dotnet format whitespace --folder runs here`;
/**
 * The same where the folder form cannot list the folders above the worktree either (macOS, a worktree in the
 * read-denied Orbit home; evidence/dotnet-format.ts): no form of dotnet format that SDK 9 and later run works there.
 */
export const DOTNET_WORKER_NOTE_NO_FORMAT = `${DOTNET_WORKER_BUILDS}dotnet format does not run here: every form but dotnet format whitespace --folder loads the project through a build host whose named pipe this sandbox refuses too, and whitespace --folder lists the folders above your worktree, which this sandbox does not let you read`;

/** Where a run records the instruction files its workers were given, and the event that says so (issue #178, FR-001). */
export const REPO_INSTRUCTIONS_FILE = 'repo-instructions.json';
export const REPO_INSTRUCTIONS_EVENT = 'repo.instructions-read';

/**
 * The repository's AGENTS.md, then CLAUDE.md, as the run's base revision has them, for every worker prompt. The first
 * call reads them from git and records which it read (with a hash of each) in the run directory and as one event; every
 * later prompt of the run uses that record while the base revision is the one it was read at (a rebase onto a moved base
 * reads and records them again), so a worker that edits either file in its worktree changes what no other
 * worker is given, and the working tree's uncommitted copy is never read.
 */
export function repoInstructions(ctx: RunContext): RepoInstruction[] {
  const file = join(ctx.runDir, REPO_INSTRUCTIONS_FILE);
  const saved = readJsonIfExists<{ revision: string | null; files: (RepoInstruction & { sha256: string })[] }>(file);
  // A rebase onto a moved base branch changes the base revision: read the files again there.
  if (saved && saved.revision === ctx.run.baseRevision) return saved.files.map(({ path, content }) => ({ path, content }));
  const base = ctx.run.baseRevision;
  const files = base === null ? [] : REPO_INSTRUCTION_FILES.flatMap((path) => {
    try {
      const content = execFileSync('git', ['show', `${base}:${path}`], { cwd: ctx.run.repoRoot, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
      return [{ path, content, sha256: sha256(content) }];
    } catch {
      return []; // not in the base revision (or unreadable): nothing to give
    }
  });
  // The event first: a record file without its event would never be recorded again.
  note(ctx, REPO_INSTRUCTIONS_EVENT, { files: files.map((f) => f.path), revision: base });
  atomicWriteJson(file, { revision: base, files });
  return files.map(({ path, content }) => ({ path, content }));
}

/** The controller-written summary of a worker's authority (spec section 21: "policy summary"). */
export function policySummary(ctx: RunContext, opts: { readOnly: boolean }): string {
  const c = ctx.snapshot.config;
  const scope = ctx.contract?.allowed_paths ?? c.scope.allowed_paths;
  const lines = [
    `- mode: ${c.mode}${opts.readOnly ? '; you are read-only: do not edit any file' : ''}`,
    '- planner, inquisitor and curator have no shell, only the file-reading tools Read, Grep and Glob; a reviewer inspects with the tools its task names and changes nothing',
    `- you may edit only: ${scope.join(', ')}`,
    `- protected (never edit): ${ctx.snapshot.effective_protected_paths.join(', ')}`,
    `- dependencies: add packages ${c.dependencies.add_packages ? 'allowed' : 'not allowed'}; lockfile changes ${c.dependencies.change_lockfile ? 'allowed' : 'not allowed'}`,
    `- network: ${c.network.allowed_hosts.length > 0 ? c.network.allowed_hosts.join(', ') : 'none'}`,
    `- trusted checks (run by the controller, not you): ${Object.keys(c.checks).join(', ') || 'none'}`,
    '- you cannot commit, push, open pull requests, change policy, or decide completion',
    `- ${opts.readOnly ? '' : 'change files with the Edit and Write tools, since shell redirection or heredocs into files may be refused; '}dependencies are preinstalled from the lockfile when the policy allows, and you cannot install packages`,
    // A worker's toolchains are its worktree's markers, the repository's tracked files (controller/workers.ts).
    ...(c.isolation.provider === 'sandbox-runtime' && detectToolchains({ roots: [ctx.snapshot.repo_root] }).includes('dotnet') ? [folderFormRunsAt(ctx, runWorktreeRoot(ctx)) ? DOTNET_WORKER_NOTE : DOTNET_WORKER_NOTE_NO_FORMAT] : []),
  ];
  return lines.join('\n');
}

export type FailureHandling = { retry: true } | { retry: false; result: StepResult };

/**
 * A worker session Orbit refused after it started: its environment broke the policy (a plugin the policy does not allow,
 * an MCP server, another permission mode). The next session would start in the same environment and be refused the same
 * way, so it is not transient and not one more attempt to spend: the run ends BLOCKED now. The refusal is quoted whole
 * (it names each plugin and the line that allows it; cut at 200 characters it ended mid-sentence), and the outcome says
 * which command shows the cause. `worker_refusal` marks the outcome: the curator, a session in this same environment,
 * would be refused too, so a run that ended this way and produced nothing is not curated (report.ts).
 */
export async function blockOnRefusedSession(ctx: RunContext, what: string, error: string | null): Promise<StepResult> {
  const cause = error?.trim() || 'no detail was recorded';
  return finishRun(ctx, 'BLOCKED', `${what}: its session was refused after it started and was not retried (a new session would run in the same environment and be refused the same way); ${orbitHint('doctor')} shows what a worker would load and how to fix it. Cause: ${cause}`, {
    outcome: { worker_refusal: { kind: 'session', what, error: cause.slice(0, 4000) } },
  });
}

export const WORKER_RETRY_EVENT = 'worker.retry';

export interface RetryRecord {
  what: string;
  /** The work unit family (`plan`, `implement:3`); waits are per family. */
  base: string;
  /** The purpose of the worker that failed; one record per failed worker. */
  purpose: string;
  status: string;
  retry: number;
  delay_ms: number;
  ceiling_ms: number;
  retry_after_ms: number | null;
  not_before: number;
}

function retryRecords(ctx: RunContext, base: string): RetryRecord[] {
  return ctx.db
    .all<{ data_json: string | null }>("SELECT data_json FROM events WHERE run_id = ? AND type = ? AND json_extract(data_json, '$.base') = ? ORDER BY id", ctx.run.id, WORKER_RETRY_EVENT, base)
    .map((r) => (r.data_json ? (JSON.parse(r.data_json) as RetryRecord) : null))
    .filter((r): r is RetryRecord => r !== null && typeof r.not_before === 'number');
}

/**
 * The backoff wait before the next worker of `base` may start (spec section 14: bounded backoff with jitter).
 * WAIT while the newest retry's not_before is in the future; null once it has passed.
 */
export function retryWait(ctx: RunContext, base: string): StepResult | null {
  const last = retryRecords(ctx, base).at(-1);
  if (!last) return null;
  const left = last.not_before - ctx.clock.now();
  return left > 0 ? WAIT(`${last.what}: backing off ${left} ms after a transient failure (retry ${last.retry})`) : null;
}

/** A provider's retry-after, when its error text names one ("retry after 30s", "retry-after: 1500 ms"). */
export function retryAfterHintMs(text: string | null): number | null {
  if (!text) return null;
  const m = /retry[- ]after[:= ]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return null;
  return /^m/i.test(m[2] ?? 's') ? Math.round(n) : Math.round(n * 1000);
}

/**
 * A transient provider failure of one worker: spend one infrastructure retry and record when the next worker
 * of the same unit may start (full-jitter exponential backoff, a provider retry-after honoured), once per failed
 * worker, so a step that observes the same failure again after waiting neither charges nor waits twice.
 * Returns a terminal result when no retry is left.
 */
export async function scheduleTransientRetry(ctx: RunContext, failed: { base: string; purpose: string; what: string; status: string; error: string | null }): Promise<StepResult | null> {
  const prior = retryRecords(ctx, failed.base);
  if (prior.some((r) => r.purpose === failed.purpose)) return null;
  // The caller saw a transient failure; the classification adds the provider's retry-after when it named one.
  const classification = { ...classifyFailure({ status: 'transient_error', retryAfterMs: retryAfterHintMs(failed.error) }), kind: 'transient' as const };
  let wallRemainingMs: number | null = null;
  if (ctx.ledger) {
    const wall = ctx.ledger.state('wall_ms');
    wallRemainingMs = Math.max(0, wall.hard_cap - wall.used);
  }
  const decision = decideRetry({ classification, attempt: prior.length + 1, infrastructureRetriesRemaining: ctx.ledger ? ctx.ledger.state('infrastructure_retries').remaining : Number.POSITIVE_INFINITY, wallRemainingMs, costRemainingUsd: null, ...(ctx.deps.random ? { random: ctx.deps.random } : {}) });
  if (decision.action !== 'retry') {
    if (decision.action === 'stop' && (decision.limit === 'infrastructure_retries' || decision.limit === 'wall')) {
      return finishRun(ctx, 'EXHAUSTED', `${failed.what}: the provider kept failing transiently and ${decision.reason} (last: ${failed.error ? clipAtWord(failed.error, 200) : failed.status})`, { data: { counter: decision.limit === 'wall' ? 'wall_ms' : 'infrastructure_retries' } });
    }
    return finishRun(ctx, 'BLOCKED', `${failed.what}: the provider kept failing transiently (${decision.reason}; last: ${failed.error ? clipAtWord(failed.error, 200) : failed.status})`, { cause: 'environment' });
  }
  const record: RetryRecord = { what: failed.what, base: failed.base, purpose: failed.purpose, status: failed.status, retry: prior.length + 1, delay_ms: decision.delayMs, ceiling_ms: decision.ceilingMs, retry_after_ms: classification.retryAfterMs, not_before: ctx.clock.now() + decision.delayMs };
  // The retry is charged with its record: a crash between the two can neither charge it twice nor lose the wait.
  const refusal = ctx.db.tx((): OrbitError | null => {
    if (ctx.ledger) {
      try {
        ctx.ledger.consume('infrastructure_retries', 1);
      } catch (err) {
        if (isOrbitError(err, 'BUDGET_EXHAUSTED')) return err;
        throw err;
      }
    }
    appendEvent(ctx.db, ctx.run.id, WORKER_RETRY_EVENT, ctx.ownerId, record, ctx.clock.now());
    return null;
  });
  if (refusal) return finishRun(ctx, 'EXHAUSTED', `${failed.what}: ${refusal.message}`, { data: { ...(refusal.details ?? {}) } });
  return null;
}

/**
 * What to do after a worker ended without a usable result. Authentication
 * failures and refused sessions block at once (never retried); transient provider failures spend
 * an infrastructure retry and back off; malformed or failed output is
 * regenerated within `maxAttempts` (spec section 14); beyond that the
 * caller's `exhausted` outcome applies.
 */
export async function handleWorkerFailure(
  ctx: RunContext,
  failed: { provider: string; status: string; error: string | null; reason?: string | null },
  opts: { attemptsUsed: number; maxAttempts: number; what: string; base?: string; purpose?: string; exhausted?: (failed: { status: string; error: string | null }) => Promise<StepResult> },
): Promise<FailureHandling> {
  // A used-up allowance (issue #176) is not fixed by logging in: a caller that can do without this session (a reviewer
  // fails over to the next one) takes it as given up; anything else blocks on credentials, as a rejected login does.
  if (failed.status === 'auth_failed' && failed.reason === 'quota' && opts.exhausted) return { retry: false, result: await opts.exhausted({ status: failed.status, error: failed.error }) };
  if (failed.status === 'auth_failed') return { retry: false, result: await blockOnAuth(ctx, failed.provider, 'auth_failed', failed.error) };
  if (isSessionRefusal({ status: failed.status, reason: failed.reason })) return { retry: false, result: await blockOnRefusedSession(ctx, opts.what, failed.error) };
  if (failed.status === 'cancelled') {
    const stop = await safePoint(ctx);
    if (stop) return { retry: false, result: stop };
  }
  if (failed.status === 'transient_error') {
    const base = opts.base ?? opts.what;
    const stop = await scheduleTransientRetry(ctx, { base, purpose: opts.purpose ?? `${base}#${opts.attemptsUsed}`, what: opts.what, status: failed.status, error: failed.error });
    if (stop) return { retry: false, result: stop };
    return { retry: true };
  }
  // A response that exceeded the output cap fails the same way every time at the same cap: retry the unit once
  // with the cap doubled (a recorded decision), without spending a regeneration on it.
  if (failed.status === 'failed' && opts.purpose && raiseOutputCap(ctx, opts.purpose, failed.error) !== null) return { retry: true };
  if (opts.attemptsUsed < opts.maxAttempts) {
    note(ctx, 'worker.regenerate', { what: opts.what, status: failed.status, attempts: opts.attemptsUsed, error: failed.error?.slice(0, 300) ?? null });
    return { retry: true };
  }
  if (opts.exhausted) return { retry: false, result: await opts.exhausted({ status: failed.status, error: failed.error }) };
  return { retry: false, result: await finishRun(ctx, 'BLOCKED', `${opts.what}: no usable result after ${opts.attemptsUsed} attempt(s) (last: ${failed.status}${failed.error ? `, ${clipAtWord(failed.error, 200)}` : ''})`, { cause: workerLimitCause(failed.status) }) };
}

/**
 * The class of a worker that ended at one of its session limits, for a step that names the cause of its end (issue
 * #190): the turn cap, or the session's time limit, which recovery/backoff.ts reads as the host's or the provider's
 * performance. Undefined for any other end: output that failed or was malformed is the model's.
 */
export function workerLimitCause(status: string): FailureClass | undefined {
  return status === 'max_turns' ? 'turn-cap' : status === 'timeout' ? 'environment' : undefined;
}

/** The regeneration bound for malformed model output (spec section 14). */
export const MAX_REGENERATIONS = 2;
