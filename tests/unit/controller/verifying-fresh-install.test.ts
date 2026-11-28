// Issue #133: a recorded dependency install is reused only in the checkout it ran in. Its value is the untracked state
// it leaves there, so a checkout materialized again (a VERIFYING retry, `orbit verify`) installs again. Real checks run
// under isolation none in a real repository; the install leaves an ignored marker directory a check looks for.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyCandidate } from '../../../src/cli/commands/verify.ts';
import { step } from '../../../src/controller/steps/index.ts';
import { checkRunnerFor, runWorktreeRoot } from '../../../src/controller/context.ts';
import { installDependencies } from '../../../src/evidence/baseline.ts';
import { cleanupCandidateCheckout, materializeCandidate, snapshotCandidate } from '../../../src/evidence/candidate.ts';
import { INSTALL_CHECK_ID, WORKTREE_INSTALL_IDS } from '../../../src/evidence/runner.ts';
import { getCandidate, listCheckRuns } from '../../../src/evidence/store.ts';
import { defaultCheck } from '../../../src/policy/config.ts';
import { giveRepository, makeUnitLab, pacedClock, setContract, type UnitLab } from './coverage-helpers.ts';

const labs: UnitLab[] = [];
afterEach(() => {
  for (const l of labs.splice(0)) l.cleanup();
});

const sh = (script: string): string[] => ['sh', '-c', script];

async function installLab(checks: Record<string, string>): Promise<UnitLab> {
  const lab = makeUnitLab({
    path: ['PREFLIGHT', 'CONTRACTING', 'PLANNING', 'IMPLEMENTING', 'VERIFYING'],
    tweak: (c) => {
      c.dependencies.install_command = sh('mkdir -p apps/deps');
      c.checks = Object.fromEntries(Object.entries(checks).map(([id, script]) => [id, { ...defaultCheck(id), command: sh(script), timeout_seconds: 60 }]));
    },
  });
  // The runner supervises real check processes: pace the lab clock so simulated time cannot pass a check's timeout
  // before the check has exited (issue #129). Unpaced, a slow machine recorded the marker check as TIMEOUT (#262).
  lab.clock.sleep = pacedClock(lab.clock).sleep;
  labs.push(lab);
  const { base, worktree } = await giveRepository(lab, { 'apps/calc.mjs': 'export const add = (a, b) => a + b;\n', 'apps/.gitignore': 'deps/\n', 'tests/add.test.mjs': 'export {};\n' });
  const ids = Object.keys(checks);
  setContract(lab, { baseline_revision: base, required_check_ids: ids, acceptance_criteria: [{ id: 'AC-1', statement: 'mul(a, b) returns the product', proof: ['the checks pass'], mandatory: true, check_ids: ids }] });
  writeFileSync(join(worktree, 'apps/calc.mjs'), 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n');
  await snapshotCandidate({ db: lab.db, clock: lab.clock, repoRoot: lab.repo, worktree, runId: lab.runId, baseRev: base, attempt: 1, workerId: null });
  return lab;
}

const rows = (lab: UnitLab, checkId: string) => listCheckRuns(lab.db, { runId: lab.runId, checkId }).filter((r) => r.candidateId !== null);
const installRoots = (lab: UnitLab) => rows(lab, INSTALL_CHECK_ID).filter((r) => r.rerunOf === null);

describe('a dependency install in a checkout materialized again (#133)', () => {
  it('a VERIFYING retry after a check rewrote a tracked file installs again before the other checks run', async () => {
    const lab = await installLab({ mutate: 'echo "// rewritten" >> apps/calc.mjs', marker: 'test -d apps/deps' });
    const first = await step(lab.deps, lab.runId, new AbortController().signal);
    expect(first).toMatchObject({ progressed: false, waiting: expect.stringContaining('STALE_EVIDENCE') });
    expect(installRoots(lab)).toHaveLength(1);
    expect(rows(lab, 'marker')).toHaveLength(0);

    await step(lab.deps, lab.runId, new AbortController().signal);
    // The install runs again, then the same tracked rewrite invalidates the new check result.
    expect(rows(lab, 'mutate').map((r) => r.voided)).toEqual([true, true]);
    expect(rows(lab, 'marker')).toHaveLength(0);
    expect(installRoots(lab).map((r) => r.status)).toEqual(['PASSED', 'PASSED']);
  }, 120_000);

  it('orbit verify after the controller recorded an install runs the install again in its own checkout', async () => {
    const lab = await installLab({ marker: 'test -d apps/deps' });
    await step(lab.deps, lab.runId, new AbortController().signal);
    expect(installRoots(lab)).toHaveLength(1);
    expect(rows(lab, 'marker').map((r) => r.status)).toEqual(['PASSED']);

    const out = await verifyCandidate(lab.ctx());
    expect(installRoots(lab).map((r) => r.status)).toEqual(['PASSED', 'PASSED']);
    // The report reads the newest install, not the set-aside one.
    const newest = installRoots(lab).at(-1)!;
    const reported = out.report.checks.find((c) => c.id === INSTALL_CHECK_ID)!;
    expect(reported.status).toBe('PASSED');
    expect(newest.logPath!.endsWith(reported.log)).toBe(true);
    expect(reported.log).toMatch(/orbit-install~1\.log$/);
  }, 120_000);
  it('a restart after the replacement checkout was made, but before its install was recorded, installs there', async () => {
    const lab = await installLab({ mutate: 'echo "// rewritten" >> apps/calc.mjs', marker: 'test -d apps/deps' });
    await step(lab.deps, lab.runId, new AbortController().signal);
    expect(installRoots(lab).map((r) => r.status)).toEqual(['PASSED']);
    // What the retry did before the controller died: it replaced the rewritten checkout with a clean one.
    const ctx = lab.ctx();
    const dir = join(runWorktreeRoot(ctx), `check-${ctx.candidate!.seq}`);
    await cleanupCandidateCheckout(lab.repo, dir);
    await materializeCandidate(lab.repo, getCandidate(lab.db, ctx.candidate!.id).commitSha, dir, { readOnly: false });

    await step(lab.deps, lab.runId, new AbortController().signal);
    expect(rows(lab, 'mutate').map((r) => r.voided)).toEqual([true, true]);
    expect(rows(lab, 'marker')).toHaveLength(0);
    expect(installRoots(lab).map((r) => r.status)).toEqual(['PASSED', 'PASSED']);
  }, 120_000);

  it('orbit verify on a run that SUCCEEDED gives a verdict and installs in its own checkout', async () => {
    const lab = await installLab({ marker: 'test -d apps/deps' });
    await step(lab.deps, lab.runId, new AbortController().signal);
    lab.db.run("UPDATE runs SET state = 'SUCCEEDED' WHERE id = ?", lab.runId);

    const out = await verifyCandidate(lab.ctx());
    expect(out.report.checks.map((c) => [c.id, c.status])).toEqual([['marker', 'PASSED'], [INSTALL_CHECK_ID, 'PASSED']]);
    const roots = installRoots(lab);
    expect(roots.map((r) => r.status)).toEqual(['PASSED', 'PASSED']);
    expect(roots[1]!.cwd).toContain(`verify-${out.candidateSeq}`);
    // The marker check's pass is reused as recorded: only the install is bound to its checkout.
    expect(rows(lab, 'marker')).toHaveLength(1);
  }, 120_000);

  // Issue #132: the install PREFLIGHT runs in the implementer's worktree is bound to that worktree the same way.
  it('an implementer worktree made again at the same path installs again instead of reusing the old pass', async () => {
    const lab = await installLab({ marker: 'test -d apps/deps' });
    const { worktreePath, baseRevision, baseTree } = lab.ctx().run;
    const install = () => installDependencies({ ...checkRunnerFor(lab.ctx()), checkoutDir: worktreePath!, worktreeTree: baseTree! });
    const roots = () => listCheckRuns(lab.db, { runId: lab.runId, checkId: WORKTREE_INSTALL_IDS[INSTALL_CHECK_ID]! }).filter((r) => r.rerunOf === null);
    // installLab left the candidate's edit in the worktree; at PREFLIGHT it holds the base tree.
    writeFileSync(join(worktreePath!, 'apps/calc.mjs'), 'export const add = (a, b) => a + b;\n');
    expect((await install()).ok).toBe(true);
    expect((await install()).ok).toBe(true);
    expect(roots()).toHaveLength(1);

    await cleanupCandidateCheckout(lab.repo, worktreePath!);
    await materializeCandidate(lab.repo, baseRevision!, worktreePath!, { readOnly: false });
    expect(existsSync(join(worktreePath!, 'apps/deps'))).toBe(false);
    expect((await install()).ok).toBe(true);
    expect(roots().map((r) => r.status)).toEqual(['PASSED', 'PASSED']);
    expect(existsSync(join(worktreePath!, 'apps/deps'))).toBe(true);
  }, 120_000);
});
