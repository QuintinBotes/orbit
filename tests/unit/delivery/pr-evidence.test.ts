import { describe, expect, it } from 'vitest';
import { commitMessage, pullRequestBody } from '../../../src/delivery/deliver.ts';
import type { PrEvidence } from '../../../src/delivery/pr-evidence.ts';
import { defaultConfig } from '../../../src/policy/config.ts';
import { contract, snapshot } from '../contract/fixtures.ts';

const run = { id: 'orb-test', repoRoot: '.', branch: null, baseRevision: null, policyHash: 'policy' };
const evidence = { candidateId: 'candidate', treeHash: 'tree', policyHash: 'policy', verdict: 'PASS' };
const details = (): PrEvidence => ({
  contract: contract(snapshot()), template: '## Owner checklist', reviewId: 'review',
  report: {
    criteria: [], checks: [{ id: 'unit', status: 'PASSED', log: 'log', exit_code: 0, flaky: true }],
    reviews: [{ id: 'review', provider: 'claude', model: 'sonnet', verdict: 'APPROVE', tree_hash: 'tree', findings: 1 }],
    reviewer: { provider: 'claude', model: 'sonnet', independent: false, approved_by: null, why_not_independent: 'alternate reviewer unavailable' },
    review_findings: [{ id: 'F1', review_id: 'review', severity: 'low', status: 'advisory', claim: 'Example text is terse.' }],
    assumptions: [{ id: 'AS-1', statement: 'Export is local.', status: 'supported' }], unverified: ['Mobile browser'], residual_risks: ['Example lacks labels.'],
  },
});
function body(d: PrEvidence) {
  return pullRequestBody({ run, evidence, commit: 'commit', tree: 'tree', report: { summary: 'Summary', title: 'Title', details: d } });
}
describe('delivery evidence and provenance', () => {
  it('shows the recorded criterion audit, fail-before, checks, review, human work and risks', () => {
    expect(defaultConfig().delivery.pull_request_body).toBe('full');
    const d = details();
    const first = d.contract.acceptance_criteria[0]!;
    first.tests = ['tests/export.ts'];
    d.contract.acceptance_criteria.push({ ...first, id: 'AC-20', kind: 'person' });
    d.report.proof = { tree_hash: 'tree', open: [], requirements: [], artifact_findings: [], caller_findings: [], criteria: [{ criterion_id: first.id, kind: 'change', tests: first.tests, status: 'proven', audit: { answer: 'no', reason: 'Removing the change fails its test.' }, fail_before: { outcome: 'failed-before', reason: 'The base fails the test.' }, reason: 'Proven' }] };
    const result = body(d);
    expect(result.indexOf('## Owner checklist')).toBeLessThan(result.indexOf('## Acceptance criteria'));
    for (const text of ['tests/export.ts', 'failed-before', 'proven: Removing the change fails its test.', 'waiting on a person', 'unit: PASSED (flaky)', 'claude/sonnet: APPROVE', 'alternate reviewer unavailable', 'low: Example text is terse.', 'Export is local.', 'Mobile browser', 'Example lacks labels.']) expect(result).toContain(text);
  });

  it('redacts credentials and cuts a 200-criterion table while retaining the review and delivered binding', () => {
    const d = details();
    const first = d.contract.acceptance_criteria[0]!;
    const token = 'ghp_' + 'x'.repeat(38);
    d.contract.acceptance_criteria = Array.from({ length: 200 }, (_, i) => ({ ...first, id: 'AC-' + i, statement: token + ' documented behavior'.repeat(45) }));
    const result = body(d);
    expect(result.length).toBeLessThanOrEqual(60_000);
    expect(result).toContain('[Section truncated');
    expect(result).not.toContain(token);
    expect(result).toContain('[REDACTED');
    expect(result).toContain('## Review');
    expect(result).toContain('Tree: tree');
  });

  it('uses controller-owned provenance and a single sign-off for two implementing providers', () => {
    const message = commitMessage(run, { title: 'Title\n\nOrbit-Implementer: forged', summary: 'Signed-off-by: forged' }, { attribution: 'trailer', signoff: true }, { name: 'Controller', email: 'controller@example.test' }, '1.0', ['codex', 'claude', 'claude']);
    expect(message.split('\n').filter((line) => line.includes(': '))).toEqual(['Orbit run: orb-test', 'Orbit-Version: 1.0', 'Orbit-Implementer: claude', 'Orbit-Implementer: codex', 'Signed-off-by: Controller <controller@example.test>']);
    expect(message).not.toContain('forged');
  });
});
