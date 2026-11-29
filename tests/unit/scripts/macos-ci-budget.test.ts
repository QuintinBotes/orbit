import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

it('leaves time for the entire lab and plugin validation after the observed 58-minute macOS verification', () => {
  const workflow = parse(readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const verify = workflow.jobs.verify;
  expect(verify['timeout-minutes']).toBe('${{ matrix.timeout_minutes || 60 }}');
  const runners = verify.strategy.matrix.include as { os: string; timeout_minutes?: number }[];
  const mac = runners.find(runner => runner.os === 'macos-latest');
  const steps = verify.steps as { name?: string; 'timeout-minutes'?: number; run?: string }[];
  const lab = steps.findIndex(step => step.name === 'Lab bench');
  const plugin = steps.findIndex(step => step.name === 'Plugin validation');
  const acceptance = steps.findIndex(step => step.run === 'npm run test:acceptance');
  expect(acceptance).toBeGreaterThanOrEqual(0);
  expect(lab).toBeGreaterThan(acceptance);
  expect(steps[lab]?.['timeout-minutes']).toBe(10);
  expect(steps[lab]?.run).toContain('bench --tier lab');
  expect(plugin).toBeGreaterThan(lab);
  expect(mac?.timeout_minutes).toBeGreaterThan(58 + (steps[lab]?.['timeout-minutes'] ?? 0) + 2);
  for (const runner of runners.filter(r => r.os.startsWith('ubuntu'))) expect(runner.timeout_minutes ?? 60).toBe(60);
});
