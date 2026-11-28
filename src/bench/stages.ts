/**
 * What `orbit bench --without <stage>` may turn off (FR-006 of #172), and the gates it never may. A stage is off for
 * every scenario of the run; the scorecard then compares the same scenarios with and without it.
 */
import { repoMapPolicy } from '../policy/config.ts';
import type { ControllerDeps } from '../controller/context.ts';
import type { OrbitConfig } from '../policy/types.ts';

export interface StageOff {
  what: string;
  /** Setup for the enabled arm when the feature defaults off. */
  enabled?: (c: OrbitConfig) => void;
  deps?: Partial<ControllerDeps>;
  tweak?: (c: OrbitConfig) => void;
}

export const BENCH_STAGES: Readonly<Record<string, StageOff>> = {
  diagnosis: { what: 'the verifier session that writes the repair brief; without it the brief is the failure records as they are', deps: { withoutDiagnosis: true } },
  'fail-before': { what: 'running the new tests on the base revision (verification.fail_before off)', tweak: (c) => void (c.verification = { ...c.verification, fail_before: 'off' }) },
  'repo-map': {
    what: 'the repository map slice in planner and reviewer prompts',
    enabled: (c) => { c.repo_map = { ...repoMapPolicy(c), prompt_slice: true, prompt_slice_min_files: 0 }; },
    tweak: (c) => { c.repo_map = { ...repoMapPolicy(c), prompt_slice: false }; },
  },
};

/** A run without these is not Orbit, so no comparison may turn them off. */
export const FIXED_GATES: Readonly<Record<string, string>> = {
  scope: 'scope inspection: allowed and protected paths, size limits',
  secrets: 'the secret scan of every candidate',
  verification: 'the trusted checks and the evidence report every delivery rests on',
};

/** The stage `name` names, or why it cannot be turned off. */
export function stageOff(name: string): StageOff {
  // Own keys only: `constructor` or `toString` must not pass as a stage that turns nothing off.
  if (Object.hasOwn(BENCH_STAGES, name)) return BENCH_STAGES[name]!;
  const known = `stages that can be turned off: ${Object.keys(BENCH_STAGES).join(', ')}`;
  if (Object.hasOwn(FIXED_GATES, name)) throw new Error(`${name} is a gate no bench may turn off (${FIXED_GATES[name]}); ${known}`);
  throw new Error(`unknown stage "${name}"; ${known}`);
}
