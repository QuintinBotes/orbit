import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { installDependencies, runBaseline } from '../../../src/evidence/baseline.ts';
import { listCheckRuns, listFailures } from '../../../src/evidence/store.ts';
import { processStartTime } from '../../../src/core/proc.ts';
import { systemClock } from '../../../src/core/clock.ts';
import { NoIsolation } from '../../../src/isolation/none.ts';
import { recordingIsolation } from './harness.ts';
import type { OrbitConfig } from '../../../src/policy/types.ts';
import { checkDef, makeRepo, makeRun, nodeCheck, sh, tempRoot, write, type TestRun } from '../../unit/evidence/fixtures.ts';
import { cleanupCandidateCheckout, materializeCandidate } from '../../../src/evidence/candidate.ts';

const npmProbe = (() => {
  try {
    return execFileSync('npm', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
})();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function baselineInput(t: ReturnType<typeof tempRoot>, repo: string, base: string, run: TestRun, over: Record<string, unknown> = {}) {
  return { db: run.db, run: { id: run.runId, policyHash: run.policyHash }, repoRoot: repo, baseRev: base, snapshot: run.snapshot, isolation: new NoIsolation(), runDir: run.runDir, clock: systemClock, pollMs: 20, killGraceMs: 500, homeDir: join(t.root, 'home'), ...over };
}

describe('runBaseline', () => {
  it('records pre-existing failures on the base revision and never blames them on the candidate', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [
      nodeCheck('lint', 'console.log("clean")'),
      nodeCheck('tests', 'console.error("Error: 2 tests were already broken"); process.exit(1)'),
      nodeCheck('extra', 'process.exit(1)', { mandatory: false }),
    ]);
    cleanups.push(() => run.db.close(), () => t.remove());

    const out = await runBaseline(baselineInput(t, r.repo, r.base, run));
    expect(out.reused).toBe(false);
    expect(out.report).toMatchObject({ schema: 'orbit.baseline/1', baseRevision: r.base, baseTree: r.baseTree, complete: true });
    expect(out.report.install.skipped).toBe(true);
    expect(out.report.checks.map((c) => [c.checkId, c.status, c.mandatory])).toEqual([['lint', 'PASSED', true], ['tests', 'FAILED', true]]);
    expect(out.report.failures).toHaveLength(1);
    expect(out.report.failures[0]).toMatchObject({ checkId: 'tests' });
    expect(out.report.failures[0]!.excerpt).toContain('2 tests were already broken');

    const onDisk = JSON.parse(readFileSync(join(run.runDir, 'baseline.json'), 'utf8'));
    expect(onDisk.failures[0].fingerprint).toBe(out.report.failures[0]!.fingerprint);
    const rows = listCheckRuns(run.db, { runId: run.runId, candidateId: null });
    expect(rows.map((x) => x.checkId).sort()).toEqual(['lint', 'tests']);
    expect(rows.every((x) => x.treeHash === r.baseTree && x.candidateId === null)).toBe(true);
    expect(out.results[0]!.binding.candidateId).toBe(`baseline:${r.baseTree}`);
    expect(listFailures(run.db, run.runId).map((f) => f.source)).toEqual(['baseline']);
    expect(run.db.get("SELECT 1 AS x FROM events WHERE type = 'baseline.recorded'")).toBeTruthy();
    // The throwaway checkout is gone.
    expect(sh(r.repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);

    const again = await runBaseline(baselineInput(t, r.repo, r.base, run));
    expect(again.reused).toBe(true);
    expect(again.report.failures).toEqual(out.report.failures);
    expect(listCheckRuns(run.db, { runId: run.runId })).toHaveLength(2);
  });

  it('runs the base revision\'s checks with the loopback permission their definitions carry', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [nodeCheck('serves', 'process.exit(0)', { local_binding: true }), nodeCheck('plain', 'process.exit(0)', { local_binding: false })]);
    cleanups.push(() => run.db.close(), () => t.remove());
    const isolation = recordingIsolation();
    await runBaseline(baselineInput(t, r.repo, r.base, run, { isolation }));
    expect(isolation.profiles.map((p) => p.allowLocalBinding).sort()).toEqual([false, true]);
  });

  it('runs only the requested checks and refuses ids the policy does not define', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [nodeCheck('a', ''), nodeCheck('b', 'process.exit(1)')]);
    cleanups.push(() => run.db.close(), () => t.remove());
    await expect(runBaseline(baselineInput(t, r.repo, r.base, run, { checkIds: ['ghost'] }))).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    const out = await runBaseline(baselineInput(t, r.repo, r.base, run, { checkIds: ['a'] }));
    expect(out.report.checks.map((c) => c.checkId)).toEqual(['a']);
    expect(out.report.failures).toEqual([]);
  });

  it('is not complete, and not reused, when a check could not run', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [checkDef('broken', { command: ['no-such-binary-acme'], mandatory: false })]);
    cleanups.push(() => run.db.close(), () => t.remove());
    const input = baselineInput(t, r.repo, r.base, run, { checkIds: ['broken'] });
    const out = await runBaseline(input);
    expect(out.report.checks[0]!.status).toBe('ERROR');
    // Issue #36: the planner must see this failed launch as a baseline failure so it can block a contract that requires
    // the check, rather than treating the missing row as a candidate-only problem.
    expect(out.report.failures).toEqual([expect.objectContaining({ checkId: 'broken' })]);
    expect(out.report.complete).toBe(false);
    expect((await runBaseline(input)).reused).toBe(false);
  });

  // Issue #33: the controller judges the baseline as it is recorded, so the file, the event and the gate say alike. A judgement
  // that throws records nothing, never an unjudged baseline that says "complete" (the inconsistency the issue is about): the
  // step's retry measures again, and its checkout is gone either way.
  it('records the baseline as the controller judged it, and nothing when the judgement throws', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [nodeCheck('lint', 'console.log("clean")')]);
    cleanups.push(() => run.db.close(), () => t.remove());
    await expect(
      runBaseline(
        baselineInput(t, r.repo, r.base, run, {
          settle: () => {
            throw new Error('the classification failed');
          },
        }),
      ),
    ).rejects.toThrow('the classification failed');
    expect(existsSync(join(run.runDir, 'baseline.json'))).toBe(false);
    expect(run.db.get("SELECT 1 AS x FROM events WHERE type = 'baseline.recorded'")).toBeUndefined();
    expect(sh(r.repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    const judged = await runBaseline(baselineInput(t, r.repo, r.base, run, { settle: (rep: { complete: boolean }) => ({ ...rep, complete: false }) }));
    expect(judged.reused).toBe(false);
    expect(JSON.parse(readFileSync(join(run.runDir, 'baseline.json'), 'utf8')).complete).toBe(false);
    const recorded = run.db.get<{ data_json: string }>("SELECT data_json FROM events WHERE type = 'baseline.recorded'");
    expect(JSON.parse(recorded!.data_json).complete).toBe(false);
  });

  // Issue #61: the cancellation is sent once the check is running, not after a fixed delay. On a loaded runner the
  // checkout and the steps before the first check can take longer than any fixed delay, and a cancellation that lands
  // before the first check starts is another case (the next test). The install step here takes longer than the delay
  // this test used to cancel at, so a cancellation at a fixed time would land before the check and find no check.
  it('stops a running check when cancelled and says the baseline is incomplete', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const started = join(t.root, 'check-started');
    const run = makeRun(t.root, r.repo, [nodeCheck('slow', 'require("fs").writeFileSync(process.env.STARTED, "x"); setInterval(()=>{},1000)', { timeout_seconds: 60, env: { STARTED: started } })], {
      configure: (c) => {
        c.dependencies.install_command = ['node', '-e', 'setTimeout(() => {}, 1500)'];
      },
    });
    cleanups.push(() => run.db.close(), () => t.remove());
    const ac = new AbortController();
    let settled = false;
    const cancelOnceRunning = (async () => {
      while (!settled && !existsSync(started)) await sleep(20);
      ac.abort();
    })();
    const out = await runBaseline(baselineInput(t, r.repo, r.base, run, { signal: ac.signal })).finally(() => (settled = true));
    await cancelOnceRunning;
    expect(out.results.map((x) => x.status)).toEqual(['CANCELLED']);
    expect(out.report.install).toMatchObject({ skipped: false, ok: true });
    expect(out.report.complete).toBe(false);
    expect(out.report.failures).toEqual([]);
  });

  // Issue #61: a cancellation can land before the first check starts. No check ran, so none is recorded, not even as
  // CANCELLED: a check row says a check was started. The baseline is recorded as incomplete, so it is never reused and
  // the next baseline runs every check.
  it('records no check when cancelled before the first check starts, and measures the baseline again next time', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [nodeCheck('lint', 'console.log("clean")')]);
    cleanups.push(() => run.db.close(), () => t.remove());
    const ac = new AbortController();
    ac.abort();
    const out = await runBaseline(baselineInput(t, r.repo, r.base, run, { signal: ac.signal }));
    expect(out.results).toEqual([]);
    expect(out.report).toMatchObject({ checkIds: ['lint'], checks: [], failures: [], complete: false });
    expect(listCheckRuns(run.db, { runId: run.runId })).toEqual([]);
    expect(JSON.parse(readFileSync(join(run.runDir, 'baseline.json'), 'utf8')).complete).toBe(false);
    const recorded = run.db.get<{ data_json: string }>("SELECT data_json FROM events WHERE type = 'baseline.recorded'");
    expect(JSON.parse(recorded!.data_json)).toMatchObject({ failures: [], complete: false });
    expect(sh(r.repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);

    const again = await runBaseline(baselineInput(t, r.repo, r.base, run));
    expect(again.reused).toBe(false);
    expect(again.results.map((x) => [x.checkId, x.status])).toEqual([['lint', 'PASSED']]);
    expect(again.report.complete).toBe(true);
  });

  // ADR 0012: a check the contract requires that PREFLIGHT did not run is run on the base revision later, and added.
  it('an amendment adds the checks it runs to the recorded baseline, failures of optional checks included, and keeps the rest', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [
      nodeCheck('lint', 'console.log("clean")'),
      nodeCheck('tests', 'console.error("Error: 2 tests were already broken"); process.exit(1)'),
      nodeCheck('extra', 'console.error("extra: 1 problem"); process.exit(1)', { mandatory: false }),
      nodeCheck('docs', 'console.log("docs ok")', { mandatory: false }),
    ]);
    cleanups.push(() => run.db.close(), () => t.remove());
    await expect(runBaseline(baselineInput(t, r.repo, r.base, run, { checkIds: ['extra'], amend: { stage: 'PLANNING' } }))).rejects.toMatchObject({ code: 'INTERNAL' });

    const first = await runBaseline(baselineInput(t, r.repo, r.base, run));
    expect(first.report.checkIds).toEqual(['lint', 'tests']);
    const out = await runBaseline(baselineInput(t, r.repo, r.base, run, { checkIds: ['extra', 'docs'], amend: { stage: 'PLANNING' } }));
    expect(out.reused).toBe(false);
    expect(out.report.checkIds).toEqual(['docs', 'extra', 'lint', 'tests']);
    expect(out.report.checks.map((c) => [c.checkId, c.status, c.mandatory])).toEqual([['lint', 'PASSED', true], ['tests', 'FAILED', true], ['extra', 'FAILED', false], ['docs', 'PASSED', false]]);
    // The contract requires the amended checks, so a failure of one the policy does not mark mandatory is recorded too.
    expect(out.report.failures.map((f) => f.checkId)).toEqual(['tests', 'extra']);
    expect(out.report.complete).toBe(true);
    expect(out.report.recordedAt).toBe(first.report.recordedAt);
    expect(out.report.amendments).toEqual([{ checkIds: ['docs', 'extra'], stage: 'PLANNING', recordedAt: expect.any(Number) }]);
    // Returned, not written: the caller writes it once it has classified the amended checks.
    expect(JSON.parse(readFileSync(join(run.runDir, 'baseline.json'), 'utf8'))).toEqual(first.report);
    // PREFLIGHT's checks ran once; the amended ones once each.
    expect(listCheckRuns(run.db, { runId: run.runId, candidateId: null, rootsOnly: true }).map((x) => x.checkId).sort()).toEqual(['docs', 'extra', 'lint', 'tests']);
    expect(run.db.get("SELECT 1 AS x FROM events WHERE type = 'baseline.amended'")).toBeTruthy();
    expect(sh(r.repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
  });

  it('rejects a tampered snapshot and a bad revision', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const run = makeRun(t.root, r.repo, [nodeCheck('a', '')]);
    cleanups.push(() => run.db.close(), () => t.remove());
    const bad = JSON.parse(JSON.stringify(run.snapshot));
    bad.config.checks.a.command = ['sh', '-c', 'echo pwned'];
    await expect(runBaseline(baselineInput(t, r.repo, r.base, run, { snapshot: bad }))).rejects.toMatchObject({ code: 'POLICY_TAMPERED' });
    await expect(runBaseline(baselineInput(t, r.repo, 'nope', run))).rejects.toMatchObject({ code: 'GIT_FAILED' });
  });
});

describe.skipIf(!npmProbe)(npmProbe ? 'dependency install from the lockfile' : 'dependency install skipped: npm is not available', () => {
  /** A project with one local tarball dependency whose postinstall leaves a marker, and a real package-lock.json. */
  function npmProject(root: string) {
    const files: Record<string, string> = {};
    const vendor = join(root, 'pkgsrc');
    write(join(vendor, 'package.json'), JSON.stringify({ name: 'acme-local', version: '1.0.0', main: 'index.js', scripts: { postinstall: "node -e \"require('fs').writeFileSync('postinstall-ran','x')\"" } }));
    write(join(vendor, 'index.js'), 'module.exports = 42;\n');
    const npmEnv = { PATH: process.env.PATH ?? '', HOME: join(root, 'npmhome'), npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };
    mkdirSync(npmEnv.HOME, { recursive: true });
    const tgz = execFileSync('npm', ['pack', '--silent', '--pack-destination', root], { cwd: vendor, env: npmEnv, encoding: 'utf8' }).trim();
    const project = join(root, 'project');
    write(join(project, 'package.json'), JSON.stringify({ name: 'acme-app', version: '1.0.0', private: true, dependencies: { 'acme-local': 'file:./vendor/acme-local-1.0.0.tgz' } }));
    write(join(project, 'vendor', tgz), '');
    execFileSync('cp', [join(root, tgz), join(project, 'vendor', tgz)]);
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--offline'], { cwd: project, env: npmEnv, stdio: 'ignore' });
    for (const f of ['package.json', 'package-lock.json']) files[f] = readFileSync(join(project, f), 'utf8');
    files[`vendor/${tgz}`] = '';
    return { project, tgz, files };
  }

  async function installIn(scripts: OrbitConfig['dependencies']['install_scripts'], allowlist: string[]) {
    const t = tempRoot();
    cleanups.push(() => t.remove());
    const { project, tgz } = npmProject(t.root);
    // Track the project as a repository so the checkout is a real candidate checkout.
    const { sh: git } = await import('../../unit/evidence/fixtures.ts');
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'init');
    expect(existsSync(join(project, 'vendor', tgz))).toBe(true);
    const run = makeRun(t.root, project, [nodeCheck('probe', 'console.log("dep=" + require("acme-local"))')], {
      configure: (c) => {
        c.dependencies.install_scripts = scripts;
        c.dependencies.install_script_allowlist = allowlist;
      },
    });
    cleanups.push(() => run.db.close());
    const base = git(project, 'rev-parse', 'HEAD').trim();
    const baseTree = git(project, 'rev-parse', 'HEAD^{tree}').trim();
    const dir = await materializeCandidate(project, base, join(t.root, 'co'), { readOnly: false });
    cleanups.push(() => cleanupCandidateCheckout(project, dir));
    const outcome = await installDependencies({
      db: run.db, run: { id: run.runId, policyHash: run.policyHash }, snapshot: run.snapshot, isolation: new NoIsolation(),
      checkoutDir: dir, runDir: run.runDir, clock: systemClock, pollMs: 20, killGraceMs: 500, homeDir: join(t.root, 'home'), baseTree,
    });
    const marker = join(dir, 'node_modules', 'acme-local', 'postinstall-ran');
    return { outcome, marker, dir, run, t, project };
  }

  it('installs from the lockfile with scripts denied by default', async () => {
    const { outcome, marker, dir } = await installIn('deny', []);
    expect(outcome).toMatchObject({ skipped: false, ok: true });
    expect(outcome.results.map((r) => r.command)).toEqual([['npm', 'ci', '--ignore-scripts']]);
    expect(readFileSync(join(dir, 'node_modules', 'acme-local', 'index.js'), 'utf8')).toContain('42');
    expect(existsSync(marker)).toBe(false);
  });

  it('lets scripts run only when policy allows them', async () => {
    const { outcome, marker } = await installIn('allow', []);
    expect(outcome.results.map((r) => r.command)).toEqual([['npm', 'ci']]);
    expect(existsSync(marker)).toBe(true);
  });

  it('runs scripts of allowlisted packages only, after an install that ran none', async () => {
    const { outcome, marker } = await installIn('deny-unless-allowlisted', ['acme-local']);
    expect(outcome.ok).toBe(true);
    expect(outcome.results.map((r) => r.command)).toEqual([['npm', 'ci', '--ignore-scripts'], ['npm', 'rebuild', 'acme-local']]);
    expect(existsSync(marker)).toBe(true);
    const none = await installIn('deny-unless-allowlisted', []);
    expect(none.outcome.results.map((r) => r.command)).toEqual([['npm', 'ci', '--ignore-scripts']]);
    expect(existsSync(none.marker)).toBe(false);
  });

  it('reports a failed install and runs no baseline checks on top of it', async () => {
    const t = tempRoot();
    cleanups.push(() => t.remove());
    const { project } = npmProject(t.root);
    writeFileSync(join(project, 'package-lock.json'), '{ not json');
    sh(project, 'init', '-q', '-b', 'main');
    sh(project, 'add', '-A');
    sh(project, 'commit', '-qm', 'broken lock');
    const run = makeRun(t.root, project, [nodeCheck('probe', 'console.log("ran")')]);
    cleanups.push(() => run.db.close());
    const out = await runBaseline(baselineInput(t, project, sh(project, 'rev-parse', 'HEAD').trim(), run));
    expect(out.report.install).toMatchObject({ skipped: false, ok: false });
    expect(out.report.checks).toEqual([]);
    expect(out.report.complete).toBe(false);
    expect(listFailures(run.db, run.runId).map((f) => f.source)).toEqual(['install']);
  });

  it('runs the baseline checks against the installed tree', async () => {
    const t = tempRoot();
    cleanups.push(() => t.remove());
    const { project } = npmProject(t.root);
    sh(project, 'init', '-q', '-b', 'main');
    sh(project, 'add', '-A');
    sh(project, 'commit', '-qm', 'init');
    const run = makeRun(t.root, project, [nodeCheck('probe', 'console.log("dep=" + require("acme-local"))')]);
    cleanups.push(() => run.db.close());
    const out = await runBaseline(baselineInput(t, project, sh(project, 'rev-parse', 'HEAD').trim(), run));
    expect(out.report.install).toMatchObject({ skipped: false, ok: true });
    expect(out.report.checks[0]).toMatchObject({ checkId: 'probe', status: 'PASSED' });
    expect(readFileSync(out.results[0]!.logPath, 'utf8')).toContain('dep=42');
    expect(out.report.complete).toBe(true);
  });

  // ADR 0012: an amendment runs in a fresh checkout of the base revision, where the install PREFLIGHT recorded never ran.
  it('installs again in an amendment\'s own checkout before it runs a check there', async () => {
    const t = tempRoot();
    cleanups.push(() => t.remove());
    const { project } = npmProject(t.root);
    sh(project, 'init', '-q', '-b', 'main');
    sh(project, 'add', '-A');
    sh(project, 'commit', '-qm', 'init');
    const run = makeRun(t.root, project, [nodeCheck('probe', 'console.log("dep=" + require("acme-local"))'), nodeCheck('later', 'console.log("later=" + require("acme-local"))', { mandatory: false })]);
    cleanups.push(() => run.db.close());
    const head = sh(project, 'rev-parse', 'HEAD').trim();
    expect((await runBaseline(baselineInput(t, project, head, run))).report.checks[0]).toMatchObject({ checkId: 'probe', status: 'PASSED' });
    const out = await runBaseline(baselineInput(t, project, head, run, { checkIds: ['later'], amend: { stage: 'VERIFYING' } }));
    expect(out.report.install).toMatchObject({ skipped: false, ok: true });
    expect(out.report.checks.map((c) => [c.checkId, c.status])).toEqual([['probe', 'PASSED'], ['later', 'PASSED']]);
    expect(readFileSync(out.results[0]!.logPath, 'utf8')).toContain('later=42');
    expect(listCheckRuns(run.db, { runId: run.runId, candidateId: null, checkId: 'orbit-install', rootsOnly: true })).toHaveLength(2);
  });

  // A resumed PREFLIGHT runs a check it classified again (ADR 0010) in a fresh checkout too, which the recorded install never touched.
  it('installs again when a resumed baseline runs a classified check again', async () => {
    const t = tempRoot();
    cleanups.push(() => t.remove());
    const { project } = npmProject(t.root);
    sh(project, 'init', '-q', '-b', 'main');
    sh(project, 'add', '-A');
    sh(project, 'commit', '-qm', 'init');
    const flag = join(t.root, 'environment-refused');
    writeFileSync(flag, 'x');
    const run = makeRun(t.root, project, [nodeCheck('probe', 'require("acme-local"); if (require("fs").existsSync(process.env.REFUSED)) { console.error("refused"); process.exit(1); } console.log("ok")', { env: { REFUSED: flag } })]);
    cleanups.push(() => run.db.close());
    const head = sh(project, 'rev-parse', 'HEAD').trim();
    const first = await runBaseline(baselineInput(t, project, head, run));
    expect(first.report.failures.map((f) => f.checkId)).toEqual(['probe']);
    // What PREFLIGHT leaves when it blocks on an environment failure: the failure classified, the baseline incomplete.
    writeFileSync(join(run.runDir, 'baseline.json'), JSON.stringify({ ...first.report, complete: false, failures: first.report.failures.map((f) => ({ ...f, classification: 'environment' })) }));
    execFileSync('rm', [flag]);
    const again = await runBaseline(baselineInput(t, project, head, run));
    expect(again.report.checks.map((c) => [c.checkId, c.status])).toEqual([['probe', 'PASSED']]);
    expect(listCheckRuns(run.db, { runId: run.runId, candidateId: null, checkId: 'orbit-install', rootsOnly: true })).toHaveLength(2);
  });
});

describe('shared measurements (#267)', () => {
  it('concurrent runs measure once, keep their own policy binding and name the measuring run', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const checks = [nodeCheck('unit', 'setTimeout(() => console.log("done"), 150)')];
    const first = makeRun(t.root, r.repo, checks, { runId: 'orb-first' });
    const second = makeRun(t.root, r.repo, checks, { runId: 'orb-second' });
    cleanups.push(() => first.db.close(), () => second.db.close(), () => t.remove());
    const outcomes = await Promise.all([first, second].map(run => runBaseline(baselineInput(t, r.repo, r.base, run))));
    const measured = outcomes.find(o => !o.reused)!;
    const reused = outcomes.find(o => o.reused);
    expect(reused?.report).toMatchObject({ complete: true, reusedFrom: { runId: measured.report.runId, policyHash: measured.report.policyHash } });
    const consumer = measured.report.runId === first.runId ? second : first;
    expect(reused!.report.policyHash).toBe(consumer.policyHash);
    expect(reused!.report.runId).toBe(consumer.runId);
    expect(first.policyHash).not.toBe(second.policyHash);
    expect(listCheckRuns(consumer.db, {runId: consumer.runId})).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(consumer.runDir, 'baseline.json'), 'utf8'))).toEqual(reused!.report);
    expect(consumer.db.get("SELECT 1 FROM events WHERE run_id = ? AND type = 'baseline.reused'", consumer.runId)).toBeTruthy();
  });

  it('replaces a cancelled, incomplete, damaged, or abandoned measurement', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const defs = [nodeCheck('unit', 'console.log("passed")')];
    cleanups.push(() => t.remove());
    const input = (id: string) => {
      const run = makeRun(t.root, r.repo, defs, { runId: id });
      cleanups.unshift(() => run.db.close());
      return baselineInput(t, r.repo, r.base, run);
    };
    const cancelled = input('orb-cancelled');
    const aborted = await runBaseline({ ...cancelled, signal: AbortSignal.abort() });
    expect(aborted.report.complete).toBe(false);
    expect(cancelled.db.get('SELECT 1 FROM baseline_measurements')).toBeUndefined();
    const first = input('orb-measured');
    expect((await runBaseline(first)).reused).toBe(false);
    writeFileSync(join(first.runDir, 'baseline.json'), '{"complete":true}');
    const second = input('orb-recovered');
    expect((await runBaseline(second)).reused).toBe(false);
    // A controller that disappeared after claiming left an unpublished row.
    second.db.run('UPDATE baseline_measurements SET digest = NULL, pid = ?, proc_start = ?', process.pid, 'previous incarnation');
    const third = input('orb-reclaimed');
    const recovered = await runBaseline(third);
    expect(recovered.reused).toBe(false);
    expect(recovered.results.map(c => c.status)).toEqual(['PASSED']);
  });

  it('cancels a waiting consumer without taking the live producer’s claim', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const defs = [nodeCheck('unit', 'process.exit(0)')];
    const owner = makeRun(t.root, r.repo, defs, { runId: 'orb-owner' });
    const waiter = makeRun(t.root, r.repo, defs, { runId: 'orb-waiter' });
    cleanups.push(() => owner.db.close(), () => waiter.db.close(), () => t.remove());
    await runBaseline(baselineInput(t, r.repo, r.base, owner));
    owner.db.run('UPDATE baseline_measurements SET digest = NULL, pid = ?, proc_start = ?', process.pid, processStartTime(process.pid));
    const outcome = runBaseline(baselineInput(t, r.repo, r.base, waiter));
    while (!waiter.db.get("SELECT 1 FROM events WHERE run_id = ? AND type = 'baseline.waiting'", waiter.runId)) await sleep(10);
    waiter.db.run('UPDATE runs SET cancel_requested = 1 WHERE id = ?', waiter.runId);
    expect((await outcome).report.complete).toBe(false);
    expect(waiter.db.get('SELECT run_id, digest FROM baseline_measurements')).toEqual({ run_id: owner.runId, digest: null });
    expect(listCheckRuns(waiter.db, { runId: waiter.runId })).toEqual([]);
  });

  it('measures again for a different selection, policy, or base commit', async () => {
    const t = tempRoot();
    const r = makeRepo(t.root);
    const defs = [nodeCheck('a', 'process.exit(0)'), nodeCheck('b', 'process.exit(0)')];
    const measure = async (id: string, checkIds: string[], changedPolicy = false) => {
      const run = makeRun(t.root, r.repo, defs, { runId: id, configure(c) { if (changedPolicy) c.repository.allow_dirty_start = true; } });
      cleanups.unshift(() => run.db.close());
      return runBaseline(baselineInput(t, r.repo, 'HEAD', run, { checkIds }));
    };
    cleanups.push(() => t.remove());
    expect((await measure('orb-one', ['a'])).reused).toBe(false);
    expect((await measure('orb-two', ['a','b'])).reused).toBe(false);
    expect((await measure('orb-three', ['a'], true)).reused).toBe(false);
    sh(r.repo, 'commit', '--allow-empty', '-m', 'new commit with the same tree');
    expect((await measure('orb-four', ['a'])).reused).toBe(false);
  });
});
