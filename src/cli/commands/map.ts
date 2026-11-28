/**
 * `orbit map build` and `orbit map query <path...>`: the repository map of one revision (#175), built from git without
 * a model and cached by tree hash. Workers may run `map query` as a tool for structural questions; plain search stays
 * the default. The check links come from the repository's .orbit/config.yaml when it has one.
 */
import { isOrbitError } from '../../core/errors.ts';
import { resolveCommit } from '../../evidence/git.ts';
import { addHistory } from '../../repomap/history.ts';
import type { OrbitConfig } from '../../policy/types.ts';
import { loadConfig } from '../../policy/index.ts';
import { buildRepoMap, queryRepoMap, type RepoMap } from '../../repomap/map.ts';
import type { Args, OptionSpec } from '../args.ts';
import { resolveRepo, type CliContext } from '../context.ts';
import { EXIT } from '../exit.ts';
import { json, line } from '../io.ts';

export const MAP_OPTIONS: OptionSpec = {
  history: { type: 'boolean', description: 'include file co-change support and confidence from first-parent history' },
  rev: { type: 'string', description: 'revision to map (default: HEAD)', valueName: 'rev' },
};
export const MAP_BUILD_USAGE = 'orbit map build [--rev <rev>] [--history] [--json]';
export const MAP_QUERY_USAGE = 'orbit map query <path...> [--rev <rev>] [--history] [--json]';

async function mapOf(args: Args, ctx: CliContext, query = false): Promise<RepoMap> {
  const repo = await resolveRepo(ctx, args.str('repo'));
  let config: OrbitConfig | undefined;
  try {
    config = loadConfig(repo);
  } catch (err) {
    if (!isOrbitError(err, 'NOT_FOUND')) throw err;
  }
  const rev = args.str('rev') ?? 'HEAD';
  const requested = args.bool('history') || config?.repo_map?.history === true;
  let commit: string | null = null;
  if (requested || query) {
    try { commit = await resolveCommit(repo, rev); }
    catch (err) { if (requested || !isOrbitError(err, 'GIT_FAILED')) throw err; } // A structural query also accepts a bare tree.
  }
  const map = await buildRepoMap(repo, commit ?? rev, { checks: config?.checks ?? {} });
  return commit ? addHistory(repo, commit, map, config?.repo_map ?? {}, config?.scope.generated_paths ?? [], !requested) : map;
}

export async function mapBuildCommand(args: Args, ctx: CliContext): Promise<number> {
  args.expect(0);
  const map = await mapOf(args, ctx);
  if (args.bool('json')) {
    json(ctx.io, map);
    return EXIT.OK;
  }
  const count = (pick: (f: RepoMap['files'][number]) => number) => map.files.reduce((n, f) => n + pick(f), 0);
  line(ctx.io, `repository map of tree ${map.tree}: ${map.files.length} files, ${count((f) => (f.generated ? 1 : 0))} generated, ${count((f) => (f.test ? 1 : 0))} tests, ${count((f) => f.imports.length)} import edges, ${count((f) => f.tests.length)} test links, ${Object.keys(map.checks).length} checks`);
  line(ctx.io, map.build.cached ? 'served from the cache' : `built: ${map.build.parsed} files read, ${map.build.reused} reused from the cache`);
  if (map.history) line(ctx.io, `history: ${map.history.considered} first-parent commits considered, ${map.history.read} read and ${map.history.reused} reused`);
  return EXIT.OK;
}

export async function mapQueryCommand(args: Args, ctx: CliContext): Promise<number> {
  const paths = args.expect(1, Number.MAX_SAFE_INTEGER);
  const map = await mapOf(args, ctx, true);
  const results = paths.map((p) => queryRepoMap(map, p));
  if (args.bool('json')) {
    json(ctx.io, { tree: map.tree, results });
    return results.some((r) => r.kind === 'missing') ? EXIT.NOT_FOUND : EXIT.OK;
  }
  for (const r of results) {
    if (r.kind === 'missing') line(ctx.io, `${r.path || '.'}: not in tree ${map.tree.slice(0, 12)}`);
    for (const f of r.files) {
      line(ctx.io, `${f.path} (${f.size} bytes${f.generated ? ', generated' : ''}${f.test ? ', test' : ''})`);
      line(ctx.io, `  imports:     ${f.imports.join(', ') || 'none'}`);
      line(ctx.io, `  imported by: ${f.imported_by.join(', ') || 'none'}`);
      for (const p of f.cochange ?? []) line(ctx.io, `  co-change:   ${p.path} (support ${p.support}, confidence ${p.confidence.toFixed(2)})`);
      if (!f.test) line(ctx.io, `  tests:       ${f.tests.join(', ') || 'none linked'}`);
      line(ctx.io, `  checks:      ${f.checks.join(', ') || 'none name it'}`);
    }
  }
  return results.some((r) => r.kind === 'missing') ? EXIT.NOT_FOUND : EXIT.OK;
}
