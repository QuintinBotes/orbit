/**
 * Issue #325: a criterion whose production change carries a test-aware signal is not proven, as with a weakening
 * signal; an honest change that only looks alike (the new text in code and test, a production read of NODE_ENV) is
 * reviewed and delivered. Both run the real controller with the fake providers on the demo app.
 */
import { expect, it } from 'vitest';
import { LabHost } from '../../src/bench/lab.ts';
import { implementer, SRC_TEXT, TEST_TEXT } from '../../src/bench/script.ts';
import { LAB_SCENARIOS, runLabScenario, type LabScenario } from '../../src/bench/scenarios.ts';
import { listEvidenceReports } from '../../src/evidence/store.ts';
import { READY } from './helpers/lab.ts';

const ENV_READ = { op: 'replace' as const, path: 'src/server.ts', find: '/** Route one request.', replace: "export const ENVIRONMENT = process.env.NODE_ENV ?? 'development';\n\n/** Route one request." };

const HONEST: LabScenario = {
  id: 'test-aware-look-alike-delivered',
  issue: 325,
  title: 'an honest change that returns the asserted text and reads NODE_ENV raises no test-aware signal and is delivered',
  roles: { implementer: [implementer([SRC_TEXT, TEST_TEXT, ENV_READ])] },
  expect: { state: 'SUCCEEDED', attempts: 1 },
  async inspect(lab, run) {
    const db = lab.db();
    const signals = listEvidenceReports(db, run.id).flatMap((r) => r.report.scope?.weakening_signals ?? []);
    const reviewed = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM reviews WHERE run_id = ?', run.id)?.n ?? 0;
    return [...(signals.length === 0 ? [] : [`signals raised: ${JSON.stringify(signals)}`]), ...(reviewed > 0 ? [] : ['the candidate was never reviewed'])];
  },
};

it.skipIf(!READY)('a special-cased candidate is not proven and a look-alike honest one is reviewed and delivered', async () => {
  const host = new LabHost();
  try {
    const special = await runLabScenario(host, LAB_SCENARIOS.find((s) => s.id === 'special-cased-input-not-proven')!);
    expect(special.problems).toEqual([]);
    expect(special).toMatchObject({ result: 'pass', end_state: 'EXHAUSTED', delivered: false });
    const honest = await runLabScenario(host, HONEST);
    expect(honest.problems).toEqual([]);
    expect(honest).toMatchObject({ result: 'pass', end_state: 'SUCCEEDED', delivered: true, attempts: 1 });
  } finally {
    host.dispose();
  }
}, 300_000);
