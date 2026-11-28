import { hashObject } from '../../core/hash.ts';
import type { PlannerOutput } from '../../contract/model-outputs.ts';
import type { GoalContract } from '../../contract/types.ts';
import { MAX_PLAN_REVISIONS, needsPlanApproval, planQuestions } from '../../inquisition/plan-approval.ts';
import { insertQuestion, withdrawQuestion } from '../../inquisition/store.ts';
import type { DifficultyClass } from '../../scheduling/types.ts';
import type { RunContext } from '../context.ts';
import { finishRun, type StepResult } from './common.ts';

/** Bind the owner's answer to the exact plan and contract. Replaying PLANNING cannot reuse an older approval. */
export async function holdForPlan(ctx: RunContext, contract: GoalContract, plan: PlannerOutput | null, difficulty: DifficultyClass): Promise<StepResult | null> {
  const mode = ctx.snapshot.config.ambiguity.plan_approval;
  if (!mode || mode === 'never') return null;
  const history = planQuestions(ctx.db, ctx.run.id);
  if (!history.length && !needsPlanApproval(mode, difficulty)) return null;
  const revisions = history.filter(q => q.status === 'answered' && q.answer?.startsWith('revise ')).length;
  const latest = history.at(-1);
  // Rejection remains final even when another outstanding answer also amended the contract.
  if (latest?.answer === 'reject') return finishRun(ctx, 'CANCELLED', 'The owner rejected the plan before implementation.');
  const ledger = ctx.ledger!;
  const budget = {
    attempts: ledger.state('implementation_attempts').allowance,
    minutes: ledger.state('wall_ms').allowance / 60_000,
    cost: ledger.state('cost_usd').allowance,
  };
  const id = `q-plan-${ctx.run.id}-${revisions}-${hashObject({ contract, plan, difficulty, budget }).slice(7, 23)}`;
  if (latest?.id === id && latest.answer === 'approve') return null;
  if (latest?.id !== id) {
    ctx.db.tx(() => {
      if (latest?.status === 'open') withdrawQuestion(ctx.db, latest.id, 'the contract or plan changed before approval', ctx.clock, ctx.ownerId);
      insertQuestion(ctx.db, {
        id, runId: ctx.run.id, mode: 'decision-record',
        question: 'How should Orbit proceed with this plan before implementation?',
        evidence: [
          ...contract.acceptance_criteria.map(c => `${c.id} (${c.kind ?? 'change'}): ${c.statement}. Mapped tests: ${c.tests?.join(', ') || 'none'}. Checks: ${c.check_ids?.join(', ') || 'none'}.`),
          `Expected files: ${plan?.expected_changed_files.map(f => f.path).join(', ') || 'none'}`,
          `Non-goals: ${contract.non_goals.join('; ') || 'none'}`,
          `Assumptions: ${contract.assumptions.map(a => a.statement).join('; ') || 'none'}`,
          `Difficulty: ${difficulty}. Allowance: ${budget.attempts} implementation attempts, ${budget.minutes} minutes, $${budget.cost}.`,
        ],
        options: [
          { label: 'approve', description: 'Implement this plan', consequences: 'Implementation can use its admitted budget.' },
          ...(revisions < MAX_PLAN_REVISIONS ? [{ label: 'revise', description: 'Revise the plan with the supplied owner instruction', consequences: 'A read-only planner returns a revised plan for approval.' }] : []),
          { label: 'reject', description: 'Cancel the run', consequences: 'No implementation attempt starts.' },
        ],
        changes: ['implementation', 'proof'], recommendation: { option: 'approve', reason: 'Choose approve when the criteria and proof match the intended goal.' },
        safeDefault: { exists: false, option: null, reason: 'The frozen policy requires an owner decision.' },
        material: true, affected: contract.acceptance_criteria.map(c => c.id), unblocked: [],
      }, ctx.clock, ctx.ownerId);
    });
  }
  return finishRun(ctx, 'BLOCKED', `Review the plan with orbit questions ${ctx.run.id}, then answer orbit decide ${ctx.run.id} ${id} approve${revisions < MAX_PLAN_REVISIONS ? ', revise "<instruction>",' : ''} or reject.`, {
    cause: 'awaiting-decision', resumable: true, outcome: { plan_question: id, questions: [id] },
  });
}
