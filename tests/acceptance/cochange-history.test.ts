import { expect, it } from 'vitest';
import { LabHost } from '../../src/bench/lab.ts';
import { LAB_SCENARIOS, runLabScenario } from '../../src/bench/scenarios.ts';

it('delivers a change to schema.ts and records its unchanged SQL partner in candidate evidence and the final report', async () => {
  const host = new LabHost();
  try {
    const scenario = LAB_SCENARIOS.find(s => s.id === 'missing-schema-partner')!;
    const result = await runLabScenario(host, scenario);
    expect(result.problems).toEqual([]);
    expect(result).toMatchObject({ result: 'pass', end_state: 'SUCCEEDED', delivered: true, attempts: 1 });
  } finally {
    host.dispose();
  }
}, 180_000);
