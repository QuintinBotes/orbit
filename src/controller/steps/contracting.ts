/**
 * CONTRACTING (spec section 6): a read-only planner drafts criteria, proof,
 * scope and checks; contract/draft fixes everything that carries authority
 * (ids, policy hash, baseline, delivery, scope intersected with policy);
 * contract/validate and the intake gate accept or reject it. Material
 * questions the planner could not settle go to INQUISITION with the contract
 * already persisted; reversible ones are recorded as decisions.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, readJsonIfExists } from '../../core/fsx.ts';
import { BASELINE_FILE, type BaselineReport } from '../../evidence/baseline.ts';
import { authorize } from '../../policy/authorize.ts';
import { pendingPlanRevision } from '../../inquisition/plan-approval.ts';
import { hashObject } from '../../core/hash.ts';
import { OrbitError } from '../../core/errors.ts';
import { draftContract } from '../../contract/draft.ts';
import { validateModelOutput, type PlannerOutput } from '../../contract/model-outputs.ts';
import type { GoalContract } from '../../contract/types.ts';
import { DEFAULT_BLOCK_CHARS, renderWorkerPrompt } from '../../adapters/prompt.ts';
import { goalSlice } from '../../repomap/map.ts';
import type { Trigger } from '../../inquisition/types.ts';
import type { RunContext } from '../context.ts';
import { intakeGate } from '../gates.ts';
import { routeFor } from '../workers.ts';
import { isSimplicityCheck, isSimplifyGoal, simplifyFindingsBlock, unknotFindings } from '../../evidence/simplicity.ts';
import { advisoryBlockFor } from '../knowledge-hooks.ts';
import { decide, finishRun, MAX_REGENERATIONS, move, policySummary, repoInstructions, safePoint, type StepResult } from './common.ts';
import { blockOnMissingTargets, missingTargetsNotExpectedToFlip, settleExpectedFlips } from './baseline-questions.ts';
import { obtain } from './obtain.ts';
import { recordGate } from './preflight.ts';
import { alignPlanToIssue, contractSource, ISSUE_BODY_MAX_CHARS, issuePlannerTask, issuePromptBlocks, readIssueGoal, unansweredIssueCriteria, type IssueGoal } from '../../intake/issue.ts';

export const PLANNER_FILE = 'planner.json';

export async function contractingStep(ctx: RunContext): Promise<StepResult> {
  const stop = await safePoint(ctx);
  if (stop) return stop;
  // Back from INQUISITION or BLOCKED with a contract already settled: only the intake gate remains.
  const mode = ctx.snapshot.config.ambiguity.plan_approval;
  const revision = mode && mode !== 'never' ? pendingPlanRevision(ctx.db, ctx.run.id) : null;
  if (ctx.contract && !revision) return accept(ctx, ctx.contract, null);
  const issue = readIssueGoal(ctx.runDir);

  const purpose = revision ? `plan-revise-${revision.id}` : 'plan';
  const route = routeFor(ctx, purpose, 'routine-code', { difficulty: 'medium', attempt: 1, repeatedFingerprints: 0 });
  const named = [ctx.run.goal, issue?.spec, issue?.hints].filter((t): t is string => typeof t === 'string').join('\n');
  const slice = ctx.run.baseRevision ? await goalSlice(ctx.run.repoRoot, ctx.run.baseRevision, named, ctx.snapshot.config) : null;
  const findings = await simplifyFindings(ctx, issue);
  const got = await obtain<PlannerOutput>(ctx, {
    base: purpose,
    maxAttempts: MAX_REGENERATIONS,
    what: 'the planner',
    request: (purpose) => ({
      role: 'planner',
      purpose,
      provider: route.provider,
      model: route.model,
      effort: route.effort,
      cwd: worktreeOf(ctx),
      readOnly: true,
      prompt: (workerId) => plannerPrompt(ctx, workerId, slice, findings, revision?.answer?.slice(7)),
    }),
    accept: (r) => {
      const out = validateModelOutput('planner', r.structured);
      // A plan that leaves a scenario of the issue without a criterion and a check the policy defines is regenerated like any malformed one.
      const unanswered = issue ? unansweredIssueCriteria(out, issue, Object.keys(ctx.snapshot.config.checks)) : [];
      if (unanswered.length > 0) throw new OrbitError('MALFORMED_OUTPUT', `the plan has no criterion with a trusted check the policy defines for ${unanswered.join(', ')}: the issue's ${issue!.kind === 'bug' ? 'reproduction needs one under that key' : 'acceptance scenarios each need one under their key'}`);
      return out;
    },
  });
  if (!got.ok) return got.step;
  // A run started from an issue keeps one criterion per acceptance scenario, worded by the issue: the planner's
  // criteria are brought in line before anything is stored, so the plan, the contract and the reports agree.
  const plan = issue ? alignPlanToIssue(got.value, issue) : got.value;
  if (!revision) atomicWriteJson(join(ctx.runDir, PLANNER_FILE), { worker_id: got.worker.id, output: plan });
  if (revision) {
    for (const file of plan.expected_changed_files) {
      const decision = authorize(ctx.snapshot, { kind: 'edit', path: file.path }, { worktreeRoot: worktreeOf(ctx) });
      if (!decision.allowed) return finishRun(ctx, 'BLOCKED', `Plan revision refused for ${file.path}: ${decision.reason} (${decision.rule}).`, { cause: 'scope' });
    }
  }

  let drafted: ReturnType<typeof draftContract>;
  try {
    drafted = draftContract({ goal: ctx.run.goal, plannerOutput: plan, snapshot: ctx.snapshot, baselineRevision: ctx.run.baseRevision ?? '', taskId: ctx.run.id, policyHash: ctx.run.policyHash, environment: ctx.run.environment, source: issue ? contractSource(issue) : null });
  } catch (err) {
    if (!(err instanceof OrbitError) || err.code !== 'CONTRACT_INVALID') throw err;
    // A goal that needs paths the policy does not allow is scope: the draft says so in a marker, not only in words (issue #190).
    const scope = err.details?.scope;
    return finishRun(ctx, 'BLOCKED', `intake gate rejected the planner's contract: ${err.message}`, { outcome: { problems: err.details ?? null, ...(scope ? { scope } : {}) } });
  }
  if (revision && ctx.contract) {
    drafted.contract.delivery = ctx.contract.delivery;
    const exceptions = ctx.contract.baseline_exceptions?.filter(e => drafted.contract.required_check_ids.includes(e.check_id));
    if (exceptions?.length) drafted.contract.baseline_exceptions = exceptions;
  }
  if (revision) atomicWriteJson(join(ctx.runDir, PLANNER_FILE), { worker_id: got.worker.id, output: plan });
  for (const a of drafted.adjustments) {
    decide(ctx, { id: `dec-${ctx.run.id}-draft-${hashObject(a).slice(7, 23)}`, kind: `contract.${a.kind}`, summary: `${a.subject}: ${a.reason}`, data: a });
  }
  // Reversible questions are settled by the planner's recommendation and recorded; material ones are not guessed.
  for (const [i, d] of plan.unresolved_decisions.entries()) {
    if (d.material) continue;
    decide(ctx, { id: `dec-${ctx.run.id}-plan-choice-${i + 1}${revision ? `-${revision.id}` : ''}`, kind: 'inquisition.resolve', summary: `reversible choice: ${d.question} -> ${d.recommendation ?? d.options[0] ?? 'convention'}`, data: { question: d.question, options: d.options, choice: d.recommendation ?? d.options[0] ?? null, basis: 'planner recommendation; reversible' } });
  }
  return accept(ctx, drafted.contract, plan, revision?.id);
}

async function accept(ctx: RunContext, contract: GoalContract, plan: PlannerOutput | null, revisionId?: string): Promise<StepResult> {
  const intake = intakeGate({ run: ctx.run, snapshot: ctx.snapshot, contract });
  recordGate(ctx, intake);
  if (!intake.passed) return finishRun(ctx, 'BLOCKED', `intake gate rejected the contract: ${intake.reasons.join('; ')}`, { outcome: { gate: intake } });
  // A check whose command names something the base revision does not have, and that no criterion names, is misconfigured
  // (ADR 0010). Like a contract the intake gate rejects, this one is not the run's: the block comes before it is written
  // or settles any other check's question.
  const unexpected = missingTargetsNotExpectedToFlip(ctx, contract);
  if (unexpected.length > 0) return blockOnMissingTargets(ctx, unexpected);
  atomicWriteJson(join(ctx.runDir, 'contract.json'), contract);
  // A check that fails on the base revision and is the proof of a criterion is the goal itself: expected to flip, not an exception to ask about.
  settleExpectedFlips(ctx, contract);
  const patch = { contractJson: JSON.stringify(contract), contractHash: hashObject(contract) };

  const revisionData = revisionId ? { plan_revision: revisionId } : {};
  const material = (plan?.unresolved_decisions ?? []).filter((d) => d.material);
  const open = contract.assumptions.filter((a) => a.status === 'needs-decision');
  if (material.length > 0 || (plan !== null && open.length > 0)) {
    const keys = new Map((plan?.criteria ?? []).map((c, i) => [c.key, `AC-${i + 1}`] as const));
    const subjects = [...new Set(material.flatMap((d) => d.affected_criteria.map((k) => keys.get(k) ?? k)).filter((s) => /^AC-\d+$/.test(s)))];
    const trigger: Trigger = {
      kind: 'hidden_decision',
      mode: 'clarify',
      summary: `the planner left ${material.length || open.length} material decision(s) unresolved`,
      evidence: [...material.map((d) => d.question), ...open.map((a) => `${a.id}: ${a.statement}`)].slice(0, 20),
      subjects,
      key: `contracting:${hashObject(material.map((d) => d.question)).slice(7, 23)}`,
    };
    return move(ctx, 'INQUISITION', trigger.summary, { patch, data: { ...revisionData, trigger } });
  }
  return move(ctx, 'PLANNING', `contract accepted: ${contract.acceptance_criteria.length} criteria, checks ${contract.required_check_ids.join(', ') || 'none'}`, { patch, data: revisionData });
}

function worktreeOf(ctx: RunContext): string {
  if (!ctx.run.worktreePath) throw new OrbitError('INTERNAL', `run ${ctx.run.id} has no worktree; preflight did not finish`);
  return ctx.run.worktreePath;
}

/**
 * Issue #232: on a goal labelled simplify, with the simplicity check configured (it is the switch: both are off by
 * default), Unknot's ranked findings for the allowed paths, as advisory text for the planner. Unknot missing or silent
 * leaves the planner as it was.
 */
async function simplifyFindings(ctx: RunContext, issue: IssueGoal | null): Promise<string | null> {
  const gate = Object.values(ctx.snapshot.config.checks).find((c) => isSimplicityCheck(c.id));
  if (!gate || !isSimplifyGoal(issue)) return null;
  const scope = ctx.snapshot.config.scope.allowed_paths;
  const out = await unknotFindings(worktreeOf(ctx), scope, { ...(ctx.deps.hostEnv ?? process.env), ...(gate.env.PATH ? { PATH: gate.env.PATH } : {}) }, gate.timeout_seconds);
  return out === null ? null : simplifyFindingsBlock(out, scope, SIMPLIFY_FINDINGS_LIMIT);
}

const SIMPLIFY_FINDINGS_LIMIT = 10;

function plannerPrompt(ctx: RunContext, workerId: string, slice: string | null, findings: string | null, revision?: string): string {
  const issue = readIssueGoal(ctx.runDir);
  const checks = Object.values(ctx.snapshot.config.checks).map((c) => `${c.id}${c.mandatory ? ' (mandatory)' : ''}`);
  // P18 for a missing target rests on the contract naming the check (steps/baseline-questions.ts): the planner is told
  // which checks those are, by id only, and what naming one means.
  const baseline = readJsonIfExists<BaselineReport>(join(ctx.runDir, BASELINE_FILE));
  const missing = baseline && baseline.baseRevision === ctx.run.baseRevision && Array.isArray(baseline.failures) ? baseline.failures.filter((f) => f.classification === 'missing-target').map((f) => f.checkId) : [];
  const many = missing.length > 1;
  // A check the policy does not mark mandatory is the contract's to require, and one it names is held to what a mandatory
  // check is: run on the base revision before any change, and a block when it cannot run there (ADR 0012).
  const optional = Object.values(ctx.snapshot.config.checks).some((c) => !c.mandatory);
  const task = [
    'Draft the goal contract for the goal below. Read the repository as needed; do not edit anything.',
    'Return the current behaviour, criteria that are observable and testable, the proof for each, the trusted check ids that would show it,',
    'the files you expect to change, the narrowest allowed paths, non-goals, risks, assumptions and any decision you cannot settle from evidence.',
    `Trusted checks the policy defines: ${checks.join(', ') || 'none'}. Name only these as check ids.`,
    ...(optional
      ? ['A check not marked mandatory runs only when the contract names it, and then like a mandatory one: on the base revision before any change, and the run stops if it cannot run there. Name one only as the proof of a criterion that needs it.']
      : []),
    ...(missing.length > 0
      ? [
          `On the base revision the command of ${many ? 'checks' : 'check'} ${missing.join(', ')} ${many ? 'name' : 'names'} something that does not exist yet (a missing target): name ${many ? 'each' : 'it'} as the proof of a criterion only when the goal is to create what it names, and the run then expects it to pass; otherwise leave it out, and the run stops on it as a misconfigured check.`,
        ]
      : []),
    '',
    // An issue's text is never written into the task: it follows as marked, untrusted blocks.
    ...(issue ? issuePlannerTask(issue) : [`Goal (from the user): ${ctx.run.goal}`]),
    ...(revision ? ['The owner requested a revision to the previous contract. Keep all work within the frozen policy.', revision] : []),
  ].join('\n');
  const blocks = [
    ...(issue ? issuePromptBlocks(issue) : []),
    ...(slice ? [{ label: 'repository map', content: slice }] : []),
    ...(findings ? [{ label: 'unknot findings for the goal scope advisory input', content: findings, ref: 'unknot diagnose' }] : []),
  ];
  return renderWorkerPrompt({
    role: 'planner',
    task,
    contract: revision ? ctx.contract : null,
    policySummary: policySummary(ctx, { readOnly: true }),
    repoInstructions: repoInstructions(ctx),
    candidate: { revision: ctx.run.baseRevision, treeHash: ctx.run.baseTree, base: ctx.run.baseRevision },
    // The whole spec in one block: intake refused a body longer than the block may be, so it is never cut here. The map's
    // slice is already within its token limit.
    ...(blocks.length > 0 ? { untrusted: blocks, maxBlockChars: Math.max(issue ? ISSUE_BODY_MAX_CHARS + 400 : DEFAULT_BLOCK_CHARS, (slice?.length ?? 0) + 100) } : {}),
    advisoryBlock: advisoryBlockFor(ctx, { role: 'planner', workerId, paths: ctx.snapshot.config.scope.allowed_paths, checkIds: Object.keys(ctx.snapshot.config.checks), fingerprints: [] }),
  });
}

/** The planner output CONTRACTING stored, for planning and reports; null when none was stored. */
export function storedPlan(ctx: RunContext): PlannerOutput | null {
  try {
    const raw = (JSON.parse(readFileSync(join(ctx.runDir, PLANNER_FILE), 'utf8')) as { output?: unknown }).output;
    return raw ? validateModelOutput('planner', raw) : null;
  } catch {
    return null;
  }
}
