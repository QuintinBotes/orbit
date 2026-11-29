import { posix } from 'node:path';
import { nearest } from './js-config.ts';

export function projectReferences(xml: string): string[] {
  const refs: string[] = [];
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<ProjectReference\b([^>]+)>/gi)) {
    const value = /\bInclude\s*=\s*(["'])([^"']+)\1/i.exec(m[1]!)?.[2]?.replaceAll('\\', '/');
    if (value && !/[;$*?%]/.test(value) && !posix.isAbsolute(value)) refs.push('reference:' + value);
  }
  return refs;
}

const jvmRoot = /(?:^|\/)src\/(?:main|test)\/(?:java|kotlin)\//;
const prefix = (facts: readonly string[], key: string) => facts.filter(f => f.startsWith(key)).map(f => f.slice(key.length));

/** Keep declarations separate from imports so a package declaration never creates an edge. */
export function managedFacts(lang: 'cs' | 'jvm', text: string): string[] {
  const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"""[\s\S]*?"""|@"(?:""|[^"])*"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, ' ');
  const facts = new Set<string>();
  if (lang === 'jvm') {
    const pkg = /^\s*package\s+([\w.]+)/m.exec(code)?.[1];
    if (pkg) for (const name of declaredTypes(code, 0)) facts.add('decl:' + pkg + '.' + name);
    for (const m of code.matchAll(/(?:^|;)\s*import\s+([\w.]+)(?=\s|;|$)/gm)) facts.add('import:' + m[1]);
  } else {
    const spaces = [...code.matchAll(/\bnamespace\s+([\w.]+)\s*([;{])/g)];
    const names = declaredTypes(code, spaces[0]?.[2] === '{' ? 1 : 0);
    // Multiple or nested namespaces need a scope-aware parser to assign their declarations.
    if (spaces.length === 1 && names.length) {
      facts.add('namespace:' + spaces[0]![1]);
      for (const name of names) facts.add('decl:' + name);
    }
    for (const m of code.matchAll(/\busing\s+(?:global::)?([\w.]+)\s*;/g)) facts.add('import:' + m[1]);
    const body = code.replace(/\b(?:using|namespace)\s+(?:global::)?[\w.]+\s*(?=[;{])/g, '')
      .replace(/(?:\.|::)\s*[A-Za-z_]\w*/g, '');
    facts.add('words:' + [...new Set(body.match(/[A-Za-z_]\w*/g) ?? [])].join(' '));
  }
  return [...facts];
}

// A nested type is a member of its enclosing type. Importing the package or namespace does not import it.
function declaredTypes(code: string, declarationDepth: number): string[] {
  const names: string[] = [];
  let depth = 0;
  const tokens = /[{}]|\b(?:class|struct|enum|interface|object|record(?:\s+(?:class|struct))?|delegate\s+\w+)\s+([A-Za-z_]\w*)/g;
  for (const token of code.matchAll(tokens)) {
    if (token[0] === '{') depth++;
    else if (token[0] === '}') depth--;
    else if (depth === declarationDepth && token[1]) names.push(token[1]);
  }
  return names;
}

export function managedIndex(files: readonly { path: string; facts: string[] }[]) {
  const projects = new Map<string, string | null>();
  const refs = new Map<string, Set<string>>();
  const namespaces = new Map<string, string[]>();
  const types = new Map<string, string[]>();
  const namedTypes = new Map<string, string[]>();
  for (const f of files) {
    if (/\.csproj$/i.test(f.path)) {
      const dir = posix.dirname(f.path);
      projects.set(dir, projects.has(dir) ? null : f.path);
      refs.set(f.path, new Set([f.path, ...prefix(f.facts, 'reference:').map(p => posix.join(dir, p))]));
    } else if (f.path.endsWith('.cs')) {
      namedTypes.set(f.path, prefix(f.facts, 'decl:'));
      for (const name of prefix(f.facts, 'namespace:')) append(namespaces, name, f.path);
    } else if (/\.(?:java|kt)$/.test(f.path) && jvmRoot.test(f.path)) {
      for (const name of prefix(f.facts, 'decl:')) append(types, name, f.path);
    }
  }
  const owner = (path: string) => nearest(posix.dirname(path), d => projects.get(d));
  return {
    imports(path: string, facts: readonly string[]): string[] {
      const names = prefix(facts, 'import:');
      if (!path.endsWith('.cs')) return names.flatMap(name => {
        const matches = types.get(name);
        return matches?.length === 1 ? matches : [];
      });
      const project = owner(path);
      if (!project) return [];
      const visible = refs.get(project)!;
      return names.flatMap(name => (namespaces.get(name) ?? []).filter(p => visible.has(owner(p) ?? '')));
    },
    /** A C# using names every type in a namespace. Test evidence requires a type named by that test. */
    covered(facts: readonly string[], imports: readonly string[]): readonly string[] {
      const words = new Set(prefix(facts, 'words:')[0]?.split(' '));
      return imports.filter(path => namedTypes.get(path)?.some(type => words.has(type)));
    },
  };
}

function append(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
