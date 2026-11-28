import { OrbitError } from '../core/errors.ts';
/**
 * Starting a run and assembling a controller's collaborators. Starting a run
 * freezes the policy first (snapshot, hash, mode 0444) and only then writes
 * the run row that names it, so no run ever exists without its authority.
 */
import { signingProblem } from '../delivery/signing.ts';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { systemClock, type Clock } from '../core/clock.ts';
import { newRunId } from '../core/ids.ts';
import { createLogger, type Logger } from '../core/log.ts';
import { openDb, type OrbitDb } from '../storage/db.ts';
import { loadConfig } from '../policy/config.ts';
import { snapshotPolicy } from '../policy/snapshot.ts';
import type { OrbitConfig } from '../policy/types.ts';
import { createAdapters, type AdapterDeps } from '../adapters/index.ts';
import type { ProviderAdapter } from '../adapters/types.ts';
import { getIsolation } from '../isolation/index.ts';
import { ModelRegistry } from '../routing/registry.ts';
import { sharedCatalogPath } from '../routing/shared-catalog.ts';
import type { ControllerDeps } from './context.ts';
import { createRun, type RunRecord } from './run-store.ts';
import { writeIssueGoal, type IssueGoal } from '../intake/issue.ts';

export function orbitDir(repoRoot: string): string {
  return join(repoRoot, '.orbit');
}

export function stateDbPath(repoRoot: string): string {
  return join(orbitDir(repoRoot), 'state.sqlite');
}

export function defaultOrbitHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.ORBIT_HOME ?? join(homedir(), '.orbit');
}

/**
 * Orbit's installation: one level up from the bundle (the plugin root, holding agents/ and dist/), or three levels up
 * from this file in the sources (the checkout, holding templates/, node_modules/ and plugin/).
 */
export function orbitInstallDir(here: string = dirname(fileURLToPath(import.meta.url))): string {
  return here.endsWith(join('src', 'controller')) ? resolve(here, '..', '..') : resolve(here, '..');
}

export interface StartRunInput {
  db: OrbitDb;
  repoRoot: string;
  goal: string;
  config: OrbitConfig;
  clock?: Clock;
  runId?: string;
  actor?: string;
  /** The release environment this run deploys to (a key of `release.environments`); checked by the intake gate. */
  environment?: string | null;
  /** The issue the run was started from, already read and checked (intake/issue.ts); frozen with the run. */
  issue?: IssueGoal | null;
}

export function startRun(input: StartRunInput): RunRecord {
  const clock = input.clock ?? systemClock;
  const repoRoot = realpathSync(input.repoRoot);
  const signError = signingProblem(input.config, repoRoot);
  if (signError) throw new OrbitError('CONFIG_INVALID', signError);
  const id = input.runId ?? newRunId(clock.now());
  const runDir = join(orbitDir(repoRoot), 'runs', id);
  const snap = snapshotPolicy(input.config, { runId: id, repoRoot, runDir, clock });
  // The issue goal is frozen beside the policy, before the run row exists: the run never reads the issue's body again.
  const issue = input.issue ?? null;
  if (issue) writeIssueGoal(runDir, issue);
  return createRun(
    input.db,
    { id, repoRoot, goal: input.goal, mode: input.config.mode, policyHash: snap.hash, policyPath: snap.path, ...(input.environment ? { environment: input.environment } : {}), ...(issue ? { issue: { repo: issue.repo, number: issue.number, kind: issue.kind, body_sha256: issue.body_sha256, updated_at: issue.updated_at } } : {}) },
    clock,
    input.actor ?? 'cli',
  );
}

export interface DefaultDepsInput {
  repoRoot: string;
  db?: OrbitDb;
  clock?: Clock;
  logger?: Logger;
  /** The live configuration, for provider adapters; each run still acts only under its own frozen snapshot. */
  config?: OrbitConfig;
  orbitHome?: string;
  adapters?: Record<string, ProviderAdapter>;
  adapterDeps?: AdapterDeps;
  env?: Readonly<Record<string, string | undefined>>;
}

export function defaultControllerDeps(input: DefaultDepsInput): Omit<ControllerDeps, 'ownerId'> {
  const repoRoot = realpathSync(input.repoRoot);
  const clock = input.clock ?? systemClock;
  const db = input.db ?? openDb(stateDbPath(repoRoot));
  const env = input.env ?? process.env;
  const orbitHome = input.orbitHome ?? defaultOrbitHome(env);
  const installDir = orbitInstallDir();
  const config = input.config ?? loadConfig(repoRoot);
  let adapters = input.adapters;
  if (!adapters) {
    let isolation = null;
    try {
      isolation = getIsolation(config.isolation, { orbitInstallDir: installDir, mode: config.mode });
    } catch {
      isolation = null;
    }
    adapters = createAdapters(config, { isolation, clock, baseEnv: env, ...(input.adapterDeps ?? {}) });
  }
  const logger = input.logger ?? createLogger({ file: join(orbitHome, 'logs', 'controller.jsonl'), clock });
  return { db, clock, logger, adapters, registry: new ModelRegistry(db, clock).useSharedCatalog(sharedCatalogPath(orbitHome)), orbitHome, homeDir: homedir(), hostEnv: env, orbitInstallDir: installDir };
}
