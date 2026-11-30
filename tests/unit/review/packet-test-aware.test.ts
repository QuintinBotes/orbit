/**
 * Issue #325: test-aware production code reaches the reviewer's packet beside the weakening signals, with its file and
 * line, from the real scope inspection of a candidate; code the base already had raises nothing.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildReviewPacket } from '../../../src/review/packet.ts';
import { inspectScope } from '../../../src/policy/scope.ts';
import { contract, evidenceReport, snapshotOf } from './fixtures.ts';

const gitAvailable = spawnSync('git', ['--version']).status === 0;
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Acme Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Acme Dev', GIT_COMMITTER_EMAIL: 'dev@example.com' };

const BASE_SERVER = "export function handle(p: string) {\n  if (process.env.NODE_ENV === 'test') console.log(p);\n  return 'not found';\n}\n";
const CAND_SERVER = "export function handle(p: string) {\n  if (process.env.NODE_ENV === 'test') console.log(p);\n  if (p === '/missing-page') return 'Page not found.';\n  return 'not found';\n}\n";
const TEST = "import assert from 'node:assert/strict';\nimport { handle } from '../src/server.ts';\nassert.equal(handle('/missing-page'), 'Page not found.');\n";

describe.skipIf(!gitAvailable)('review packet: test-aware code signals (issue #325)', () => {
  let top: string;
  let repo: string;
  let base = '';
  let cand = '';
  let tree = '';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: GIT_ENV, encoding: 'utf8' }).trim();
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), content);
  };

  beforeAll(() => {
    top = mkdtempSync(join(tmpdir(), 'orbit-packet-test-aware-'));
    repo = join(top, 'repo');
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    write('src/server.ts', BASE_SERVER);
    write('tests/server.test.ts', TEST);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    base = git('rev-parse', 'HEAD');
    write('src/server.ts', CAND_SERVER);
    git('add', '-A');
    git('commit', '-q', '-m', 'candidate');
    cand = git('rev-parse', 'HEAD');
    tree = git('rev-parse', 'HEAD^{tree}');
  });
  afterAll(() => rmSync(top, { recursive: true, force: true }));

  it('lists the special-cased input under the weakening signals with file and line, and not the base\'s own test branch', async () => {
    const snapshot = snapshotOf();
    // The mapped test is unchanged: only the contract names it, so the inspection reads it from the candidate tree.
    const scope = await inspectScope({ repoRoot: repo, baseRev: base, candidateRev: cand, snapshot, contractTests: ['tests/server.test.ts'] });
    expect(scope.weakening_signals).toEqual([{ path: 'src/server.ts', signal: 'literal-from-test', detail: "line 3: if (p === '/missing-page') return 'Page not found.'; (a test asserts /missing-page gives Page not found., which the change also adds)" }]);
    const unmapped = await inspectScope({ repoRoot: repo, baseRev: base, candidateRev: cand, snapshot });
    expect(unmapped.weakening_signals).toEqual([]);

    const report = evidenceReport(tree);
    const packet = await buildReviewPacket({
      contract: contract(),
      snapshot,
      candidate: { commitSha: cand, treeHash: tree },
      baseRev: base,
      repoRoot: repo,
      evidenceReport: { ...report, scope: { ...report.scope, weakening_signals: [...scope.weakening_signals, { path: 'tests/server.test.ts', signal: 'assertion-removed', detail: '1 assertion line(s) removed, 0 added' }] } },
      ledger: [],
      questions: [],
      provider: 'codex',
    });
    const section = packet.text.slice(packet.text.indexOf('### Test weakening and test-aware code signals'), packet.text.indexOf('### Acceptance evidence'));
    expect(section).toContain('src/server.ts');
    expect(section).toContain("literal-from-test line 3: if (p === '/missing-page')");
    expect(section).toContain('assertion-removed');
  });
});
