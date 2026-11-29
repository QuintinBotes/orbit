import { join } from 'node:path';
import { applyAmendment, type AmendmentProposal } from '../contract/amend.ts';
import type { GoalContract } from '../contract/types.ts';
import type { Clock } from '../core/clock.ts';
import { atomicWriteJson } from '../core/fsx.ts';
import { hashObject } from '../core/hash.ts';
import { redact } from '../core/redact.ts';
import { invalidateEvidence } from '../evidence/freshness.ts';
import type { PolicySnapshot } from '../policy/types.ts';
import type { OrbitDb } from '../storage/db.ts';
import { appendEvent } from '../storage/events.ts';
import { ANSWER_DECISION_KIND, isHumanActor } from './actors.ts';
import { getQuestion, insertAmendment } from './store.ts';

/** Carry each actual interview answer into the contract before work resumes. Unselected branches have no answer. */
export function applyInterviewAnswers(db: OrbitDb, runId: string, runDir: string, snapshot: PolicySnapshot, clock: Clock): GoalContract | null {
  const pending = () => db.all<{ question_id: string; decision_id: string }>(`
    SELECT q.id AS question_id, d.id AS decision_id FROM questions q
    JOIN decisions d ON d.run_id = q.run_id AND d.id = 'dec-answer-' || q.id AND d.kind = ?
    WHERE q.run_id = ? AND q.status = 'answered' AND json_extract(q.affected_json, '$.key') IS NOT NULL
      AND COALESCE(json_extract(q.safe_default, '$.provisional'), 0) = 0
      AND NOT EXISTS (SELECT 1 FROM amendments a WHERE a.run_id = q.run_id AND a.approved_by = d.id AND a.status = 'applied')
    ORDER BY q.answered_at, q.rowid`, ANSWER_DECISION_KIND, runId);
  if (!pending().length) return null;
  const updated = db.tx(() => {
    const row = db.get<{ contract_json: string | null }>('SELECT contract_json FROM runs WHERE id = ?', runId);
    if (!row?.contract_json) return null;
    let contract: GoalContract = JSON.parse(row.contract_json);
    let changed = false;
    for (const { question_id, decision_id } of pending()) {
      const q = getQuestion(db, question_id);
      if (!q.answer || !q.answeredBy || !isHumanActor(q.answeredBy)) continue;
      const selected = q.options.find((o) => o.label === q.answer);
      const proposal: AmendmentProposal = {
        change: { op: 'set_assumption', assumption_id: null, status: 'supported', statement: redact(`Owner decision for ${q.affected.join(', ')}: ${q.question} ${selected?.description ?? q.answer}`) },
        evidence: decision_id, reason: 'The owner answered this interview question.',
      };
      const before = hashObject(contract);
      const result = applyAmendment(contract, proposal, { snapshot, approvedBy: decision_id });
      contract = result.contract;
      insertAmendment(db, { runId, record: result.record, change: proposal.change, status: 'applied', approvedBy: decision_id, contractBefore: before, contractAfter: hashObject(contract) }, clock);
      appendEvent(db, runId, 'contract.amended', 'controller', { field: result.record.field, approved_by: decision_id }, clock.now());
      changed = true;
    }
    if (!changed) return null;
    db.run('UPDATE runs SET contract_json = ?, contract_hash = ? WHERE id = ?', JSON.stringify(contract), hashObject(contract), runId);
    invalidateEvidence(db, runId, 'The owner settled a material interview decision.', clock);
    return contract;
  });
  if (updated) atomicWriteJson(join(runDir, 'contract.json'), updated);
  return updated;
}
