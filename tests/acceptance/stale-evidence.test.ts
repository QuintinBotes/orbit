/**
 * Issue #278: after a check rewrote a tracked file and the tree guard voided the set's results
 * (STALE_EVIDENCE), PREFLIGHT's bounded retry ran no check at all — the recorded results the error
 * had just voided were reused on the fresh checkout, so the baseline passed on the second try.
 * A rewriting check must keep failing the step, naming itself and the files, serially and in a
 * parallel set; the voided check runs stay marked unusable.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { defaultCheck } from '../../src/policy/config.ts';
import type { OrbitConfig } from '../../src/policy/types.ts';
import { listCheckRuns } from '../../src/evidence/store.ts';
import { listWorkers } from '../../src/storage/workers.ts';
import { drive, makeLab, READY, startLabRun, writeScenario, type Lab } from './helpers/lab.ts';
import { GOAL, GOOD_IMPLEMENTATION, scenario } from './helpers/scenarios.ts';
import { assertRunInvariants, transitions } from './helpers/invariants.ts';

const labs: Lab[] = [];
afterEach(() => labs.splice(0).forEach((l) => l.close()));
function lab(opts: Parameters<typeof makeLab>[0] = {}): Lab {
  const l = makeLab(opts);
  labs.push(l);
  return l;
}

/** Replace the demo's checks with a tracked-file rewriter in front of two ordinary checks. */
function rewritingChecks(parallelism: number): (c: OrbitConfig) => void {
  return (c) => {
    c.checks = {
      fmt: { ...defaultCheck('fmt'), command: ['sh', '-c', 'sleep 1; echo rewritten >> README.md'], category: 'build', timeout_seconds: 120 },
      slow2: { ...defaultCheck('slow2'), command: ['sh', '-c', 'sleep 2'], category: 'build', timeout_seconds: 120 },
      slow3: { ...defaultCheck('slow3'), command: ['sh', '-c', 'sleep 2'], category: 'build', timeout_seconds: 120 },
    };
    c.verification = { ...c.verification, check_parallelism: parallelism };
  };
}

describe.skipIf(!READY)('acceptance: a check that rewrites a tracked file never passes on the retry (issue #278)', () => {
  for (const parallelism of [1, 2]) {
    it(`PREFLIGHT ends BLOCKED naming the check and the file, with check_parallelism ${parallelism}`, async () => {
      const l = lab({ tweak: rewritingChecks(parallelism) });
      writeScenario(l, scenario({ implementer: [GOOD_IMPLEMENTATION()] }));
      const run = startLabRun(l, GOAL);
      const done = await drive(l, run.id);
      const db = l.db();

      expect(done.state, done.outcomeReason ?? '').toBe('BLOCKED');
      expect(transitions(db, run.id)).toEqual(['PREFLIGHT', 'BLOCKED']);
      expect(done.outcomeReason).toContain('STALE_EVIDENCE');
      expect(done.outcomeReason).toContain('tracked files changed: README.md');
      if (parallelism === 1) expect(done.outcomeReason).toContain('check fmt rewrote');
      else expect(done.outcomeReason).toMatch(/\bfmt\b/);
      // No session was started for a baseline that never passed.
      expect(listWorkers(db, { runId: run.id })).toEqual([]);
      // The results measured on the voided checkout are marked unusable, and the checks really ran
      // again on the retry (more than one fmt attempt across the step's tries).
      const rows = listCheckRuns(db, { runId: run.id, candidateId: null, checkId: 'fmt' });
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.every((r) => r.voided)).toBe(true);
      assertRunInvariants(l, run.id);
    }, 240_000);
  }
});
