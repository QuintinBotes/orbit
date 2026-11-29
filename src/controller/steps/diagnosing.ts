/**
 * DIAGNOSING (spec sections 7 and 14): from the failure records of the
 * current candidate to a repair brief for the next attempt.
 *
 *   0. paths outside the authorized scope (a denial that is not a policy violation, issue #280): one a criterion needs
 *      blocks the run, and so does a repair that came back with the denied tree; otherwise they are restored to the
 *      base revision in the implementer's worktree before anything else is dispatched on it (controller/repair.ts)
 *   1. non-progress: attempts that keep failing without measurable progress end the run (EXHAUSTED, scenario 6), and so
 *      does a repair that ended on a tree an earlier attempt produced, judged as it was then (stalledRepair)
 *   2. repeated equivalent failures call the Inquisition (diagnose mode), once per condition
 *   3. the brief: CI and scope briefs are deterministic; otherwise a read-only verifier writes one,
 *      validated against the fingerprint, the policy's checks and earlier hypotheses (bounded regeneration)
 *   4. no hypothesis left standing: IMPOSSIBLE, with the reason
 *   5. allowance: one more attempt only with progress, a new hypothesis and the reserve intact
 */
import { existsSync } from 'node:fs';
import { atomicWriteJson, readJsonIfExists } from '../../core/fsx.ts';
import { OrbitError } from '../../core/errors.ts';
import { renderWorkerPrompt, type EvidenceRef } from '../../adapters/prompt.ts';
import { validateModelOutput, type DiagnosisOutput } from '../../contract/model-outputs.ts';
import { currentEvidenceReport, getEvidenceReport, listCheckRuns, listEvidenceReports, listFailures, type CandidateRecord, type FailureRecord } from '../../evidence/store.ts';
import type { EvidenceReport, RepairBrief, ScopeReport } from '../../evidence/types.ts';
import { briefFromDiagnosis, nonProgress, nonProgressThreshold, progressSince, validateRepairBrief, type AttemptSnapshot, type NonProgressDecision } from '../../inquisition/repair.ts';
import { eliminatedHypothesisIds, proposeHypothesis, toPrior } from '../../inquisition/hypotheses.ts';
import { listHypotheses, listQuestions } from '../../inquisition/store.ts';
import { getDecision, listDecisions } from '../../storage/decisions.ts';
import { availableParallelism, freemem, loadavg } from 'node:os';
import { extensionDecisionRecord } from '../../scheduling/budget.ts';
import type { RunContext } from '../context.ts';
import type { GoalContract } from '../../contract/types.ts';
import { compileGlobs } from '../../policy/globs.ts';
import { recordedTurnCap, routeFor } from '../workers.ts';
import { describeLargestChanges, implementationScopeGate, safePath } from '../gates.ts';
import { filesOfRevision, listPaths, neededPaths, restoreToBase, type NeededPath } from '../repair.ts';
import { advisoryBlockFor } from '../knowledge-hooks.ts';
import { assertContract, blockOnOpenQuestions, decide, finishRun, MAX_REGENERATIONS, move, partnerImplemented, policySummary, repoInstructions, safePoint, workerLimitCause, type StepResult } from './common.ts';
import { replanOrExhaust } from './replan.ts';
import { obtain } from './obtain.ts';
import { ATTEMPT_EVENT, attemptCandidateId, briefPath, currentAttempt, WORKER_ENDED_EVENT, type StoredBrief } from './implementing.ts';
import { pendingTrigger } from './verifying.ts';
import { askInsteadOfExhausting } from '../fail-before.ts';

export async function diagnosingStep(ctx: RunContext): Promise<StepResult> {
  const stop = await safePoint(ctx);
  if (stop) return stop;
  const contract = assertContract(ctx);
  const cand = ctx.candidate;
  if (!cand || !ctx.ledger) throw new OrbitError('INTERNAL', `run ${ctx.run.id} is DIAGNOSING without a candidate or budget`);
  const next = currentAttempt(ctx) + 1;
  const config = ctx.snapshot.config;

  // A path outside the scope that a criterion needs: no repair inside the scope can meet it, so none is spent.
  const outside = outOfScopePaths(ctx, cand, contract);
  if (outside.length > 0) {
    const needed = neededPaths(outside, contract, await filesOfRevision(ctx.run.repoRoot, ctx.run.baseRevision!));
    if (needed.length > 0) return blockOnNeededPaths(ctx, cand, outside, needed, next);
  }

  // A repair that came back with the tree scope inspection denied: for paths outside the scope, which were restored
  // before it, or for size, only a person can change the scope, the limit or the goal.
  const stalled = stalledRepair(ctx, cand);
  if (stalled && outside.length > 0) return blockOnScope(ctx, cand, outside, stalled.attempt, `Attempt ${stalled.attempt} ended on tree ${cand.treeHash.slice(0, 12)}, the tree attempt ${stalled.sameTreeAs} produced, which scope inspection denied`, { ...stalled.decision, same_tree_as: stalled.sameTreeAs });
  const rewrote = rewroteRestoredPaths(ctx, cand, outside);
  if (rewrote !== null) return blockOnScope(ctx, cand, outside, rewrote, `Orbit restored these paths before attempt ${rewrote}, and the attempt wrote them again (with a different tree, so the run cannot end on a repeated tree)`, { reason: 'the out-of-scope paths restored before the attempt were written again' });
  if (stalled && cand.scope && !cand.scope.within_size_limits) return blockOnSize(ctx, cand, cand.scope, stalled);

  async function restoreOutsideScope(): Promise<void> {
    // The next attempt, and any inquiry before it, starts from a worktree without the out-of-scope changes. The candidate
    // keeps them, and running this again changes nothing. Coming back here after the Inquisition, the restore is done; an
    // amendment there may have shrunk the set, and recording it again with other paths would conflict.
    const restoreId = `dec-${ctx.run.id}-scope-restore-${next}`;
    if (outside.length > 0 && !listDecisions(ctx.db, ctx.run.id, { kind: 'repair.scope-restore' }).some((d) => d.id === restoreId)) {
      await restoreToBase({ repoRoot: ctx.run.repoRoot, worktree: ctx.run.worktreePath!, base: ctx.run.baseRevision!, paths: outside });
      decide(ctx, { id: restoreId, kind: 'repair.scope-restore', summary: `restored to the base revision in the implementer's worktree before attempt ${next}: ${listPaths(outside, 10)}`, data: { attempt: next, candidate_id: cand!.id, base: ctx.run.baseRevision, paths: outside } });
    }
  }

  // An unchanged repair approach ends here. One funded replan may still give the next attempt a different brief.
  const history = attemptHistory(ctx);
  const np = nonProgress(history, nonProgressThreshold(config.scheduler.repeated_failure_threshold));
  if (np.terminate) {
    decide(ctx, { id: `dec-${ctx.run.id}-non-progress-${next}`, kind: 'repair.non-progress', summary: np.reason, data: np });
    // New tests that pass on the base revision under fail_before: required: a person decides, not the attempt count (ADR 0014).
    const asked = await askInsteadOfExhausting(ctx, cand, `non-progress: ${np.reason}`);
    if (asked) return asked;
    return replanOrExhaust(ctx, `non-progress: ${np.reason}`, { non_progress: np }, restoreOutsideScope);
  }
  // A repair that ended on a tree an earlier attempt produced, judged as it was then: the same evidence, diagnosis and
  // brief would follow, so no further attempt is dispatched on it (issue #32, ADR 0012), whatever the threshold says.
  if (stalled) {
    const outcome = { non_progress: stalled.decision };
    // An unanswered material question may be why nothing changed: a person's answer, not another attempt, moves it.
    const blocked = await blockOnOpenQuestions(ctx, 'another repair', { detail: `non-progress: ${stalled.decision.reason}.`, outcome });
    if (blocked) return blocked;
    decide(ctx, { id: `dec-${ctx.run.id}-non-progress-${next}`, kind: 'repair.non-progress', summary: stalled.decision.reason, data: { ...stalled.decision, attempt: stalled.attempt, same_tree_as: stalled.sameTreeAs, tree_hash: cand.treeHash, verdict: stalled.verdict, failing_checks: stalled.failingChecks } });
    return replanOrExhaust(ctx, `non-progress: ${stalled.decision.reason}`, outcome);
  }

  const allFailures = listFailures(ctx.db, ctx.run.id).filter((f) => f.candidateId === cand.id);
  const judgedChecks = new Set(currentEvidenceReport(ctx.db, ctx.run.id, cand.id)?.report.sast?.filter((v) => v.comparison).map((v) => v.check));
  const rawSast = new Set(listCheckRuns(ctx.db, { runId: ctx.run.id, candidateId: cand.id }).filter((r) => judgedChecks.has(r.checkId)).map((r) => r.id));
  const failures = allFailures.filter((f) => !f.sourceId || !rawSast.has(f.sourceId));
  const primary: FailureRecord | null = failures.find((f) => f.source !== 'flaky_check') ?? failures[0] ?? null;
  const fingerprint = primary?.fingerprint ?? `verdict:${cand.id}`;
  // The hard cap never moves: with no attempt left, a diagnosis would be spend without a use.
  const att = ctx.ledger.state('implementation_attempts');
  if (att.used >= att.hard_cap) {
    const asked = await askInsteadOfExhausting(ctx, cand, `implementation attempts hard cap reached (${att.used} of ${att.hard_cap})`);
    if (asked) return asked;
    return finishRun(ctx, 'EXHAUSTED', `implementation attempts hard cap reached (${att.used} of ${att.hard_cap}); the last failure was ${fingerprint}`, { outcome: { fingerprint } });
  }

  await restoreOutsideScope();

  // 2. Repeated equivalent failures go to the Inquisition before another repair (spec section 7 stop logic).
  const existing = readJsonIfExists<StoredBrief>(briefPath(ctx, next));
  if (!existing) {
    const trigger = await pendingTrigger(ctx, cand, ['repeated_failure']);
    if (trigger) return move(ctx, 'INQUISITION', trigger.summary, { data: { trigger } });
  }

  // 3. The brief.
  let stored: StoredBrief;
  let localized: string[] = [];
  let hypothesisIsNew = true;
  if (existing) stored = existing;
  else if (primary?.source === 'worker' && primary.sourceId?.startsWith('scope:')) {
    stored = { attempt: next, source: 'scope', fingerprint, brief: scopeBrief(ctx, fingerprint, primary.excerpt ?? 'scope inspection denied the candidate', outside) };
  } else if (ctx.deps.withoutDiagnosis) {
    stored = { attempt: next, source: 'failures', fingerprint, brief: failuresBrief(ctx, fingerprint, failures), refs: failures.map((f) => `failure:${f.id}`) };
  } else {
    const priors = listHypotheses(ctx.db, ctx.run.id).map(toPrior);
    const timeouts = timeoutContext(ctx, cand.id);
    const route = routeFor(ctx, `diagnose:${cand.id}`, failures.length > 0 && repeatedCount(ctx, fingerprint) >= config.scheduler.repeated_failure_threshold ? 'complex-diagnosis' : 'focused-tests', {
      difficulty: (ctx.run.difficulty ?? 'medium') as 'simple' | 'medium' | 'complex',
      attempt: 1,
      repeatedFingerprints: repeatedCount(ctx, fingerprint),
      ...(failures.length > 0 ? { evidence: failures.map((f) => `failure:${f.id}`) } : {}),
    });
    const got = await obtain<{ out: DiagnosisOutput; brief: RepairBrief }>(ctx, {
      base: `diagnose:${cand.id}`,
      maxAttempts: MAX_REGENERATIONS,
      what: 'the verifier (diagnosis)',
      beforeStart: () => ctx.ledger!.consume('diagnostic_experiments', 1),
      request: (purpose) => ({
        role: 'verifier',
        purpose,
        candidateId: cand.id,
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        cwd: ctx.run.worktreePath!,
        readOnly: true,
        // The Diagnose mode runs experiments (tests, repro scripts): Bash inside the sandbox, worktree read-only (NM2).
        experiments: true,
        prompt: (workerId) => diagnosisPrompt(ctx, fingerprint, failures, workerId, timeouts),
      }),
      accept: (r) => {
        const out = validateModelOutput('diagnosis', r.structured);
        const brief = briefFromDiagnosis(out);
        const v = validateRepairBrief(brief, { policyCheckIds: Object.keys(config.checks), expectedFingerprint: fingerprint, priorHypotheses: priors });
        if (!v.valid) throw new OrbitError('MALFORMED_OUTPUT', `the repair brief is not usable: ${v.problems.join('; ')}`);
        // A timeout is diagnosed, never fixed by waiting longer (spec section 14).
        if (timeouts && raisesTimeout(brief.scoped_fix)) throw new OrbitError('MALFORMED_OUTPUT', `the scoped fix raises a timeout ("${brief.scoped_fix.slice(0, 200)}"); a timed-out check needs its cause found, not more time`);
        return { out, brief: timeouts ? withTimeoutHypothesis(brief, timeouts) : brief };
      },
      exhausted: (failed) => finishRun(ctx, 'EXHAUSTED', `diagnosis produced no valid repair brief within ${MAX_REGENERATIONS} attempts for ${fingerprint}`, { cause: workerLimitCause(failed.status) ?? 'model' }),
    });
    if (!got.ok) return got.step;
    const { out, brief } = got.value;
    for (const [index, h] of out.competing_hypotheses.entries()) {
      if (h.status === 'ruled-out') decide(ctx, { id: `dec-${ctx.run.id}-ruled-out-${next}-${index}`, kind: 'repair.ruled-out', summary: h.statement.slice(0, 500), data: { statement: h.statement, evidence: h.refuting_evidence, fingerprint } });
    }
    // 4. Every competing cause ruled out and none left to test: nothing authorized remains to try.
    if (out.competing_hypotheses.length > 0 && out.competing_hypotheses.every((h) => h.status === 'ruled-out')) {
      return finishRun(ctx, 'IMPOSSIBLE', `every hypothesis for ${fingerprint} was ruled out by evidence and no authorized experiment remains`, { outcome: { hypotheses: out.competing_hypotheses.map((h) => h.statement) } });
    }
    const chosen = out.competing_hypotheses.find((h) => h.id === out.chosen_hypothesis_id) ?? null;
    const statement = chosen?.statement ?? brief.hypotheses[0]?.statement ?? '';
    localized = localizedPaths(out, brief, cand.diffStat?.paths ?? []);
    const location = localizedFault(out, brief, cand.diffStat?.paths ?? []);
    if (location) decide(ctx, { id: `dec-${ctx.run.id}-localized-${next - 1}`, kind: 'repair.localized', summary: `fault of attempt ${next - 1} localized at ${location}`, data: { attempt: next - 1, location, hypothesis: statement, fingerprint } });
    try {
      const proposed = proposeHypothesis(ctx.db, ctx.run.id, { statement, fingerprint, experiment: brief.experiment, expectedObservation: brief.expected_observation }, ctx.clock);
      hypothesisIsNew = proposed.novelty.isNew;
      decide(ctx, { kind: 'repair.hypothesis', summary: `${proposed.novelty.kind}: ${statement}`.slice(0, 500), data: { novelty: proposed.novelty, hypothesis_id: proposed.record?.id ?? null, fingerprint } });
    } catch (err) {
      if (!(err instanceof OrbitError) || err.code !== 'SCHEMA_INVALID') throw err;
      hypothesisIsNew = false;
    }
    stored = { attempt: next, source: 'diagnosis', fingerprint, brief, refs: failures.map((f) => `failure:${f.id}`) };
  }

  // 5. Allowance: an extension needs progress, a new hypothesis and the reserve intact; the hard cap never moves.
  if (att.used >= att.allowance) {
    // Read again: this diagnosis may have localized the fault of the attempt it examined.
    const now = attemptHistory(ctx);
    const prev = now.length >= 2 ? now[now.length - 2]! : null;
    const cur = now.at(-1) ?? null;
    const p = cur ? progressSince(prev, cur) : null;
    const decision = ctx.ledger.requestExtension({
      counter: 'implementation_attempts',
      progress: p ? { newly_supported_criteria: p.newly_supported_criteria, fixed_checks: p.fixed_checks, eliminated_hypotheses: p.eliminated_hypotheses, localized_fault: p.localized_fault, resolved_ambiguity: p.resolved_ambiguity } : {},
      hypothesisIsNew,
      withinScope: true,
      failureRemains: true,
      nextExperiment: (stored.brief as Partial<RepairBrief>).experiment ?? 'repair as briefed',
      reason: `failure ${fingerprint} remains after attempt ${next - 1}`,
      role: 'implementer',
    });
    const rec = extensionDecisionRecord(decision);
    decide(ctx, { id: `dec-${ctx.run.id}-extension-${next}`, kind: rec.kind, summary: rec.summary, data: rec.data });
    if (decision.decision === 'deny_extension') {
      const asked = await askInsteadOfExhausting(ctx, cand, `implementation attempt allowance spent (${att.used} of ${att.allowance}) and no extension`);
      if (asked) return asked;
      return finishRun(ctx, 'EXHAUSTED', `implementation attempt allowance spent (${att.used} of ${att.allowance}) and no extension: ${decision.denied_because.join('; ')}`, { outcome: { extension: decision } });
    }
  }

  if (!existsSync(briefPath(ctx, next))) {
    const report = currentEvidenceReport(ctx.db, ctx.run.id, cand.id)?.report;
    stored.brief = { ...stored.brief, ...repairJudgement(report, primary, fingerprint, localized, contract.allowed_paths) };
    atomicWriteJson(briefPath(ctx, next), stored);
  }
  decide(ctx, { id: `dec-${ctx.run.id}-brief-${next}`, kind: 'repair.brief', summary: `repair brief (${stored.source}) for attempt ${next}: ${fingerprint}`, data: { attempt: next, source: stored.source, fingerprint, path: `briefs/attempt-${next}.json` } });
  return move(ctx, 'REPAIRING', `repair brief for attempt ${next} (${stored.source})`, { data: { attempt: next, fingerprint } });
}

export function repairJudgement(
  report: Pick<EvidenceReport, 'checks' | 'acceptance_evidence' | 'verdict'> | undefined,
  primary: Pick<FailureRecord, 'sourceId' | 'excerpt'> | null,
  fingerprint: string, localized: string[], allowedPaths: string[],
) {
  const verdict: NonNullable<RepairBrief['verdict']> = [
    ...(report?.checks ?? []).filter((c) => c.status !== 'PASSED').map(({ id, status }) => ({ id, status })),
    ...(report?.acceptance_evidence ?? []).filter((c) => c.status === 'unsupported').map((c) => ({ id: c.criterion_id, status: c.status })),
  ];
  if (!verdict.length) verdict.push({ id: primary?.sourceId ?? fingerprint, status: report?.verdict ?? 'FAIL' });
  const reason = (primary?.excerpt?.trim() || verdict.map((v) => `${v.id} ${v.status}`).join(', ')).split(/\r?\n/)[0]!.slice(0, 500);
  return { verdict, reason, scope: localized.length ? localized : allowedPaths };
}

/** A repair attempt that reproduced a tree an earlier attempt produced, judged as it was then (stalledRepair). */
export interface StalledRepair {
  decision: NonProgressDecision;
  /** The attempt that reproduced the tree. */
  attempt: number;
  /** The earlier attempt that produced it. */
  sameTreeAs: number;
  verdict: EvidenceReport['verdict'];
  /** The checks that did not pass, as they did not before the attempt. */
  failingChecks: string[];
}

/** What a verdict rests on: the verdict, the checks that did not pass and each criterion's status, in a fixed order. */
function judgement(r: EvidenceReport): string {
  return JSON.stringify({
    verdict: r.verdict,
    checks: r.checks.filter((c) => c.status !== 'PASSED').map((c) => `${c.id}:${c.status}`).sort(),
    criteria: r.acceptance_evidence.map((a) => `${a.criterion_id}:${a.status}`).sort(),
    ui: r.ui.filter((u) => u.status !== 'PASSED').map((u) => `${u.journey}:${u.status}`).sort(),
  });
}

/**
 * The latest attempt ended on a tree an earlier attempt already produced, and verification judged it FAIL again exactly
 * as it judged it before that attempt started (issue #32). The same tree is the same candidate (evidence/candidate.ts),
 * whose recorded check results are reused, so this is what a repair that changed nothing, or that undid itself, comes
 * back with; the next diagnosis, repair brief and attempt would start from exactly what the latest one started from.
 * Null when the tree is new, when its judgement changed since (a contract amendment, a baseline exception), when a
 * person resumed the run or asked for a repair after the latest attempt started (an answer or an environment repair is
 * new information), or when the latest attempt's session stopped before it finished (max turns, a timeout, a failure,
 * malformed output): it never judged the tree it left, so its tree says nothing about what the brief can achieve, and the
 * existing rules (the non-progress threshold, the diagnosis's novelty, the allowance) decide whether another attempt runs.
 */
export function stalledRepair(ctx: RunContext, cand: CandidateRecord): StalledRepair | null {
  const latest = currentAttempt(ctx);
  if (latest < 2 || attemptCandidateId(ctx, latest) !== cand.id) return null;
  let sameTreeAs = 0;
  for (let k = latest - 1; k >= 1 && sameTreeAs === 0; k--) if (attemptCandidateId(ctx, k) === cand.id) sameTreeAs = k;
  if (sameTreeAs === 0) return null;
  const started = ctx.db.get<{ id: number }>("SELECT id FROM events WHERE run_id = ? AND type = ? AND json_extract(data_json, '$.attempt') = ? ORDER BY id DESC LIMIT 1", ctx.run.id, ATTEMPT_EVENT, latest);
  if (!started) return null;
  // A person who resumed the run or asked for this repair (orbit repair) since then decides that another attempt is worth it.
  if (ctx.db.get("SELECT 1 AS x FROM events WHERE run_id = ? AND type IN ('run.resumed', 'run.repair-requested') AND id > ?", ctx.run.id, started.id)) return null;
  if (ctx.db.get("SELECT 1 AS x FROM events WHERE run_id = ? AND type = ? AND json_extract(data_json, '$.attempt') = ? AND id > ?", ctx.run.id, WORKER_ENDED_EVENT, latest, started.id)) return null;
  const before = ctx.db.get<{ report_id: string | null }>("SELECT json_extract(data_json, '$.report_id') AS report_id FROM events WHERE run_id = ? AND type = 'evidence.report' AND json_extract(data_json, '$.candidate_id') = ? AND id < ? ORDER BY id DESC LIMIT 1", ctx.run.id, cand.id, started.id);
  const now = currentEvidenceReport(ctx.db, ctx.run.id, cand.id);
  if (!before?.report_id || !now || now.verdict !== 'FAIL') return null;
  const then = getEvidenceReport(ctx.db, before.report_id);
  if (judgement(then.report) !== judgement(now.report)) return null;
  const failingChecks = now.report.checks.filter((c) => c.status !== 'PASSED').map((c) => c.id).sort();
  const unsupported = now.report.acceptance_evidence.filter((a) => a.status === 'unsupported').map((a) => a.criterion_id);
  const what = failingChecks.length > 0 ? `failing: ${failingChecks.join(', ')}` : unsupported.length > 0 ? `unsupported: ${unsupported.join(', ')}` : now.report.unverified[0] ?? 'the same failures';
  const recheck = getDecision(ctx.db, `dec-${ctx.run.id}-recheck-${cand.id}`)?.data as { report_id: string; failed_rows: string[] } | undefined;
  if (recheck && recheck.report_id !== now.id) {
    const rows = listCheckRuns(ctx.db, { runId: ctx.run.id, candidateId: cand.id });
    for (const id of recheck.failed_rows) {
      const first = rows.find((r) => r.id === id);
      const last = first && rows.filter((r) => !r.voided && r.rerunOf === (first.rerunOf ?? id)).at(-1);
      if (!last || last.status !== 'FAILED' || last.fingerprint !== first?.fingerprint) return null;
    }
  }
  const confirmed = recheck && recheck.report_id !== now.id ? '; the failing checks were run twice on this tree' : '';
  const reason = `attempt ${latest} ended on tree ${cand.treeHash.slice(0, 12)}, the tree attempt ${sameTreeAs} produced, and verification judged it FAIL again as it did then (${what}${confirmed}): the same evidence, diagnosis and repair brief would follow, so no further attempt is dispatched on it`;
  return {
    decision: { terminate: true, reason, consecutiveNoProgress: 1, threshold: 1, fingerprint: null, suggestedState: 'EXHAUSTED' },
    attempt: latest,
    sameTreeAs,
    verdict: now.verdict,
    failingChecks,
  };
}

/**
 * The same tree denied for size twice (issue #157): its weight is usually a file the task needs, such as a committed
 * generated bundle, which another repair cannot shrink. The limit is the run's frozen policy, so a new run is how it changes.
 */
/**
 * Whether a resume after a block could start another implementation attempt. Within the allowance only: past it, the
 * resumed diagnosis asks for an extension, which a run that made no progress is denied, so it would end EXHAUSTED.
 */
function attemptsLeft(ctx: RunContext): boolean {
  const c = ctx.ledger?.state('implementation_attempts');
  return c !== undefined && c.used < Math.min(c.allowance, c.hard_cap);
}

function blockOnSize(ctx: RunContext, cand: CandidateRecord, scope: ScopeReport, stalled: StalledRepair): Promise<StepResult> {
  const limits = ctx.snapshot.config.scheduler.hard_limits;
  const over = [
    ...(scope.changed_lines > limits.changed_lines ? [{ setting: 'scheduler.hard_limits.changed_lines', text: `${scope.changed_lines} lines against a limit of ${limits.changed_lines}` }] : []),
    ...(scope.changed_files > limits.changed_files ? [{ setting: 'scheduler.hard_limits.changed_files', text: `${scope.changed_files} files against a limit of ${limits.changed_files}` }] : []),
  ];
  const setting = over.map((o) => o.setting).join(', ') || 'scheduler.hard_limits.changed_lines';
  const heavy = describeLargestChanges(scope);
  const reason = `candidate ${cand.seq} is over ${setting} again (${over.map((o) => o.text).join('; ')}): attempt ${stalled.attempt} ended on tree ${cand.treeHash.slice(0, 12)}, the tree attempt ${stalled.sameTreeAs} produced, which scope inspection denied for size${heavy ? `. The largest changes: ${heavy}` : ''}. The limit may be too small for a generated file the task requires, so a person decides instead of another repair. ${setting} is in the run's frozen policy: to allow the change, raise it (or name a committed generated file in scope.generated_paths) in .orbit/config.yaml, cancel this run (orbit cancel ${ctx.run.id}) and start a new run with orbit run; ${attemptsLeft(ctx) ? `to have the implementer try a smaller change, resume with orbit resume ${ctx.run.id} --force.` : 'no implementation attempt is left for a smaller change in this run.'}`;
  decide(ctx, { id: `dec-${ctx.run.id}-size-block-${stalled.attempt}`, kind: 'repair.non-progress', summary: reason, data: { ...stalled.decision, attempt: stalled.attempt, same_tree_as: stalled.sameTreeAs, tree_hash: cand.treeHash, settings: over.map((o) => o.setting), largest_changes: scope.largest_changes ?? [] } });
  return finishRun(ctx, 'BLOCKED', reason, { outcome: { non_progress: stalled.decision, frozen_policy: { setting }, largest_changes: scope.largest_changes ?? [] } });
}

/**
 * The paths the candidate changed outside the authorized scope, when that denial is a repairable one. A policy violation
 * names none: it blocks, and only a person's resume restores that worktree (steps/verifying.ts). The candidate's scope
 * report is from its verification; a path an approved amendment has since allowed is in scope now, and stays.
 */
function outOfScopePaths(ctx: RunContext, cand: CandidateRecord, contract: GoalContract): string[] {
  if (!cand.scope || cand.status === 'INVALIDATED') return [];
  if (implementationScopeGate(cand.scope, ctx.snapshot, { partner: partnerImplemented(ctx) }).details.policyViolation) return [];
  const policyAllowed = compileGlobs(ctx.snapshot.config.scope.allowed_paths, { nocase: false });
  const contractAllowed = compileGlobs(contract.allowed_paths, { nocase: false });
  return cand.scope.out_of_scope_paths_changed.filter((p) => !(policyAllowed(p) && contractAllowed(p)));
}

function blockOnNeededPaths(ctx: RunContext, cand: CandidateRecord, outside: string[], needed: NeededPath[], next: number): Promise<StepResult> {
  const what = needed.slice(0, 10).map((n) => `${safePath(n.path)} (needed by ${n.criteria.join(', ')})`).join(', ');
  const reason = `candidate ${cand.seq} was denied for paths outside the authorized scope that the contract's criteria need: ${what}${needed.length > 10 ? ` and ${needed.length - 10} more` : ''}. No repair inside the scope can meet them, so nothing is restored and no further attempt is dispatched. The run's scope does not change: cancel this run (orbit cancel ${ctx.run.id}) and start a new run whose goal and scope cover these paths.`;
  const data = { out_of_scope_paths: outside, needed };
  decide(ctx, { id: `dec-${ctx.run.id}-scope-needed-${next}`, kind: 'repair.scope-needed', summary: reason, data: { candidate_id: cand.id, ...data } });
  return finishRun(ctx, 'BLOCKED', reason, { outcome: { scope: data } });
}

/**
 * The attempt whose candidate is denied again for out-of-scope paths Orbit restored before it (issue #300): a repair that
 * rebuilds a bundle after changing sources makes a new tree each time, so the same-tree rule never fires. Any restored
 * path written again counts, since a content-hashed bundle names its other files differently on each build. A session
 * that stopped early still counts: it wrote the path again. A person who resumed the run or asked for this repair since
 * the attempt started decides another one is worth it.
 */
function rewroteRestoredPaths(ctx: RunContext, cand: CandidateRecord, outside: string[]): number | null {
  const latest = currentAttempt(ctx);
  if (outside.length === 0 || attemptCandidateId(ctx, latest) !== cand.id) return null;
  const restore = listDecisions(ctx.db, ctx.run.id, { kind: 'repair.scope-restore' }).find((d) => (d.data as { attempt?: number }).attempt === latest);
  const restored = (restore?.data as { paths?: unknown } | undefined)?.paths;
  if (!Array.isArray(restored) || !outside.some((p) => restored.includes(p))) return null;
  const started = ctx.db.get<{ id: number }>("SELECT id FROM events WHERE run_id = ? AND type = ? AND json_extract(data_json, '$.attempt') = ? ORDER BY id DESC LIMIT 1", ctx.run.id, ATTEMPT_EVENT, latest);
  if (!started || ctx.db.get("SELECT 1 AS x FROM events WHERE run_id = ? AND type IN ('run.resumed', 'run.repair-requested') AND id > ?", ctx.run.id, started.id)) return null;
  return latest;
}

/** A repair that came back denied for paths outside the scope (issues #280, #300): another one would start where it did. */
function blockOnScope(ctx: RunContext, cand: CandidateRecord, outside: string[], attempt: number, why: string, data: Record<string, unknown>): Promise<StepResult> {
  const size = cand.scope && !cand.scope.within_size_limits ? ` It is also over the size limits (${cand.scope.changed_files} files, ${cand.scope.changed_lines} lines).` : '';
  const reason = `candidate ${cand.seq} changes paths outside the authorized scope again: ${listPaths(outside, 10)}. ${why}, so no further attempt is dispatched on it.${size} If the task needs these paths, cancel this run (orbit cancel ${ctx.run.id}) and start a new run whose goal and scope cover them; ${attemptsLeft(ctx) ? `to try one more repair without them, resume with orbit resume ${ctx.run.id}.` : 'no implementation attempt is left for another repair in this run.'}`;
  decide(ctx, { id: `dec-${ctx.run.id}-scope-block-${attempt}`, kind: 'repair.non-progress', summary: reason, data: { ...data, attempt, tree_hash: cand.treeHash, out_of_scope_paths: outside } });
  return finishRun(ctx, 'BLOCKED', reason, { outcome: { non_progress: data, scope: { out_of_scope_paths: outside } } });
}

/** Distinct candidates that failed with this fingerprint. */
function repeatedCount(ctx: RunContext, fingerprint: string): number {
  return new Set(listFailures(ctx.db, ctx.run.id, fingerprint).map((f) => f.candidateId ?? `row-${f.id}`)).size;
}

/** What each attempt established, oldest first, from its candidate's newest evidence report. */
export function attemptHistory(ctx: RunContext): AttemptSnapshot[] {
  const out: AttemptSnapshot[] = [];
  const mandatory = new Set(Object.values(ctx.snapshot.config.checks).filter((c) => c.mandatory).map((c) => c.id));
  const reports = listEvidenceReports(ctx.db, ctx.run.id);
  const failures = listFailures(ctx.db, ctx.run.id);
  const eliminated = eliminatedHypothesisIds(ctx.db, ctx.run.id);
  const resolved = listQuestions(ctx.db, ctx.run.id, { status: 'answered' }).map((q) => q.id);
  const last = currentAttempt(ctx);
  const localized = new Map<number, string>();
  for (const d of listDecisions(ctx.db, ctx.run.id, { kind: 'repair.localized' })) {
    const data = d.data as { attempt?: number; location?: string } | null;
    if (typeof data?.attempt === 'number' && typeof data.location === 'string') localized.set(data.attempt, data.location);
  }
  for (let k = 1; k <= last; k++) {
    const candId = attemptCandidateId(ctx, k);
    if (!candId) continue;
    const r = reports.filter((x) => x.candidateId === candId).at(-1);
    if (!r) continue;
    const checks = r.report.checks;
    out.push({
      attempt: k,
      supportedCriteria: r.report.acceptance_evidence.filter((a) => a.status === 'supported').map((a) => a.criterion_id),
      passingMandatoryChecks: checks.filter((c) => mandatory.has(c.id) && c.status === 'PASSED').map((c) => c.id),
      failingMandatoryChecks: checks.filter((c) => mandatory.has(c.id) && c.status !== 'PASSED').map((c) => c.id),
      failureFingerprints: [...new Set(failures.filter((f) => f.candidateId === candId).map((f) => f.fingerprint))],
      eliminatedHypotheses: eliminated,
      localizedFault: localized.get(k) ?? null,
      resolvedAmbiguities: resolved,
      treeHash: r.report.tree_hash,
    });
  }
  return out;
}

function scopeBrief(ctx: RunContext, fingerprint: string, why: string, restored: readonly string[]): RepairBrief {
  const contract = assertContract(ctx);
  const scope = ctx.candidate?.scope ?? null;
  const overSize = scope !== null && !scope.within_size_limits;
  const sizeOnly = overSize && implementationScopeGate(scope, ctx.snapshot).reasons.length === 1;
  const limits = ctx.snapshot.config.scheduler.hard_limits;
  const heavy = scope ? describeLargestChanges(scope) || 'the changed files' : '';
  const sizeHypothesis = { statement: `The change is over the size limits (${limits.changed_files} files, ${limits.changed_lines} lines); its largest changes are ${heavy}`, supporting: why };
  const sizeFix = `Bring the change within ${limits.changed_files} files and ${limits.changed_lines} changed lines by shrinking the changes to ${heavy}; a generated file the task requires cannot be shrunk this way, so say so in your summary instead of rewriting it`;
  const outOfScope = { statement: 'The change edits files outside the authorized scope or beyond the size limits', supporting: why };
  const named = listPaths(restored, 50);
  const done = restored.length > 0 ? ` (Orbit has already restored ${named} to the base revision in this worktree: do not change them again)` : '';
  const revert = `Revert the out-of-scope changes${done} and keep the change inside ${contract.allowed_paths.join(', ')}`;
  return {
    fingerprint,
    evidence: [`scope inspection of the candidate: ${why}`, ...(restored.length > 0 ? [`restored to the base revision by Orbit (a file the base does not have is removed): ${named}`] : [])],
    hypotheses: sizeOnly ? [sizeHypothesis] : overSize ? [outOfScope, sizeHypothesis] : [outOfScope],
    experiment: sizeOnly ? 'Count the added and deleted lines of each changed file against the base revision and confirm which files carry the excess' : 'Compare the candidate diff with the contract allowed paths and list each path outside them',
    expected_observation: sizeOnly ? `The listed files carry most of the changed lines, and after the repair the change is within ${limits.changed_files} files and ${limits.changed_lines} lines` : 'Every changed path outside the allowed paths is identified and none remain after the repair',
    scoped_fix: sizeOnly ? sizeFix : overSize ? `${revert}. ${sizeFix}` : revert,
    post_fix_checks: contract.required_check_ids,
    preserved_constraints: ['Do not edit protected paths, policy, CI configuration or check definitions', 'Keep the behaviour tests that prove the acceptance criteria'],
  };
}

/** The brief with the diagnosis stage off (orbit bench --without diagnosis): the failure records as they are, no hypothesis tested. */
function failuresBrief(ctx: RunContext, fingerprint: string, failures: FailureRecord[]): RepairBrief {
  const evidence = failures.map((f) => `${f.sourceId ?? f.source}: ${(f.excerpt ?? 'no excerpt').slice(0, 500)}`);
  const why = evidence[0] ?? `candidate ${ctx.candidate?.seq ?? '?'} failed verification`;
  return {
    fingerprint,
    evidence: evidence.length > 0 ? evidence : [why],
    hypotheses: [{ statement: 'The candidate change causes the recorded failures', supporting: why }],
    experiment: 'Run the failing checks on the candidate',
    expected_observation: 'The recorded failures reproduce',
    scoped_fix: 'Change the candidate so that the failing checks pass and every criterion keeps its behaviour test, without weakening a test',
    post_fix_checks: assertContract(ctx).required_check_ids,
    preserved_constraints: ['Do not edit protected paths, policy, CI configuration or check definitions', 'Keep the behaviour tests that prove the acceptance criteria'],
  };
}

function diagnosisPrompt(ctx: RunContext, fingerprint: string, failures: FailureRecord[], workerId: string, timeouts: TimeoutContext | null): string {
  const contract = assertContract(ctx);
  const cand = ctx.candidate!;
  const refs: EvidenceRef[] = [];
  for (const row of listCheckRuns(ctx.db, { runId: ctx.run.id, candidateId: cand.id })) {
    if (row.status === 'PASSED' || !row.logPath || !row.logSha256) continue;
    refs.push({ id: row.checkId, path: row.logPath.startsWith(`${ctx.runDir}/`) ? row.logPath.slice(ctx.runDir.length + 1) : row.logPath, sha256: row.logSha256, summary: `${row.checkId} ${row.status}`, ...(row.excerpt ? { excerpt: row.excerpt } : {}) });
  }
  const priors = listHypotheses(ctx.db, ctx.run.id);
  const task = [
    'Diagnose the failure of the candidate in this checkout. Do not edit anything.',
    'You may run commands (tests, repro scripts) to test a hypothesis. The checkout is read-only; scratch files go in $TMPDIR only.',
    `Failure fingerprint: ${fingerprint}`,
    'Return a repair brief for exactly this fingerprint: evidence, competing causal hypotheses, one discriminating experiment and what it will show,',
    'a scoped fix, post-fix checks (trusted check ids only) and the constraints the repair must preserve.',
    `Trusted check ids: ${Object.keys(ctx.snapshot.config.checks).join(', ') || 'none'}.`,
    priors.length > 0 ? `Hypotheses already recorded (a reworded one is not new): ${priors.map((h) => `[${h.status}] ${h.statement}`).join(' | ')}` : 'No earlier hypotheses.',
    ...(timeouts ? timeoutPromptLines(timeouts) : []),
    ...sessionEndPromptLines(ctx),
  ].join('\n');
  return renderWorkerPrompt({
    role: 'verifier',
    task,
    contract,
    policySummary: policySummary(ctx, { readOnly: true }),
    repoInstructions: repoInstructions(ctx),
    candidate: { revision: cand.commitSha, treeHash: cand.treeHash, base: ctx.run.baseRevision },
    evidenceRefs: refs,
    untrusted: failures.filter((f) => f.excerpt && !refs.length).slice(0, 3).map((f) => ({ label: `failure ${f.id} (${f.source})`, content: f.excerpt! })),
    advisoryBlock: advisoryBlockFor(ctx, { role: 'verifier', workerId, paths: contract.allowed_paths, checkIds: contract.required_check_ids, fingerprints: [fingerprint] }),
  });
}

/** The latest attempt's session stopped at its turn cap or timeout (IMPLEMENTING's worker-ended event), so its candidate may be unfinished work. */
export function sessionEndPromptLines(ctx: RunContext): string[] {
  const attempt = currentAttempt(ctx);
  const row = ctx.db.get<{ status: string | null }>("SELECT json_extract(data_json, '$.status') AS status FROM events WHERE run_id = ? AND type = ? AND json_extract(data_json, '$.attempt') = ? ORDER BY id DESC LIMIT 1", ctx.run.id, WORKER_ENDED_EVENT, attempt);
  if (row?.status !== 'max_turns' && row?.status !== 'timeout') return [];
  // The cap the session ran under (issue #177: derived per role and task class), else the hard cap.
  const last = ctx.db.get<{ id: string }>("SELECT id FROM workers WHERE run_id = ? AND role = 'implementer' AND attempt = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", ctx.run.id, attempt);
  const cap = (last && recordedTurnCap(ctx.db, ctx.run.id, last.id)?.cap) ?? ctx.ledger?.maxTurnsPerSession() ?? ctx.snapshot.config.scheduler.hard_limits.worker_turns_per_session;
  return [
    `Session end: the implementer session of attempt ${attempt} ended at ${row.status === 'max_turns' ? `its turn cap (${cap} model requests)` : 'its timeout'} before it finished, so the candidate may be unfinished.`,
    'One competing hypothesis must be that the task did not fit one session, with the observation that would tell it apart from a defect in the work that was done.',
  ];
}

// ---------------------------------------------------------------------------
// Timeouts (spec section 14: diagnose performance or environment, do not blindly rerun)

export interface TimedOutCheck {
  checkId: string;
  durationMs: number | null;
  timeoutSeconds: number | null;
  /** The same check's duration on the base revision, when the baseline ran it to a final status. */
  baselineMs: number | null;
}

export interface TimeoutContext {
  checks: TimedOutCheck[];
  /** Machine load when the diagnosis was asked for: what the scheduler's capacity probe reads. */
  machine: { cores: number; loadAvg1m: number | null; freeMemMb: number };
}

/** The candidate's timed-out checks with their baselines and the machine's load; null when nothing timed out. */
export function timeoutContext(ctx: RunContext, candidateId: string, probe: { cores: number; loadAvg1m: number | null; freeMemMb: number } = machineProbe(ctx)): TimeoutContext | null {
  const rows = listCheckRuns(ctx.db, { runId: ctx.run.id, candidateId }).filter((r) => r.status === 'TIMEOUT' || r.timedOut);
  if (rows.length === 0) return null;
  const base = listCheckRuns(ctx.db, { runId: ctx.run.id, candidateId: null });
  const checks = rows.map((r) => {
    const b = base.filter((x) => x.checkId === r.checkId && x.endedAt !== null && x.status !== 'TIMEOUT').at(-1);
    return {
      checkId: r.checkId,
      durationMs: r.endedAt === null ? null : r.endedAt - r.startedAt,
      timeoutSeconds: ctx.snapshot.config.checks[r.checkId]?.timeout_seconds ?? null,
      baselineMs: b && b.endedAt !== null ? b.endedAt - b.startedAt : null,
    };
  });
  return { checks, machine: probe };
}

/** What the scheduler reads: the controller's injected probe (ControllerDeps.schedulerProbe) when given, else the host. */
function machineProbe(ctx: RunContext): { cores: number; loadAvg1m: number | null; freeMemMb: number } {
  const probe = ctx.deps.schedulerProbe;
  // An injected probe stands for a machine whose load the host cannot report.
  const load = probe ? undefined : loadavg()[0];
  return { cores: probe ? probe.availableParallelism() : availableParallelism(), loadAvg1m: typeof load === 'number' && Number.isFinite(load) && load > 0 ? Math.round(load * 100) / 100 : null, freeMemMb: Math.floor((probe ? probe.freemem() : freemem()) / (1024 * 1024)) };
}

function describeTimeouts(t: TimeoutContext): string {
  const parts = t.checks.map((c) => {
    const ran = c.durationMs === null ? 'an unknown time' : `${Math.round(c.durationMs / 1000)} s`;
    const base = c.baselineMs === null ? 'no baseline duration' : `${Math.round(c.baselineMs / 1000)} s on the base revision`;
    return `${c.checkId} timed out after ${ran} (limit ${c.timeoutSeconds ?? '?'} s; ${base})`;
  });
  const m = t.machine;
  return `${parts.join('; ')}; machine: ${m.cores} core(s), load average ${m.loadAvg1m ?? 'unknown'}, ${m.freeMemMb} MB free`;
}

/** The prompt lines that make an environment or performance cause a mandatory hypothesis. */
export function timeoutPromptLines(t: TimeoutContext): string[] {
  return [
    `Timeouts: ${describeTimeouts(t)}.`,
    'One competing hypothesis must be an environment or performance cause (machine load, a slow dependency, resource limits, a performance regression in the change) rather than a logic defect, with the observation that would tell them apart (compare with the baseline duration).',
    'Raising, extending or removing a timeout is never the scoped fix.',
  ];
}

const ENV_HYPOTHESIS = /\b(environment|performance|load|slow|latency|resource|memory|cpu|machine|contention|regression in speed|hang|deadlock)\b/i;

/** The brief carries the environment or performance hypothesis even when the diagnosis left it out. */
export function withTimeoutHypothesis(brief: RepairBrief, t: TimeoutContext): RepairBrief {
  const hypotheses = brief.hypotheses.some((h) => ENV_HYPOTHESIS.test(h.statement))
    ? brief.hypotheses
    : [...brief.hypotheses, { statement: 'The timeout comes from the environment or a performance regression (machine load, resource limits, a slower code path) rather than a logic defect', supporting: describeTimeouts(t) }];
  const constraint = 'Do not raise, extend or remove any check or test timeout';
  return { ...brief, hypotheses, preserved_constraints: brief.preserved_constraints.includes(constraint) ? brief.preserved_constraints : [...brief.preserved_constraints, constraint] };
}

/** A fix that buys time instead of finding the cause. */
export function raisesTimeout(text: string): boolean {
  return /\b(raise|raising|increase|increasing|extend|extending|bump|bumping|lengthen|double|doubling|remove|removing|disable|disabling|relax|relaxing)\b[^.]{0,40}\btime-?outs?\b/i.test(text) || /\btime-?outs?\b[^.]{0,40}\b(longer|higher|larger|raised|increased|extended|removed|disabled)\b/i.test(text);
}

// ---------------------------------------------------------------------------
// Fault localization

/**
 * Where the fault is, when the diagnosis pins it down: a chosen hypothesis the diagnosis holds with high or
 * medium confidence and supports with evidence, and a scoped fix that names a file the candidate changed. Null
 * otherwise; a location is progress only the first time it is found (inquisition/repair.progressSince).
 */
export function localizedFault(out: DiagnosisOutput, brief: RepairBrief, changedPaths: readonly string[]): string | null {
  const path = localizedPaths(out, brief, changedPaths)[0];
  const chosen = out.competing_hypotheses.find((h) => h.id === out.chosen_hypothesis_id);
  return path && chosen ? `${path}: ${chosen.statement}`.slice(0, 300) : null;
}

function localizedPaths(out: DiagnosisOutput, brief: RepairBrief, changedPaths: readonly string[]): string[] {
  const chosen = out.competing_hypotheses.find((h) => h.id === out.chosen_hypothesis_id);
  if (!chosen || chosen.status === 'ruled-out' || chosen.supporting_evidence.length === 0) return [];
  if (out.confidence === 'low') return [];
  const changed = new Set(changedPaths);
  const named = brief.scoped_fix.match(/[A-Za-z0-9_@][A-Za-z0-9_@./-]*\.[A-Za-z0-9]+/g) ?? [];
  return [...new Set(named.map((p) => p.replace(/^\.\//, '').replace(/[.,;:]+$/, '')).filter((p) => changed.has(p)))];
}
