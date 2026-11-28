import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shimPath } from '../../../src/evidence/check-shim.ts';
import { markCheckRunning, planCheckRun } from '../../../src/evidence/store.ts';
import { probeRecords } from '../../../src/evidence/fail-before.ts';
import { acquireLease, getRun, markProgress, setPaused } from '../../../src/controller/run-store.ts';
import { getWorker, markWorkerRunning, planWorker } from '../../../src/storage/workers.ts';
import { heartbeatController, registerController, getController } from '../../../src/storage/controllers.ts';
import { DEFAULT_WATCHDOG, watchdogLoop, watchdogTick } from '../../../src/recovery/watchdog.ts';
import { counters, eventTypes, makeRun, setup } from './helpers.ts';

const MIN = 60_000;
const common = { adapters: {}, workerActivityAt: () => null, config: { graceMs: 50 } };

describe('watchdog', () => {
  it('leaves a run alone while it is within its step timeout and has recent progress', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1');
    clock.advance(5 * MIN);
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common });
    expect(rep.findings).toEqual([]);
    expect(getRun(db, 'r1').state).toBe('IMPLEMENTING');
  });

  it('reports a stall once per quiet period, without changing the run', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1');
    clock.advance(DEFAULT_WATCHDOG.stallMs + MIN);
    const first = await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common });
    expect(first.findings).toMatchObject([{ kind: 'stalled-run', runId: 'r1', action: null }]);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toEqual([]);
    expect(getRun(db, 'r1').state).toBe('IMPLEMENTING');
    expect(eventTypes(db, 'r1')).toContain('watchdog.stall');
    // Progress ends the quiet period; a later stall is reported afresh.
    clock.advance(MIN);
    markProgress(db, 'r1', 'fixed_checks', {}, clock);
    clock.advance(DEFAULT_WATCHDOG.stallMs + MIN);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toHaveLength(1);
  });

  it('abandons a stuck step it owns: workers stopped, run RECOVERING with the stage to resume, one recovery attempt spent', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1');
    counters(db, 'r1', { recovery_attempts: 3 });
    planWorker(db, { id: 'w1', runId: 'r1', role: 'implementer', provider: 'claude', workerDir: '/nonexistent/w1', cwd: '/wt' }, clock);
    clock.advance(DEFAULT_WATCHDOG.stepTimeoutMs.IMPLEMENTING! + MIN);
    acquireLease(db, 'r1', 'ctl-1', 60_000, clock);
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common });
    expect(rep.findings).toMatchObject([{ kind: 'stuck-step', runId: 'r1', action: 'abandoned-to-recovering' }]);
    const run = getRun(db, 'r1');
    expect(run.state).toBe('RECOVERING');
    expect(run.resumeState).toBe('IMPLEMENTING');
    expect(getWorker(db, 'w1')).toMatchObject({ state: 'CANCELLED', cancelRequested: true });
    expect(db.get<{ used: number }>("SELECT used FROM budget_counters WHERE run_id = 'r1' AND counter = 'recovery_attempts'")?.used).toBe(1);
  });

  it('a worker still writing its log counts as activity, so a busy step is not abandoned', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1');
    planWorker(db, { id: 'w1', runId: 'r1', role: 'implementer', provider: 'claude', workerDir: '/w1', cwd: '/wt' }, clock);
    markWorkerRunning(db, 'w1', { pid: 4242, pgid: 4242, procStart: 'x' }, clock);
    clock.advance(DEFAULT_WATCHDOG.stepTimeoutMs.IMPLEMENTING! + MIN);
    acquireLease(db, 'r1', 'ctl-1', 60_000, clock);
    const lastWrite = clock.now() - MIN;
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-1', adapters: {}, workerActivityAt: () => lastWrite });
    expect(rep.findings).toEqual([]);
    expect(getRun(db, 'r1').state).toBe('IMPLEMENTING');
    // A log timestamp from another clock (the future) is not evidence of life.
    const rep2 = await watchdogTick({ db, clock, ownerId: 'ctl-1', adapters: {}, workerActivityAt: () => clock.now() + 10 * MIN, config: { graceMs: 20 } });
    expect(rep2.findings[0]?.kind).toBe('stuck-step');
  });

  it('a log written while the pass is scanning still counts as activity (issue #228)', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1');
    planWorker(db, { id: 'w1', runId: 'r1', role: 'implementer', provider: 'claude', workerDir: '/w1', cwd: '/wt' }, clock);
    markWorkerRunning(db, 'w1', { pid: 4242, pgid: 4242, procStart: 'x' }, clock);
    clock.advance(DEFAULT_WATCHDOG.stepTimeoutMs.IMPLEMENTING! + MIN);
    acquireLease(db, 'r1', 'ctl-1', 60_000, clock);
    // The worker writes after the pass took its reading of the time.
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-1', adapters: {}, workerActivityAt: () => (clock.advance(20), clock.now()) });
    expect(rep.findings).toEqual([]);
    expect(getRun(db, 'r1').state).toBe('IMPLEMENTING');
  });

  it('a check still writing its output counts as activity, so a long baseline is neither stalled nor abandoned (issue #141)', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1', ['PREFLIGHT']);
    const runDir = mkdtempSync(join(tmpdir(), 'orbit-watchdog-'));
    db.run('UPDATE runs SET policy_path = ? WHERE id = ?', join(runDir, 'policy.json'), 'r1');
    const row = planCheckRun(db, { runId: 'r1', candidateId: null, checkId: 'rust-build', kind: 'command', treeHash: 't', checkConfigHash: 'c', policyHash: 'sha256:x', command: ['cargo', 'build'], cwd: '/repo', isolation: 'none', limitations: [] }, clock);
    markCheckRunning(db, row.id, 4242, clock);
    const dir = join(runDir, 'baseline', 'rust-build');
    mkdirSync(dir, { recursive: true });
    writeFileSync(shimPath(dir, 'intent'), JSON.stringify({ token: 'tok', checkRunId: row.id }));
    writeFileSync(shimPath(dir, 'output'), 'Compiling...\n');
    const touch = (): void => utimesSync(shimPath(dir, 'output'), (clock.now() - MIN) / 1000, (clock.now() - MIN) / 1000);
    clock.advance(DEFAULT_WATCHDOG.stallMs + MIN);
    touch();
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toEqual([]);
    clock.advance(5 * MIN);
    touch();
    acquireLease(db, 'r1', 'ctl-1', 60_000, clock);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toEqual([]);
    // Filesystem mtimes have sub-millisecond precision; Date.now() reads whole milliseconds.
    const thisMillisecond = (clock.now() + 0.5) / 1000;
    utimesSync(shimPath(dir, 'output'), thisMillisecond, thisMillisecond);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toEqual([]);
    expect(getRun(db, 'r1').state).toBe('PREFLIGHT');
    expect(eventTypes(db, 'r1')).not.toContain('watchdog.stall');
  });

  it('a running fail-before probe counts as activity from its start, then from its output, so a long VERIFYING step is not stalled (issue #144)', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1', ['PREFLIGHT', 'CONTRACTING', 'PLANNING', 'IMPLEMENTING', 'VERIFYING']);
    const runDir = mkdtempSync(join(tmpdir(), 'orbit-watchdog-'));
    db.run('UPDATE runs SET policy_path = ? WHERE id = ?', join(runDir, 'policy.json'), 'r1');
    clock.advance(DEFAULT_WATCHDOG.stallMs);
    const records = probeRecords('fbp-probe-1');
    const row = records.plan(db, { runId: 'r1', candidateId: 'cand-1', checkId: 'unit', kind: 'command', treeHash: 't'.repeat(40), checkConfigHash: 'c', policyHash: 'sha256:x', command: ['npm', 'test'], cwd: '/repo', isolation: 'none', limitations: [] }, clock);
    records.running(db, row.id, 4242, clock);
    clock.advance(MIN);
    // Last progress 11 minutes ago, the probe started 1 minute ago and has written nothing yet.
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toEqual([]);
    const dir = join(runDir, 'evidence', '1', 'fail-before', 'unit');
    mkdirSync(dir, { recursive: true });
    writeFileSync(shimPath(dir, 'intent'), JSON.stringify({ token: 'tok', checkRunId: row.id }));
    writeFileSync(shimPath(dir, 'output'), 'ok 1 - adds\n');
    clock.advance(DEFAULT_WATCHDOG.stallMs);
    utimesSync(shimPath(dir, 'output'), (clock.now() - MIN) / 1000, (clock.now() - MIN) / 1000);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toEqual([]);
    expect(eventTypes(db, 'r1')).not.toContain('watchdog.stall');
    // Output that stops is a stall again.
    clock.advance(DEFAULT_WATCHDOG.stallMs);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toMatchObject([{ kind: 'stalled-run', runId: 'r1' }]);
  });

  // Between two checks of a long baseline no check is open: the one that just ended is the evidence of life (issue #141).
  it('a check that ended within the window counts as activity, so a baseline is not abandoned between two of its checks', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1', ['PREFLIGHT']);
    const row = planCheckRun(db, { runId: 'r1', candidateId: null, checkId: 'rust-build', kind: 'command', treeHash: 't', checkConfigHash: 'c', policyHash: 'sha256:x', command: ['cargo', 'build'], cwd: '/repo', isolation: 'none', limitations: [] }, clock);
    markCheckRunning(db, row.id, 4242, clock);
    clock.advance(16 * MIN);
    db.run("UPDATE check_runs SET status = 'PASSED', exit_code = 0, ended_at = ? WHERE id = ?", clock.now() - MIN, row.id);
    acquireLease(db, 'r1', 'ctl-1', 60_000, clock);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common })).findings).toEqual([]);
    expect(getRun(db, 'r1').state).toBe('PREFLIGHT');
    // Nothing after it: the same run with no further activity is stalled, then abandoned, as before.
    clock.advance(DEFAULT_WATCHDOG.stallMs);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common, dryRun: true })).findings.map((f) => f.kind)).toEqual(['stalled-run']);
  });

  it('a running check that has written nothing yet counts as activity from its start, and a silent one still stalls (issue #286)', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1', ['PREFLIGHT']);
    const runDir = mkdtempSync(join(tmpdir(), 'orbit-watchdog-'));
    db.run('UPDATE runs SET policy_path = ? WHERE id = ?', join(runDir, 'policy.json'), 'r1');
    clock.advance(DEFAULT_WATCHDOG.stallMs);
    const row = planCheckRun(db, { runId: 'r1', candidateId: null, checkId: 'build', kind: 'command', treeHash: 't', checkConfigHash: 'c', policyHash: 'sha256:x', command: ['node', 'build.js'], cwd: '/repo', isolation: 'none', limitations: [] }, clock);
    markCheckRunning(db, row.id, 4242, clock);
    clock.advance(MIN);
    // The step began long ago; the check started a minute ago and has no output file (no check directory) yet.
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common, dryRun: true })).findings).toEqual([]);
    // Still nothing written once the stall limit has passed since it started: that is a stall.
    clock.advance(DEFAULT_WATCHDOG.stallMs);
    expect((await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common, dryRun: true })).findings.map((f) => f.kind)).toEqual(['stalled-run']);
  });

  it('exhausts the run when the recovery budget is spent, instead of abandoning forever', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1');
    counters(db, 'r1', { recovery_attempts: 0 });
    clock.advance(DEFAULT_WATCHDOG.stepTimeoutMs.IMPLEMENTING! + MIN);
    acquireLease(db, 'r1', 'ctl-1', 60_000, clock);
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common });
    expect(rep.findings[0]).toMatchObject({ kind: 'stuck-step', action: 'exhausted' });
    expect(getRun(db, 'r1').state).toBe('EXHAUSTED');
  });

  it('a recovery that never finishes ends BLOCKED for a person rather than recovering from recovery forever', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'r1', 'ctl-1', ['PREFLIGHT', 'CONTRACTING', 'PLANNING', 'IMPLEMENTING', 'RECOVERING']);
    clock.advance(DEFAULT_WATCHDOG.stepTimeoutMs.RECOVERING! + MIN);
    acquireLease(db, 'r1', 'ctl-1', 60_000, clock);
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common });
    expect(rep.findings[0]).toMatchObject({ kind: 'stuck-step', action: 'blocked' });
    const run = getRun(db, 'r1');
    expect(run.state).toBe('BLOCKED');
    expect(run.outcomeReason).toMatch(/orbit resume r1/);
  });

  it('reports but does not act on a run another controller leases, on paused runs, or in dry-run mode', async () => {
    const { db, clock } = setup();
    makeRun(db, clock, 'theirs', 'ctl-2');
    makeRun(db, clock, 'paused', 'ctl-1');
    setPaused(db, 'paused', true, 'cli', clock);
    makeRun(db, clock, 'mine', 'ctl-1');
    clock.advance(DEFAULT_WATCHDOG.stepTimeoutMs.IMPLEMENTING! + MIN);
    acquireLease(db, 'mine', 'ctl-1', 60_000, clock);
    acquireLease(db, 'theirs', 'ctl-2', 60_000, clock);
    const dry = await watchdogTick({ db, clock, ownerId: 'ctl-1', dryRun: true, ...common });
    expect(dry.findings.filter((f) => f.kind === 'stuck-step').map((f) => f.runId).sort()).toEqual(['mine', 'theirs']);
    expect(dry.findings.every((f) => f.action === null)).toBe(true);
    const real = await watchdogTick({ db, clock, ownerId: 'ctl-1', ...common });
    expect(getRun(db, 'theirs').state).toBe('IMPLEMENTING');
    expect(getRun(db, 'paused').state).toBe('IMPLEMENTING');
    expect(getRun(db, 'mine').state).toBe('RECOVERING');
    expect(real.findings.find((f) => f.runId === 'theirs')?.detail).toMatch(/not ours to act on/);
  });

  it('marks a controller whose heartbeat stopped and whose process is gone as stopped; its leases are reported, not stolen', async () => {
    const { db, clock } = setup();
    registerController(db, { id: 'ctl-dead', pid: 2_000_000_000, host: 'h1', mode: 'service' }, clock);
    registerController(db, { id: 'ctl-live', pid: 1, host: 'h1', mode: 'service' }, clock);
    makeRun(db, clock, 'r1', 'ctl-dead', ['PREFLIGHT'], 30_000);
    clock.advance(10 * MIN);
    heartbeatController(db, 'ctl-live', clock);
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-me', host: 'h1', ...common });
    expect(rep.findings.some((f) => f.kind === 'stale-controller' && f.controllerId === 'ctl-dead')).toBe(true);
    expect(rep.findings.some((f) => f.kind === 'expired-lease' && f.runId === 'r1' && f.controllerId === 'ctl-dead')).toBe(true);
    expect(getController(db, 'ctl-dead').stoppedAt).not.toBeNull();
    expect(getController(db, 'ctl-live').stoppedAt).toBeNull();
    expect(db.get<{ owner_id: string }>("SELECT owner_id FROM leases WHERE run_id = 'r1'")?.owner_id).toBe('ctl-dead');
  });

  it('a stale heartbeat on a live process is a wedged controller: reported, never marked stopped', async () => {
    const { db, clock } = setup();
    registerController(db, { id: 'ctl-wedged', pid: process.pid, host: 'h1', mode: 'service' }, clock);
    clock.advance(10 * MIN);
    const rep = await watchdogTick({ db, clock, ownerId: 'ctl-me', host: 'h1', ...common });
    expect(rep.findings).toMatchObject([{ kind: 'wedged-controller', controllerId: 'ctl-wedged', action: null }]);
    expect(getController(db, 'ctl-wedged').stoppedAt).toBeNull();
  });

  it('loops until aborted and survives a failing tick', async () => {
    const { db, clock } = setup();
    const ac = new AbortController();
    const reports: number[] = [];
    const errors: unknown[] = [];
    let ticks = 0;
    // A closed database makes every tick fail; the loop keeps its schedule.
    db.close();
    await watchdogLoop({
      db, clock, ownerId: 'x', ...common, intervalMs: 1000, signal: ac.signal,
      onReport: (r) => reports.push(r.at),
      onError: (e) => { errors.push(e); if (++ticks === 3) ac.abort(); },
    });
    expect(errors).toHaveLength(3);
    expect(reports).toEqual([]);
  });
});
