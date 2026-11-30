/**
 * Owner notes (issue #310, docs/decisions/0023-owner-notes.md): what the run's owner tells a running run with
 * `orbit tell`. A note is a durable `owner.note` decision that every later planner, implementer, verifier and reviewer
 * session reads in its prompt; it changes nothing else. `--criterion` also adds one mandatory criterion through the
 * contract amendment path (an addition only, so it stays inside the frozen policy) and invalidates the evidence any
 * amendment invalidates.
 */
import { join } from 'node:path';
import type { Clock } from '../core/clock.ts';
import { OrbitError } from '../core/errors.ts';
import { atomicWriteJson } from '../core/fsx.ts';
import { hashObject } from '../core/hash.ts';
import { newId } from '../core/ids.ts';
import { redact } from '../core/redact.ts';
import { clipAtWord } from '../core/text.ts';
import { applyAmendment, ownerCriterionProposal } from '../contract/amend.ts';
import type { AcceptanceCriterion, GoalContract } from '../contract/types.ts';
import { invalidateEvidence } from '../evidence/freshness.ts';
import { amendmentHistory, insertAmendment } from '../inquisition/store.ts';
import { verifySnapshot } from '../policy/snapshot.ts';
import type { OrbitDb } from '../storage/db.ts';
import { listDecisions, recordDecision, storeDecision, syncDecisionsMirror, type DecisionRecord } from '../storage/decisions.ts';
import { appendEvent } from '../storage/events.ts';

export const OWNER_NOTE_KIND = 'owner.note';
/** A note goes into every later session's prompt, so it stays short. */
export const MAX_NOTE_CHARS = 4_000;

export interface OwnerNote {
  id: string;
  by: string;
  text: string;
  at: number;
  /** The criterion a `--criterion` note added; null for a plain note. */
  criterionId: string | null;
}

export interface NoteScope {
  db: OrbitDb;
  clock: Clock;
  runId: string;
  runDir: string;
}

/** The run's owner notes, oldest first. */
export function ownerNotes(db: OrbitDb, runId: string): OwnerNote[] {
  return listDecisions(db, runId, { kind: OWNER_NOTE_KIND }).map((d) => {
    const data = (d.data ?? {}) as { by?: unknown; text?: unknown; criterion_id?: unknown };
    return { id: d.id, by: String(data.by ?? ''), text: String(data.text ?? ''), at: d.createdAt, criterionId: typeof data.criterion_id === 'string' ? data.criterion_id : null };
  });
}

/** Record a plain note. The text is stored redacted, like every other recorded text. */
export function recordOwnerNote(s: NoteScope, input: { by: string; text: string; actor: string }): DecisionRecord {
  const text = redact(input.text.trim());
  return recordDecision(s.db, s.runDir, { runId: s.runId, kind: OWNER_NOTE_KIND, summary: clipAtWord(`note from ${input.by}: ${text}`, 1000), data: { by: input.by, text } }, s.clock, { actor: input.actor });
}

interface RunRow {
  contract_json: string | null;
  policy_path: string;
  policy_hash: string;
}

const MAX_CAS_ATTEMPTS = 4;

/**
 * Add a mandatory criterion approved by the owner: the note's decision is the approval the amendment records. The
 * decision, the amendment, the contract and the invalidation commit together, and only if nobody changed the contract
 * since it was read.
 */
export function addOwnerCriterion(s: NoteScope, input: { by: string; statement: string; actor: string }): { decision: DecisionRecord; criterionId: string; amendmentId: string } {
  const statement = redact(input.statement.trim());
  const decisionId = newId('dec');
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const row = s.db.get<RunRow>('SELECT contract_json, policy_path, policy_hash FROM runs WHERE id = ?', s.runId);
    if (!row) throw new OrbitError('NOT_FOUND', `no run ${s.runId}`);
    if (row.contract_json === null) throw new OrbitError('TRANSITION_INVALID', `run ${s.runId} has no contract yet, so there is nothing to add a criterion to; tell it as a plain note, or add the criterion once the run is past CONTRACTING`);
    const snapshot = verifySnapshot(row.policy_path, row.policy_hash);
    const current = JSON.parse(row.contract_json) as GoalContract;
    const proposal = ownerCriterionProposal(statement, input.by, current.required_check_ids);
    const res = applyAmendment(current, proposal, { snapshot, approvedBy: decisionId, policyHash: row.policy_hash, history: amendmentHistory(s.db, s.runId) });
    const added = res.record.new_value as AcceptanceCriterion;
    const before = hashObject(current);
    const after = hashObject(res.contract);
    const done = s.db.tx(() => {
      const upd = s.db.run('UPDATE runs SET contract_json = ?, contract_hash = ? WHERE id = ? AND contract_json = ?', JSON.stringify(res.contract), after, s.runId, row.contract_json);
      if (upd.changes !== 1) return null;
      const decision = storeDecision(s.db, { id: decisionId, runId: s.runId, kind: OWNER_NOTE_KIND, summary: clipAtWord(`${input.by} added mandatory criterion ${added.id}: ${statement}`, 1000), data: { by: input.by, text: statement, criterion_id: added.id } }, s.clock, { actor: input.actor }).record;
      const amendment = insertAmendment(s.db, { runId: s.runId, record: res.record, change: proposal.change, status: 'applied', approvedBy: decisionId, contractBefore: before, contractAfter: after }, s.clock, input.actor);
      invalidateEvidence(s.db, s.runId, `the contract changed: the owner added criterion ${added.id} in ${decisionId}`, s.clock);
      appendEvent(s.db, s.runId, 'contract.amended', input.actor, { field: res.record.field, amendment_id: amendment.id, approved_by: decisionId }, s.clock.now());
      return { decision, criterionId: added.id, amendmentId: amendment.id };
    });
    if (!done) continue;
    // After the commit: the decisions mirror and contract.json follow the rows.
    syncDecisionsMirror(s.db, s.runDir, s.runId);
    atomicWriteJson(join(s.runDir, 'contract.json'), res.contract);
    return done;
  }
  throw new OrbitError('CONCURRENT_UPDATE', `the contract of run ${s.runId} kept changing while the criterion was added; try again`);
}
