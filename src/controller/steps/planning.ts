/**
 * PLANNING (spec sections 7 and 8): the planner's criterion-to-proof mapping
 * is recorded, difficulty is classified with every factor written down, the
 * budget counters are created from the frozen caps and the difficulty class,
 * spend from before the ledger existed is charged, and the first
 * implementation route is decided and recorded. First, a check the contract
 * requires that PREFLIGHT did not run is run on the base revision (a baseline
 * amendment, steps/baseline-amendment.ts).
 */
import { join } from 'node:path';
import { isOrbitError, type OrbitError } from '../../core/errors.ts';
import { readJsonIfExists } from '../../core/fsx.ts';
import { BASELINE_FILE, type BaselineReport } from '../../evidence/baseline.ts';
import { applyBaselineExceptionAnswers } from '../../inquisition/baseline-exception.ts';
import { isPlanQuestion, planQuestions } from '../../inquisition/plan-approval.ts';
import { listQuestions } from '../../inquisition/store.ts';
import { classifyDifficulty } from '../../scheduling/difficulty.ts';
import { BudgetLedger } from '../../scheduling/budget.ts';
import { marksCharges } from '../../scheduling/accounting.ts';
import { RECOVERY_ATTEMPT_EVENT } from '../../recovery/budget.ts';
import type { Coupling } from '../../scheduling/types.ts';
import type { RunContext } from '../context.ts';
import { accountWorkerTurns, chargeUsageRows, recordStoredUsage, routeFor, storedResult, tokenEstimateFor, unchargedUsageRows } from '../workers.ts';
import { listWorkers } from '../../storage/workers.ts';
import { assertContract, decide, move, note, safePoint, type StepResult } from './common.ts';
import { amendBaseline } from './baseline-amendment.ts';
import { holdForPlan } from './plan-approval.ts';
import { storedPlan } from './contracting.ts';
import { replanRequest, replanStep } from './replan.ts';

const SECURITY_WORDS = /\b(secur\w*|auth\w*|permission\w*|privacy|secret\w*|credential\w*|token\w*|tenant\w*|injection|billing|payment\w*)\b/i;

export async function planningStep(ctx: RunContext): Promise<StepResult> {
  const stop = await safePoint(ctx);
  if (stop) return stop;
  const request = replanRequest(ctx);
  if (request) return replanStep(ctx, request);
  // A person may have approved a baseline exception before the run had a contract (`orbit decide` during PREFLIGHT or
  // CONTRACTING); it is applied now, so planning, difficulty and every later step see the contract that carries it.
  const exceptions = applyBaselineExceptionAnswers({ db: ctx.db, clock: ctx.clock, runId: ctx.run.id, runDir: ctx.runDir }, { snapshot: ctx.snapshot });
  const contract = exceptions.contract ?? assertContract(ctx);
  // A check the contract requires that PREFLIGHT did not run is run on the base revision now, before any attempt, so a
  // candidate is never judged without its base result (ADR 0012); one that cannot run there blocks the run as at PREFLIGHT.
  const amended = await amendBaseline(ctx, contract);
  if (amended) return amended;
  const plan = storedPlan(ctx);
  const baseline = readJsonIfExists<BaselineReport>(join(ctx.runDir, BASELINE_FILE));

  const revision = ctx.snapshot.config.ambiguity.plan_approval && ctx.snapshot.config.ambiguity.plan_approval !== 'never'
    ? planQuestions(ctx.db, ctx.run.id).filter(q => q.answer?.startsWith('revise ')).length : 0;
  const suffix = revision ? `-revision-${revision}` : '';

  if (plan) {
    decide(ctx, {
      id: `dec-${ctx.run.id}-proof-map${suffix}`,
      kind: 'planning.proof-map',
      summary: `criterion-to-proof mapping for ${contract.acceptance_criteria.length} criteria`,
      data: {
        criteria: contract.acceptance_criteria.map((c, i) => ({ id: c.id, proof: c.proof, check_ids: c.check_ids ?? [], changes: plan.criteria[i]?.changes ?? [] })),
        expected_changed_files: plan.expected_changed_files,
        risks: plan.risks,
      },
    });
  }

  // Spec section 5: the practices selected for this task and the reason for each omission are part of the durable record.
  if (contract.practices) {
    const omitted = contract.practices.filter((p) => !p.applicable);
    const selected = contract.practices.length - omitted.length;
    decide(ctx, {
      id: `dec-${ctx.run.id}-practices${suffix}`,
      kind: 'planning.practices',
      summary: `engineering practices: ${selected} selected${omitted.length > 0 ? `, ${omitted.length} omitted with a reason (${omitted.map((p) => p.practice).join(', ')})` : ''}`,
      data: { practices: contract.practices },
    });
  }

  const expected = plan?.expected_changed_files.map((f) => f.path) ?? [];
  const areas = new Set(expected.map((p) => p.split('/').slice(0, 2).join('/')));
  const coupling: Coupling = areas.size >= 3 ? 'high' : areas.size === 2 ? 'medium' : 'low';
  const mandatory = contract.acceptance_criteria.filter((c) => c.mandatory);
  const assessment = classifyDifficulty({
    contract,
    baseline: { failingChecks: baseline?.failures.map((f) => f.checkId) ?? [] },
    openQuestions: listQuestions(ctx.db, ctx.run.id, { status: 'open' }).filter(q => !isPlanQuestion(q)).length,
    uiRequired: contract.acceptance_criteria.some((c) => c.ui === true),
    securitySensitive: SECURITY_WORDS.test([contract.objective, ...(plan?.risks.map((r) => r.risk) ?? [])].join(' ')),
    repoFamiliarity: 'medium',
    testAvailability: contract.required_check_ids.length === 0 ? 'none' : mandatory.every((c) => (c.check_ids ?? []).length > 0) ? 'good' : 'partial',
    coupling,
  });
  decide(ctx, { id: `dec-${ctx.run.id}-difficulty${suffix}`, kind: 'planning.difficulty', summary: `difficulty ${assessment.class} (score ${assessment.score}/${assessment.max_score}): ${assessment.reasons.join('; ')}`.slice(0, 1000), data: assessment });

  // Idempotent: a restarted controller keeps the counters it finds, provided the caps still match the snapshot.
  ctx.ledger = new BudgetLedger(ctx.db, ctx.clock).init(ctx.run.id, ctx.snapshot, assessment);
  prechargeUsage(ctx);

  const hold = await holdForPlan(ctx, contract, plan, assessment.class);
  if (hold) return hold;
  routeFor(ctx, 'implement:1', 'routine-code', { difficulty: assessment.class, attempt: 1, repeatedFingerprints: 0, coupled: coupling === 'high' });
  return move(ctx, 'IMPLEMENTING', `planned: difficulty ${assessment.class}`, { patch: { difficulty: assessment.class, difficultyJson: JSON.stringify(assessment) } });
}

/**
 * Charge spend recorded before the ledger existed (the contracting planner, inquisitors, and recovery attempts), once.
 * A session reconciliation collected meanwhile is recorded from its stored result first. Every charge marks its usage
 * record (budget.usage-charged), and the charges, their marks, the recovery attempts and budget.precharged commit in
 * one transaction, so a controller that dies part way leaves nothing charged and the resumed PLANNING charges it all
 * once. A charge that exhausts the budget is raised after that commit. A run started before 0.3.1 is precharged by
 * 0.3.0's rules (prechargeAsBefore031).
 */
function prechargeUsage(ctx: RunContext): void {
  const ledger = ctx.ledger;
  if (!ledger) return;
  for (const w of listWorkers(ctx.db, { runId: ctx.run.id })) accountWorkerTurns(ctx, w, storedResult(w));
  if (ctx.db.get("SELECT 1 AS x FROM events WHERE run_id = ? AND type = 'budget.precharged'", ctx.run.id)) return;
  if (!marksCharges(ctx.db, ctx.run.id)) return prechargeAsBefore031(ctx, ledger);
  for (const w of listWorkers(ctx.db, { runId: ctx.run.id })) recordStoredUsage(ctx, w);
  const refusal = ctx.db.tx((): OrbitError | null => {
    // A record an inquiry's charge pass already charged is not charged twice.
    const rows = unchargedUsageRows(ctx);
    const before = ledger.state('cost_usd').used;
    // A session with tokens but no cost is charged what the tokens would cost, not the planner ceiling.
    let refused = chargeUsageRows(ctx, ledger, rows, 'work', 'precharge');
    const total = ledger.state('cost_usd').used - before;
    // Recovery attempts spent before the counters existed (a resume after a block in CONTRACTING, a crash in PREFLIGHT)
    // were bounded by counting their events; they are part of the run's recovery budget too, or the report says 0 used.
    const init = ctx.db.get<{ id: number }>("SELECT id FROM events WHERE run_id = ? AND type = 'budget.initialized' ORDER BY id LIMIT 1", ctx.run.id);
    const recoveries = Number(ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND type = ? AND id < ?', ctx.run.id, RECOVERY_ATTEMPT_EVENT, init?.id ?? 0)?.n ?? 0);
    if (recoveries > 0) {
      try {
        ledger.consume('recovery_attempts', recoveries);
      } catch (err) {
        if (!isOrbitError(err, 'BUDGET_EXHAUSTED')) throw err;
        refused ??= err;
      }
    }
    // usage_marked: each record charged here carries its own mark, which is what later charge passes read.
    note(ctx, 'budget.precharged', { usage_rows: rows.length, charged_usd: Math.round(total * 1e6) / 1e6, usage_marked: true, ...(recoveries > 0 ? { recovery_attempts: recoveries } : {}) });
    return refused;
  });
  if (refusal) throw refusal;
}

/**
 * 0.3.0's precharge, which a run started before 0.3.1 keeps when a later version resumes its PLANNING: every usage
 * record charged in order, each charge committed on its own, then the recovery attempts and budget.precharged. Nothing
 * is marked, nothing is recorded from a stored result, and a precharge 0.3.0 cut short is not reinterpreted.
 */
function prechargeAsBefore031(ctx: RunContext, ledger: BudgetLedger): void {
  const rows = ctx.db.all<{ worker_id: string | null; provider: string; model: string | null; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; cost_usd: number | null; cost_source: string; role: string | null }>(
    'SELECT u.worker_id, u.provider, u.model, u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens, u.cost_usd, u.cost_source, w.role FROM usage u LEFT JOIN workers w ON w.id = u.worker_id WHERE u.run_id = ? ORDER BY u.id',
    ctx.run.id,
  );
  let total = 0;
  for (const r of rows) {
    const tokenEstimate = r.cost_usd === null ? tokenEstimateFor(ctx, r, { provider: r.provider, model: r.model, inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens, costUsd: null, costSource: 'unavailable' }) : null;
    total += ledger.consumeCost({ costUsd: r.cost_usd, costSource: r.cost_source }, (r.role as 'planner' | null) ?? 'planner', { tokenEstimate }).charged;
  }
  const init = ctx.db.get<{ id: number }>("SELECT id FROM events WHERE run_id = ? AND type = 'budget.initialized' ORDER BY id LIMIT 1", ctx.run.id);
  const recoveries = Number(ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND type = ? AND id < ?', ctx.run.id, RECOVERY_ATTEMPT_EVENT, init?.id ?? 0)?.n ?? 0);
  if (recoveries > 0) ledger.consume('recovery_attempts', recoveries);
  note(ctx, 'budget.precharged', { usage_rows: rows.length, charged_usd: Math.round(total * 1e6) / 1e6, ...(recoveries > 0 ? { recovery_attempts: recoveries } : {}) });
}
