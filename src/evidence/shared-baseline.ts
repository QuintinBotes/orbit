import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ORBIT_VERSION } from '../cli/version.ts';
import { readJsonIfExists } from '../core/fsx.ts';
import { hashObject } from '../core/hash.ts';
import { isAlive, processStartTime } from '../core/proc.ts';
import { cancelRequested } from './runner.ts';
import { appendEvent } from '../storage/events.ts';
import type { BaselineOutcome, BaselineReport, RunBaselineInput } from './baseline.ts';

interface Measurement {
  run_id: string;
  pid: number;
  proc_start: string | null;
  digest: string | null;
  policy_path: string;
  policy_hash: string;
}

/** Only the snapshot's run id and creation time are run-specific. Each consumer still verifies its own full hash. */
function measurementKey(input: RunBaselineInput, revision: string, checkIds: string[]): string {
  const { run_id, created_at, ...policy } = input.snapshot;
  return hashObject({
    policy, revision, checkIds, host: hostname(), platform: process.platform, arch: process.arch,
    node: process.version, orbit: ORBIT_VERSION, isolation: input.isolation.kind,
    registryHosts: input.registryHosts ?? null, classified: Boolean(input.settle),
  }).slice('sha256:'.length);
}

function saved(row: Measurement): BaselineReport | null {
  try {
    const report = readJsonIfExists<BaselineReport>(join(dirname(row.policy_path), 'baseline.json'));
    if (report?.complete && report.runId === row.run_id && report.policyHash === row.policy_hash && hashObject(report) === row.digest) return report;
  } catch { /* A pruned or damaged artifact is a cache miss. */ }
  return null;
}

type Claim = { state: 'owner' | 'waiting' } | { state: 'ready'; report: BaselineReport };

export async function sharedBaseline(
  input: RunBaselineInput, revision: string, checkIds: string[],
  measure: () => Promise<BaselineOutcome>, reuse: (original: BaselineReport) => Promise<BaselineOutcome>,
): Promise<BaselineOutcome> {
  const { db, run, signal } = input;
  const key = measurementKey(input, revision, checkIds);
  const token = randomUUID();
  const started = processStartTime(process.pid);
  let waited = false;
  for (;;) {
    if (cancelRequested(input)) return measure();
    const claim = db.tx((): Claim => {
      const row = db.get<Measurement>(
        'SELECT m.*, r.policy_path, r.policy_hash FROM baseline_measurements m JOIN runs r ON r.id = m.run_id WHERE m.key = ?', key);
      if (row?.digest) {
        const report = saved(row);
        if (report) return { state: 'ready', report };
      } else if (row && ((row.pid === process.pid && started === row.proc_start) || isAlive(row.pid, row.proc_start))) {
        if (!waited) appendEvent(db, run.id, 'baseline.waiting', 'controller', { source_run: row.run_id, base_revision: revision }, input.clock.now());
        return { state: 'waiting' };
      }
      // No transaction is held during checks or while a consumer waits. A dead producer can be replaced.
      db.run('INSERT OR REPLACE INTO baseline_measurements (key, run_id, token, pid, proc_start) VALUES (?, ?, ?, ?, ?)',
        key, run.id, token, process.pid, started);
      return { state: 'owner' };
    });
    if (claim.state === 'ready') return reuse(claim.report);
    if (claim.state === 'owner') break;
    waited = true;
    await delay(Math.max(input.pollMs ?? 500, 250), undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
  }

  try {
    const result = await measure();
    if (result.report.complete && !signal?.aborted) {
      db.run(`UPDATE baseline_measurements SET digest = ? WHERE key = ? AND token = ?
        AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND cancel_requested = 0 AND state != 'CANCELLED')`,
        hashObject(result.report), key, token, run.id);
    }
    return result;
  } finally {
    db.run('DELETE FROM baseline_measurements WHERE key = ? AND token = ? AND digest IS NULL', key, token);
  }
}
