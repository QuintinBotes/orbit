import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { systemClock } from '../../src/core/clock.ts';
import { resumeAnsweredRun } from '../../src/controller/resume.ts';
import { listQuestions } from '../../src/inquisition/store.ts';
import { listWorkers } from '../../src/storage/workers.ts';
import { drive, makeLab, orbitOnce, READY, startLabRun, writeScenario, type Lab } from './helpers/lab.ts';
import { APPROVE, GOAL, GOOD_IMPLEMENTATION, implementer, planner, scenario, SRC_TEXT } from './helpers/scenarios.ts';

const labs: Lab[] = [];
afterEach(() => labs.splice(0).forEach(l => l.close()));
function question(key: string, text: string, first: string, second: string) {
  return { key, when: null, question: text, changes: ['implementation'], evidence: ['The current server and its tests specify neither representation.'],
    options: [{ label: 'A', description: first, consequences: 'Keeps the expression next to the response.' },
      { label: 'B', description: second, consequences: 'Uses a separate local declaration.' }],
    recommendation: 'A', recommendation_reason: 'This keeps the current representation.',
    safe_default: { exists: true, option: 'A', reversible: true, reason: 'The local expression can be rewritten before delivery.' },
    material: true, affected_work: ['AC-1'], unblocked_work: [] };
}
const wording = question('wording', 'How should the not-found message be represented?', 'Keep the response text inline', 'Use a named message constant');
const status = question('status', 'Which convention should apply to the numeric status?', 'Keep the status number inline', 'Use a named status constant');

function setup(questions = [wording, status], includeLedger = false) {
  const lab = makeLab();
  labs.push(lab);
  writeScenario(lab, scenario({
    planner: [planner({ decisions: questions.map(q => ({ question: q.question, options: q.options.map(o => o.description), recommendation: 'A', material: true, affected_criteria: ['text'] })) })],
    inquisitor: [{ structured: { mode: 'clarify', trigger: 'Choose the server representation', facts: [], assumptions: [], unknowns: [], ledger: includeLedger ? [{ claim: 'Prefer concise release notes', source: 'local convention', confidence: 'low', consequence_if_wrong: 'Notes need editing', reversibility: 'reversible', validation_experiment: null, status: 'needs-decision' }] : [], interpretations: [], chosen_experiment: null, autonomous_decisions: [], questions, amendments: [] } }],
    implementer: [GOOD_IMPLEMENTATION(), implementer([{ op: 'replace', path: 'src/server.ts', find: `return { status: 404, type: 'text/plain; charset=utf-8', ${SRC_TEXT.replace} };`, replace: "const message = 'Page not found. Try /reports.';\n  return { status: 404, type: 'text/plain; charset=utf-8', body: message };" }])],
    reviewer: [APPROVE, APPROVE],
  }));
  return { lab, run: startLabRun(lab, GOAL) };
}

describe.skipIf(!READY)('provisional owner decisions', () => {
  it.each(['A', 'B'])('batches both confirmations, then applies owner answer %s', async answer => {
    const { lab, run } = setup([wording, status], answer === 'A');
    const db = lab.db();
    const blocked = await drive(lab, run.id);
    expect(blocked.state, blocked.outcomeReason ?? '').toBe('BLOCKED');
    expect(blocked.resumeState, blocked.outcomeReason ?? '').toBe('DELIVERING');
    expect(JSON.parse(blocked.outcomeJson!)).not.toHaveProperty('verified_candidate');
    const questions = listQuestions(db, run.id, { status: 'open' });
    expect(questions.filter(q => q.key).map(q => q.key)).toEqual(['wording', 'status']);
    expect(questions).toHaveLength(answer === 'A' ? 3 : 2);
    expect(existsSync(join(lab.repo, '.orbit', 'fake-github.json'))).toBe(false);
    const workers = () => listWorkers(db, { runId: run.id, role: 'implementer' });
    expect(workers()).toHaveLength(1);
    expect(readFileSync(join(workers()[0]!.workerDir, 'prompt.md'), 'utf8')).toContain(wording.options[0]!.description);
    const resume = () => resumeAnsweredRun(db, systemClock, run.id, 'controller-test', 'owner', 'owner answered');
    for (const q of questions) {
      expect(resume()).toBeNull();
      const result = await orbitOnce(lab, ['decide', run.id, q.id, q.key === 'wording' ? answer : q.key === 'status' ? 'A' : 'accept', '--json']);
      expect(result.code, result.out).toBe(0);
    }
    expect(resume()).toBe('DELIVERING');
    const done = await drive(lab, run.id);
    expect(done.state, done.outcomeReason ?? '').toBe('SUCCEEDED');
    expect(workers()).toHaveLength(answer === 'A' ? 1 : 2);
    expect(db.get<{n: number}>("SELECT count(*) n FROM events WHERE run_id = ? AND type = 'question.confirm-defaults'", run.id)?.n).toBe(1);
    const report = await orbitOnce(lab, ['report', run.id, '--json']);
    expect(report.code, report.out).toBe(0);
    for (const q of questions.filter(q => q.key)) expect(report.out).toContain(q.options[0]!.description);
    if (answer === 'B') {
      const correction = wording.options[1]!.description;
      expect(readFileSync(join(workers()[1]!.workerDir, 'prompt.md'), 'utf8')).toContain(correction);
      const lastReview = listWorkers(db, { runId: run.id, role: 'reviewer' }).at(-1)!;
      expect(readFileSync(join(lastReview.workerDir, 'prompt.md'), 'utf8')).toContain(correction);
      expect(report.out).toContain(correction);
    }
  }, 120_000);
  it('blocks a change to permissions at inquiry even when a worker calls its default reversible', async () => {
    const { lab, run } = setup([{ ...wording, question: 'Which permissions should the status handler require?' }]);
    const blocked = await drive(lab, run.id);
    expect(blocked.state).toBe('BLOCKED');
    expect(blocked.resumeState).toBe('CONTRACTING');
    expect(listWorkers(lab.db(), { runId: run.id, role: 'implementer' })).toHaveLength(0);
  }, 90_000);
});
