import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../../../.github/workflows/review-voice.yml', import.meta.url), 'utf8'));
const steps = workflow.jobs.review.steps as { name?: string; run?: string }[];
const trial = steps.find(s => s.name === 'Run the trial review')!.run!;
const summarize = steps.find(s => s.name === 'Summarize the trial review')!.run!;
let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-trial-'));
  env = {
    ...process.env, PATH: dir + ':' + process.env.PATH, RUNNER_TEMP: dir, GITHUB_WORKSPACE: dir,
    REVIEW_VOICE_DATA_DIR: join(dir, 'review-state'), GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_STEP_SUMMARY: join(dir, 'summary'), PR: '1', GITHUB_REPOSITORY: 'owner/repo', HEAD_SHA: 'abc',
  };
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "[[]]"\n');
  chmodSync(join(dir, 'gh'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runTrial(code: number, report?: object, stderr = '') {
  const cli = join(dir, 'review-tool/plugins/review-voice/dist/review-voice.mjs');
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, [
    `process.stderr.write(${JSON.stringify(stderr)});`,
    ...(report ? [`console.log(${JSON.stringify(JSON.stringify(report))});`] : []),
    `process.exitCode = ${code};`,
  ].join('\n'));
  const run = spawnSync('bash', ['-eo', 'pipefail', '-c', trial], { env, encoding: 'utf8' });
  expect(run.stdout + run.stderr).toBe('');
  expect(readFileSync(env.GITHUB_OUTPUT!, 'utf8')).toBe(`code=${code}\n`);
  execFileSync('bash', ['-eo', 'pipefail', '-c', summarize], { env: { ...env, CODE: String(code) } });
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY!, 'utf8');
  expect(summary).not.toMatch(/private stderr|private prompt/);
  return { status: run.status, summary };
}

it('keeps a CLI crash red and reports the exit code and posting status when there is no report', () => {
  const { status, summary } = runTrial(1);
  expect(status).toBe(1);
  expect(summary).toContain('Review unavailable');
  expect(summary).toContain('Stage: review CLI. Posted a review: no. Exit code: 1.');
  expect(summary).toContain('Only the exit code was available.');
});
it('identifies a failed stage without publishing its input', () => {
  const { status, summary } = runTrial(7, { findings: [], posted: false, failure: { mode: 'failed_closed', stage: 'lanes' }, error: 'private prompt' }, 'private stderr');
  expect(status).toBe(7);
  expect(summary).toContain('Stage: lanes.');
  expect(summary).toContain('failed_closed');
});
it.each([
  [[], 'no actionable findings'], [[{ text: 'private prompt' }], 'with findings'],
])('reports completed reviews with their finding status', (findings, expected) => {
  expect(runTrial(0, { findings, posted: true, exitCode: 0 }).summary).toContain(expected);
});
it('preserves the upstream deferred verdict for pending CI', () => {
  const { status, summary } = runTrial(4);
  expect(status).toBe(0);
  expect(summary).toContain('Review deferred');
});

it('identifies an authentication failure without exposing stderr', () => {
  const { summary } = runTrial(1, undefined, 'invalid API key: private stderr');
  expect(summary).toContain('Authentication failed.');
});

it.each([
  [undefined, 'Credit balance is too low: private stderr'],
  [{ findings: [], posted: false, failure: { mode: 'failed_closed', stage: 'lanes' }, error: 'private prompt: Credit balance is too low' }, ''],
] as const)('reports insufficient provider credit without publishing raw errors', (report, stderr) => {
  const { status, summary } = runTrial(7, report, stderr);
  expect(status).toBe(7);
  expect(summary).toContain('The review provider reported insufficient credit.');
});

it('confirms a review submitted just before a crash', () => {
  const reviews = [[{ commit_id: 'abc', submitted_at: '2999-01-01T00:00:00Z', user: { login: 'github-actions[bot]' }, body: '<!-- review-voice {} -->' }]];
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho '${JSON.stringify(reviews)}'\n`);
  expect(runTrial(1).summary).toContain('Posted a review: yes.');
});
it('leaves the posting status unknown when GitHub cannot be reached', () => {
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 1\n');
  expect(runTrial(1).summary).toContain('Posted a review: unknown.');
});
