import { join } from 'node:path';
import { readJsonIfExists, atomicWriteJson } from '../core/fsx.ts';
import { sha256 } from '../core/hash.ts';
import { isOrbitError } from '../core/errors.ts';
import { GhCliClient } from '../delivery/github.ts';
import type { DeliveryObservation, DeliveryState, DeliveredPull } from '../delivery/history.ts';
import type { OrbitDb } from '../storage/db.ts';
import type { MetricsWindow } from './metrics.ts';

const DAY = 86_400_000;
type Ended = { id: string; version: string; base_revision: string | null };
type ReceiptRow = Ended & { commit_sha: string | null; tree: string | null; number: number | null; url: string | null };
type Receipt = { commit: string; tree: string; pr: { number: number; url: string } | null };
type ReadPull = (delivery: DeliveredPull) => Promise<DeliveryObservation>;

// The delivery window uses run end time. Other run metrics keep their existing creation-time window.
function windowArgs(w: MetricsWindow) {
  return [w.from ?? 0, w.to ?? Number.MAX_SAFE_INTEGER, w.orbitVersion ?? null, w.orbitVersion ?? null];
}
const ENDED = "r.ended_at >= ? AND r.ended_at < ? AND (? IS NULL OR coalesce(r.orbit_version,'unknown') = ?)";

function repositoryOf(d: DeliveredPull): string | null {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i.exec(d.url);
  return match && Number(match[2]) === d.number ? match[1]! : null;
}

export function githubDeliveryReader(env: NodeJS.ProcessEnv, service: boolean): ReadPull {
  return async d => {
    const repo = repositoryOf(d);
    if (!repo) throw new Error('unsupported delivery URL');
    return new GhCliClient({ repo, env, requireScopedToken: service }).observeDelivery(d);
  };
}

export async function refreshDeliveries(db: OrbitDb, repo: string, window: MetricsWindow, now: number, read: ReadPull,
    options: { daily?: boolean; stopping?: () => boolean } = {}): Promise<string[]> {
  // The final successful delivery and its PR receipt survive pruning the run directory.
  const runs = db.all<ReceiptRow>(`SELECT r.id, coalesce(r.orbit_version, 'unknown') AS version, r.base_revision,
      json_extract(e.data_json, '$.commit') AS commit_sha, json_extract(e.data_json, '$.tree') AS tree,
      json_extract(e.data_json, '$.pr') AS number, json_extract(a.receipt_json, '$.url') AS url
    FROM runs r
    LEFT JOIN events e ON e.id = (
      SELECT id FROM events WHERE run_id = r.id AND type = 'delivery.completed' ORDER BY id DESC LIMIT 1)
    LEFT JOIN actions a ON a.id = (
      SELECT id FROM actions WHERE run_id = r.id AND kind = 'pr_create' AND state = 'SUCCEEDED'
        AND json_extract(receipt_json, '$.number') = json_extract(e.data_json, '$.pr') ORDER BY updated_at DESC LIMIT 1)
    WHERE ${ENDED} AND r.mode IN ('autonomous-delivery','release') ORDER BY r.ended_at, r.id`, ...windowArgs(window));
  const groups = new Map<string, { run: Ended; delivery: DeliveredPull }[]>();
  for (const run of runs) {
    let receipt: Receipt | null;
    if (run.url && run.number && run.commit_sha && run.tree) {
      receipt = { commit: run.commit_sha, tree: run.tree, pr: { number: run.number, url: run.url } };
    } else {
      try {
        receipt = readJsonIfExists<Receipt>(join(repo, '.orbit', 'runs', run.id, 'delivery.json'));
        if (receipt?.pr && (typeof receipt.pr.url !== 'string' || !Number.isSafeInteger(receipt.pr.number))) {
          throw new Error('invalid delivery receipt');
        }
        if (!receipt?.pr && run.number) throw new Error('missing PR receipt');
      } catch {
        db.run(`INSERT INTO delivery_outcomes(run_id,state,reason,observed_at) VALUES(?, 'unknown', 'RECEIPT_UNAVAILABLE', ?)
          ON CONFLICT(run_id) DO NOTHING`, run.id, now);
        continue;
      }
    }
    if (!receipt?.pr) continue;
    const delivery = { number: receipt.pr.number, url: receipt.pr.url, commit: receipt.commit, tree: receipt.tree, base: run.base_revision };
    // The scheduler needs only an equality key. Keep repository and account names out of this table.
    const key = sha256(delivery.url.toLowerCase().replace(/\/$/, ''));
    const group = groups.get(key) ?? [];
    group.push({ run, delivery });
    groups.set(key, group);
  }
  const drafts: string[] = [];
  for (const [prKey, group] of groups) {
    if (options.stopping?.()) break;
    // Claim a daily service read before network I/O, including across controller restarts.
    const claim = db.run(`INSERT INTO delivery_refreshes(pr_key,started_at) VALUES(?,?)
      ON CONFLICT(pr_key) DO UPDATE SET started_at=excluded.started_at WHERE started_at <= ?`, prKey, now, options.daily ? now - DAY : now);
    if (!claim.changes) continue;
    const cached = new Map<string, DeliveryObservation>();
    for (const {run, delivery} of group) {
      let fact: DeliveryObservation | undefined;
      let reason: string | null = null;
      try {
        const key = JSON.stringify([delivery.commit, delivery.tree, delivery.base]);
        fact = cached.get(key) ?? await read(delivery);
        cached.set(key, fact);
      } catch (e) {
        // gh error text may include names, response bodies, or local paths. Persist only its fixed code.
        reason = isOrbitError(e) ? e.code : 'UNREADABLE';
      }
      const previous = db.get<{ state: string }>('SELECT state FROM delivery_outcomes WHERE run_id = ?', run.id);
      const saved = db.run(`INSERT INTO delivery_outcomes(run_id,state,head_sha,merge_sha,added_commits,edited,revert_sha,reason,observed_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET state=excluded.state,head_sha=excluded.head_sha,
        merge_sha=excluded.merge_sha,added_commits=excluded.added_commits,edited=excluded.edited,revert_sha=excluded.revert_sha,
        reason=excluded.reason,observed_at=excluded.observed_at WHERE observed_at <= excluded.observed_at
        AND NOT (excluded.state = 'unknown' AND delivery_outcomes.state <> 'unknown')`,
        run.id, fact?.state ?? 'unknown', fact?.head ?? null, fact?.merge ?? null, fact?.edits ?? null, fact?.edited == null ? null : Number(fact.edited), fact?.revert ?? null, reason, now);
      // A failed read never erases a known outcome; a draft is written once, when the revert is first seen.
      if (saved.changes && fact?.state === 'reverted' && fact.revert && previous?.state !== 'reverted') {
        const path = join(repo, '.orbit', 'runs', 'retro-drafts', run.id + '-revert.json');
        const link = delivery.url.replace(/\/pull\/\d+\/?$/, '/commit/' + fact.revert);
        atomicWriteJson(path, { orbit_version: run.version, ref: run.id, trial_id: run.id, found_by: 'revert', link }, 0o600);
        drafts.push(path);
      }
    }
  }
  return drafts;
}

function counts() {
  return { open: 0, 'merged-as-delivered': 0, 'merged-after-edits': 0, 'closed-unmerged': 0, reverted: 0, unknown: 0, not_measured: 0 };
}
type Count = ReturnType<typeof counts>;
function rates(c: Count, edited: number) {
  const merged = c['merged-as-delivered'] + c['merged-after-edits'] + c.reverted;
  const decided = merged + c['closed-unmerged'];
  return { counts: c, merge_rate: decided ? merged / decided : null, edited_share: merged ? edited / merged : null, reverted_share: merged ? c.reverted / merged : null };
}

export function deliveryMetrics(db: OrbitDb, window: MetricsWindow) {
  const rows = db.all<{ id: string; version: string; state: DeliveryState | null; edits: number | null; edited: number | null; reason: string | null }>(`
    SELECT r.id,coalesce(r.orbit_version,'unknown') AS version,d.state,d.added_commits AS edits,d.edited,d.reason FROM runs r
    LEFT JOIN delivery_outcomes d ON d.run_id=r.id WHERE ${ENDED} ORDER BY r.ended_at,r.id`, ...windowArgs(window));
  type Route = { work_kind: string; difficulty: string | null; role: string; provider: string; model: string };
  const routes = db.all<Route & { id: string }>(`SELECT DISTINCT r.id, o.work_kind, o.difficulty,
    coalesce(o.role, 'implementer') AS role, o.provider, o.model_id AS model
    FROM runs r JOIN route_outcomes o ON o.run_id = r.id WHERE ${ENDED} AND coalesce(o.role,'implementer') = 'implementer'
    ORDER BY o.work_kind, o.difficulty, o.provider, o.model_id`, ...windowArgs(window));
  const byRun = new Map<string, Route[]>();
  for (const { id, ...route } of routes) {
    const group = byRun.get(id) ?? [];
    group.push(route);
    byRun.set(id, group);
  }
  type Bucket = { counts: Count; edited: number };
  const total: Bucket = { counts: counts(), edited: 0 };
  const versions = new Map<string, Bucket>();
  const byRoute = new Map<string, { route: Route | null; bucket: Bucket }>();
  function add(bucket: Bucket, state: DeliveryState | null, edited: number | null) {
    bucket.counts[state ?? 'not_measured']++;
    if (edited === 1) bucket.edited++;
  }
  for (const row of rows) {
    add(total, row.state, row.edited);
    const version = versions.get(row.version) ?? { counts: counts(), edited: 0 };
    versions.set(row.version, version);
    add(version, row.state, row.edited);
    for (const route of byRun.get(row.id) ?? [null]) {
      const key = JSON.stringify(route);
      const entry = byRoute.get(key) ?? { route, bucket: { counts: counts(), edited: 0 } };
      byRoute.set(key, entry);
      add(entry.bucket, row.state, row.edited);
    }
  }
  return {
    ...rates(total.counts, total.edited),
    by_version: Object.fromEntries([...versions].map(([name, b]) => [name, rates(b.counts, b.edited)])),
    by_route: [...byRoute.values()].map(({ route, bucket }) => ({ route, ...rates(bucket.counts, bucket.edited) })),
    runs: rows.map(r => ({ run_id: r.id, state: r.state ?? 'not-measured', added_commits: r.edits, reason: r.reason })),
  };
}
