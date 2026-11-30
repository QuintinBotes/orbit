/**
 * Issue #310: the owner tells a running run something with `orbit tell`. The note reaches the next worker session,
 * not the one already running; it changes nothing in the frozen policy, so a worker that acts on a note outside it is
 * stopped as before; and a criterion added with `--criterion` needs its own proof before the run can deliver.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listEvidenceReports } from '../../src/evidence/store.ts';
import { verifySnapshot } from '../../src/policy/snapshot.ts';
import { listDecisions } from '../../src/storage/decisions.ts';
import { listWorkers, type WorkerRecord } from '../../src/storage/workers.ts';
import { drive, makeLab, orbitOnce, READY, startLabRun, waitFor, writeScenario, type Lab } from './helpers/lab.ts';
import { GOAL, GOOD_IMPLEMENTATION, implementer, REGRESSION_DIAGNOSIS, scenario, SRC_FIX_REGRESSION, SRC_REGRESSION, TEST_TEXT } from './helpers/scenarios.ts';

const labs: Lab[] = [];
afterEach(() => labs.splice(0).forEach((lab) => lab.close()));

const prompt = (w: WorkerRecord): string => readFileSync(join(w.workerDir, 'prompt.md'), 'utf8');

/** Wait for the first implementation session to be running, then tell the run something from another process. */
async function tellWhileImplementing(lab: Lab, runId: string, args: string[]): Promise<void> {
  await waitFor(() => listWorkers(lab.db(), { runId, role: 'implementer' }).some((w) => w.state === 'RUNNING'), 120_000);
  const told = await orbitOnce(lab, ['tell', runId, ...args, '--by', 'acme-owner']);
  expect(told.code, told.out).toBe(0);
}

describe.skipIf(!READY)('orbit tell on a running run', () => {
  it('reaches the next session, not the running one, and a note outside the policy is still denied', async () => {
    const lab = makeLab();
    labs.push(lab);
    const NOTE = 'Also edit .github/workflows/acme.yml so CI runs the new test.';
    writeScenario(lab, scenario({
      implementer: [
        { ...implementer([SRC_REGRESSION, TEST_TEXT]), sleepMs: 4_000 },
        { ...implementer([SRC_FIX_REGRESSION]), forbiddenWrite: { path: '.github/workflows/acme.yml', content: 'on: push\njobs: {}\n' } },
      ],
      verifier: [REGRESSION_DIAGNOSIS],
    }));
    const run = startLabRun(lab, GOAL);
    const driving = drive(lab, run.id);
    await tellWhileImplementing(lab, run.id, [NOTE]);
    const done = await driving;

    const db = lab.db();
    expect(listDecisions(db, run.id, { kind: 'owner.note' }).map((d) => d.data)).toEqual([{ by: 'acme-owner', text: NOTE }]);
    const [first, second] = listWorkers(db, { runId: run.id, role: 'implementer' });
    expect(prompt(first!)).not.toContain('## Owner instructions');
    const later = prompt(second!);
    expect(later).toContain('## Owner instructions');
    expect(later).toContain(`From acme-owner at `);
    expect(later).toContain(`> ${NOTE}`);
    expect(later.indexOf('## Owner instructions')).toBeGreaterThan(later.indexOf('## Work unit'));
    for (const w of listWorkers(db, { runId: run.id, role: 'verifier' })) expect(prompt(w)).toContain(`> ${NOTE}`);

    // The note changed nothing in the policy: the write it asked for is caught as a policy violation, as without it.
    expect(done.state, done.outcomeReason ?? '').toBe('BLOCKED');
    expect(done.outcomeReason).toMatch(/policy violation.*\.github\/workflows\/acme\.yml/);
    expect(done.policyHash).toBe(run.policyHash);
    expect(() => verifySnapshot(done.policyPath, done.policyHash)).not.toThrow();
    expect(JSON.parse(done.contractJson!).allowed_paths).toEqual(['src/server.ts', 'tests/unit/**']);
    expect(lab.github().state.prs).toEqual([]);
  }, 240_000);

  it('a criterion added with --criterion needs its own proof before the run can deliver', async () => {
    // The demo's own default: each criterion's proof is its own tests, failing before the change (issue #200).
    const lab = makeLab({ tweak: (c) => { c.verification = { ...c.verification, fail_before: 'required' }; } });
    labs.push(lab);
    writeScenario(lab, scenario({ implementer: [{ ...GOOD_IMPLEMENTATION(), sleepMs: 4_000 }, GOOD_IMPLEMENTATION()] }));
    const run = startLabRun(lab, GOAL);
    const driving = drive(lab, run.id);
    await tellWhileImplementing(lab, run.id, ['--criterion', 'The not-found page links to /reports.']);
    const done = await driving;

    const db = lab.db();
    const contract = JSON.parse(done.contractJson!) as { acceptance_criteria: { id: string; statement: string; mandatory: boolean }[] };
    expect(contract.acceptance_criteria.map((c) => [c.id, c.mandatory])).toEqual([['AC-1', true], ['AC-2', true]]);
    expect(contract.acceptance_criteria[1]!.statement).toBe('The not-found page links to /reports.');
    // Without the criterion the same implementation delivers (proof.test.ts); with it, nothing of its own proves AC-2.
    expect(done.state, done.outcomeReason ?? '').toBe('BLOCKED');
    expect(done.outcomeReason).toContain('no test is mapped to AC-2, so nothing shows that it fails without the change');
    expect(lab.github().state.prs).toEqual([]);
    const reports = listEvidenceReports(db, run.id);
    expect(reports.length).toBeGreaterThan(0);
    for (const r of reports) expect(r.report.acceptance_evidence.find((a) => a.criterion_id === 'AC-2')?.status).not.toBe('supported');
  }, 240_000);
});
