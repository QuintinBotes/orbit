import { renderWorkerPrompt } from '../../adapters/prompt.ts';
import { validateModelOutput } from '../../contract/model-outputs.ts';
import { OrbitError } from '../../core/errors.ts';
import { atomicWriteJson } from '../../core/fsx.ts';
import { listEvidenceReports, listFailures } from '../../evidence/store.ts';
import { listHypotheses } from '../../inquisition/store.ts';
import { authorize } from '../../policy/authorize.ts';
import { compileGlobs, globProblem, hasGlobChars } from '../../policy/globs.ts';
import type { DifficultyClass } from '../../scheduling/types.ts';
import { listDecisions } from '../../storage/decisions.ts';
import type { RunContext } from '../context.ts';
import { findVerifiedCandidate } from '../verified-candidate.ts';
import { recordedSpendCap, recordSpendCap, routeFor, sessionSpendCap, unfundedSessionReason } from '../workers.ts';
import { assertContract, blockOnOpenQuestions, decide, finishRun, move, policySummary, repoInstructions, type StepResult } from './common.ts';
import { attemptCandidateId, briefPath, currentAttempt, type StoredBrief } from './implementing.ts';
import { obtain } from './obtain.ts';

interface ReplanRequest {
  next: number;
  constraints: ReturnType<typeof failedAttemptConstraints>;
}

function failedAttemptConstraints(ctx: RunContext, next: number, reason: string, outcome: Record<string, unknown>) {
  const contract = assertContract(ctx);
  const reports = listEvidenceReports(ctx.db, ctx.run.id);
  const failures = listFailures(ctx.db, ctx.run.id);
  const attempts = [];
  for (let attempt = 1; attempt < next; attempt++) {
    const candidate = attemptCandidateId(ctx, attempt);
    const evidence = reports.findLast(r => r.candidateId === candidate)?.report;
    if (!evidence) continue;
    const failed = evidence.checks.filter(c => c.status !== 'PASSED').map(c => c.id);
    const supported = new Set(evidence.acceptance_evidence.filter(c => c.status === 'supported').map(c => c.criterion_id));
    attempts.push({
      attempt, tree: evidence.tree_hash, failing_checks: failed,
      failing_criteria: contract.acceptance_criteria.filter(c => !supported.has(c.id) || c.check_ids?.some(id => failed.includes(id))).map(c => c.id),
      fingerprints: [...new Set(failures.filter(f => f.candidateId === candidate).map(f => f.fingerprint))],
    });
  }
  return {
    reason, outcome, attempts,
    ruled_out: [
      ...listHypotheses(ctx.db, ctx.run.id).filter(h => h.status === 'eliminated').map(h => ({ statement: h.statement, evidence: h.outcome?.evidence ?? [] })),
      ...listDecisions(ctx.db, ctx.run.id, { kind: 'repair.ruled-out' }).map(d => d.data),
    ],
  };
}

/** The transition both spends the single replan and records which repair it belongs to, including across recovery. */
export function replanRequest(ctx: RunContext): ReplanRequest | null {
  const row = ctx.db.get<{ request: string }>(
    "SELECT json_extract(data_json, '$.data.replan') AS request FROM events WHERE run_id = ? AND type = 'state.transition' AND to_state = 'PLANNING' AND json_type(data_json, '$.data.replan') = 'object' LIMIT 1",
    ctx.run.id,
  );
  return row ? JSON.parse(row.request) as ReplanRequest : null;
}

export async function replanOrExhaust(ctx: RunContext, reason: string, outcome: Record<string, unknown>, prepare?: () => Promise<void>): Promise<StepResult> {
  const attempts = ctx.ledger?.state('implementation_attempts');
  if (!ctx.snapshot.config.scheduler.replan_on_stall || !attempts || attempts.used >= attempts.allowance || replanRequest(ctx)
    || (ctx.policyVerified && findVerifiedCandidate(ctx.db, ctx.run, ctx.snapshot))) {
    return finishRun(ctx, 'EXHAUSTED', reason, { outcome });
  }
  const blocked = await blockOnOpenQuestions(ctx, 'replanning a repair', { detail: reason, outcome });
  if (blocked) return blocked;
  await prepare?.();
  const next = currentAttempt(ctx) + 1;
  return move(ctx, 'PLANNING', 'Repair stalled. Replan the remaining work within the existing contract.', {
    data: { replan: { next, constraints: failedAttemptConstraints(ctx, next, reason, outcome) } satisfies ReplanRequest },
  });
}

export async function replanStep(ctx: RunContext, request: ReplanRequest): Promise<StepResult> {
  const contract = assertContract(ctx);
  const { constraints } = request;
  const cwd = ctx.run.worktreePath!;
  const allowed = compileGlobs(contract.allowed_paths, { nocase: false });
  const route = routeFor(ctx, 'replan', 'routine-code', { difficulty: (ctx.run.difficulty ?? 'medium') as DifficultyClass, attempt: request.next, repeatedFingerprints: 0 });
  const got = await obtain(ctx, {
    base: 'replan', what: 'the repair planner', maxAttempts: 1,
    beforeStart: (n) => {
      const cap = sessionSpendCap(ctx, route.model, 'planner');
      if (cap.capUsd === 0) throw new OrbitError('BUDGET_EXHAUSTED', `Repair planner cannot start: ${unfundedSessionReason(ctx, route.model, 'planner')}`);
      const admission = ctx.ledger!.admit({ role: 'planner', phase: 'work', estimatedCostUsd: cap.capUsd });
      if (!admission.admitted) throw new OrbitError('BUDGET_EXHAUSTED', `Repair planner exceeds the remaining work budget: ${admission.reasons.join('; ')}`);
      if (cap.capUsd !== null) recordSpendCap(ctx, `replan#${n}`, cap.capUsd, cap.worstCaseUsd);
    },
    request: purpose => ({
      role: 'planner', purpose, candidateId: ctx.candidate!.id, cwd, readOnly: true,
      provider: route.provider, model: route.model, effort: route.effort,
      maxBudgetUsd: recordedSpendCap(ctx, purpose),
      prompt: () => renderWorkerPrompt({
        role: 'planner', contract, policySummary: policySummary(ctx, { readOnly: true }), repoInstructions: repoInstructions(ctx),
        candidate: { revision: ctx.candidate!.commitSha, treeHash: ctx.candidate!.treeHash, base: ctx.run.baseRevision },
        task: 'The repair attempts stalled. Use the failed checks, fingerprints and ruled-out hypotheses to devise a different approach. In the planner output, key each remaining criterion by its existing contract ID and list concrete files and changes in execution order. You may split a repair into smaller steps. The approved contract and its proof requirements remain binding.',
        untrusted: [{ label: 'failed attempt findings', content: JSON.stringify(constraints) }],
      }),
    }),
    accept: r => {
      const plan = validateModelOutput('planner', r.structured);
      const steps = plan.criteria.flatMap(c => c.changes.map(change => ({ criterion: c.key, ...change })));
      if (!steps.length) throw new OrbitError('MALFORMED_OUTPUT', 'Replan supplied no repair steps');
      for (const step of steps) {
        if (!contract.acceptance_criteria.some(c => c.id === step.criterion)) throw new OrbitError('MALFORMED_OUTPUT', `Unknown criterion in replan: ${step.criterion}`);
        if (globProblem(step.path) || hasGlobChars(step.path) || !allowed(step.path) || !authorize(ctx.snapshot, { kind: 'edit', path: step.path }, { worktreeRoot: cwd }).allowed) {
          throw new OrbitError('MALFORMED_OUTPUT', `Replan path is outside the approved scope: ${step.path}`);
        }
      }
      return steps;
    },
    exhausted: failed => finishRun(ctx, 'EXHAUSTED', `Repair planner produced no usable plan: ${failed.error ?? failed.status}`, { outcome: constraints.outcome }),
  });
  if (!got.ok) return got.step;
  // Only the ordered approach is taken from the planner. Its proposed contract fields cannot change any gate.
  const brief = { steps: got.value, constraints, scope: [...new Set(got.value.map(s => s.path))] };
  atomicWriteJson(briefPath(ctx, request.next), { attempt: request.next, source: 'replan', fingerprint: constraints.attempts.at(-1)?.fingerprints[0] ?? null, brief } satisfies StoredBrief);
  decide(ctx, { id: `dec-${ctx.run.id}-replan`, kind: 'repair.replanned', summary: `Replanned repair attempt ${request.next} in ${got.value.length} steps`, data: { attempt: request.next, worker_id: got.worker.id, ...brief } });
  return move(ctx, 'REPAIRING', `Replanned repair for attempt ${request.next}`);
}
