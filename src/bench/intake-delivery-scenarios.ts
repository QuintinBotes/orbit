import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { systemClock } from '../core/clock.ts';
import { sha256 } from '../core/hash.ts';
import { git } from '../evidence/git.ts';
import { listEvidenceReports } from '../evidence/store.ts';
import { answerQuestion, openQuestions } from '../inquisition/questions.ts';
import { applyInterviewAnswers } from '../inquisition/interview-answers.ts';
import { verifySnapshot } from '../policy/snapshot.ts';
import { defaultCheck } from '../policy/config.ts';
import type { InquisitorQuestion } from '../contract/model-outputs.ts';
import type { LabScenario } from './scenarios.ts';
import { GOOD_IMPLEMENTATION, planner, TEXT_CRITERION, implementer, SRC_TEXT, TEST_TEXT, REGRESSION_DIAGNOSIS } from './script.ts';

const bug = '## Steps to reproduce\nCall an unknown path. Its response lacks the helpful text.\n<!--private fixture marker-->\n';
const source = 'src/server.ts';
const marker = '// fixture: F2';
const scanner = `
const fs = require('node:fs');
const rules = ['F1'];
if (fs.readFileSync('src/server.ts', 'utf8').includes('// fixture: F2')) rules.push('F2');
const results = rules.map(ruleId => ({ ruleId, level: 'error', partialFingerprints: { primaryLocationLineHash: ruleId }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/server.ts' }, region: { startLine: 1 } } }] }));
fs.writeFileSync(process.env.ORBIT_ARTIFACTS_DIR + '/findings.sarif', JSON.stringify({runs:[{results}]}));
process.exitCode = 1;
`;

function interviewQuestion(key: string, question: string, options: [string, string], when: InquisitorQuestion['when'] = null): InquisitorQuestion {
  return {
    key, when, question, changes: ['implementation'], material: true, affected_work: ['AC-1'], unblocked_work: [],
    evidence: ['The export specification and the existing route leave this product decision open.'],
    options: options.map((description, i) => ({ label: i ? 'B' : 'A', description, consequences: `The exported document uses this behavior: ${description}.` })),
    recommendation: 'A', recommendation_reason: 'The first option requires fewer changes to the current route.',
    safe_default: { exists: false, option: null, reason: 'Only the owner can settle the public export behavior.' },
  };
}
const format = interviewQuestion('format', 'How should a user receive the exported document?', ['Download locally', 'Create a shared link']);
const filename = interviewQuestion('filename', 'How should the exported file be named?', ['Use the document title', 'Use the document identifier']);
const expiry = interviewQuestion('expiry', 'When should the shared export link expire?', ['After one day', 'After one week'], { question: 'format', option: 'B' });

function interview(shared: boolean): LabScenario {
  return {
    id: shared ? 'export-sharing-questions' : 'export-download-questions', issue: 335,
    title: shared ? 'the owner settles the shared-link expiry in a second round' : 'local download settles both independent decisions in one round',
    roles: {
      planner: [planner({ decisions: [{ question: format.question, options: format.options.map((o) => o.description), recommendation: null, material: true, affected_criteria: ['text'] }] })],
      inquisitor: [{ structured: { mode: 'clarify', trigger: 'Export behavior requires the owner', facts: [], assumptions: [], unknowns: [], ledger: [], interpretations: [], chosen_experiment: null, autonomous_decisions: [], questions: [expiry, format, filename], amendments: [] } }],
    },
    expect: { state: 'BLOCKED', failureClass: 'awaiting-decision', attempts: 0 },
    inspect: async (lab, run) => {
      const db = lab.db();
      const dir = lab.runDir(run.id);
      const rounds: string[][] = [];
      let unnecessary = 0;
      for (let i = 0; i < 3; i++) {
        const pending = openQuestions(db, run.id);
        if (!pending.length) break;
        rounds.push(pending.map((q) => q.key ?? q.question).sort());
        for (const q of pending) {
          if (!q.key || (q.key === 'expiry' && (!shared || i === 0))) unnecessary++;
          answerQuestion(db, dir, q.id, q.key === 'format' && shared ? 'B' : 'A', 'lab-owner', systemClock);
        }
      }
      const next = applyInterviewAnswers(db, run.id, dir, verifySnapshot(run.policyPath, run.policyHash), systemClock);
      const choices = next?.assumptions.filter((a) => a.statement.startsWith('Owner decision')).map((a) => a.statement) ?? [];
      const expected = [format.options[shared ? 1 : 0]!, filename.options[0]!, ...(shared ? [expiry.options[0]!] : [])];
      return unnecessary === 0 && JSON.stringify(rounds) === JSON.stringify(shared ? [['filename','format'],['expiry']] : [['filename','format']]) &&
        choices.length === expected.length && expected.every((o) => choices.some((c) => c.includes(o.description))) ? [] :
        [`owner rounds: ${JSON.stringify(rounds)}, unnecessary questions: ${unnecessary}, contract choices: ${choices.join(' | ')}`];
    },
  };
}

const style = interviewQuestion('wording', 'How should the not-found message be represented?', ['Keep the response text inline', 'Use a named message constant']);
style.safe_default = { exists: true, reversible: true, option: 'A', reason: 'The local expression can be rewritten before delivery.' };

export const intakeDeliveryScenarios: LabScenario[] = [
  {
    id: 'confirm-default-before-delivery', issue: 270, title: 'verify the candidate on a reversible default and ask the owner before delivery',
    roles: {
      planner: [planner({ decisions: [{ question: style.question, options: style.options.map(o => o.description), recommendation: 'A', material: true, affected_criteria: ['text'] }] })],
      inquisitor: [{ structured: { mode: 'clarify', trigger: 'Choose the message representation', facts: [], assumptions: [], unknowns: [], ledger: [], interpretations: [], chosen_experiment: null, autonomous_decisions: [], questions: [style], amendments: [] } }],
      implementer: [GOOD_IMPLEMENTATION()],
    },
    expect: { state: 'BLOCKED', failureClass: 'awaiting-decision', attempts: 1 },
    inspect: async (lab, run) => {
      const pending = openQuestions(lab.db(), run.id);
      const passed = listEvidenceReports(lab.db(), run.id).some(e => e.verdict === 'PASS');
      return passed && run.resumeState === 'DELIVERING' && pending.length === 1 && pending[0]?.safeDefault?.provisional
        ? [] : ['The run must verify the candidate and wait at delivery for the recorded provisional choice.'];
    },
  },
  {
    id: 'visible-issue-goal', issue: 311, title: 'issue intake delivers the visible reproduction and retains the original body hash',
    sourceIssue: { number: 311, labels: ['bug'], title: 'Not-found response', body: bug },
    roles: { planner: [planner({ criteria: [{ ...TEXT_CRITERION, key: 'REPRO' }] })], implementer: [GOOD_IMPLEMENTATION()] },
    expect: { state: 'SUCCEEDED' },
    inspect: async (lab, run) => {
      const goal = JSON.parse(readFileSync(join(lab.runDir(run.id), 'issue.json'), 'utf8'));
      return goal.body_sha256 === sha256(bug) && goal.hidden_text.comment_chars > 0 && !JSON.stringify(goal).includes('private fixture marker') ? [] : ['The frozen issue lost its binding or kept a hidden comment.'];
    },
  },
  {
    id: 'sast-baseline-delta', issue: 317, title: 'the candidate adding F2 is rejected and the repair that keeps only F1 delivers',
    tweak: (c) => { c.checks.audit = { ...defaultCheck('audit'), category: 'sast', mandatory: true, command: [process.execPath, '-e', scanner] }; },
    roles: {
      planner: [planner({ criteria: [{ ...TEXT_CRITERION, checks: ['unit', 'lint', 'audit'] }] })],
      implementer: [implementer([SRC_TEXT, TEST_TEXT, { op: 'replace', path: source, find: 'export function handle', replace: marker + '\nexport function handle' }]), implementer([{ op: 'replace', path: source, find: marker, replace: '// end' }])],
      verifier: [REGRESSION_DIAGNOSIS],
    },
    expect: { state: 'SUCCEEDED', attempts: 2 },
    inspect: async (lab, run) => {
      const reports = listEvidenceReports(lab.db(), run.id);
      const first = reports[0]?.report.sast?.[0]?.comparison;
      const last = reports.at(-1)?.report.sast?.[0]?.comparison;
      return reports[0]?.verdict === 'FAIL' && first?.added[0]?.rule === 'F2' && first.existing[0]?.rule === 'F1' && last?.existing[0]?.rule === 'F1' && last.added.length === 0
        ? [] : ['The rejected and delivered trees did not record their corresponding SARIF differences.'];
    },
  },
  ...(['full', 'minimal'] as const).map((format): LabScenario => ({
    id: 'pr-evidence-' + format, issue: 318, title: 'fake delivery renders the configured ' + format + ' pull request body',
    files: { '.github/PULL_REQUEST_TEMPLATE.md': '## Owner checklist\n\nUnfilled template instructions.\n' },
    tweak: (c) => { c.delivery.pull_request_body = format; }, roles: { implementer: [GOOD_IMPLEMENTATION()] }, expect: { state: 'SUCCEEDED' },
    inspect: async (lab) => {
      const body = lab.github().state.prs[0]!.body;
      const ok = format === 'full' ? ['## Owner checklist', '| AC-1 |', '## Review', '## Checks', '## Unverified'].every((text) => body.includes(text)) : body.includes('Acceptance criteria:') && !body.includes('| AC-1 |');
      return ok ? [] : ['The delivered description does not match its configured evidence format.'];
    },
  })),
  {
    id: 'delivery-attribution', issue: 319, title: 'the delivered Git object records its implementing provider and controller sign-off',
    tweak: (c) => { c.delivery.commit = { signoff: true, attribution: 'trailer' }; }, roles: { implementer: [GOOD_IMPLEMENTATION()] }, expect: { state: 'SUCCEEDED' },
    inspect: async (lab) => {
      const message = await git(lab.remote, ['show', '-s', '--format=%B', 'refs/heads/' + lab.github().state.prs[0]!.headRefName]);
      return /Orbit-Version: .+/.test(message) && message.includes('Orbit-Implementer: claude') && /^Signed-off-by: .+ <.+>$/m.test(message) ? [] : ['Delivery commit lacks the configured provenance.'];
    },
  },
  interview(false), interview(true),
];
