import type { OrbitDb } from '../storage/db.ts';
import { appendEvent } from '../storage/events.ts';
import { listQuestions } from './store.ts';

/** The original choice and any later human correction stay together for prompts and reports. */
export function provisionalChoices(db: OrbitDb, runId: string) {
  return listQuestions(db, runId).filter(q => q.safeDefault?.provisional).map(q => {
    const option = (label: string) => q.options.find(o => o.label === label)?.description ?? label;
    const used = q.safeDefault!.originalChoice ?? q.options.find(o => o.label === q.safeDefault!.option)!;
    const chosen = q.options.find(o => o.label === q.answer);
    const changed = q.status === 'answered' && (!chosen || chosen.label !== used.label || chosen.description !== used.description || chosen.consequences !== used.consequences);
    const answer = q.answer === null ? null : option(q.answer);
    return {
      id: q.id, question: q.question, status: q.status, used: used.description, answer, changed, affected: q.affected,
      statement: `${q.question} — proceeded on "${used.description}". ${q.status === 'withdrawn' ? 'The run ended before confirmation.' : answer === null ? 'Awaiting confirmation.' : `Owner selected "${answer}".`}`,
    };
  });
}

/** Open tentative defaults together when the run reaches its delivery gate. A replay changes no opened row. */
export function openConfirmations(db: OrbitDb, runId: string, at: number): void {
  db.tx(() => {
    const pending = listQuestions(db, runId, { status: 'assumed' });
    if (!pending.length) return;
    db.run("UPDATE questions SET status = 'open' WHERE run_id = ? AND status = 'assumed'", runId);
    appendEvent(db, runId, 'question.confirm-defaults', 'controller', { questions: pending.map(q => q.id) }, at);
  });
}

/** Corrections committed with the transition that dispatched the repair. */
export function dispatchedCorrections(db: OrbitDb, runId: string) {
  return db.all<{ data_json: string }>("SELECT data_json FROM events WHERE run_id = ? AND type = 'state.transition' AND to_state = 'REPAIRING' AND json_type(data_json, '$.data.corrected_defaults') = 'array'", runId)
    .map(r => (JSON.parse(r.data_json) as { data: { corrected_defaults: string[]; rejected_tree: string; rejected_seq: number } }).data);
}
