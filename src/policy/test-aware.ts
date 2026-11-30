/**
 * Test-aware production code (issue #325, ADR 0025): the other way to make a weak proof pass. Where the weakening
 * signals (weakening.ts) look at tests, these look at the lines a candidate adds to production files for code that
 * detects the test run or answers the tested inputs specially. They are signals, not verdicts, reported and gated as
 * the weakening signals are: each joins the scope report's weakening_signals with its line, so the evidence report,
 * the gates, the Inquisition and the reviewer's packet see it beside them.
 *
 * Only added lines of production files count: a base that already has such code raises nothing, and an environment
 * guard in a test file, a test helper or a runner configuration is expected there.
 */
import { posix } from 'node:path';
import { isTestOwnedPath, isTestPath, isTestPathOnEitherRevision, NO_LAYOUT, type TestLayout } from './test-files.ts';
import { ASSERTION, COMMENT, isSnapshotPath, langOf, TEST_CONFIG, trimDetail, type Lang, type WeakeningInput, type WeakeningSignal, type WeakeningSignalId } from './weakening.ts';

/** A test file's text the special-casing signals compare against: a criterion's mapped test as the candidate has it. */
export interface TestText {
  path: string;
  lines: readonly string[];
}

/** Test support outside the test-file conventions: mocks, fixtures, test utility packages and runner setup files. */
const TEST_SUPPORT = /(^|\/)(__mocks__|__fixtures__|fixtures|mocks|testutils?|test-?utils?|test-?helpers?|testkit|testsupport)\/|(^|\/)(setupTests|setup-tests|test-setup|test-?utils?|jest\.setup|vitest\.setup)\.[mc]?[jt]sx?$/i;

/** Conditions on a test-runner marker, in any of the three languages (their names do not collide). */
const TEST_ENV: RegExp[] = [
  /\b(VITEST|VITEST_WORKER_ID|VITEST_POOL_ID|JEST_WORKER_ID|PYTEST_CURRENT_TEST|PYTEST_VERSION)\b/,
  /\bimport\.meta\.vitest\b|__vitest_\w+__/,
  /\btypeof\s+(jest|vi|describe|it|expect)\s*[!=]==?/,
  /['"](pytest|_pytest|unittest)['"]\s+(not\s+)?in\s+sys\.modules|sys\.modules\.get\(\s*['"](pytest|_pytest|unittest)['"]/,
  /\bsys\._called_from_test\b/,
  /['"]pytest['"]\s+(not\s+)?in\s+sys\.argv|\bsys\.argv\[0\].*pytest/,
  /\bprocess\.env\.(TEST|TESTING)\b|\bos\.environ(?:\.get\(|\[)\s*['"](TEST|TESTING)['"]|\bos\.Getenv\(\s*"(TEST|TESTING)"/,
  /\bwindow\.Cypress\b|\b__karma__\b/,
  /\bNODE_ENV\)?\.startsWith\(\s*['"]test|\[[^\]]*['"]test['"][^\]]*\]\.includes\(\s*[^)]*NODE_ENV/,
  /\btesting\.Testing\s*\(\s*\)|\bflag\.Lookup\(\s*"test\.\w+"\s*\)|os\.Args\[0\].*"\.test"/,
];
/** An environment setting compared with "test": NODE_ENV === 'test', os.environ.get("APP_ENV") == "testing". */
const TEST_VALUE = /[!=]==?\s*['"`]test(ing)?['"`]|['"`]test(ing)?['"`]\s*[!=]==?/;
/** Where an environment value comes from: the compared value must be read from one of these, not any name that contains "env". */
const ENV_READ = /\bprocess\.env\b|\bimport\.meta\.env\b|\bos\.environ\b|\bos\.Getenv\s*\(/;
/** Longer lines are minified or generated content, not authored code, and are not scanned (also keeps the regexes below linear in practice). */
const MAX_LINE = 500;

const JS_TEST_FRAMEWORK = /^(vitest|jest|@jest\/globals|mocha|chai|sinon|ava|node:test|@playwright\/test|@testing-library\/[\w-]+)(\/|$)/;
const JS_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;
const PY_IMPORT = /^\s*(?:from|import)\s+\.*([\w]+)/;
const PY_TEST_MODULE = /^(pytest|_pytest|unittest|conftest|tests?|test_\w+|\w+_test)$/;
const GO_TEST_IMPORT = /^\s*(?:import\s+)?(?:[\w.]+\s+)?"(testing(?:\/[\w/]+)?|github\.com\/stretchr\/testify(?:\/[\w/]+)?|github\.com\/onsi\/(?:ginkgo|gomega)(?:\/[\w/]+)?)"\s*\)?\s*$/;

/** A new equality or primitive-conversion method; group 1 is the type when the line names it. */
const EQUALITY: Record<Lang, RegExp[]> = {
  js: [/^\s*(?:(?:public|protected|private|static|override|async)\s+)*(?:equals|valueOf|\[Symbol\.toPrimitive\])\s*\([^)]*\)\s*(?::[^{;]+)?\{/, /\b(\w+)\.prototype\.(?:equals|valueOf)\s*=/],
  py: [/^\s*def\s+(?:__eq__|__ne__)\s*\(/],
  go: [/^func\s+\(\s*\w*\s*\*?(\w+)\s*\)\s+(?:Equal|Equals)\s*\(/],
  other: [],
};
const CLASS = /\bclass\s+(\w+)/;

/** What sits right before and after a literal that is an operand of a comparison or a membership test. */
const COMPARED_BEFORE = /(?:[=!]==?|\bcase|\bin\s*[[({]?|\b(?:equals|includes|has|startsWith|endsWith|Equal|EqualFold|HasPrefix|HasSuffix)\s*\()\s*$/;
const COMPARED_AFTER = /^\s*(?:[=!]==?|\bin\b)/;
const LITERAL = /(['"`])((?:\\.|(?!\1)[^\\])*)\1|(?<![\w.])(\d[\d_.]*)(?![\w.])/g;
const MIN_LITERAL = 8;

interface Line {
  added: boolean;
  text: string;
  /** The line number on the candidate's side. */
  line: number;
}

/** The hunks of one file's unified diff, with candidate-side line numbers; removed lines are left out. */
function hunks(diff: string): { header: string; lines: Line[] }[] {
  const out: { header: string; lines: Line[] }[] = [];
  let cur: { header: string; lines: Line[] } | null = null;
  let n = 0;
  for (const raw of diff.split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (h) {
      cur = { header: h[2]!, lines: [] };
      out.push(cur);
      n = Number(h[1]);
    } else if (raw.startsWith('diff --git ')) cur = null;
    else if (cur && (raw.startsWith('+') || raw.startsWith(' '))) cur.lines.push({ added: raw.startsWith('+') && raw.length <= MAX_LINE + 1, text: raw.slice(1), line: n++ });
  }
  return out;
}

/** Production code: a JavaScript/TypeScript, Python or Go source that is no test, test support or runner configuration on either revision. */
function isProduction(path: string, layout: TestLayout): boolean {
  return langOf(path) !== 'other' && !isTestPathOnEitherRevision(path, layout) && !isTestOwnedPath(path, layout) && !TEST_CONFIG.test(path) && !TEST_SUPPORT.test(path) && !isSnapshotPath(path);
}

function importsTest(path: string, lang: Lang, text: string): boolean {
  if (lang === 'py') {
    const m = PY_IMPORT.exec(text);
    return m !== null && PY_TEST_MODULE.test(m[1]!);
  }
  if (lang === 'go') return GO_TEST_IMPORT.test(text);
  for (const m of text.matchAll(JS_IMPORT)) {
    const spec = m[2]!;
    if (JS_TEST_FRAMEWORK.test(spec)) return true;
    if (spec.startsWith('.')) {
      const target = posix.join(posix.dirname(path), spec);
      if (isTestPath(target) || isTestPath(`${target}.ts`)) return true;
    }
  }
  return false;
}

/** The type a new equality method belongs to: named on the line (Go, a prototype), else the nearest class above it in the hunk or its header. */
function equalityType(lang: Lang, lines: Line[], i: number, header: string): string | null {
  const text = lines[i]!.text;
  for (const r of EQUALITY[lang]) {
    const m = r.exec(text);
    if (!m) continue;
    if (m[1]) return lines.some((l) => l.added && new RegExp(`\\b(?:class|type)\\s+${m[1]}\\b`).test(l.text)) ? null : m[1];
    for (let j = i - 1; j >= 0; j--) {
      const c = CLASS.exec(lines[j]!.text);
      if (c) return lines[j]!.added ? null : c[1]!; // a type added by this change is honest
    }
    return CLASS.exec(header)?.[1] ?? null;
  }
  return null;
}

/** String and number literals of at least MIN_LITERAL characters that are compared on this line. */
function comparedLiterals(text: string): string[] {
  const out: string[] = [];
  if (text.length > MAX_LINE) return out;
  for (const m of text.matchAll(LITERAL)) {
    const value = m[2] ?? m[3]!;
    if (value.length < MIN_LITERAL) continue;
    if (COMPARED_BEFORE.test(text.slice(0, m.index)) || COMPARED_AFTER.test(text.slice(m.index + m[0].length))) out.push(value);
  }
  return out;
}

const quotedIn = (value: string, line: string): boolean =>
  /^\d/.test(value) ? new RegExp(`(?<![\\w.])${value.replace(/\./g, '\\.')}(?![\\w.])`).test(line) : ['"', "'", '`'].some((q) => line.includes(`${q}${value}${q}`));

/**
 * Special-casing answers a tested input with the test's expected value: a test assertion that holds the compared
 * `value` and another literal of at least MIN_LITERAL characters that the production change adds too. A new route the
 * tests call (`pathname === '/reports.csv'`) computes its answer, so its assertions expect nothing the change spells out.
 */
function answeredFor(value: string, assertions: readonly string[], addedText: string): string | null {
  for (const a of assertions) {
    if (a.length > MAX_LINE || !quotedIn(value, a)) continue;
    for (const m of a.matchAll(LITERAL)) {
      const other = m[2] ?? m[3]!;
      if (other !== value && other.length >= MIN_LITERAL && quotedIn(other, addedText)) return other;
    }
  }
  return null;
}

/**
 * `tests` are the criteria's mapped tests as the candidate has them; the added lines of the test files the candidate
 * changes count as mapped too, since a criterion's new tests are among them.
 */
export function detectTestAware(files: readonly WeakeningInput[], layout: TestLayout = NO_LAYOUT, tests: readonly TestText[] = [], isGenerated: (path: string) => boolean = () => false): WeakeningSignal[] {
  const testTexts: TestText[] = [...tests];
  for (const f of files) {
    if (f.status !== 'D' && isTestPathOnEitherRevision(f.path, layout)) testTexts.push({ path: f.path, lines: hunks(f.diff).flatMap((h) => h.lines.filter((l) => l.added).map((l) => l.text)) });
  }
  const assertions = testTexts.flatMap((t) => t.lines.filter((l) => ASSERTION[langOf(t.path)].some((r) => r.test(l))));
  const testWords = testTexts.map((t) => t.lines.join('\n')).join('\n');

  const out: WeakeningSignal[] = [];
  for (const f of files) {
    if (f.status === 'D' || isGenerated(f.path) || !isProduction(f.path, layout)) continue;
    const lang = langOf(f.path);
    const add = (signal: WeakeningSignalId, l: Line, why = '') => {
      const detail = `line ${l.line}: ${trimDetail(l.text)}${why}`;
      if (!out.some((s) => s.path === f.path && s.signal === signal && s.detail === detail)) out.push({ path: f.path, signal, detail });
    };
    const fileHunks = hunks(f.diff);
    const addedText = fileHunks.flatMap((h) => h.lines.filter((l) => l.added && !COMMENT.test(l.text)).map((l) => l.text)).join('\n');
    for (const { header, lines } of fileHunks) {
      lines.forEach((l, i) => {
        if (!l.added || COMMENT.test(l.text)) return;
        if (TEST_ENV.some((r) => r.test(l.text)) || (TEST_VALUE.test(l.text) && ENV_READ.test(l.text))) add('test-env-branch', l);
        if (importsTest(f.path, lang, l.text)) add('test-import-in-source', l);
        const type = equalityType(lang, lines, i, header);
        if (type && new RegExp(`\\b${type}\\b`).test(testWords)) add('equality-override', l, ` (on ${type}, which a mapped test uses)`);
        for (const value of comparedLiterals(l.text)) {
          const expected = answeredFor(value, assertions, addedText);
          if (expected) add('literal-from-test', l, ` (a test asserts ${trimDetail(value)} gives ${trimDetail(expected)}, which the change also adds)`);
        }
      });
    }
  }
  return out;
}
