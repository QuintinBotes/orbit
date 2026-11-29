import { dispatchedCorrections, openConfirmations, provisionalChoices } from '../../inquisition/provisional.ts';
import type { CandidateRecord } from '../../evidence/store.ts';
import { atomicWriteJson } from '../../core/fsx.ts';
import type { RunContext } from '../context.ts';
import { blockOnUndecidedLedger } from '../undecided-ledger.ts';
import { finishRun, move, type StepResult } from './common.ts';
import { briefPath, currentAttempt, type StoredBrief } from './implementing.ts';

/** Before publishing a reviewed candidate, settle its defaults and route changed owner answers through repair once. */
export async function confirmOwnerDefaults(ctx: RunContext, cand: CandidateRecord): Promise<StepResult | null> {
  openConfirmations(ctx.db, ctx.run.id, ctx.clock.now());
  const defaults = provisionalChoices(ctx.db, ctx.run.id);
  const pending = defaults.filter(d => d.answer === null);
  if (pending.length) {
    const ledger = await blockOnUndecidedLedger(ctx, 'delivery', pending);
    if (ledger) return ledger;
    return finishRun(ctx, 'BLOCKED', `Confirm the defaults used in this candidate before delivery: ${pending.map(d => `${d.id}: ${d.statement}`).join(' ')} Answer with orbit decide ${ctx.run.id} <question-id> <answer>.`, {
      outcome: { questions: pending.map(d => d.id), provisional_choices: pending },
    });
  }
  const changed = defaults.filter(d => d.changed);
  if (!changed.length) return null;
  // The transition and its correction ids commit together. A resumed run may not deliver a tree the owner rejected.
  const dispatched = dispatchedCorrections(ctx.db, ctx.run.id);
  const newAnswers = changed.filter(d => !dispatched.some(r => r.corrected_defaults.includes(d.id)));
  if (newAnswers.length) {
    const next = currentAttempt(ctx) + 1;
    const stored: StoredBrief = {
      attempt: next, source: 'owner', fingerprint: null,
      brief: { constraints: newAnswers.map(d => d.statement), affected_criteria: [...new Set(newAnswers.flatMap(d => d.affected))] },
    };
    atomicWriteJson(briefPath(ctx, next), stored);
    return move(ctx, 'REPAIRING', 'The owner changed a provisional choice. Apply the answer and verify the revised candidate.', {
      data: { attempt: next, corrected_defaults: newAnswers.map(d => d.id), rejected_tree: cand.treeHash, rejected_seq: cand.seq },
    });
  }
  if (dispatched.some(r => r.rejected_tree === cand.treeHash)) {
    return finishRun(ctx, 'BLOCKED', 'The repaired candidate still has the tree whose provisional choice the owner changed.', { outcome: { unchanged_tree: cand.treeHash, corrected_defaults: changed.map(d => d.id) } });
  }
  return null;
}
