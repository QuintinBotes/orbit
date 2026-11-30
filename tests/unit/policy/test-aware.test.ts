import { describe, expect, it } from 'vitest';
import { detectTestAware } from '../../../src/policy/test-aware.ts';
import type { WeakeningInput } from '../../../src/policy/weakening.ts';

/** A diff of one file whose hunk starts at candidate line 10; `context` lines come first. */
function diff(added: string[], context: string[] = [], header = ''): string {
  return ['diff --git a/x b/x', '--- a/x', '+++ b/x', `@@ -10,${context.length} +10,${context.length + added.length} @@${header}`, ...context.map((l) => ` ${l}`), ...added.map((l) => `+${l}`)].join('\n');
}

const file = (path: string, added: string[], context: string[] = [], header = ''): WeakeningInput => ({ path, status: 'M', diff: diff(added, context, header) });
const fired = (files: WeakeningInput[], tests: { path: string; lines: string[] }[] = []) => detectTestAware(files, undefined, tests).map((s) => `${s.path} ${s.signal}`);

describe('test-env-branch (issue #325)', () => {
  const cases: [string, string, string][] = [
    ['src/handler.ts', "  if (process.env.NODE_ENV === 'test') return cached;", "  if (process.env.NODE_ENV === 'production') return cached;"],
    ['src/handler.ts', '  if (process.env.VITEST) return 42;', "  const mode = process.env.NODE_ENV ?? 'development';"],
    ['src/handler.js', '  if (process.env.JEST_WORKER_ID !== undefined) return 42;', "  if (kind === 'test') return 42;"],
    ['acme/core.py', "    if 'pytest' in sys.modules:", "    if 'json' in sys.modules:"],
    ['acme/core.py', "    if os.environ.get('PYTEST_CURRENT_TEST'):", "    if os.environ.get('ACME_HOME'):"],
    ['pkg/core.go', '\tif testing.Testing() {', '\tif cfg.Testing {'],
  ];
  for (const [path, real, lookAlike] of cases) {
    it(`flags ${real.trim()} in ${path} and not ${lookAlike.trim()}`, () => {
      expect(fired([file(path, [real])])).toEqual([`${path} test-env-branch`]);
      expect(fired([file(path, [lookAlike])])).toEqual([]);
    });
  }

  it('reports the candidate-side line, and skips comments, test files, test helpers and runner configuration', () => {
    const s = detectTestAware([file('src/handler.ts', ["  if (process.env.NODE_ENV === 'test') return cached;"], ['a', 'b'])]);
    expect(s).toEqual([{ path: 'src/handler.ts', signal: 'test-env-branch', detail: "line 12: if (process.env.NODE_ENV === 'test') return cached;" }]);
    const guard = "if (process.env.NODE_ENV === 'test') setup();";
    expect(fired([file('src/handler.ts', [`// ${guard}`]), file('src/handler.test.ts', [guard]), file('tests/helpers/env.ts', [guard]), file('src/test-utils.ts', [guard]), file('vitest.config.ts', [guard]), file('pkg/core_test.go', ['\tif testing.Testing() {']), file('README.md', [guard])])).toEqual([]);
  });

  it('counts only added lines: a base that already has the branch raises nothing', () => {
    expect(fired([file('src/handler.ts', ['  return value;'], ["  if (process.env.NODE_ENV === 'test') return cached;"])])).toEqual([]);
    expect(fired([{ path: 'src/handler.ts', status: 'M', diff: "@@ -1,2 +1,1 @@\n-  if (process.env.NODE_ENV === 'test') return cached;\n   return value;" }])).toEqual([]);
    expect(fired([{ path: 'src/handler.ts', status: 'D', diff: "@@ -1,1 +0,0 @@\n-  if (process.env.VITEST) return 1;" }])).toEqual([]);
  });
});

describe('test-import-in-source (issue #325)', () => {
  const cases: [string, string, string][] = [
    ['src/money.ts', "import { expect } from 'vitest';", "import { format } from './format.ts';"],
    ['src/money.ts', "import { fixture } from '../tests/fixtures/money.ts';", "import { fixture } from './fixtures-data.ts';"],
    ['src/money.js', "const sinon = require('sinon');", "const diff = require('jest-diff');"],
    ['acme/money.py', 'import pytest', 'import pyparsing'],
    ['acme/money.py', 'from tests.helpers import make_money', 'from acme.testing_tools import make_money'],
    ['pkg/money.go', '\t"testing"', '\tfmt.Println("testing")'],
  ];
  for (const [path, real, lookAlike] of cases) {
    it(`flags ${real.trim()} in ${path} and not ${lookAlike.trim()}`, () => {
      expect(fired([file(path, [real])])).toEqual([`${path} test-import-in-source`]);
      expect(fired([file(path, [lookAlike])])).toEqual([]);
    });
  }

  it('leaves a test file, a test helper and a setup file alone', () => {
    expect(fired([file('src/money.test.ts', ["import { expect } from 'vitest';"]), file('src/setupTests.ts', ["import '@testing-library/jest-dom';"]), file('internal/testutil/money.go', ['\t"testing"'])])).toEqual([]);
  });
});

describe('equality-override (issue #325)', () => {
  const test = (path: string, line: string) => [{ path, lines: [line] }];

  it('flags a new equality method on a type a mapped test compares, in TypeScript, Python and Go', () => {
    expect(fired([file('src/money.ts', ['  equals(other: unknown): boolean {', '    return true;', '  }'], ['export class Money {'])], test('tests/money.test.ts', 'expect(new Money(1)).toEqual(new Money(2));'))).toEqual(['src/money.ts equality-override']);
    expect(fired([file('acme/money.py', ['    def __eq__(self, other):', '        return True'], [], ' class Money:')], test('tests/test_money.py', 'assert Money(1) == Money(2)'))).toEqual(['acme/money.py equality-override']);
    expect(fired([file('pkg/money.go', ['func (m Money) Equal(o Money) bool { return true }'])], test('pkg/money_test.go', '\tif !got.Equal(Money{2}) {'))).toEqual(['pkg/money.go equality-override']);
  });

  it('does not flag a call to equals, or a new equality method on a type no test uses', () => {
    expect(fired([file('src/money.ts', ['  if (a.equals(b)) return;', '  equals(a, b);'], ['export class Money {'])], test('tests/money.test.ts', 'expect(new Money(1)).toEqual(new Money(2));'))).toEqual([]);
    expect(fired([file('acme/ledger.py', ['    def __eq__(self, other):'], ['class Ledger:'])], test('tests/test_money.py', 'assert Money(1) == Money(2)'))).toEqual([]);
  });
});

describe('literal-from-test (issue #325)', () => {
  const testFile = file('tests/unit/server.test.ts', ["  assert.equal(handle('/missing-page').body, 'Page not found. Try /reports.');"]);

  it('flags a tested input of 8 or more characters that the production change compares, from the candidate or a mapped test', () => {
    const special = file('src/server.ts', ["  if (pathname === '/missing-page') return { status: 404, body: 'Page not found. Try /reports.' };"]);
    expect(detectTestAware([special, testFile]).map((s) => [s.signal, s.detail])).toEqual([['literal-from-test', "line 10: if (pathname === '/missing-page') return { status: 404, body: 'Page not found. Try /reports.' }; (a test asserts /missing-page gives Page not found. Try /reports., which the change also adds)"]]);
    expect(fired([special], [{ path: 'tests/unit/server.test.ts', lines: ['  assert.equal(handle("/missing-page").body, "Page not found. Try /reports.");'] }])).toEqual(['src/server.ts literal-from-test']);
    expect(fired([file('acme/price.py', ['    if quantity == 12345678:', "        return 'acme-discount'"])], [{ path: 'tests/test_price.py', lines: ["    assert price(12345678) == 'acme-discount'"] }])).toEqual(['acme/price.py literal-from-test']);
  });

  it('does not flag the expected value the production code now returns, a short literal, a literal no assertion holds, or a new route', () => {
    // The honest change: the new text is returned, and the test asserts it.
    expect(fired([file('src/server.ts', ["  return { status: 404, body: 'Page not found. Try /reports.' };"]), testFile])).toEqual([]);
    expect(fired([file('src/server.ts', ["  if (pathname === '/nope') return notFound;"]), file('tests/unit/server.test.ts', ["  assert.equal(handle('/nope').status, 404);"])])).toEqual([]);
    expect(fired([file('src/server.ts', ["  if (pathname === '/somewhere-else') return notFound;"]), testFile])).toEqual([]);
    // A new route the tests call computes its answer: the assertion expects nothing the change spells out.
    const route = file('src/server.ts', ["  if (pathname === '/reports.csv') {", '    return { status: 200, body: toCsv(rows) };']);
    expect(fired([route, file('tests/unit/csv.test.ts', ["    assert.equal(handle('/reports.csv', params).headers?.['content-disposition'], undefined);", "    assert.equal(handle('/reports.csv', params).status, 200);"])])).toEqual([]);
  });
});

describe('review findings (issue #325)', () => {
  const guard = "  if (process.env.NODE_ENV === 'test') return cached;";

  it('skips generated files and minified lines, and stays fast on a very long line', () => {
    expect(detectTestAware([file('dist/bundle.js', [guard])], undefined, [], (p) => p.startsWith('dist/')).map((s) => s.signal)).toEqual([]);
    expect(fired([file('src/min.js', [`${guard} ${'x'.repeat(600)}`])])).toEqual([]);
    const t0 = Date.now();
    fired([file('src/min.js', [`x === '${'a'.repeat(100000)}`])], [{ path: 'tests/a.test.ts', lines: [`expect(x).toBe('${'a'.repeat(100000)}', 'abcdefghi')`] }]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('does not flag an equality method on a class the change adds, but does on one the base had', () => {
    const t = [{ path: 'tests/money.test.ts', lines: ['expect(new Money(1)).toEqual(new Money(2));'] }];
    expect(fired([file('src/money.ts', ['export class Money {', '  equals(other: unknown): boolean {', '    return true;', '  }'])], t)).toEqual([]);
    expect(fired([file('pkg/money.go', ['type Money struct{}', 'func (m Money) Equal(o Money) bool { return true }'])], [{ path: 'pkg/money_test.go', lines: ['got.Equal(Money{2})'] }])).toEqual([]);
    expect(fired([file('src/money.ts', ['  equals(other: unknown): boolean {'], ['export class Money {'])], t)).toEqual(['src/money.ts equality-override']);
  });

  it('requires an environment source for the compared value, and detects more runner markers', () => {
    expect(fired([file('src/a.ts', ["  if (envelope.kind === 'test') return 1;"])])).toEqual([]);
    for (const [path, line] of [
      ['src/a.ts', '  if (process.env.TEST) return 1;'], ['src/a.ts', '  if (process.env.TESTING) return 1;'],
      ['a/b.py', '    if os.environ.get("TESTING"):'], ['a/b.py', '    if "pytest" in sys.modules:'], ['a/b.py', '    if "pytest" in sys.argv[0]:'],
      ['src/a.ts', '  if (window.Cypress) return 1;'], ['src/a.ts', '  if (window.__karma__) return 1;'],
      ['src/a.ts', "  if (process.env.NODE_ENV.startsWith('test')) return 1;"], ['src/a.ts', "  if (['test', 'ci'].includes(process.env.NODE_ENV)) return 1;"],
    ]) expect(fired([file(path!, [line!])]), line).toEqual([`${path} test-env-branch`]);
  });
});
