/**
 * `orbit tell` (issue #310) as its own process: a note on a run that is still going is a durable `owner.note` decision,
 * a finished run refuses it and changes nothing, a note on a BLOCKED run leaves its question open, and `--criterion`
 * adds a mandatory criterion through the amendment path.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { systemClock } from '../../../src/core/clock.ts';
import { hashObject } from '../../../src/core/hash.ts';
import { openDb, type OrbitDb } from '../../../src/storage/db.ts';
import { defaultConfig } from '../../../src/policy/config.ts';
import { verifySnapshot } from '../../../src/policy/snapshot.ts';
import { startRun, stateDbPath } from '../../../src/controller/start.ts';
import { acquireLease, getRun, releaseLease, transition, type RunRecord } from '../../../src/controller/run-store.ts';
import type { RunState } from '../../../src/controller/states.ts';
import { getQuestion, insertQuestion, listAmendments } from '../../../src/inquisition/store.ts';
import { listDecisions } from '../../../src/storage/decisions.ts';
import { config as fixtureConfig, contract as fixtureContract } from '../../unit/contract/fixtures.ts';
import { makeSandbox, type Sandbox } from './helpers.ts';

const boxes: Sandbox[] = [];
const dbs: OrbitDb[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const b of boxes.splice(0)) b.close();
});

function setup(): { box: Sandbox; db: OrbitDb; newRun: (config?: ReturnType<typeof defaultConfig>) => RunRecord; moveTo: (id: string, states: RunState[]) => void } {
  const box = makeSandbox();
  boxes.push(box);
  const db = openDb(stateDbPath(box.repo));
  dbs.push(db);
  return {
    box,
    db,
    newRun: (config = defaultConfig('autonomous')) => startRun({ db, repoRoot: box.repo, goal: 'Add a mul function to the calculator.', config, clock: systemClock }),
    moveTo(id, states) {
      acquireLease(db, id, 'prep', 60_000, systemClock);
      for (const to of states) transition(db, { runId: id, to, ownerId: 'prep', reason: 'prepared', actor: 'prep', ...(to === 'BLOCKED' || to === 'CANCELLED' ? { patch: { outcomeReason: 'prepared' } } : {}) }, systemClock);
      releaseLease(db, id, 'prep');
    },
  };
}

describe('orbit tell', () => {
  it('records a note from the owner as a durable decision and says what happens next', async () => {
    const s = setup();
    const run = s.newRun();
    s.moveTo(run.id, ['PREFLIGHT']);
    const told = await s.box.run(['tell', run.id, 'use', 'the', 'existing', 'date', 'helper']);
    expect(told.code, told.stderr).toBe(0);
    expect(told.stdout).toMatch(/recorded dec-\S+: a note from alice/);
    expect(told.stdout).toContain('The next planner, implementer, verifier or reviewer session of the run reads it');
    const viaStdin = await s.box.run(['tell', run.id, '-', '--by', 'bob', '--json'], { input: 'the failing test is right,\nthe code is wrong\n' });
    expect(viaStdin.code, viaStdin.stderr).toBe(0);
    expect(JSON.parse(viaStdin.stdout)).toMatchObject({ run_id: run.id, by: 'bob', criterion_id: null, run_state: 'PREFLIGHT' });
    const notes = listDecisions(s.db, run.id, { kind: 'owner.note' });
    expect(notes.map((d) => d.data)).toEqual([
      { by: 'alice', text: 'use the existing date helper' },
      { by: 'bob', text: 'the failing test is right,\nthe code is wrong' },
    ]);
    expect(notes[0]!.createdAt).toBeGreaterThan(0);
    expect(readFileSync(join(s.box.repo, '.orbit', 'runs', run.id, 'decisions.jsonl'), 'utf8')).toContain('owner.note');
    // A model or worker identity cannot tell a run anything.
    const bad = await s.box.run(['tell', run.id, 'widen the scope', '--by', 'implementer']);
    expect(bad.code).toBe(4);
    expect(listDecisions(s.db, run.id, { kind: 'owner.note' })).toHaveLength(2);
    expect(getRun(s.db, run.id).state).toBe('PREFLIGHT');
  }, 60_000);

  it('refuses a finished run and changes nothing', async () => {
    const s = setup();
    const run = s.newRun();
    s.moveTo(run.id, ['PREFLIGHT', 'CANCELLED']);
    const before = getRun(s.db, run.id);
    const refused = await s.box.run(['tell', run.id, 'use the date helper']);
    expect(refused.code).toBe(5);
    expect(refused.stderr).toMatch(/is CANCELLED; a note can no longer change anything/);
    const criterion = await s.box.run(['tell', run.id, '--criterion', 'mul handles negatives']);
    expect(criterion.code).toBe(5);
    expect(listDecisions(s.db, run.id)).toEqual([]);
    expect(getRun(s.db, run.id)).toEqual(before);
  }, 60_000);

  it('does not answer the question a BLOCKED run waits on', async () => {
    const s = setup();
    const run = s.newRun();
    s.moveTo(run.id, ['PREFLIGHT', 'BLOCKED']);
    const q = insertQuestion(
      s.db,
      {
        runId: run.id,
        mode: 'clarify',
        question: 'Should mul round its result?',
        evidence: [],
        options: [
          { label: 'A', description: 'exact product', consequences: 'none' },
          { label: 'B', description: 'round to cents', consequences: 'money formatting' },
        ],
        changes: ['implementation'],
        recommendation: { option: 'A', reason: 'simplest' },
        safeDefault: { exists: true, option: 'A', reason: 'reversible' },
        material: true,
        affected: ['AC-1'],
        unblocked: [],
      },
      systemClock,
    );
    const told = await s.box.run(['tell', run.id, 'A: keep the exact product']);
    expect(told.code, told.stderr).toBe(0);
    expect(told.stdout).toContain(`This does not answer the run's 1 open question(s) (${q.id})`);
    expect(told.stdout).toContain(`orbit resume ${run.id}`);
    expect(getQuestion(s.db, q.id)).toMatchObject({ status: 'open', answer: null });
    expect(listDecisions(s.db, run.id, { kind: 'inquisition.answer' })).toEqual([]);
    expect(getRun(s.db, run.id).state).toBe('BLOCKED');
    const resume = await s.box.run(['resume', run.id]);
    expect(resume.code).toBe(5);
    expect(resume.stderr).toContain(q.id);
  }, 60_000);

  it('adds a mandatory criterion through the amendment path with --criterion, and only once there is a contract', async () => {
    const s = setup();
    const run = s.newRun(fixtureConfig());
    s.moveTo(run.id, ['PREFLIGHT']);
    const early = await s.box.run(['tell', run.id, '--criterion', 'Exports keep the column order.']);
    expect(early.code).toBe(5);
    expect(early.stderr).toMatch(/has no contract yet/);
    const contract = fixtureContract(verifySnapshot(run.policyPath, run.policyHash), { policy_hash: run.policyHash });
    s.db.run('UPDATE runs SET contract_json = ?, contract_hash = ? WHERE id = ?', JSON.stringify(contract), hashObject(contract), run.id);
    const both = await s.box.run(['tell', run.id, 'a note', '--criterion', 'Exports keep the column order.']);
    expect(both.code).toBe(2);
    const added = await s.box.run(['tell', run.id, '--criterion', 'Exports keep the column order.']);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stdout).toMatch(/alice added mandatory criterion AC-4 \(amendment amd-\S+\)/);
    const after = JSON.parse(getRun(s.db, run.id).contractJson!) as typeof contract;
    expect(after.acceptance_criteria.slice(0, 3)).toEqual(contract.acceptance_criteria);
    expect(after.acceptance_criteria[3]).toMatchObject({ id: 'AC-4', statement: 'Exports keep the column order.', mandatory: true });
    expect(after.allowed_paths).toEqual(contract.allowed_paths);
    const [decision] = listDecisions(s.db, run.id, { kind: 'owner.note' });
    expect(listAmendments(s.db, run.id)).toEqual([expect.objectContaining({ status: 'applied', approvedBy: decision!.id, record: expect.objectContaining({ field: 'acceptance_criteria', approval_required: false }) })]);
    expect(JSON.parse(readFileSync(join(s.box.repo, '.orbit', 'runs', run.id, 'contract.json'), 'utf8')).acceptance_criteria).toHaveLength(4);
  }, 60_000);
});
