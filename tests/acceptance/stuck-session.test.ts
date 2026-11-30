/**
 * Issue #320: a worker session the guard hook ends for repeating itself. AC-2 (integration): the fake Claude CLI writes
 * the transcript of a session the hook ended (the fake runs no hooks, so the scenario carries the denials the hook gives;
 * tests/unit/policy/guard-hook.test.ts proves the hook gives them), and the controller records the session as stuck with
 * a `worker.stuck` event naming the pattern. AC-4: the stuck session is not charged as an implementation attempt of its
 * own; the next session of the attempt continues in the same worktree with the pattern in its brief.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkers } from '../../src/storage/workers.ts';
import { drive, makeLab, startLabRun, writeScenario, type Lab } from './helpers/lab.ts';
import { GOAL, GOOD_IMPLEMENTATION, scenario } from './helpers/scenarios.ts';

const labs: Lab[] = [];
afterEach(() => labs.splice(0).forEach((l) => l.close()));

const check = { command: 'npx vitest run' };
/** Four identical failing runs, then the hook's repeat denial, a denied retry, and the denial that ends the session. */
const STUCK_SESSION = {
  calls: [
    ...Array.from({ length: 4 }, () => ({ name: 'Bash', input: check, result: '1 failed', isError: true })),
    { name: 'Bash', input: check, result: 'Orbit stuck (repeat): this exact call already ran 4 times in a row with the same result.', isError: true },
    { name: 'Bash', input: check, result: 'Orbit stuck (denied-retry): this exact call was already denied, final.', isError: true },
    { name: 'Bash', input: check, result: 'Orbit stuck, session ended (denied-retry): 3 calls in a row were denied, so Orbit ends this session.', isError: true },
  ],
  outcome: 'hook_stopped',
};

describe('stuck sessions (issue #320)', () => {
  it('AC-2 and AC-4: a session the hook ended as stuck is recorded with its pattern, is not an attempt, and the next session is told', async () => {
    const l = makeLab();
    labs.push(l);
    writeScenario(l, scenario({ implementer: [STUCK_SESSION, GOOD_IMPLEMENTATION()] }));
    const run = startLabRun(l, GOAL);
    const done = await drive(l, run.id);
    expect(done.state, done.outcomeReason ?? '').toBe('SUCCEEDED');

    const implementers = listWorkers(l.db(), { runId: run.id }).filter((w) => w.role === 'implementer');
    expect(implementers.map((w) => [w.attempt, w.purpose])).toEqual([
      [1, 'implement:1#1'],
      [1, 'implement:1#2'],
    ]);
    expect(implementers[0]!.resultStatus).toBe('failed');
    expect(JSON.parse(l.db().get<{ r: string }>('SELECT result_json AS r FROM workers WHERE id = ?', implementers[0]!.id)!.r)).toMatchObject({ reason: 'stuck', stuck: 'denied-retry' });
    const events = l.db().all<{ data_json: string }>("SELECT data_json FROM events WHERE run_id = ? AND type = 'worker.stuck'", run.id).map((e) => JSON.parse(e.data_json) as Record<string, unknown>);
    expect(events).toEqual([expect.objectContaining({ worker_id: implementers[0]!.id, role: 'implementer', attempt: 1, pattern: 'denied-retry' })]);

    // Not charged as an attempt: one attempt, one candidate, no diagnosis of the stuck session's tree.
    expect(l.db().get<{ used: number }>("SELECT used FROM budget_counters WHERE run_id = ? AND counter = 'implementation_attempts'", run.id)!.used).toBe(1);
    expect(l.db().all('SELECT id FROM candidates WHERE run_id = ?', run.id)).toHaveLength(1);
    expect(listWorkers(l.db(), { runId: run.id }).filter((w) => w.role === 'verifier')).toEqual([]);
    const prompt = readFileSync(join(implementers[1]!.workerDir, 'prompt.md'), 'utf8');
    expect(prompt).toContain('An earlier session of this attempt was stopped as stuck (denied-retry)');
    expect(prompt).toContain('Do not repeat that call or work around a denial');
  }, 240_000);
});
