import { OrbitError } from '../core/errors.ts';
import type { OrbitDb } from '../storage/db.ts';
import type { DifficultyClass } from '../scheduling/types.ts';
import type { OrbitConfig } from '../policy/types.ts';
import { listQuestions, type QuestionRecord } from './store.ts';

export const MAX_PLAN_REVISIONS = 3;

export function needsPlanApproval(mode: OrbitConfig['ambiguity']['plan_approval'], difficulty: DifficultyClass): boolean {
  return mode === 'always' || (mode === 'complex' && difficulty === 'complex');
}

// This prefix is assigned by the controller. Model-authored questions get generated ids.
export const isPlanQuestion = (q: QuestionRecord): boolean => q.id.startsWith(`q-plan-${q.runId}-`);

export function planQuestions(db: OrbitDb, runId: string): QuestionRecord[] {
  return listQuestions(db, runId).filter(isPlanQuestion);
}

export function planAnswer(q: QuestionRecord, text: string): string {
  const word = text.trim().toLowerCase();
  if (word === 'approve' || word === 'reject') return word;
  const revision = /^revise\s+([\s\S]+)$/i.exec(text.trim())?.[1]?.trim();
  const allowed = q.options.some(o => o.label === 'revise');
  if (revision && allowed) return `revise ${revision}`;
  throw new OrbitError('SCHEMA_INVALID', `Answer ${q.id} with approve, reject${allowed ? ', or revise followed by the requested change' : ' (the three plan revisions have been used)'}.`);
}

/** The transition that accepted the replacement contract consumes the instruction atomically with that contract. */
export function pendingPlanRevision(db: OrbitDb, runId: string): QuestionRecord | null {
  const q = planQuestions(db, runId).at(-1);
  if (!q?.answer?.startsWith('revise ') || q.status !== 'answered') return null;
  return db.get("SELECT 1 AS applied FROM events WHERE run_id = ? AND type = 'state.transition' AND json_extract(data_json, '$.data.plan_revision') = ?", runId, q.id) ? null : q;
}
