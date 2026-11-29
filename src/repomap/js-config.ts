import { posix } from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

interface Config {
  extends?: string[];
  baseUrl?: string;
  paths?: Record<string, string[]>;
  name?: string;
  main?: string;
  imports?: unknown;
  exports?: unknown;
  workspaces?: string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

export function configFile(path: string): boolean {
  return /\.jsonc?$/.test(path) || path === 'pnpm-workspace.yaml';
}

/** Cache only fields that participate in resolution. An extended config may have any JSON filename. */
export function configFacts(path: string, text: string): string[] {
  try {
    const config: Config = {};
    const base = posix.basename(path);
    if (path === 'pnpm-workspace.yaml') {
      config.workspaces = strings(parseYaml(text)?.packages);
    } else if (base === 'package.json') {
      const pkg: unknown = JSON.parse(text);
      if (!record(pkg)) return [];
      if (typeof pkg.name === 'string') config.name = pkg.name;
      if (typeof pkg.main === 'string') config.main = pkg.main;
      config.exports = pkg.exports;
      config.imports = pkg.imports;
      config.workspaces = strings(record(pkg.workspaces) ? pkg.workspaces.packages : pkg.workspaces);
    } else {
      const errors: ParseError[] = [];
      const data: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
      if (errors.length || !record(data)) return [];
      if (data.extends) config.extends = typeof data.extends === 'string' ? [data.extends] : strings(data.extends);
      const opts = data.compilerOptions;
      if (record(opts)) {
        if (typeof opts.baseUrl === 'string') config.baseUrl = opts.baseUrl;
        if (record(opts.paths)) config.paths = Object.fromEntries(Object.entries(opts.paths).map(([k, v]) => [k, strings(v)]));
      }
    }
    return Object.keys(config).length ? [JSON.stringify(config)] : [];
  } catch {
    return [];
  }
}

export function nearest<T>(dir: string, lookup: (directory: string) => T | undefined): T | undefined {
  for (;;) {
    const found = lookup(dir);
    if (found !== undefined || dir === '.') return found;
    dir = posix.dirname(dir);
  }
}

/** Resolve a single asterisk, with exact keys first and more specific patterns before general ones. */
function matching(map: Record<string, unknown>, key: string): { value: unknown; star: string } | undefined {
  if (Object.hasOwn(map, key)) return { value: map[key], star: '' };
  let best: { value: unknown; star: string; prefix: number; suffix: number } | undefined;
  for (const [pattern, value] of Object.entries(map)) {
    const [before, after, extra] = pattern.split('*');
    if (before === undefined || after === undefined || extra !== undefined || key.length < before.length + after.length) continue;
    if (!key.startsWith(before) || !key.endsWith(after)) continue;
    if (!best || before.length > best.prefix || (before.length === best.prefix && after.length > best.suffix)) {
      best = { value, star: key.slice(before.length, key.length - after.length), prefix: before.length, suffix: after.length };
    }
  }
  return best;
}

interface Aliases {
  base?: string;
  rules?: { dir: string; paths: Record<string, string[]> };
}

export function configuredJs(files: readonly { path: string; facts: string[] }[], resolve: (base: string) => string | undefined) {
  const configs = new Map<string, Config>();
  for (const f of files) if (configFile(f.path)) configs.set(f.path, f.facts[0] ? JSON.parse(f.facts[0]) as Config : {});
  const patterns = configs.get('pnpm-workspace.yaml')?.workspaces ?? configs.get('package.json')?.workspaces ?? [];
  const members = new Map<string, string | null>();
  // Compile workspace globs once. Invalid or unreasonably long patterns cannot prevent a tree from mapping.
  const globs = patterns.flatMap(pattern => {
    try { return [{ exclude: pattern.startsWith('!'), matches: picomatch(pattern.replace(/^!/, '').replace(/^\.\//, ''), { nonegate: true }) }]; }
    catch { return []; }
  });
  for (const [path, cfg] of configs) {
    if (!cfg.name || posix.basename(path) !== 'package.json') continue;
    const dir = posix.dirname(path);
    if (globs.some(g => !g.exclude && g.matches(dir)) && !globs.some(g => g.exclude && g.matches(dir))) {
      members.set(cfg.name, members.has(cfg.name) ? null : path);
    }
  }

  const aliases = new Map<string, Aliases>();
  function inherited(path: string, visiting = new Set<string>()): Aliases | undefined {
    const cached = aliases.get(path);
    if (cached) return cached;
    const config = configs.get(path);
    if (!config || visiting.has(path) || visiting.size >= 64) return undefined;
    const dir = posix.dirname(path);
    const result: Aliases = {};
    visiting.add(path);
    for (const parent of config.extends ?? []) {
      if (!parent.startsWith('./') && !parent.startsWith('../')) return undefined;
      const base = posix.join(dir, parent);
      const resolved = inherited(configs.has(base) ? base : base + '.json', visiting);
      if (!resolved) return undefined;
      Object.assign(result, resolved);
    }
    visiting.delete(path);
    if (config.baseUrl !== undefined) result.base = posix.isAbsolute(config.baseUrl) ? config.baseUrl : posix.join(dir, config.baseUrl);
    if (config.paths) result.rules = { dir, paths: config.paths };
    aliases.set(path, result);
    return result;
  }

  // The map does not know runtime export conditions. Only use a tracked target if all applicable branches agree.
  function target(dir: string, value: unknown, star: string, depth = 0): string | undefined {
    if (depth > 32) return undefined;
    if (typeof value === 'string') {
      const path = value.replaceAll('*', () => star);
      if (!path.startsWith('./') || /(?:^|\/)(?:\.\.|node_modules)(?:\/|$)/.test(path)) return undefined;
      return resolve(posix.join(dir, path));
    }
    if (!record(value)) return undefined;
    const choices = Object.entries(value).filter(([key]) => ['node', 'import', 'require', 'default'].includes(key));
    const results = new Set(choices.map(([, v]) => target(dir, v, star, depth + 1)));
    return results.size === 1 ? [...results][0] : undefined;
  }

  function workspaceEntry(spec: string): string | undefined {
    const member = members.get(spec);
    if (!member) return undefined;
    const pkg = configs.get(member)!;
    const root = posix.dirname(member);
    if (pkg.exports !== undefined) {
      return target(root, record(pkg.exports) && Object.hasOwn(pkg.exports, '.') ? pkg.exports['.'] : pkg.exports, '');
    }
    return resolve(posix.join(root, pkg.main ?? 'index'));
  }

  return (path: string, spec: string): string | undefined => {
    const dir = posix.dirname(path);
    const conf = nearest(dir, d => ['tsconfig.json', 'jsconfig.json'].map(f => posix.join(d, f)).find(p => configs.has(p)));
    const rules = conf ? inherited(conf) : undefined;
    const alias = rules?.rules && matching(rules.rules.paths, spec);
    if (alias && rules?.rules) {
      for (const candidate of strings(alias.value)) {
        if (posix.isAbsolute(candidate)) continue;
        const hit = resolve(posix.join(rules.base ?? rules.rules.dir, candidate.replace('*', () => alias.star)));
        if (hit) return hit;
      }
    }
    if (rules?.base && !posix.isAbsolute(spec)) {
      const hit = resolve(posix.join(rules.base, spec));
      if (hit) return hit;
    }
    if (spec.startsWith('#')) {
      const manifest = nearest(dir, d => configs.has(posix.join(d, 'package.json')) ? posix.join(d, 'package.json') : undefined);
      const imports = manifest && configs.get(manifest)?.imports;
      if (!manifest || !record(imports)) return undefined;
      const found = matching(imports, spec);
      if (!found) return undefined;
      if (typeof found.value === 'string' && !found.value.startsWith('.')) {
        return workspaceEntry(found.value.replaceAll('*', () => found.star));
      }
      return target(posix.dirname(manifest), found.value, found.star);
    }
    return workspaceEntry(spec);
  };
}
