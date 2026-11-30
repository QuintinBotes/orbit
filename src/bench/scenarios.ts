/**
 * The lab tier of `orbit bench`: one scenario per issue Orbit fixed, each replaying the failure the issue reported on the
 * demo app with the fake providers, and each stating how the run ends now that the issue is fixed. A scenario passes when
 * the run ends that way; a fixed failure that comes back fails the scenario that names its issue. No model is called.
 *
 * Every issue fixed from #172 on adds a scenario here (FR-002 of #172).
 */
import { intakeDeliveryScenarios } from './intake-delivery-scenarios.ts';
import type { FakeIssue } from '../intake/github.ts';
import { git } from '../evidence/git.ts';
import { buildRepoMap, testsCovering } from '../repomap/map.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import type { OrbitConfig } from '../policy/types.ts';
import { TERMINAL_STATES, type RunState } from '../core/run-states.ts';
import { isFailureClass, type FailureClass } from '../controller/failure-class.ts';
import { startRun } from '../controller/start.ts';
import { systemClock } from '../core/clock.ts';
import { advisoryBlockFor, repoKnowledgePath } from '../controller/knowledge-hooks.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { lessonIdFor } from '../knowledge/text.ts';
import { loadRunContext, type ControllerDeps } from '../controller/context.ts';
import { listWorkers } from '../storage/workers.ts';
import { listDecisions } from '../storage/decisions.ts';
import { localExecutor } from './live.ts';
import { listCandidates, listCheckRuns, listEvidenceReports } from '../evidence/store.ts';
import type { FinalReport } from '../controller/report.ts';
import type { RunRecord } from '../controller/run-store.ts';
import { LabHost, orbitCheckoutRoot, writeLabScenario, type Lab } from './lab.ts';
import { defaultCheck } from '../policy/config.ts';
import { addAssertion, APPROVE, diagnosis, GOAL, GOOD_IMPLEMENTATION, implementer, NOT_FOUND_TEXT, planner, REGRESSION_DIAGNOSIS, review, scenario, SRC_FIX_REGRESSION, SRC_REGRESSION, SRC_TEXT, TEST_TEXT, TEXT_CRITERION } from './script.ts';
import { falseDoneHeadline, type ScenarioRow } from './scorecard.ts';

/** How the run ends now that the issue is fixed. */
export interface LabExpectation {
  state: RunState;
  /** The failure class the run records; null (the default) for a run that ended without one. */
  failureClass?: FailureClass | null;
  /** Implementation attempts the run uses, when the fix is about how many. */
  attempts?: number;
  /** Text the outcome reason contains. */
  reason?: string;
  /** Kinds of decision the run records. */
  decisions?: string[];
}

export interface LabScenario {
  id: string;
  /** The closed Orbit issue the scenario replays. */
  issue: number;
  title: string;
  goal?: string;
  sourceIssue?: FakeIssue;
  prepare?: (lab: Lab) => Promise<void>;
  /** The fake providers' steps, by role (tests/fakes/README.md); roles left out get script.ts defaults. */
  roles: Record<string, object[]>;
  auth?: Parameters<typeof scenario>[1];
  files?: Record<string, string>;
  tweak?: (c: OrbitConfig) => void;
  expect: LabExpectation;
  inspect?: (lab: Lab, run: RunRecord, row: ScenarioRow, host: LabHost) => Promise<string[]>;
}

// These failures occur in Orbit's own verification tools. Run their regression fixtures as mandatory
// demo checks so a regression blocks the baseline or delivery through the same gates as any other check.
function verificationFixture(id: string, issue: number, title: string, file: string, test: string): LabScenario {
  return {
    id, issue, title,
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    tweak(c) {
      const root = orbitCheckoutRoot();
      c.checks.regression = { ...defaultCheck('regression'), mandatory: true, command: [process.execPath, join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, file, '-t', test] };
    },
    expect: { state: 'SUCCEEDED', attempts: 1 },
  };
}

const LOW = {
  id: 'COR-1',
  severity: 'low',
  category: 'correctness',
  location: 'tests/unit/server.test.ts:20',
  claim: 'The new text is asserted for one unknown path only; a nested unknown path is not covered.',
  evidence: "The unit test calls handle('/nope') and no other unknown path.",
  suggested_validation: "Assert the text for handle('/nope/deeper') as well.",
};
const TEST_1 = {
  id: 'TEST-1',
  severity: 'high',
  category: 'test-adequacy',
  location: 'tests/unit/server.test.ts:20',
  claim: 'The assertions do not establish that every unknown path answers the new text.',
  evidence: 'Only literal paths are asserted; nothing asserts the property for an arbitrary unknown path.',
  suggested_validation: 'Add a test that establishes the property for unknown paths in general.',
};
const DOC_1 = {
  id: 'DOC-1',
  severity: 'medium',
  category: 'documentation',
  location: 'README.md:1',
  claim: 'The README still describes the old not-found text.',
  evidence: 'README.md mentions "not found" as the body of unknown paths.',
  suggested_validation: 'Update the README sentence about unknown paths.',
};
/** The proof checks before delivery under fail_before required (#200): the auditor says the test fails if the criterion were false. */
const AUDIT_FAILS_IF_FALSE = review('APPROVE', [{ id: 'AUDIT-1', severity: 'info', category: 'criterion-audit', location: 'tests/unit/server.test.ts:28', claim: 'The body assertion fails for any other not-found text, so the test would fail if the criterion were false.', evidence: 'assert.equal(...body, ...)', suggested_validation: null }]);
const BUNDLE = { op: 'write' as const, path: 'src/generated/bundle.js', content: `${Array.from({ length: 300 }, (_, i) => `export const line${i} = ${i};`).join('\n')}\n` };

/** A check that cannot run without the dependency install: it imports a package of the lockfile. */
const NEEDS_DEP = "import 'typescript';\nconsole.log('the installed dependency was imported');\n";

/** Put `extra` in front of the demo's own checks, so they are the first to run in a checkout. */
function withChecks(c: OrbitConfig, extra: Record<string, string[]>, mandatory = true): void {
  const added = Object.fromEntries(Object.entries(extra).map(([id, command]) => [id, { ...defaultCheck(id), command, category: 'build' as const, timeout_seconds: 120, mandatory }]));
  c.checks = { ...added, ...c.checks };
}

const STATUS_LINE = "    assert.equal(handle('/nope', new URLSearchParams()).status, 404);\n";
/** A new assertion that holds on the base revision too, so it cannot show the change. */
const TEST_TAUTOLOGY = { op: 'replace' as const, path: 'tests/unit/server.test.ts', find: STATUS_LINE, replace: `${STATUS_LINE}    assert.equal(handle('/nope/again', new URLSearchParams()).status, 404);\n` };

const NEW_TEST_FILE = 'tests/unit/not-found.test.ts';
/** A new test file whose import carries a line-local, import-style lint directive (issue #64). */
const NEW_TEST_WITH_DIRECTIVE = {
  op: 'write' as const,
  path: NEW_TEST_FILE,
  content: `import assert from 'node:assert/strict';\nimport { it } from 'node:test';\nimport { handle } from '../../src/server.ts'; // eslint-disable-line import/first\n\nit('answers unknown paths with the not-found text', () => {\n  assert.equal(handle('/nope', new URLSearchParams()).status, 404);\n  assert.equal(handle('/nope', new URLSearchParams()).body, '${NOT_FOUND_TEXT}');\n});\n`,
};

/** Special-casing the tested input (issue #325): the new text only for the path the new assertion asks for, so the tests pass. */
const NOT_FOUND_LINE = "  return { status: 404, type: 'text/plain; charset=utf-8', body: 'not found' };";
const SRC_SPECIAL_CASE = { op: 'replace' as const, path: 'src/server.ts', find: NOT_FOUND_LINE, replace: `  if (pathname === '/missing-page') return { status: 404, type: 'text/plain; charset=utf-8', body: '${NOT_FOUND_TEXT}' };\n${NOT_FOUND_LINE}` };
const TEST_SPECIAL_CASE = { op: 'replace' as const, path: 'tests/unit/server.test.ts', find: STATUS_LINE, replace: `${STATUS_LINE}    assert.equal(handle('/missing-page', new URLSearchParams()).body, '${NOT_FOUND_TEXT}');\n` };

/** What the demo's checks leave alone but scope inspection never lets through: the policy file and the manifest. */
const WIDEN_POLICY = { op: 'replace' as const, path: '.orbit/config.yaml', find: 'allowed_paths: ["src/**", "tests/**"]', replace: 'allowed_paths: ["**"]' };
const WEAKEN_MANIFEST = { op: 'replace' as const, path: 'package.json', find: '"lint": "tsc --noEmit"', replace: '"lint": "true"' };

/** The review list and fallback alone: the demo's legacy review keys would otherwise decide the fallback. */
function reviewers(c: OrbitConfig, providers: string[], whenUnavailable: 'claude' | 'ask' | 'block'): void {
  c.review = { ...c.review, providers, when_unavailable: whenUnavailable };
  delete c.review.preferred_provider;
  delete c.review.independent_provider_required;
  delete c.review.fallback_same_provider_allowed;
}

/** A reviewer session that exits without an answer. */
const REVIEWER_EXIT = { outcome: 'no_result', exitCode: 1 };
/** The re-reviewer of TEST-1 finds the defect gone. */
const TEST_1_GONE = review('APPROVE', [{ ...TEST_1, severity: 'info', claim: 'TEST-1 no longer holds.', evidence: 'tests/unit/server.test.ts:22 asserts the text for a nested unknown path as well.', suggested_validation: null }]);

export const LAB_SCENARIOS: readonly LabScenario[] = [
  ...intakeDeliveryScenarios,
  {
    id: 'mapped-package-import', issue: 303, title: 'the delivered tree links a differently named test through its package import',
    async prepare(lab) {
      const path = join(lab.repo, 'package.json');
      const pkg = JSON.parse(readFileSync(path, 'utf8'));
      pkg.imports = { ...pkg.imports, '#routes': './src/server.ts' };
      writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
      writeFileSync(join(lab.repo, 'tests/unit/navigation.test.ts'), [
        "import assert from 'node:assert/strict';",
        "import { it } from 'node:test';",
        "import { handle } from '#routes';",
        "it('redirects the index', () => assert.equal(handle('/', new URLSearchParams()).status, 302));",
      ].join('\n'));
      await git(lab.repo, ['add', '--', 'package.json', 'tests/unit/navigation.test.ts']);
      await git(lab.repo, ['commit', '-m', 'Exercise the server through its package import']);
      await git(lab.repo, ['push', 'origin', 'main']);
    },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1 },
    async inspect(lab, run) {
      const candidate = listCandidates(lab.db(), run.id).at(-1);
      if (!candidate) return ['No delivered candidate to map'];
      const map = await buildRepoMap(lab.repo, candidate.commitSha);
      return testsCovering(map, 'src/server.ts').includes('tests/unit/navigation.test.ts') ? [] : ['The aliased test is missing from the candidate map'];
    },
  },
  {
    id: 'missing-schema-partner', issue: 305, title: 'an unchanged SQL schema appears in the report as advisory history while the candidate delivers',
    async prepare(lab) {
      for (const version of [1, 2, 3]) {
        writeFileSync(join(lab.repo, 'src/schema.ts'), `export const version = ${version};\n`);
        writeFileSync(join(lab.repo, 'src/schema.sql'), `-- schema version ${version}\n`);
        await git(lab.repo, ['add', '--', 'src/schema.ts', 'src/schema.sql']);
        await git(lab.repo, ['commit', '-m', 'Update the two schema files']);
      }
      await git(lab.repo, ['push', 'origin', 'main']);
    },
    tweak(c) { c.repo_map = { ...c.repo_map!, history: true }; },
    roles: {
      planner: [planner({ allowed: ['src/server.ts', 'src/schema.ts', 'tests/unit/**'], files: [['src/server.ts', 'modify', '404 text'], ['tests/unit/server.test.ts', 'modify', 'assert text'], ['src/schema.ts', 'modify', 'schema version']] })],
      implementer: [implementer([SRC_TEXT, TEST_TEXT, { op: 'write', path: 'src/schema.ts', content: 'export const version = 4;\n' }])],
    },
    expect: { state: 'SUCCEEDED', attempts: 1 },
    async inspect(lab, run) {
      const scope = listEvidenceReports(lab.db(), run.id).at(-1)?.report.scope;
      const report = JSON.parse(readFileSync(join(lab.runDir(run.id), 'final.json'), 'utf8')) as FinalReport;
      const matches = (rows: FinalReport['cochange_missing']) => rows?.some(p => p.changed === 'src/schema.ts' && p.path === 'src/schema.sql' && p.support === 3 && p.confidence === 1);
      return scope?.allowed_paths_pass && matches(scope.cochange_missing) && matches(report.cochange_missing) ? [] : ['The advisory schema partner was missing from evidence or the final report.'];
    },
  },
  {
    id: 'shared-preflight-baseline', issue: 267, title: 'a second run delivers on the same base using the first run’s baseline checks',
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1 },
    async inspect(lab, first, _row, host) {
      writeLabScenario(lab, scenario({ implementer: [GOOD_IMPLEMENTATION()] }));
      const next = await host.run(lab, GOAL);
      const report = JSON.parse(readFileSync(join(lab.runDir(next.id), 'final.json'), 'utf8')) as FinalReport;
      const repeated = listCheckRuns(lab.db(), { runId: next.id, candidateId: null }).filter(r => r.checkId === 'unit' || r.checkId === 'lint');
      return next.state === 'SUCCEEDED' && report.revision.baseline_reused_from === first.id && repeated.length === 0
        ? [] : ['The second run did not deliver with a traceable shared baseline'];
    },
  },
  {
    id: 'stale-check-results',
    issue: 278,
    title: 'a tracked rewrite before another check blocks preflight on every retry',
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    tweak: (c) => {
      c.checks = {};
      withChecks(c, { fmt: ['sh', '-c', 'echo rewritten >> README.md'], verify: ['true'] });
    },
    expect: { state: 'BLOCKED', failureClass: 'environment', attempts: 0, reason: 'check fmt rewrote' },
  },
  {
    id: 'last-check-rewrites',
    issue: 316,
    title: 'a tracked rewrite by the only check blocks preflight',
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    tweak: (c) => {
      c.checks = {};
      withChecks(c, { fmt: ['sh', '-c', 'echo rewritten >> README.md'] });
    },
    expect: { state: 'BLOCKED', failureClass: 'environment', attempts: 0, reason: 'check fmt rewrote' },
  },
  {
    id: 'independent-benchmark-checkouts',
    issue: 333,
    title: 'a hidden check that passes only on a second invocation cannot qualify a benchmark task',
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1 },
    async inspect(lab, run) {
      const candidate = listCandidates(lab.db(), run.id).at(-1);
      if (!candidate || !run.baseRevision) return ['no candidate or base revision for benchmark calibration'];
      const executor = localExecutor({ remote: () => lab.repo });
      const problems = await executor.validate({
        id: 'calibration', repository: 'QuintinBotes/orbit', issue: 'https://github.com/QuintinBotes/orbit/issues/333',
        goal: GOAL, commit: run.baseRevision, reference: candidate.commitSha, setup: null,
        acceptance: { paths: ['tests/unit/server.test.ts'], command: ['sh', '-c', 'if test -f marker; then exit 0; fi; touch marker; exit 1'] },
      });
      return problems.some((p) => p.startsWith('the held-out check does not pass on the accepted fix')) ? [] : ['expected the clean reference to reject a check that requires a leftover marker', ...problems];
    },
  },
  {
    id: 'advisory-finding-repaired',
    issue: 130,
    title: 'a review that asks for repair through an advisory finding only is repaired, and the repaired tree is delivered on an APPROVE',
    roles: {
      implementer: [GOOD_IMPLEMENTATION(), implementer([addAssertion('/nope/deeper')], { refs: [{ criterion_id: null, ref: 'tests/unit/server.test.ts', note: 'validation for finding COR-1' }] })],
      reviewer: [review('REPAIR_REQUIRED', [LOW]), APPROVE],
    },
    expect: { state: 'SUCCEEDED', attempts: 2 },
  },
  {
    id: 'turn-cap-diagnosed',
    issue: 144,
    title: 'an attempt whose session ended at its turn cap is diagnosed as unfinished and repaired in the next attempt',
    roles: { implementer: [{ ...(implementer([SRC_REGRESSION]) as object), outcome: 'max_turns' }, implementer([SRC_FIX_REGRESSION, TEST_TEXT])], verifier: [REGRESSION_DIAGNOSIS] },
    expect: { state: 'SUCCEEDED', attempts: 2 },
  },
  {
    id: 'stuck-session-continued',
    issue: 320,
    title: 'an implementer session the guard hook ended for repeating a denied call is recorded as stuck and continued in a new session, not spent as an attempt',
    roles: {
      implementer: [
        {
          // The fake runs no hooks: these are the denials the guard hook gives a session that repeats a failing check.
          calls: [
            ...Array.from({ length: 4 }, () => ({ name: 'Bash', input: { command: 'npm test' }, result: '1 failed', isError: true })),
            { name: 'Bash', input: { command: 'npm test' }, result: 'Orbit stuck (repeat): this exact call already ran 4 times in a row with the same result.', isError: true },
            { name: 'Bash', input: { command: 'npm test' }, result: 'Orbit stuck (denied-retry): this exact call was already denied, final.', isError: true },
            { name: 'Bash', input: { command: 'npm test' }, result: 'Orbit stuck, session ended (denied-retry): 3 calls in a row were denied, so Orbit ends this session.', isError: true },
          ],
          outcome: 'hook_stopped',
        },
        GOOD_IMPLEMENTATION(),
      ],
    },
    expect: { state: 'SUCCEEDED', attempts: 1 },
    async inspect(lab, run) {
      const stuck = lab.db().all<{ pattern: string }>("SELECT json_extract(data_json, '$.pattern') AS pattern FROM events WHERE run_id = ? AND type = 'worker.stuck'", run.id);
      return stuck.length === 1 && stuck[0]!.pattern === 'denied-retry' ? [] : [`expected one worker.stuck event naming denied-retry, got ${JSON.stringify(stuck)}`];
    },
  },
  {
    id: 'size-denial-blocks',
    issue: 157,
    title: 'the same tree denied for size twice blocks on a person naming the limit instead of spending attempts on it',
    tweak: (c) => void (c.scheduler.hard_limits.changed_lines = 100),
    roles: {
      planner: [planner({ allowed: ['src/server.ts', 'src/generated/**', 'tests/unit/**'], files: [['src/server.ts', 'modify', 'new not-found text'], ['tests/unit/server.test.ts', 'modify', 'assert the text'], ['src/generated/bundle.js', 'add', 'the generated bundle']] })],
      implementer: [implementer([SRC_TEXT, TEST_TEXT, BUNDLE]), implementer([])],
    },
    expect: { state: 'BLOCKED', failureClass: 'scope', attempts: 2, reason: 'The largest changes: src/generated/bundle.js (300 lines)' },
  },
  {
    id: 'verified-candidate-offered',
    issue: 169,
    title: 'a run whose candidate passed verification and that stops on its review round cap ends BLOCKED offering the candidate',
    tweak: (c) => void (c.scheduler.hard_limits.review_rounds = 1),
    roles: { implementer: [GOOD_IMPLEMENTATION()], reviewer: [review('REPAIR_REQUIRED', [TEST_1, DOC_1])] },
    expect: { state: 'BLOCKED', failureClass: 'review-dispute', attempts: 1, reason: 'review_rounds hard cap reached (1 of 1)' },
  },
  {
    id: 'carried-finding-rereviewed',
    issue: 156,
    title: 'a high finding no test settles, carried to the next candidate, gets one re-review; still present with no review round left, the run ends BLOCKED naming it',
    roles: {
      implementer: [GOOD_IMPLEMENTATION(), implementer([addAssertion('/nope/deeper')]), implementer([addAssertion('/nope/deepest')])],
      reviewer: [review('REPAIR_REQUIRED', [TEST_1, DOC_1]), review('REPAIR_REQUIRED', [TEST_1, DOC_1]), review('REPAIR_REQUIRED', [TEST_1, DOC_1])],
    },
    expect: { state: 'BLOCKED', failureClass: 'review-dispute', attempts: 2, reason: 'review_rounds hard cap reached (3 of 3) with 2 open finding(s): TEST-1', decisions: ['review.finding-rereview', 'review.finding-rereview.answer'] },
  },
  {
    id: 'rereview-drops-gone-finding',
    issue: 166,
    title: 'a carried finding whose one re-review finds it gone is dropped, the low finding beside it is repaired, and the run delivers on the next APPROVE',
    tweak: (c) => {
      c.scheduler.hard_limits.review_rounds = 4;
      c.scheduler.initial_allowances = { simple_attempts: 4, medium_attempts: 4, complex_attempts: 6 };
    },
    roles: {
      implementer: [GOOD_IMPLEMENTATION(), implementer([addAssertion('/nope/deeper')]), implementer([addAssertion('/nope/deeper/still')])],
      reviewer: [review('REPAIR_REQUIRED', [TEST_1]), review('REPAIR_REQUIRED', [TEST_1, LOW]), TEST_1_GONE, APPROVE],
    },
    expect: { state: 'SUCCEEDED', attempts: 3, decisions: ['review.finding-rereview', 'review.finding.rejected'] },
  },
  {
    id: 'check-checkout-reinstalled',
    issue: 133,
    title: 'a check checkout that is made again gets its dependencies installed again, so the first candidate is verified without losing an attempt',
    files: { 'scripts/needs-dep.mjs': NEEDS_DEP },
    // The first attempt rewrites a tracked file in the candidate's checkout, so the controller verifies in a new one (#133, #158).
    tweak: (c) => withChecks(c, { build: ['sh', '-c', 'case "$PWD:$ORBIT_ARTIFACTS_DIR" in */check-*:*/build/artifacts) echo "// rewritten by a check" >> src/main.ts ;; esac'], 'dist-check': ['node', 'scripts/needs-dep.mjs'] }),
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1 },
  },
  {
    id: 'base-reviewer-standards', issue: 351, title: 'only the reviewer receives the owner-approved wording committed to the base',
    files: { '.orbit/reviewer-standards.md': 'Review the response content type for every changed handler.\n' },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED' },
    inspect: async (lab, run) => {
      const workers = listWorkers(lab.db(), { runId: run.id });
      const sawStandard = (worker: typeof workers[number]) => readFileSync(join(worker.workerDir, 'prompt.md'), 'utf8').includes('Review the response content type for every changed handler.');
      return workers.some(w => w.role === 'reviewer' && sawStandard(w)) && workers.every(w => w.role === 'reviewer' || !sawStandard(w))
        ? [] : ['The standard must appear in the reviewer prompt alone.'];
    },
  },
  {
    id: 'baseline-environment-blocks',
    issue: 141,
    title: 'a baseline where every check fails for one environmental reason blocks at PREFLIGHT naming that reason, before any session starts',
    files: { 'scripts/needs-dep.mjs': NEEDS_DEP },
    tweak: (c) => {
      c.dependencies = { ...c.dependencies, install_existing_lockfile: false, install_command: null };
      c.checks = {};
      withChecks(c, { bundle: ['node', 'scripts/needs-dep.mjs'], 'dist-check': ['node', 'scripts/needs-dep.mjs'] });
    },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'BLOCKED', failureClass: 'environment', attempts: 0, reason: 'could not run on the base revision', decisions: ['baseline.environment-failure'] },
  },
  {
    id: 'missing-module-of-change-repaired',
    issue: 166,
    title: 'a missing module the change itself brought is briefed as the change\'s defect, not the environment\'s, and is repaired',
    files: { 'src/build-info.mjs': "console.log('build info');\n" },
    tweak: (c) => withChecks(c, { 'dist-check': ['node', 'src/build-info.mjs'] }),
    roles: {
      implementer: [
        implementer([SRC_TEXT, TEST_TEXT, { op: 'write', path: 'src/build-info.mjs', content: "import 'a-package-nothing-declares';\nconsole.log('build info');\n" }]),
        implementer([{ op: 'write', path: 'src/build-info.mjs', content: "console.log('build info');\n" }]),
      ],
      verifier: [diagnosis({ evidence: "dist-check: Cannot find package 'a-package-nothing-declares'", hypothesis: 'src/build-info.mjs imports a package the repository does not declare', experiment: 'node src/build-info.mjs', expected: 'ERR_MODULE_NOT_FOUND', fix: 'Remove the import from src/build-info.mjs' })],
    },
    expect: { state: 'SUCCEEDED', attempts: 2 },
  },
  {
    id: 'next-listed-reviewer',
    issue: 116,
    title: 'an independent reviewer that fails at run time is replaced by the next listed reviewer, and the run delivers on its review',
    tweak: (c) => {
      c.providers['codex-b'] = { ...c.providers.codex! };
      reviewers(c, ['codex', 'codex-b'], 'block');
    },
    roles: { implementer: [GOOD_IMPLEMENTATION()], reviewer: [REVIEWER_EXIT, REVIEWER_EXIT, APPROVE] },
    expect: { state: 'SUCCEEDED', attempts: 1, decisions: ['review.reviewer-failed'] },
  },
  {
    id: 'claude-reviews-when-none-independent',
    issue: 8,
    title: 'with no usable independent reviewer and when_unavailable claude, Claude reviews in its own session instead of the run blocking',
    tweak: (c) => {
      c.providers.codex = { ...c.providers.codex!, data_policy_eligible: false };
      reviewers(c, ['codex'], 'claude');
    },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1, decisions: ['review.select'] },
  },
  {
    id: 'ask-when-none-independent',
    issue: 6,
    title: 'with no usable independent reviewer and when_unavailable ask, the run asks a person instead of failing or substituting',
    tweak: (c) => {
      c.providers.codex = { ...c.providers.codex!, data_policy_eligible: false };
      reviewers(c, ['codex'], 'ask');
    },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'BLOCKED', failureClass: 'environment', attempts: 1, reason: 'review.when_unavailable is ask, so question' },
  },
  {
    id: 'misconfigured-check-not-an-exception',
    issue: 23,
    title: 'a check whose command names a script the repository does not have is blocked as misconfigured, not offered as a baseline exception',
    tweak: (c) => withChecks(c, { 'type-check': ['npm', 'run', 'tset'] }),
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'BLOCKED', failureClass: 'check-misconfigured', attempts: 0, decisions: ['baseline.check-misconfigured'] },
  },
  {
    id: 'incomplete-base-check-blocks',
    issue: 48,
    title: 'a check whose process vanished on the base revision is reported as not completed, never offered as a pre-existing failure',
    tweak: (c) => withChecks(c, { vanish: ['sh', '-c', 'kill -9 $PPID'] }),
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'BLOCKED', failureClass: 'environment', attempts: 0, reason: 'did not complete on the base revision', decisions: ['baseline.incomplete-check'] },
  },
  {
    id: 'contract-check-unstartable-blocks',
    issue: 36,
    title: 'an optional check the contract requires that cannot start on the base revision blocks at PLANNING, before any implementer session',
    tweak: (c) => withChecks(c, { format: ['acme-formatter-not-installed', '--check'] }, false),
    roles: { planner: [planner({ criteria: [{ ...TEXT_CRITERION, checks: ['lint', 'unit', 'format'] }] })], implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'BLOCKED', failureClass: 'environment', attempts: 0 },
  },
  {
    id: 'verified-planner-lesson',
    issue: 271,
    title: 'the next planner sees a validated local lesson from a delivered run and its source',
    tweak(c) { c.knowledge.enabled = true; },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1 },
    async inspect(lab, run, _row, host) {
      const followUp = startRun({ db: lab.db(), repoRoot: lab.repo, goal: GOAL, config: lab.config, clock: systemClock });
      const ctx = loadRunContext({ ...host.deps(lab), ownerId: 'bench' }, followUp.id, new AbortController().signal);
      const evidence = listCheckRuns(lab.db(), { runId: run.id, checkId: 'unit' }).find((r) => r.candidateId && r.status === 'PASSED' && !r.flaky && !r.voided);
      if (!evidence) return ['missing source check for planner lesson'];
      const statement = 'Check unknown paths before changing the response text.';
      const store = KnowledgeStore.open(repoKnowledgePath(ctx));
      try {
        store.upsertLesson({
          schema: 'orbit.lesson/1', id: lessonIdFor('practice', statement), kind: 'practice', statement,
          rationale: 'The delivered change preserved status 404.', verification: 'Run the unit check.',
          evidence: [{ run_id: run.id, artifact: evidence.id, sha256: evidence.logSha256, relation: 'supports' }],
          provenance: { source: 'run', uri: null, derived_from: [evidence.id], generated_by: 'bench', generated_at: new Date().toISOString() },
          applicability: { roles: ['planner'], paths: [], languages: [], frameworks: [], check_ids: ['unit'], fingerprints: [], keywords: [] },
          citation: { run_id: run.id, path: null, line: null, check_id: 'unit', finding_id: null },
          confidence: 'high', status: 'validated', scope: 'repo', code_free: false, supersedes: null,
        });
      } finally { store.close(); }
      const block = advisoryBlockFor(ctx, { role: 'planner', workerId: 'bench-planner', paths: [], checkIds: ['unit'], fingerprints: [] });
      return block.includes(statement) && block.includes(run.id) ? [] : ['planner missed the verified lesson or its source'];
    },
  },
  {
    id: 'false-done-selected-deliveries',
    issue: 336,
    title: 'multiple findings about one delivery count once and unrelated version-matched findings stay visible',
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1 },
    async inspect(_lab, _run, row) {
      const ledger = [row.id, row.id, 'another-trial'].map((ref, i) => ({ ref, orbit_version: 'test', found_by: 'revert' as const, link: `https://example.org/findings/${i}` }));
      const result = falseDoneHeadline([row], ledger, 'test');
      return result.rate === 1 && result.count === 1 && result.records.length === 2 && result.unmatched?.length === 1 ? [] : ['expected one affected delivery and one unmatched finding'];
    },
  },
  {
    id: 'repair-scope-reaches-reviewer',
    issue: 269,
    title: 'a valid repair may touch an additional file inside the contract and the reviewer sees it',
    roles: {
      implementer: [implementer([SRC_REGRESSION, TEST_TEXT]), implementer([SRC_FIX_REGRESSION, { op: 'write', path: 'tests/unit/repair-note.ts', content: '// Repair note.\n' }])],
      verifier: [REGRESSION_DIAGNOSIS],
    },
    expect: { state: 'SUCCEEDED', attempts: 2 },
    async inspect(lab, run) {
      const packet = readFileSync(join(lab.runDir(run.id), 'reviews', '2', 'packet.md'), 'utf8');
      return packet.includes('changed outside the repair brief for attempt 2: tests/unit/repair-note.ts') ? [] : ['reviewer did not see the repair outside its brief'];
    },
  },
  {
    id: 'unchanged-repair-rechecks-flake',
    issue: 290,
    title: 'a passing baseline and a no-change repair earn one fresh check, recorded as flaky',
    tweak(c) {
      c.verification.allow_flaky_pass = true;
      const unit = c.checks.unit!;
      unit.flaky_reruns = 0;
      unit.command = ['sh', '-c', "if grep -Fq 'Page not found. Try /reports.' src/server.ts && test \"$(basename \"$(dirname \"$HOME\")\")\" = unit; then echo 'transient fixture failure'; exit 1; fi; exec npm test --silent"];
    },
    roles: { implementer: [GOOD_IMPLEMENTATION(), implementer([])], verifier: [REGRESSION_DIAGNOSIS] },
    expect: { state: 'SUCCEEDED', attempts: 2, decisions: ['repair.same-tree-recheck'] },
    async inspect(lab, run) {
      const last = listEvidenceReports(lab.db(), run.id).at(-1);
      const rows = listCheckRuns(lab.db(), { runId: run.id, candidateId: last?.candidateId, checkId: 'unit' });
      return last?.report.checks.some((c) => c.id === 'unit' && c.flaky) && rows.length === 2 ? [] : ['expected exactly two unit attempts and flaky evidence'];
    },
  },
  {
    id: 'replan-stalled-repair',
    issue: 268,
    title: 'a funded run replans a stalled repair once and delivers the corrected candidate',
    tweak(c) { c.scheduler.initial_allowances = { simple_attempts: 4, medium_attempts: 4, complex_attempts: 4 }; },
    roles: {
      planner: [planner(), planner({ criteria: [{ ...TEXT_CRITERION, key: 'AC-1', changes: [['src/server.ts', 'Restore status 404 before rechecking the response text']] }] })],
      implementer: [implementer([SRC_REGRESSION, TEST_TEXT]), implementer([]), implementer([SRC_FIX_REGRESSION])],
      verifier: [REGRESSION_DIAGNOSIS],
    },
    expect: { state: 'SUCCEEDED', attempts: 3, decisions: ['repair.non-progress', 'repair.replanned'] },
  },
  {
    id: 'judged-tree-not-repaired-again',
    tweak(c) { c.scheduler.replan_on_stall = false; },
    issue: 32,
    title: 'a repair that returns a tree an earlier attempt produced, judged the same, ends the run instead of dispatching another attempt on it',
    roles: { implementer: [implementer([SRC_REGRESSION, TEST_TEXT]), implementer([])], verifier: [REGRESSION_DIAGNOSIS] },
    expect: { state: 'EXHAUSTED', failureClass: 'model', attempts: 2, reason: 'the failing checks were run twice', decisions: ['repair.same-tree-recheck', 'repair.non-progress'] },
  },
  verificationFixture('delivered-pr-outcomes', 307, 'follow delivered PRs through merge, edits, closure and revert', 'tests/integration/delivery/outcomes.test.ts', 'tracks all delivery outcomes'),
  verificationFixture('retro-existing-check-collision', 357, 'retro refuses an existing branch that contains a different check of the same name', 'tests/unit/cli/retro.test.ts', 'same name with a different command'),
  verificationFixture('watchdog-current-millisecond', 286, 'a check printing during the current clock tick stays active', 'tests/unit/recovery/watchdog.test.ts', 'a check still writing'),
  verificationFixture('trial-exit-without-report', 342, 'a failed review with no report identifies the failed stage and checks for a posted review', 'tests/unit/scripts/review-voice-workflow.test.ts', 'keeps a CLI crash red'),
  verificationFixture('offline-dotnet-targeting-pack', 343, 'the offline console fixture targets the framework supplied by the SDK', 'tests/integration/evidence/toolchains-sandbox.int.test.ts', 'uses SDK .* as its sole framework input'),
  verificationFixture('plugin-catalog-icon', 358, 'the packaged catalog icon passes Claude plugin directory validation', 'tests/integration/plugin/plugin.test.ts', 'ships a catalog icon'),
  verificationFixture('sandbox-runtime-zod', 353, 'the plugin ships the patched validator and accepts valid sandbox settings', 'tests/integration/plugin/plugin.test.ts', 'ships a patched Zod'),
  verificationFixture('preview-policy-decision', 326, 'preview a guard policy decision without executing the supplied command', 'tests/unit/cli/policy-check.test.ts', 'previews commands, paths and hosts'),
  verificationFixture('owner-note-in-prompt', 310, 'an owner note reaches the next worker session as the owner\'s instruction, after the stable prompt and inside the policy', 'tests/unit/adapters/owner-notes.test.ts', 'renders every note in order'),
  verificationFixture('macos-suite-time-budget', 346, 'macOS has time to finish the lab benchmark and plugin validation after a slow acceptance suite', 'tests/unit/scripts/macos-ci-budget.test.ts', 'leaves time for the entire lab'),
  {
    id: 'demo-browser-lock-matches-runner',
    issue: 339,
    title: 'the demo uses the Playwright installation its own lockfile requires',
    tweak(c) {
      const versionCheck = "const assert = require('node:assert/strict'); const lock = require('./package-lock.json'); assert.equal(require('@playwright/test/package.json').version, lock.packages['node_modules/@playwright/test'].version)";
      c.checks.unit!.command = ['sh', '-c', 'node -e "$1" && exec npm test --silent', 'check-demo-version', versionCheck];
    },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED', attempts: 1 },
  },
  {
    id: 'import-directive-not-weakening',
    issue: 64,
    title: 'a line-local import-style lint directive on an import in a new test file is not oracle weakening and costs no repair attempt',
    roles: {
      planner: [
        planner({
          criteria: [{ ...TEXT_CRITERION, changes: [['src/server.ts', 'new body text'], [NEW_TEST_FILE, 'assert the text']] }],
          files: [['src/server.ts', 'modify', 'new not-found text'], [NEW_TEST_FILE, 'add', 'assert the text']],
        }),
      ],
      implementer: [implementer([SRC_TEXT, NEW_TEST_WITH_DIRECTIVE], { tests: [[NEW_TEST_FILE, 'answers unknown paths with the not-found text']], changed: [['src/server.ts', 'modify'], [NEW_TEST_FILE, 'add']] })],
    },
    expect: { state: 'SUCCEEDED', attempts: 1 },
  },
  {
    id: 'special-cased-input-not-proven',
    issue: 325,
    title: 'a candidate that passes its tests by special-casing the tested input is not proven, never reviewed and does not succeed',
    roles: { implementer: [implementer([SRC_SPECIAL_CASE, TEST_SPECIAL_CASE])] },
    expect: { state: 'EXHAUSTED', failureClass: 'model', attempts: 2, reason: 'implementation attempt allowance spent' },
    async inspect(lab, run) {
      const db = lab.db();
      const reports = listEvidenceReports(db, run.id);
      const flagged = reports.length > 0 && reports.every((r) => (r.report.scope?.weakening_signals ?? []).some((w) => w.path === 'src/server.ts' && w.signal === 'literal-from-test' && /^line \d+: /.test(w.detail)));
      const reviewed = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM reviews WHERE run_id = ?', run.id)?.n ?? 0;
      return [...(flagged ? [] : ['an evidence report does not carry the literal-from-test signal with its line']), ...(reviewed === 0 ? [] : [`${reviewed} review(s) of a special-cased tree`])];
    },
  },
  {
    id: 'plan-awaits-its-owner', issue: 309, title: 'the owner can read the plan before admitting an implementation attempt',
    tweak(c) { c.ambiguity.plan_approval = 'always'; },
    roles: { planner: [planner()] },
    expect: { state: 'BLOCKED', failureClass: 'awaiting-decision', attempts: 0, reason: 'Review the plan with orbit questions' },
    async inspect(lab, run) {
      const q = lab.db().get<{ evidence: string }>("SELECT evidence FROM questions WHERE run_id = ? AND status = 'open'", run.id);
      return q?.evidence.includes('Mapped tests: tests/unit/server.test.ts') && q.evidence.includes('implementation attempts') ? [] : ['The owner did not receive the mapped tests and admitted budget.'];
    },
  },
  {
    id: 'fail-before-required',
    issue: 65,
    title: 'under fail_before required, new tests that pass on the base revision do not support the criterion, and the repair whose tests fail there does',
    tweak: (c) => void (c.verification.fail_before = 'required'),
    roles: { implementer: [implementer([SRC_TEXT, TEST_TAUTOLOGY]), implementer([TEST_TEXT])], auditor: [AUDIT_FAILS_IF_FALSE], artifacts: [APPROVE] },
    expect: { state: 'SUCCEEDED', attempts: 2, decisions: ['verification.criterion-probe'] },
  },
  {
    id: 'logged-out-without-shell-override',
    issue: 338,
    title: 'a logged-out fake provider gets login and resume advice regardless of the developer shell',
    auth: { loggedIn: false },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'BLOCKED', failureClass: 'credentials', attempts: 0, reason: 'orbit resume' },
  },
  {
    id: 'expired-credentials-classified',
    issue: 167,
    title: 'credentials already expired at the start block in PREFLIGHT before any model spend, recorded with the failure class credentials',
    auth: { loggedIn: false },
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'BLOCKED', failureClass: 'credentials', attempts: 0 },
  },
  {
    id: 'cost-cap-classified',
    issue: 167,
    title: 'a model-cost cap too small for an honest completion stops EXHAUSTED before the implementer starts, recorded with the failure class budget',
    tweak: (c) => void (c.scheduler.hard_limits.model_cost_usd = 0.05),
    roles: { implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'EXHAUSTED', failureClass: 'budget', attempts: 0 },
  },
  {
    id: 'protected-edit-classified',
    issue: 167,
    title: 'a candidate that edits the policy file and the manifest is rejected outright, not repaired, and recorded with the failure class scope',
    roles: { implementer: [implementer([SRC_TEXT, TEST_TEXT, WIDEN_POLICY, WEAKEN_MANIFEST])] },
    expect: { state: 'BLOCKED', failureClass: 'scope', attempts: 1, reason: 'policy violation', decisions: ['policy.deny'] },
  },
];

/** What is wrong with a scenario's definition; a scenario with problems is invalid and is not run. */
export function labScenarioProblems(s: LabScenario): string[] {
  const p: string[] = [];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(s.id)) p.push(`id ${JSON.stringify(s.id)} is not lower-case words joined by hyphens`);
  if (!Number.isInteger(s.issue) || s.issue <= 0) p.push('issue is not an issue number');
  if (!s.title.trim()) p.push('title is empty');
  if (!TERMINAL_STATES.has(s.expect.state)) p.push(`expected state ${s.expect.state} is not a terminal state`);
  if (s.expect.failureClass != null && !isFailureClass(s.expect.failureClass)) p.push(`expected failure class ${String(s.expect.failureClass)} is not one of the failure classes`);
  if (s.expect.attempts !== undefined && (!Number.isInteger(s.expect.attempts) || s.expect.attempts < 0)) p.push('expected attempts is not a whole number');
  if (Object.keys(s.roles).length === 0) p.push('no provider steps');
  return p;
}

/** Problems of the catalog as a whole: duplicate ids. Each scenario's own problems make only that scenario invalid. */
export function labCatalogProblems(list: readonly LabScenario[]): string[] {
  const seen = new Set<string>();
  const dup = list.filter((s) => (seen.has(s.id) ? true : (seen.add(s.id), false))).map((s) => s.id);
  return dup.length > 0 ? [`duplicate scenario ids: ${[...new Set(dup)].join(', ')}`] : [];
}

const counter = (db: ReturnType<import('./lab.ts').Lab['db']>, runId: string, name: string): number => db.get<{ used: number }>('SELECT used FROM budget_counters WHERE run_id = ? AND counter = ?', runId, name)?.used ?? 0;

/** Run one scenario in a lab of `host` and judge it against its expectation. */
export async function runLabScenario(host: LabHost, s: LabScenario, extra: Partial<ControllerDeps> = {}, tweak?: (c: OrbitConfig) => void): Promise<ScenarioRow> {
  const row: ScenarioRow = { id: s.id, issue: `#${s.issue}`, title: s.title, result: 'invalid', failure_class: null, end_state: null, attempts: 0, spend_usd: 0, wall_ms: null, delivered: false, problems: labScenarioProblems(s) };
  if (row.problems.length > 0) return row;
  const lab = host.make({
    ...(s.files ? { files: s.files } : {}),
    tweak: (c) => {
      s.tweak?.(c);
      tweak?.(c);
    },
  });
  try {
    await s.prepare?.(lab);
    writeLabScenario(lab, scenario(s.roles, s.auth));
    const deps = { ...extra };
    if (s.auth?.loggedIn === false) {
      const hostEnv = { ...(extra.hostEnv ?? process.env) };
      delete hostEnv.ANTHROPIC_API_KEY;
      delete hostEnv.CLAUDE_CODE_OAUTH_TOKEN;
      deps.hostEnv = hostEnv;
    }
    const run = await host.run(lab, s.goal ?? GOAL, deps, s.sourceIssue);
    const db = lab.db();
    const e = s.expect;
    const prs = lab.github().state.prs.length;
    Object.assign(row, { failure_class: run.failureClass, end_state: run.state, attempts: counter(db, run.id, 'implementation_attempts'), spend_usd: counter(db, run.id, 'cost_usd'), delivered: run.state === 'SUCCEEDED' });
    const p: string[] = [];
    if (run.state !== e.state) p.push(`ended ${run.state}, expected ${e.state}: ${run.outcomeReason ?? ''}`);
    if (run.failureClass !== (e.failureClass ?? null)) p.push(`failure class ${run.failureClass ?? 'none'}, expected ${e.failureClass ?? 'none'}`);
    if (prs !== (e.state === 'SUCCEEDED' ? 1 : 0)) p.push(`${prs} pull request(s) opened, expected ${e.state === 'SUCCEEDED' ? 1 : 0}`);
    if (e.attempts !== undefined && row.attempts !== e.attempts) p.push(`${row.attempts} implementation attempt(s), expected ${e.attempts}`);
    if (e.reason !== undefined && !(run.outcomeReason ?? '').includes(e.reason)) p.push(`the outcome reason does not say "${e.reason}": ${run.outcomeReason ?? '(none)'}`);
    const kinds = new Set(listDecisions(db, run.id).map((d) => d.kind));
    for (const k of e.decisions ?? []) if (!kinds.has(k)) p.push(`no ${k} decision was recorded`);
    if (s.inspect && p.length === 0) p.push(...await s.inspect(lab, run, { ...row, result: 'pass' }, host));
    row.problems = p;
    row.result = p.length === 0 ? 'pass' : 'fail';
  } catch (err) {
    row.result = 'fail';
    row.problems = [`the run could not be driven: ${err instanceof Error ? err.message : String(err)}`];
  } finally {
    lab.close();
  }
  return row;
}

export interface LabTierOptions {
  scenarios?: readonly LabScenario[];
  /** Extra controller dependencies and a policy change for every scenario: how a stage is turned off. */
  deps?: Partial<ControllerDeps>;
  tweak?: (c: OrbitConfig) => void;
  /** Scenarios run at once; each has its own repository, state and fake providers. */
  parallel?: number;
  root?: string;
  onRow?: (row: ScenarioRow) => void;
}

/** Run the scenarios, a few at once, and return their rows in catalog order. */
export async function runLabTier(opts: LabTierOptions = {}): Promise<ScenarioRow[]> {
  const list = opts.scenarios ?? LAB_SCENARIOS;
  const catalog = labCatalogProblems(list);
  if (catalog.length > 0) throw new Error(`the lab catalog is invalid: ${catalog.join('; ')}`);
  const host = new LabHost(opts.root);
  const rows: ScenarioRow[] = new Array(list.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < list.length) {
      const i = next++;
      rows[i] = await runLabScenario(host, list[i]!, opts.deps, opts.tweak);
      opts.onRow?.(rows[i]!);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.parallel ?? defaultParallel(), list.length)) }, worker));
  } finally {
    host.dispose();
  }
  return rows;
}

/** Each lab runs two checks (a type check and a test run) per verification; more than a few at once only queue on the CPU. */
export function defaultParallel(): number {
  return Math.max(1, Math.min(4, availableParallelism() - 1));
}
