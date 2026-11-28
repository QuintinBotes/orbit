import { readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, readJsonIfExists } from '../core/fsx.ts';
import { defaultRepoMap } from '../policy/config.ts';
import type { RepoMapConfig } from '../policy/types.ts';
import { compileGlobs } from '../policy/globs.ts';
import { gitBuf, mapCacheDir, type RepoMap } from './map.ts';

type CommitFiles = { commit: string; paths: string[] };
type Cached = { version: 1; commit: string; rows: CommitFiles[] };
export interface Partner { path: string; support: number; confidence: number }
export interface MissingPartner extends Partner { changed: string }
const oid = /^[a-f0-9]{40,64}$/;

function cached(path: string, commit: string): Cached | null {
  try {
    const data = readJsonIfExists<Cached>(path);
    if (data?.version !== 1 || data.commit !== commit || !Array.isArray(data.rows)) return null;
    return data.rows.every(r => oid.test(r.commit) && Array.isArray(r.paths) && r.paths.length <= 30 && r.paths.every(p => typeof p === 'string')) ? data : null;
  } catch { return null; }
}

/** Empty NUL records introduce commit headers. Git adds exactly one newline before the first filename. */
async function changedFiles(root: string, commits: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let at = 0; at < commits.length; at += 32) {
    const batch = commits.slice(at, at + 32);
    const data = await gitBuf(root, ['log', '--stdin', '--no-walk=unsorted', '--format=%x00%H', '--root', '--name-only', '--no-renames', '--no-notes', '--no-decorate', '--no-show-signature', '--no-ext-diff', '--no-textconv', '-z', '--'], batch.join('\n') + '\n', { GIT_NO_LAZY_FETCH: '1' });
    let id = '';
    let first = false;
    let header = false;
    for (const item of data.toString('utf8').split('\0')) {
      if (!item) { header = true; continue; }
      if (header) {
        id = item;
        out.set(id, []);
        first = true;
        header = false;
      } else {
        const paths = out.get(id)!;
        if (paths.length <= 30) paths.push(first ? item.slice(1) : item);
        first = false;
      }
    }
    for (const id of batch) if ((out.get(id)?.length ?? 0) > 30) out.set(id, []);
  }
  return out;
}

function partners(rows: CommitFiles[], eligible: Set<string>, minSupport: number): Map<string, Partner[]> {
  const totals = new Map<string, number>();
  const counts = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const files = row.paths.filter(p => eligible.has(p));
    for (const path of files) {
      totals.set(path, (totals.get(path) ?? 0) + 1);
      const together = counts.get(path) ?? new Map<string, number>();
      counts.set(path, together);
      for (const other of files) if (other !== path) together.set(other, (together.get(other) ?? 0) + 1);
    }
  }
  const result = new Map<string, Partner[]>();
  for (const [path, countsForPath] of counts) {
    const edges: Partner[] = [];
    for (const [other, support] of countsForPath) {
      if (support >= minSupport) edges.push({ path: other, support, confidence: support / totals.get(path)! });
    }
    result.set(path, edges.sort((a, b) => b.confidence - a.confidence || a.path.localeCompare(b.path)));
  }
  return result;
}

/** Commit history has its own cache. Identical trees can have completely different change histories. */
export async function addHistory(root: string, commit: string, map: RepoMap, config: Partial<RepoMapConfig>, generated: readonly string[], cachedOnly = false): Promise<RepoMap> {
  if (!oid.test(commit)) throw new Error('repository history requires a resolved commit id');
  const cache = await mapCacheDir(root);
  const dir = cache ? join(cache, 'history') : null;
  const doc = dir ? cached(join(dir, commit + '.json'), commit) : null;
  if (!doc && cachedOnly) return map;

  const settings = { ...defaultRepoMap(), ...config };
  const limit = settings.max_commits;
  const ancestry = (await gitBuf(root, ['rev-list', '--first-parent', '--parents', `--max-count=${limit}`, commit, '--'])).toString().trim().split('\n').map(line => line.split(' '));
  let previous = doc;
  if (!previous && dir) {
    try {
      const latest = readFileSync(join(dir, 'latest'), 'utf8');
      if (oid.test(latest)) previous = cached(join(dir, latest + '.json'), latest);
    } catch { /* cold cache */ }
  }
  // A shallow boundary has no available parent diff. Never count its whole tree as one change.
  const shallow = new Set<string>();
  if (ancestry.some(row => row.length === 1)) {
    const shallowFile = (await gitBuf(root, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow'])).toString().trim();
    try { for (const id of readFileSync(shallowFile, 'utf8').trim().split('\n')) shallow.add(id); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const ids = ancestry.filter(row => row.length <= 2 && !shallow.has(row[0]!)).map(row => row[0]!);
  const known = new Map(previous?.rows.map(r => [r.commit, r.paths]));
  const missing = ids.filter(id => !known.has(id));
  const newPaths = await changedFiles(root, missing);
  const rows = ids.map(id => ({ commit: id, paths: known.get(id) ?? newPaths.get(id) ?? [] }));
  if (dir && (!doc || missing.length || rows.length !== doc.rows.length)) {
    try {
      atomicWrite(join(dir, commit + '.json'), JSON.stringify({ version: 1, commit, rows }));
      atomicWrite(join(dir, 'latest'), commit);
      const entries = readdirSync(dir).filter(n => oid.test(n.replace(/\.json$/, '')) && n.endsWith('.json'));
      for (const name of entries.map(n => ({ n, time: statSync(join(dir, n)).mtimeMs })).sort((a, b) => b.time - a.time).slice(8)) unlinkSync(join(dir, name.n));
    } catch { /* Maps can also be read in a read-only worktree. */ }
  }
  const excluded = compileGlobs(generated, { nocase: false });
  const eligible = new Set(map.files.filter(f => !f.generated && !excluded(f.path)).map(f => f.path));
  const byPath = partners(rows, eligible, settings.min_support);
  return { ...map, history: { commit, considered: ancestry.length, read: missing.length, reused: rows.length - missing.length }, files: map.files.map(f => ({ ...f, cochange: byPath.get(f.path) ?? [] })) };
}

export function missingPartners(map: RepoMap, changed: string[], confidence: number): MissingPartner[] {
  const touched = new Set(changed);
  return map.files.filter(f => touched.has(f.path)).flatMap(f =>
    (f.cochange ?? []).filter(p => !touched.has(p.path) && p.confidence >= confidence).map(p => ({ changed: f.path, ...p })));
}

export function describePartner(p: MissingPartner): string {
  return `${JSON.stringify(p.changed)} usually changes with ${JSON.stringify(p.path)} (support ${p.support}, confidence ${p.confidence.toFixed(2)}); the candidate left it unchanged.`;
}
