import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listDecisions } from '../../src/storage/decisions.ts';
import { listWorkers } from '../../src/storage/workers.ts';
import { transitions } from './helpers/invariants.ts';
import { drive, makeLab, READY, startLabRun, writeScenario, type Lab } from './helpers/lab.ts';
import { GOAL, implementer, planner, REGRESSION_DIAGNOSIS, scenario, SRC_FIX_REGRESSION, SRC_REGRESSION, TEST_TEXT } from './helpers/scenarios.ts';

const labs: Lab[] = [];
afterEach(() => labs.splice(0).forEach(lab => lab.close()));

describe.skipIf(!READY)('replanning a stalled repair', () => {
  it.each([
    { result: 'repair succeeds', allowance: 4, fix: true, state: 'SUCCEEDED', replans: 1 },
    { result: 'second stall', allowance: 4, fix: false, state: 'EXHAUSTED', replans: 1 },
    { result: 'out-of-scope proposal', allowance: 4, fix: false, state: 'EXHAUSTED', replans: 0, outside: true },
    { result: 'no attempt budget', allowance: 2, fix: false, state: 'EXHAUSTED', replans: 0 },
  ])('$result', async ({ allowance, fix, state, replans, outside }) => {
    const lab = makeLab({ tweak(c) {
      c.scheduler.initial_allowances = { simple_attempts: allowance, medium_attempts: allowance, complex_attempts: allowance };
    } });
    labs.push(lab);
    const revision = planner({ criteria: [{
      key: 'AC-1', statement: 'Work on the original criterion',
      changes: [[outside ? 'README.md' : 'src/server.ts', 'Restore the 404 return first'], ['tests/unit/server.test.ts', 'Check the text independently']],
    }] });
    const diagnosis = structuredClone(REGRESSION_DIAGNOSIS) as { structured: { competing_hypotheses: { status: string; statement: string }[] } };
    const alternative = diagnosis.structured.competing_hypotheses[1]!;
    alternative.status = 'ruled-out';
    writeScenario(lab, scenario({
      planner: [planner(), revision],
      implementer: [implementer([SRC_REGRESSION, TEST_TEXT]), implementer([]), implementer(fix ? [SRC_FIX_REGRESSION] : [])],
      verifier: [diagnosis],
    }));
    const run = startLabRun(lab, GOAL);
    const done = await drive(lab, run.id);
    expect(done.state, done.outcomeReason ?? '').toBe(state);
    const db = lab.db();
    const plannerRuns = 1 + (outside ? 1 : replans);
    expect(transitions(db, run.id).filter(s => s === 'PLANNING')).toHaveLength(plannerRuns);
    const planners = listWorkers(db, { runId: run.id, role: 'planner' });
    expect(planners).toHaveLength(plannerRuns);
    if (outside) {
      expect(done.outcomeReason).toContain('outside the approved scope: README.md');
      expect(listWorkers(db, { runId: run.id, role: 'implementer' })).toHaveLength(2);
    }
    expect(listDecisions(db, run.id, { kind: 'repair.replanned' })).toHaveLength(replans);
    if (!replans) return;
    const brief = JSON.parse(readFileSync(join(lab.runDir(run.id), 'briefs/attempt-3.json'), 'utf8'));
    expect(brief.source).toBe('replan');
    expect(brief.brief.steps[0]).toMatchObject({ criterion: 'AC-1', path: 'src/server.ts', summary: 'Restore the 404 return first' });
    expect(brief.brief.constraints.attempts).toContainEqual(expect.objectContaining({ attempt: 2, failing_checks: ['unit'], fingerprints: expect.arrayContaining([expect.any(String)]) }));
    expect(brief.brief.constraints.attempts).toContainEqual(expect.objectContaining({ attempt: 1, failing_criteria: expect.arrayContaining(['AC-1']) }));
    expect(brief.brief.constraints.ruled_out).toContainEqual(expect.objectContaining({ statement: alternative.statement }));
    const plannerPrompt = readFileSync(join(planners[1]!.workerDir, 'prompt.md'), 'utf8');
    expect(plannerPrompt).toContain(alternative.statement);
    expect(plannerPrompt).toContain(brief.brief.constraints.attempts[0].fingerprints[0]);
    const implementation = listWorkers(db, { runId: run.id, role: 'implementer' }).at(-1)!;
    expect(readFileSync(join(implementation.workerDir, 'prompt.md'), 'utf8')).toContain('Restore the 404 return first');
    const contract = JSON.parse(done.contractJson!);
    expect(contract.acceptance_criteria[0].statement).toMatch(/unknown path/);
    expect(contract.allowed_paths).toEqual(['src/server.ts', 'tests/unit/**']);
    const charges = db.all<{ usd: number }>("SELECT json_extract(data_json, '$.charged_usd') AS usd FROM events WHERE run_id = ? AND type = 'budget.usage-charged' AND json_extract(data_json, '$.worker_id') = ?", run.id, planners[1]!.id);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.usd).toBeGreaterThan(0);
  }, 180_000);
});
