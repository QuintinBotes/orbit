import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { needsPlanApproval, planQuestions } from '../../src/inquisition/plan-approval.ts';
import { listWorkers } from '../../src/storage/workers.ts';
import { drive, makeLab, orbitOnce, READY, startLabRun, writeScenario, type Lab } from './helpers/lab.ts';
import { GOAL, GOOD_IMPLEMENTATION, planner, scenario } from './helpers/scenarios.ts';

const labs: Lab[] = [];
afterEach(() => labs.splice(0).forEach(lab => lab.close()));

it('only asks for a complex assessment in complex mode and defaults to never', () => {
  expect(needsPlanApproval('complex', 'complex')).toBe(true);
  expect(needsPlanApproval('complex', 'medium')).toBe(false);
  expect(needsPlanApproval(undefined, 'complex')).toBe(false);
});

describe.skipIf(!READY)('owner plan approval', () => {
  function setup() {
    const lab = makeLab({ tweak: c => { c.ambiguity.plan_approval = 'always'; } });
    labs.push(lab);
    writeScenario(lab, scenario({ planner: [planner(), planner(), planner(), planner()], implementer: [GOOD_IMPLEMENTATION()] }));
    const run = startLabRun(lab, GOAL);
    const questions = () => planQuestions(lab.db(), run.id);
    const respond = (answer: string) => orbitOnce(lab, ['decide', run.id, questions().at(-1)!.id, answer, '--json']);
    return { lab, run, questions, respond };
  }
  it('shows the contract, proof and allowance before spending an attempt, then delivers the approved contract', async () => {
    const { lab, run, questions, respond } = setup();
    const blocked = await drive(lab, run.id);
    expect(blocked.state, blocked.outcomeReason ?? '').toBe('BLOCKED');
    expect(questions()).toHaveLength(1);
    const evidence = questions()[0]!.evidence.join('\n');
    for (const text of ['AC-1 (change)', 'Mapped tests: tests/unit/server.test.ts', 'Expected files: src/server.ts', 'Non-goals:', 'Assumptions:', 'Difficulty:', 'minutes, $']) expect(evidence).toContain(text);
    expect(listWorkers(lab.db(), { runId: run.id, role: 'implementer' })).toEqual([]);
    const answer = await respond('approve');
    expect(answer.code, answer.out).toBe(0);
    expect(JSON.parse(answer.out).run_state).toBe('IMPLEMENTING');
    const done = await drive(lab, run.id);
    expect(done.state, done.outcomeReason ?? '').toBe('SUCCEEDED');
    expect(done.contractHash).toBe(blocked.contractHash);
  }, 120_000);
  it('keeps the frozen scope when a requested revision proposes a protected file', async () => {
    const { lab, run, respond } = setup();
    writeScenario(lab, scenario({ planner: [planner(), planner({ files: [['.orbit/config.yaml', 'modify', 'widen the scope']] })] }));
    expect((await drive(lab, run.id)).state).toBe('BLOCKED');
    const answer = await respond('revise Change .orbit/config.yaml');
    expect(answer.code, answer.out).toBe(0);
    const refused = await drive(lab, run.id);
    expect(refused.state).toBe('BLOCKED');
    expect(refused.outcomeReason).toMatch(/Plan revision refused.*config.yaml/);
    expect(listWorkers(lab.db(), { runId: run.id, role: 'implementer' })).toEqual([]);
  }, 120_000);
  it('sends owner instructions to fresh planners, caps revisions at three, and rejects without implementation', async () => {
    const { lab, run, questions, respond } = setup();
    const db = lab.db();
    for (let i = 1; i <= 3; i++) {
      const blocked = await drive(lab, run.id);
      expect(blocked.state, blocked.outcomeReason ?? '').toBe('BLOCKED');
      expect(questions()).toHaveLength(i);
      const answer = await respond(`revise Preserve pagination example ${i}`);
      expect(answer.code, answer.out).toBe(0);
    }
    const blocked = await drive(lab, run.id);
    expect(blocked.state, blocked.outcomeReason ?? '').toBe('BLOCKED');
    expect(questions()).toHaveLength(4);
    const planners = listWorkers(db, { runId: run.id, role: 'planner' });
    for (let i = 1; i <= 3; i++) {
      const prompt = readFileSync(join(planners[i]!.workerDir, 'prompt.md'), 'utf8');
      expect(prompt).toContain(`Preserve pagination example ${i}`);
    }
    expect((await respond('revise once again')).code).not.toBe(0);
    expect(questions().at(-1)).toMatchObject({ status: 'open' });
    const answer = await respond('reject');
    expect(answer.code, answer.out).toBe(0);
    expect(JSON.parse(answer.out).run_state).toBe('CANCELLED');
    expect(listWorkers(db, { runId: run.id, role: 'implementer' })).toEqual([]);
    expect(db.get<{used: number}>("SELECT used FROM budget_counters WHERE run_id = ? AND counter = 'implementation_attempts'", run.id)?.used).toBe(0);
  }, 180_000);
});
