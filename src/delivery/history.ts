import { execCapture, TRUNCATION_MARKER } from '../core/exec.ts';
import { OrbitError } from '../core/errors.ts';
import type { MergeState } from './github.ts';

export const DELIVERY_STATES = ['open', 'merged-as-delivered', 'merged-after-edits', 'closed-unmerged', 'reverted', 'unknown'] as const;
export type DeliveryState = typeof DELIVERY_STATES[number];
export interface DeliveredPull {
  number: number;
  commit: string;
  tree: string;
  base: string | null;
  url: string;
}
export interface DeliveryObservation {
  state: Exclude<DeliveryState, 'unknown'>;
  head: string;
  merge: string | null;
  edits: number | null;
  edited: boolean | null;
  revert: string | null;
}

type Api = (path: string, jq: string, paginate?: boolean) => Promise<string>;
const oid = (s: string) => /^[0-9a-f]{40}$/.test(s);
const unavailable = () => new OrbitError('MALFORMED_OUTPUT', 'The pull request history does not establish the delivery outcome');

export function revertsDelivery(message: string, targets: ReadonlySet<string>): boolean {
  // git revert -m splits the standard trailer after the comma for a merge commit.
  return [...message.matchAll(/^This reverts commit ([a-f0-9]{40})(?:\.[ \t]*$|, reversing\b|[ \t]*$)/gmi)]
    .some(match => targets.has(match[1]!.toLowerCase()));
}

type PatchId = (sha: string) => Promise<string>;

export async function stablePatchId(diff: string): Promise<string> {
  if (diff.includes(TRUNCATION_MARKER)) throw unavailable();
  if (!diff.trim()) return 'empty';
  const git = await execCapture(['git', 'patch-id', '--stable'], { input: diff, timeoutMs: 30_000 });
  const id = git.stdout.trim().split(/\s+/)[0] ?? '';
  if (git.exitCode !== 0 || !oid(id)) throw unavailable();
  return id;
}

/** Count edits after a force-push or rebase without counting upstream commits or rewritten copies of Orbit's patches. */
async function comparePatches(original: string[], final: string[], patchId: PatchId) {
  const remaining = new Map<string, number>();
  for (const sha of original) {
    const key = await patchId(sha);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  let added = 0;
  for (const sha of final) {
    const key = await patchId(sha);
    const count = remaining.get(key) ?? 0;
    if (!count) added++;
    else if (count === 1) remaining.delete(key);
    else remaining.set(key, count - 1);
  }
  return { added, changed: added > 0 || remaining.size > 0 };
}

/** Inspect the final PR head (also retained for squash and rebase merges) and the commits on its actual base. */
export async function observePull(repo: string, delivery: DeliveredPull, pr: MergeState, api: Api, rewritten?: { patchId: PatchId; finalCommits: () => Promise<string[]> }): Promise<DeliveryObservation> {
  const observation = { head: pr.headRefOid, merge: pr.mergeCommitSha, edits: null, edited: null, revert: null };
  if (!oid(observation.head)) throw unavailable();
  if (pr.state !== 'MERGED') return { ...observation, state: pr.state === 'OPEN' ? 'open' : 'closed-unmerged' };
  if (!pr.mergeCommitSha || !oid(pr.mergeCommitSha) || !oid(delivery.commit)) throw unavailable();
  const commit = (ref: string) => 'commits/' + encodeURIComponent(ref);
  const compare = (left: string, right: string) => 'compare/' + encodeURIComponent(left) + '...' + encodeURIComponent(right);
  let edits = 0;
  let changed = false;
  if (pr.headRefOid !== delivery.commit) {
    const tree = (await api(commit(pr.headRefOid), '.commit.tree.sha')).trim();
    if (!oid(tree)) throw unavailable();
    const comparison = JSON.parse(await api(compare(delivery.commit, pr.headRefOid), '{status,ahead_by}'));
    if (comparison.status === 'ahead') {
      if (!Number.isSafeInteger(comparison.ahead_by) || comparison.ahead_by < 1) throw unavailable();
      edits = comparison.ahead_by;
      changed = true;
    } else if (tree !== delivery.tree) {
      if (!rewritten || !delivery.base || !oid(delivery.base)) throw unavailable();
      const old = await api(compare(delivery.base, delivery.commit) + '?per_page=100', '.commits[].sha', true);
      const original = old.trim().split(/\s+/);
      const final = await rewritten.finalCommits();
      if (!original.every(oid) || !final.length || !final.every(oid) || final.at(-1) !== pr.headRefOid) throw unavailable();
      const patches = await comparePatches(original, final, rewritten.patchId);
      edits = patches.added;
      changed = patches.changed;
    }
  }
  const tip = (await api(commit(pr.baseRefName), '.sha')).trim();
  if (!oid(tip)) throw unavailable();
  let revert: string | null = null;
  if (tip !== pr.mergeCommitSha) {
    // Pin both ends for pagination. Only ancestor commits on the target base can establish a revert.
    const pages = await api(compare(pr.mergeCommitSha, tip) + '?per_page=100',
      String.raw`{status,commits:[.commits[]|{sha,message:(.commit.message|split("\n")|map(select(startswith("This reverts commit ")))|join("\n"))}]}|@json`, true);
    const history: {sha: string; message: string}[] = [];
    for (const line of pages.trim().split('\n')) {
      const page = JSON.parse(line);
      if (page.status !== 'ahead' || !Array.isArray(page.commits)) throw unavailable();
      history.push(...page.commits);
    }
    const targets = new Set([pr.mergeCommitSha, delivery.commit]);
    if (delivery.base && oid(delivery.base) && history.some(c => /^This reverts commit /im.test(c.message))) {
      const ids = await api(compare(delivery.base, delivery.commit) + '?per_page=100', '.commits[].sha', true);
      for (const id of ids.split(/\s+/)) if (oid(id)) targets.add(id);
    }
    revert = history.find(c => revertsDelivery(c.message, targets))?.sha ?? null;
    if (!revert) {
      // GitHub's generated revert PR links back with "Reverts owner/repo#N". A mention alone
      // is insufficient: verify that the linked PR actually merged into this history.
      const refs = await api('issues/' + delivery.number + '/timeline?per_page=100',
        '.[]|select(.event=="cross-referenced")|.source.issue|select(.pull_request!=null)|{number,body,repository_url}|@json', true);
      const reference = 'reverts ' + repo.toLowerCase() + '#' + delivery.number;
      const inHistory = new Set(history.map(c => c.sha));
      for (const line of refs.trim().split('\n').filter(Boolean)) {
        const ref = JSON.parse(line);
        if (!String(ref.repository_url).toLowerCase().endsWith('/repos/' + repo.toLowerCase()) ||
            !Number.isSafeInteger(ref.number) || !String(ref.body).split(/\r?\n/).some(l => l.trim().toLowerCase() === reference)) continue;
        const linked = JSON.parse(await api('pulls/' + ref.number, '{merged,merge_commit_sha,head:.head.ref,base:.base.ref}'));
        if (linked.merged && linked.base === pr.baseRefName && linked.head?.startsWith('revert-' + delivery.number + '-') &&
            inHistory.has(linked.merge_commit_sha)) { revert = linked.merge_commit_sha; break; }
      }
    }
  }
  return { ...observation, edits, edited: changed, revert, state: revert ? 'reverted' : changed ? 'merged-after-edits' : 'merged-as-delivered' };
}
