/**
 * Loading `.orbit/config.yaml` (spec §5). The file is trusted input, but it
 * is still validated strictly: a typo that silently fell back to a default
 * could widen authority, so unknown keys, wrong types and contradictory
 * settings are all errors, reported together in one CONFIG_INVALID.
 *
 * Order: parse YAML -> normalize shorthands (string commands, partial check,
 * ui and provider entries) -> merge over documented defaults -> validate the
 * merged result against schemas/config.schema.json -> semantic rules (mode
 * contradictions, references between sections, glob and host syntax).
 */
import { inspectPolicy } from './inspect.ts';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';
import configSchema from '../../schemas/config.schema.json' with { type: 'json' };
import { OrbitError } from '../core/errors.ts';
import { applyRedactPatterns } from '../core/redact.ts';
import type {
  BudgetRole,
  CheckCategory,
  CheckDefinition,
  DependencyAuditConfig,
  FailBeforeMode,
  IsolationLimits,
  NotificationsConfig,
  RepoMapConfig,
  OrbitConfig,
  ProviderConfig,
  ReleaseConfig,
  ReleaseEnvironment,
  StaticSecurityConfig,
  UiConfig,
  UiExplorationConfig,
} from './types.ts';
import type { RoutingLearning } from '../routing/types.ts';
import { globProblem } from './globs.ts';
import { hostEntryCovered, hostEntryProblem } from './hosts.ts';
import { orbitHint } from '../core/invocation.ts';
import { closest } from '../core/near-miss.ts';
import { DEFAULT_REVIEW_FALLBACK, isSupportedReviewProvider, legacyReviewFallback, SUPPORTED_REVIEW_PROVIDERS } from './review.ts';
import { FAIL_BEFORE_MODES } from './types.ts';

/** Derived from the contract type so policy/ never imports controller/ (architecture dependency rule). */
export type RunMode = OrbitConfig['mode'];

type AjvCtor = typeof Ajv2020Module;
// ajv is CommonJS; under ESM the class arrives either as the default export or as the module itself.
const Ajv2020 = ((Ajv2020Module as unknown as { default?: AjvCtor }).default ?? Ajv2020Module) as AjvCtor;
const addFormats = ((addFormatsModule as unknown as { default?: typeof addFormatsModule }).default ?? addFormatsModule) as typeof addFormatsModule;

export const CONFIG_RELATIVE_PATH = '.orbit/config.yaml';

export const RUN_MODES: readonly RunMode[] = Object.freeze(['supervised', 'autonomous', 'autonomous-delivery', 'release']);

/** The spec's unified configuration example runs in this mode, so it is the default. */
export const DEFAULT_MODE: RunMode = 'autonomous-delivery';

/** Modes that may commit, push task branches, open PRs and repair CI (spec §5 Execution modes). */
export const DELIVERY_MODES: ReadonlySet<RunMode> = new Set<RunMode>(['autonomous-delivery', 'release']);

/** Modes that run without a person approving each material step. */
export const UNATTENDED_MODES: ReadonlySet<RunMode> = new Set<RunMode>(['autonomous', 'autonomous-delivery', 'release']);

export const DELIVERY_ACTIONS = Object.freeze(['commit', 'push_task_branch', 'open_pull_request', 'repair_ci'] as const);
export const RELEASE_ACTIONS = Object.freeze(['merge', 'deploy_production'] as const);

/**
 * Environment names a check may not set. Checks run repository code, which is
 * as untrusted as the model that just edited it, so delivery and publishing
 * credentials must never reach them (spec §5 "Separate implementation and
 * delivery credentials").
 */
export const FORBIDDEN_CHECK_ENV: ReadonlySet<string> = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'SSH_AUTH_SOCK',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ConfigOptions {
  /** Filesystem context for policy examples, including relative writes and symlinks. */
  repoRoot?: string;
  /** Shown in error messages. */
  source?: string;
  /** Mode from the command line; validated exactly as if the file had said it. */
  mode?: RunMode;
  /** repository.base_branch from the command line (`orbit queue run --base`); validated exactly as if the file had said it. */
  baseBranch?: string;
}

// ---------------------------------------------------------------------------
// Defaults

/**
 * The documented defaults: the spec §5 example, plus values for fields the
 * spec leaves open. Delivery actions default on only in delivery modes, so
 * `mode: autonomous` with no actions block is valid rather than contradictory.
 */
export function defaultConfig(mode: RunMode = DEFAULT_MODE): OrbitConfig {
  const delivering = DELIVERY_MODES.has(mode);
  return {
    version: 1,
    mode,
    repository: { base_branch: 'main', branch_prefix: 'orbit/', allow_dirty_start: false, allow_stale_start: false, remote: 'origin' },
    scope: {
      allowed_paths: ['apps/**', 'packages/**', 'tests/**', 'docs/**'],
      protected_paths: ['.github/**', 'infra/**', '.orbit/config.yaml', '**/.env*'],
      credential_paths: [],
      generated_paths: [],
    },
    actions: {
      edit: true,
      test: true,
      commit: delivering,
      push_task_branch: delivering,
      rebase_task_branch: false,
      open_pull_request: delivering,
      read_ci_logs: delivering,
      repair_ci: delivering,
      merge: false,
      deploy_production: false,
      change_secrets: false,
      change_permissions: false,
    },
    dependencies: {
      install_existing_lockfile: true,
      install_command: null,
      add_packages: false,
      change_lockfile: false,
      install_scripts: 'deny-unless-allowlisted',
      install_script_allowlist: [],
      audit: defaultDependencyAudit(),
    },
    network: { allowed_hosts: ['github.com', 'api.github.com', 'registry.npmjs.org'] },
    ambiguity: {
      plan_approval: 'never',
      resolve_reversible_choices: true,
      require_evidence_for_behavior_changes: true,
      block_security_or_data_semantics: true,
    },
    scheduler: {
      hard_limits: {
        implementation_attempts: 12,
        diagnostic_experiments: 16,
        review_rounds: 4,
        ci_repair_cycles: 3,
        worker_turns_per_session: 30,
        wall_minutes: 120,
        model_cost_usd: 30,
        parallel_workers: 4,
        changed_files: 40,
        changed_lines: 2000,
        infrastructure_retries: 5,
        recovery_attempts: 3,
      },
      initial_allowances: { simple_attempts: 2, medium_attempts: 4, complex_attempts: 6 },
      extension: {
        attempts_per_extension: 1,
        require_measurable_progress: true,
        require_new_hypothesis: true,
        preserve_final_verification_reserve: true,
      },
      replan_on_stall: true,
      repeated_failure_threshold: 2,
      final_reserve_fraction: 0.2,
    },
    agents: {
      default_parallelism: 1,
      require_independent_work_units: true,
      isolate_writers: true,
      prohibit_shared_worktree_writes: true,
      cancel_obsolete_workers: true,
      allowed_plugins: [],
      allow_managed_plugins: false,
    },
    review: {
      // Decision 0007: Codex reviews independently when it is usable; otherwise Claude reviews in a separate
      // session and every report says the review was not independent and why.
      providers: ['codex'],
      when_unavailable: DEFAULT_REVIEW_FALLBACK,
      block_unresolved_high_impact_findings: true,
      security: { block_severities: ['critical', 'high'], exceptions: [] },
    },
    delivery: { provider: 'github', pull_request_body: 'full', pull_request: 'draft', max_ci_repair_cycles: 3, ci_timeout_minutes: 60, require_ci: false },
    verification: { allow_flaky_pass: false, fail_before: 'required', fail_before_timeout_seconds: DEFAULT_FAIL_BEFORE_TIMEOUT_SECONDS, check_parallelism: 1 },
    checks: {},
    ui: null,
    isolation: { provider: 'sandbox-runtime', allow_unisolated: false, container: null, limits: defaultIsolationLimits(), require_resource_limits: false },
    providers: {
      // Running Orbit at all sends code to Claude, so the Claude adapter is eligible by default.
      claude: defaultProvider('claude', true),
      // Any other provider needs the user's explicit attestation (spec §12 data-handling eligibility).
      codex: defaultProvider('codex', false),
    },
    // Fable is left out on purpose: headless Claude Code bills Fable usage credits without asking.
    // Partner implementers are off until a full benchmark shows they help (issue #176): Claude implements alone.
    routing: { allowed_models: ['opus', 'sonnet', 'haiku'], overrides: {}, output_budgets: { ...DEFAULT_OUTPUT_BUDGETS }, learning: { ...DEFAULT_ROUTING_LEARNING }, implementers: ['claude'] },
    static_security: defaultStaticSecurity(),
    release: null,
    retention: { keep_runs_days: 30, redact_patterns: [] },
    knowledge: { enabled: true, share_globally: false, max_advisory_tokens: 800, curator_budget_usd: 0.25, eval_budget_usd: 0, auto_adopt_overlays: true, max_prompt_lessons: 3, lesson_expiry_days: 28 },
    guard: { terms_file: null, allowed_emails: [] },
    notifications: defaultNotifications(),
    repo_map: defaultRepoMap(),
  };
}

/** #175: the prompt slice is off until a full benchmark shows it helps; the map's deterministic uses are always on. */
export function defaultRepoMap(): Required<RepoMapConfig> {
  return { prompt_slice: false, prompt_slice_tokens: 1500, prompt_slice_min_files: 500, history: false, max_commits: 1000, min_support: 3, min_confidence: 0.6 };
}

/** The repository map settings of a config; a snapshot written before the section existed reads the defaults. */
export function repoMapPolicy(config: Pick<OrbitConfig, 'repo_map'>): RepoMapConfig {
  return { ...defaultRepoMap(), ...(config.repo_map ?? {}) };
}

/** ADR 0008: desktop notifications on; webhook, pull request comments and remote answers off. */
export function defaultNotifications(): NotificationsConfig {
  return { desktop: true, webhook: null, github_comment: false, remote_answers: { enabled: false, issue: null, poll_seconds: 120 } };
}

/** The notification settings of a config; a snapshot written before the section existed reads the defaults. */
export function notificationsPolicy(config: Pick<OrbitConfig, 'notifications'>): NotificationsConfig {
  const d = defaultNotifications();
  const n = config.notifications;
  if (!n) return d;
  return { ...d, ...n, remote_answers: { ...d.remote_answers, ...(n.remote_answers ?? {}) } };
}

export function defaultCheck(id: string): CheckDefinition {
  return {
    id,
    command: [],
    shell: false,
    cwd: '.',
    timeout_seconds: 600,
    network_hosts: [],
    local_binding: true,
    env: {},
    mandatory: true,
    flaky_reruns: 0,
    kind: 'command',
    category: 'test',
  };
}

/** The category a check evidences; absent (older snapshots, synthesized checks) reads as the default. */
export function checkCategory(check: Pick<CheckDefinition, 'kind' | 'category'>): CheckCategory {
  return check.category ?? (check.kind === 'playwright' ? 'ui' : 'test');
}

/**
 * Ids of the checks categorized 'sast', in definition order. The controller's
 * static security gate calls this with the run's policy snapshot (or anything
 * carrying the parsed config's checks).
 */
export function sastCheckIds(snapshot: { config: { checks: Record<string, Pick<CheckDefinition, 'kind' | 'category'>> } }): string[] {
  return Object.entries(snapshot.config.checks)
    .filter(([, check]) => checkCategory(check) === 'sast')
    .map(([id]) => id);
}

export function defaultUi(): UiConfig {
  return {
    required_when_ui_changes: true,
    ui_paths: ['**/*.tsx', '**/*.jsx', '**/*.vue', '**/*.svelte', '**/*.css', '**/*.scss', '**/*.html'],
    browsers: ['chromium'],
    viewports: [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ],
    environment: {
      base_url: 'http://127.0.0.1:3000',
      start_command: null,
      ready_timeout_seconds: 120,
      isolated_test_data: true,
      production_accounts: false,
    },
    journey_check_ids: [],
    accessibility: { enabled: true, fail_on_new_serious_or_critical: true },
    visual: {
      enabled: true,
      baseline_changes_require_review: true,
      baseline_globs: ['**/*-snapshots/**', '**/__screenshots__/**', '**/__image_snapshots__/**'],
    },
    visual_baseline_auto_accept: false,
    exploration: defaultUiExploration(),
  };
}

/**
 * Output token budgets per role, applied to each response (the provider's own max_tokens). The count includes
 * extended thinking, not only the structured result, which is why the earlier 4000 to 8000 values failed on a
 * realistic goal: live demo 3's planner exceeded 4000 twice drafting a UI contract. Sizing, for a realistic unit:
 * - planner 16000: a contract of about 12 criteria (about 300 tokens each with proof and check ids), the expected
 *   files, risks and assumptions is 5000 to 6000, plus thinking; double that is 16000.
 * - implementer 24000: one file write of a few hundred lines is 8000 to 12000 tokens, and a response may carry
 *   the write, thinking and the structured summary; 24000 doubles to the 32000 ceiling on a retry.
 * - verifier 8000: a verdict per criterion (about 200 tokens each) and its evidence references, plus thinking.
 * - reviewer 12000: up to about 15 findings with evidence references (about 300 tokens each), plus thinking.
 * - inquisitor 6000: a handful of questions with options and a recommendation each, plus thinking.
 * - curator 8000: a list of short lessons with their evidence and the discarded observations, plus thinking. Live
 *   curators used 1000 to 2900 output tokens on two or three turns and 6500 when they had to retry their structured
 *   output, so 4000 left no room for a retry (e2e retest Nm6); 8000 is the verifier's size.
 * - explorer 6000: structured UI findings with evidence references, plus thinking.
 * A response that still exceeds its cap is retried once with the cap doubled, up to OUTPUT_CAP_CEILING
 * (controller/workers.ts), so these are starting points and not walls.
 */
export const DEFAULT_OUTPUT_BUDGETS: Readonly<Record<BudgetRole, number>> = Object.freeze({
  planner: 16000,
  implementer: 24000,
  verifier: 8000,
  reviewer: 12000,
  inquisitor: 6000,
  curator: 8000,
  explorer: 6000,
});

export const BUDGET_ROLES: readonly BudgetRole[] = Object.freeze(Object.keys(DEFAULT_OUTPUT_BUDGETS) as BudgetRole[]);

/**
 * `routing.learning` defaults (issue #168): twenty judged outcomes of a route in one task class before they decide
 * anything, a measured pass rate of 80% to displace the table's choice, and outcomes of the last 90 days only.
 */
export const DEFAULT_ROUTING_LEARNING: Readonly<RoutingLearning> = Object.freeze({ enabled: true, min_samples: 20, min_pass_rate: 0.8, window_days: 90 });

/** `routing.learning` as configured, a value outside its range replaced by the default; an older snapshot without it reads the defaults. */
export function routingLearning(config: { routing: { learning?: Partial<RoutingLearning> } }): RoutingLearning {
  const l = config.routing.learning ?? {};
  const num = (v: unknown, fallback: number, min: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : fallback);
  return {
    enabled: typeof l.enabled === 'boolean' ? l.enabled : DEFAULT_ROUTING_LEARNING.enabled,
    min_samples: Math.floor(num(l.min_samples, DEFAULT_ROUTING_LEARNING.min_samples, 1, 100_000)),
    min_pass_rate: num(l.min_pass_rate, DEFAULT_ROUTING_LEARNING.min_pass_rate, 0, 1),
    window_days: num(l.window_days, DEFAULT_ROUTING_LEARNING.window_days, 1, 3650),
  };
}

export function defaultUiExploration(): UiExplorationConfig {
  return { enabled: false, max_minutes: 15, budget_usd: 2 };
}

export function defaultDependencyAudit(): DependencyAuditConfig {
  return { enabled: false, fail_on: 'high', license_allowlist: null, exceptions: [] };
}

export function defaultStaticSecurity(): StaticSecurityConfig {
  return { block_severities: ['critical', 'high'], exceptions: [] };
}

/**
 * RLIMIT_NPROC counts every process of the user id, not only the command's, so
 * a low default stops `npm run` from forking on a busy desktop (a developer
 * account commonly runs 600 or more). 2048 stays under macOS's default
 * per-user ceiling while leaving room for the account's own processes.
 */
export function defaultIsolationLimits(): IsolationLimits {
  return { cpu_seconds: 3600, max_processes: 2048, max_file_mb: 2048, memory_mb: 4096 };
}

/** Filled in for a `release:` block that leaves its merge settings out. */
export function defaultReleaseMerge(): ReleaseConfig['merge'] {
  return { method: 'squash', require_checks: [], delete_branch: true, mark_ready: true };
}

/** Filled in for each release environment; deploy_command has no default. */
export function defaultReleaseEnvironment(baseBranch: string): Omit<ReleaseEnvironment, 'deploy_command'> {
  return { verify_command: null, allowed_branches: [baseBranch], require_ci_green: true, network_hosts: [], timeout_seconds: 1800 };
}

/**
 * The sections added after the first snapshots were written, read with their
 * defaults when a config (an older snapshot's) does not carry them.
 */
export function outputBudgets(config: Pick<OrbitConfig, 'routing'>): Record<BudgetRole, number> {
  return { ...DEFAULT_OUTPUT_BUDGETS, ...(config.routing.output_budgets ?? {}) };
}

export function staticSecurityPolicy(config: Pick<OrbitConfig, 'static_security'>): StaticSecurityConfig {
  return config.static_security ?? defaultStaticSecurity();
}

export function dependencyAuditPolicy(config: Pick<OrbitConfig, 'dependencies'>): DependencyAuditConfig {
  return config.dependencies.audit ?? defaultDependencyAudit();
}

/** The one wall-clock bound of a fail-before probe when the config sets none (ADR 0014). */
export const DEFAULT_FAIL_BEFORE_TIMEOUT_SECONDS = 900;

/** How many checks run at once (verification.check_parallelism, issue #266); a snapshot from before the key reads 1. */
export function checkParallelism(config: Pick<OrbitConfig, 'verification'>): number {
  return config.verification.check_parallelism ?? 1;
}

/**
 * The fail-before policy (docs/decisions/0014-fail-before.md). A snapshot written before the key existed reads as `off`:
 * the run keeps the evidence rule it started with.
 */
export function failBeforePolicy(config: Pick<OrbitConfig, 'verification'>): { mode: FailBeforeMode; timeoutSeconds: number } {
  return { mode: config.verification.fail_before ?? 'off', timeoutSeconds: config.verification.fail_before_timeout_seconds ?? DEFAULT_FAIL_BEFORE_TIMEOUT_SECONDS };
}

/**
 * The config with `verification.fail_before` raised to `mode` for one run (`orbit run --fail-before`), or null when `mode`
 * is lower than the policy's: an agent can type a command line, so the flag can only ask for more evidence (ADR 0014).
 */
export function raiseFailBefore(config: OrbitConfig, mode: FailBeforeMode): OrbitConfig | null {
  const current = failBeforePolicy(config).mode;
  if (FAIL_BEFORE_MODES.indexOf(mode) < FAIL_BEFORE_MODES.indexOf(current)) return null;
  return deepFreeze({ ...config, verification: { ...config.verification, fail_before: mode } });
}

/** The policy with `scheduler.hard_limits.model_cost_usd` lowered to `usd` when that is lower (never raised): what is left of a queue's budget. */
export function capModelCost(config: OrbitConfig, usd: number): OrbitConfig {
  const cap = Math.max(0.01, Math.min(config.scheduler.hard_limits.model_cost_usd, usd));
  if (cap === config.scheduler.hard_limits.model_cost_usd) return config;
  return deepFreeze({ ...config, scheduler: { ...config.scheduler, hard_limits: { ...config.scheduler.hard_limits, model_cost_usd: cap } } });
}

export function isolationLimits(config: Pick<OrbitConfig, 'isolation'>): IsolationLimits {
  // A snapshot written before a limit existed reads that limit with its default.
  return { ...defaultIsolationLimits(), ...(config.isolation.limits ?? {}) };
}

/** The reasoning efforts the Codex adapter accepts (adapters/codex.ts CODEX_EFFORTS), and the default of a review. */
export const REVIEW_REASONING_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_REVIEW_REASONING_EFFORT = 'medium';

/** The reasoning efforts `muse exec --reasoning-effort` accepts with the meta provider (Muse 1.4.11 refuses none there; docs/interfaces/muse.md). */
export const MUSE_REASONING_EFFORTS: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/** The Muse reviewer's model and effort when the config names none. Passed through unchanged; never substituted. */
export const MUSE_DEFAULT_MODEL = 'muse-wonder-full-1.0';
export const MUSE_DEFAULT_REASONING_EFFORT = 'high';

function defaultProvider(id: string, eligible: boolean): ProviderConfig {
  const base: ProviderConfig = { command: id, data_policy_eligible: eligible, model: null, reasoning_effort: null, extra_args: [] };
  // The isolation tier is a reviewer setting (Codex and Muse) and the review effort a Codex one; Claude carries neither.
  const family = providerFamily(id);
  if (family === 'codex') return { ...base, tier: 'auto', review_reasoning_effort: DEFAULT_REVIEW_REASONING_EFFORT };
  // The command defaults to `muse` for every Muse id, as `codex` would for codex-* if the binary were named by family.
  if (family === 'muse') return { ...base, command: 'muse', model: MUSE_DEFAULT_MODEL, reasoning_effort: MUSE_DEFAULT_REASONING_EFFORT, tier: 'auto' };
  return base;
}

/** The provider family an id names: `claude`, `codex`, `muse`, or an id starting with one of them (`codex-review`); null for any other. */
export function providerFamily(id: string): 'claude' | 'codex' | 'muse' | null {
  for (const family of ['claude', 'codex', 'muse'] as const) {
    if (id === family || id.startsWith(`${family}-`) || id.startsWith(`${family}_`)) return family;
  }
  return null;
}

/** The partners `routing.implementers` lets implement, in its order: every listed provider except Claude (issue #176). */
export function partnerImplementers(config: { routing: { implementers?: readonly string[] } }): string[] {
  return (config.routing.implementers ?? []).filter((id) => providerFamily(id) === 'codex' || providerFamily(id) === 'muse');
}

/** A review is independent only when both ids resolve to a family and the families differ; an unknown id fails closed. */
export function isIndependentReviewer(reviewer: string, implementer: string): boolean {
  const family = providerFamily(reviewer);
  const implementerFamily = providerFamily(implementer);
  return family !== null && implementerFamily !== null && family !== implementerFamily;
}

const CONTAINER_DEFAULTS = { memory_mb: 4096, cpus: 2, pids: 512 };

// ---------------------------------------------------------------------------
// Entry points

/** Read, validate and resolve the config. Missing file -> NOT_FOUND; anything wrong -> CONFIG_INVALID. */
export function loadConfig(repoRoot: string, path?: string, opts: Omit<ConfigOptions, 'source'> = {}): OrbitConfig {
  const file = path === undefined ? join(repoRoot, CONFIG_RELATIVE_PATH) : isAbsolute(path) ? path : resolve(repoRoot, path);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new OrbitError('NOT_FOUND', `no Orbit config at ${file}; run ${orbitHint('init')} to create one`, { path: file });
    throw new OrbitError('CONFIG_INVALID', `cannot read ${file}: ${(err as Error).message}`, { path: file, problems: [`cannot read file: ${code ?? 'error'}`] });
  }
  const config = parseConfig(text, { ...opts, repoRoot, source: file });
  // Commands that read the live config (doctor, init checks, policy show) print through the same redaction a run uses.
  applyRedactPatterns(config.retention.redact_patterns);
  return config;
}

/** Parse YAML text and resolve it. */
export function parseConfig(text: string, opts: ConfigOptions = {}): OrbitConfig {
  const source = opts.source ?? 'config';
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false, strict: true });
  // Where in the file, so a person does not hunt for it: the parser reports an offset, which is turned into line and column.
  const where = (offset: number | undefined): string => {
    if (offset === undefined || offset < 0 || offset > text.length) return '';
    const before = text.slice(0, offset);
    return ` (line ${before.split('\n').length}, column ${offset - before.lastIndexOf('\n')})`;
  };
  const yamlProblems = [...doc.errors, ...doc.warnings].map((e) => `yaml: ${e.message.split('\n')[0]}${where(e.pos?.[0])}`);
  if (yamlProblems.length > 0) throw invalid(source, yamlProblems);
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 50 });
  } catch (err) {
    throw invalid(source, [`yaml: ${(err as Error).message.split('\n')[0]}`]);
  }
  return validateConfig(raw, { ...opts, source });
}

/**
 * Resolve an in-memory config (the parsed YAML, or an object built by a
 * caller). Returns a deeply frozen OrbitConfig or throws CONFIG_INVALID
 * listing every problem found.
 */
export function validateConfig(raw: unknown, opts: ConfigOptions = {}): OrbitConfig {
  const source = opts.source ?? 'config';
  const problems: string[] = [];
  if (raw === null || raw === undefined) throw invalid(source, ['the file is empty; it must be a mapping with at least "version: 1"']);
  if (!isPlainObject(raw)) throw invalid(source, ['the top level must be a mapping']);
  findDangerousKeys(raw, '', problems);
  if (problems.length > 0) throw invalid(source, problems);
  if (raw.version === undefined) problems.push('version: required (use "version: 1")');
  // Before the merge, so the release profile's default branches and every rule see the branch the command line names.
  const input: Record<string, unknown> = opts.baseBranch === undefined ? raw : { ...raw, repository: { ...(isPlainObject(raw.repository) ? raw.repository : {}), base_branch: opts.baseBranch } };

  const fileMode = input.mode;
  const mode: RunMode = opts.mode ?? (typeof fileMode === 'string' && (RUN_MODES as readonly string[]).includes(fileMode) ? (fileMode as RunMode) : DEFAULT_MODE);
  const merged = mergeWithDefaults(input, mode, problems);
  // The merge kept the file's mode (or the default); a command-line mode replaces it.
  if (opts.mode !== undefined) merged.mode = opts.mode;

  const validate = schemaValidator();
  const shapeOk = validate(merged);
  if (!shapeOk) problems.push(...describeSchemaErrors(validate.errors));
  applySemanticRules(SEMANTIC_RULES, merged as unknown as OrbitConfig, shapeOk, problems);
  const config = merged as unknown as OrbitConfig;
  if (shapeOk && config.policy_examples?.length && !problems.length) {
    const policy = { config, effective_protected_paths: config.scope.protected_paths };
    for (const [i, example] of config.policy_examples.entries()) {
      const decision = inspectPolicy(policy, example, opts.repoRoot ?? process.cwd(), example.role ?? 'implementer');
      if (decision.allowed !== (example.expect === 'allow')) {
        problems.push(`policy_examples[${i}] ${example.name ?? JSON.stringify(example)} expected ${example.expect}, got ${decision.allowed ? 'allow' : 'deny'} (${decision.rule}): ${decision.reason}`);
      }
    }
  }
  if (problems.length > 0) throw invalid(source, problems);
  return deepFreeze(config);
}

function invalid(source: string, problems: string[]): OrbitError {
  const unique = [...new Set(problems)];
  return new OrbitError('CONFIG_INVALID', `invalid Orbit config (${source}):\n  - ${unique.join('\n  - ')}`, { source, problems: unique });
}

// ---------------------------------------------------------------------------
// Normalization and merge

function mergeWithDefaults(raw: Record<string, unknown>, mode: RunMode, problems: string[]): Record<string, unknown> {
  const base = defaultConfig(mode) as unknown as Record<string, unknown>;
  const { checks, ui, providers, release, ...rest } = raw;
  const merged = deepMerge(base, rest) as Record<string, unknown>;
  merged.checks = normalizeChecks(checks, problems);
  merged.ui = normalizeUi(ui, problems);
  const repo = merged.repository;
  merged.release = normalizeRelease(release, isPlainObject(repo) && typeof repo.base_branch === 'string' ? repo.base_branch : 'main', problems);
  merged.providers = normalizeProviders(providers, base.providers as Record<string, ProviderConfig>);
  normalizeReview(raw.review, merged, problems);
  normalizeContainer(merged);
  fillNullDefaults(merged, ['dependencies', 'audit', 'exceptions'], ['expires']);
  fillNullDefaults(merged, ['static_security', 'exceptions'], ['path_glob', 'expires']);
  normalizeArgvField(merged, ['dependencies', 'install_command'], 'dependencies.install_command', problems);
  return merged;
}

function normalizeChecks(raw: unknown, problems: string[]): unknown {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const [id, def] of Object.entries(raw)) {
    if (!isPlainObject(def)) {
      out[id] = def;
      continue;
    }
    const where = `checks.${id}`;
    if (def.id !== undefined && def.id !== id) problems.push(`${where}.id: must equal the key "${id}" (got ${JSON.stringify(def.id)})`);
    let command = def.command;
    const shell = def.shell === true;
    if (typeof command === 'string') {
      if (!shell) {
        problems.push(`${where}.command: a string command would need a shell; give an argv array, or set "shell: true" to run it through /bin/sh -c`);
      }
      command = [command];
    } else if (Array.isArray(command) && shell && command.length !== 1) {
      problems.push(`${where}.command: with "shell: true" the command must be one string (the script for /bin/sh -c)`);
    }
    if (command === undefined) problems.push(`${where}.command: required`);
    // A playwright check is a UI check unless it says otherwise.
    const category = def.category ?? (def.kind === 'playwright' ? 'ui' : 'test');
    out[id] = { ...defaultCheck(id), ...def, command: command ?? [], category };
  }
  return out;
}

function normalizeUi(raw: unknown, problems: string[]): unknown {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return defaultUi();
  if (!isPlainObject(raw)) return raw;
  const ui: Record<string, unknown> = { ...raw };
  // Spec §13 writes `accessibility: true`; expand the shorthand to the full form.
  if (typeof ui.accessibility === 'boolean') ui.accessibility = { enabled: ui.accessibility, fail_on_new_serious_or_critical: ui.accessibility };
  const merged = deepMerge(defaultUi(), ui) as Record<string, unknown>;
  normalizeArgvField(merged, ['environment', 'start_command'], 'ui.environment.start_command', problems);
  return merged;
}

function normalizeRelease(raw: unknown, baseBranch: string, problems: string[]): unknown {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  out.merge = raw.merge === undefined ? defaultReleaseMerge() : isPlainObject(raw.merge) ? { ...defaultReleaseMerge(), ...raw.merge } : raw.merge;
  if (raw.environments === undefined || raw.environments === null) out.environments = {};
  else if (isPlainObject(raw.environments)) {
    const envs: Record<string, unknown> = {};
    for (const [name, def] of Object.entries(raw.environments)) {
      if (!isPlainObject(def)) {
        envs[name] = def;
        continue;
      }
      const env: Record<string, unknown> = { ...defaultReleaseEnvironment(baseBranch), ...def };
      if (def.deploy_command === undefined) problems.push(`release.environments.${name}.deploy_command: required`);
      normalizeArgvField(env, ['deploy_command'], `release.environments.${name}.deploy_command`, problems);
      normalizeArgvField(env, ['verify_command'], `release.environments.${name}.verify_command`, problems);
      envs[name] = env;
    }
    out.environments = envs;
  }
  return out;
}

function normalizeProviders(raw: unknown, defaults: Record<string, ProviderConfig>): unknown {
  if (raw === undefined || raw === null) return { ...defaults };
  if (!isPlainObject(raw)) return raw;
  const out: Record<string, unknown> = { ...defaults };
  for (const [id, def] of Object.entries(raw)) {
    if (!isPlainObject(def)) {
      out[id] = def;
      continue;
    }
    // A person who set only reasoning_effort keeps that effort for reviews: the new key's default must not override it.
    const inherit = def.review_reasoning_effort === undefined && typeof def.reasoning_effort === 'string' && providerFamily(id) === 'codex' ? { review_reasoning_effort: def.reasoning_effort } : {};
    out[id] = { ...(defaults[id] ?? defaultProvider(id, false)), ...inherit, ...def };
  }
  return out;
}

/**
 * Decision 0007: the legacy review keys map onto the new ones. independent_provider_required and
 * fallback_same_provider_allowed become review.when_unavailable, and a when_unavailable written next to them that
 * says otherwise is refused; a legacy preferred_provider naming a supported independent provider becomes the
 * preference list. The legacy keys stay in the resolved config, so the file still reads back as written.
 */
function normalizeReview(raw: unknown, merged: Record<string, unknown>, problems: string[]): void {
  const review = merged.review;
  if (!isPlainObject(raw) || !isPlainObject(review)) return;
  const required = raw.independent_provider_required;
  const fallback = raw.fallback_same_provider_allowed;
  const typed = (v: unknown): v is boolean | undefined => v === undefined || typeof v === 'boolean';
  // The pair that contradicts itself is reported by the semantic rules; there is nothing sound to map it to.
  if (typed(required) && typed(fallback) && !(required === true && fallback === true)) {
    const mapped = legacyReviewFallback({ independent_provider_required: required, fallback_same_provider_allowed: fallback });
    if (mapped !== null && raw.when_unavailable === undefined) review.when_unavailable = mapped;
    else if (mapped !== null && raw.when_unavailable !== mapped) {
      const said = [required === undefined ? null : `independent_provider_required: ${required}`, fallback === undefined ? null : `fallback_same_provider_allowed: ${fallback}`].filter((s) => s !== null).join(', ');
      problems.push(`review.when_unavailable: ${JSON.stringify(raw.when_unavailable)} contradicts the legacy setting ${said}, which means "${mapped}"; remove the legacy keys (review.when_unavailable replaces them) or make them agree`);
    }
  }
  const preferred = raw.preferred_provider;
  if (typeof preferred === 'string') {
    if (raw.providers === undefined) {
      if (isSupportedReviewProvider(preferred)) review.providers = [preferred];
    } else if (Array.isArray(raw.providers) && raw.providers[0] !== preferred) {
      problems.push(`review.preferred_provider: "${preferred}" contradicts review.providers (which starts with ${JSON.stringify(raw.providers[0] ?? null)}); remove preferred_provider, which review.providers replaces`);
    }
  }
}

function normalizeContainer(merged: Record<string, unknown>): void {
  const iso = merged.isolation;
  if (isPlainObject(iso) && isPlainObject(iso.container)) iso.container = { ...CONTAINER_DEFAULTS, ...iso.container };
}

/** Exception entries may leave out their nullable fields; they read as null. */
function fillNullDefaults(obj: Record<string, unknown>, path: string[], keys: string[]): void {
  let list: unknown = obj;
  for (const key of path) list = isPlainObject(list) ? list[key] : undefined;
  if (!Array.isArray(list)) return;
  list.forEach((entry, i) => {
    if (!isPlainObject(entry)) return;
    const filled: Record<string, unknown> = { ...entry };
    for (const k of keys) if (filled[k] === undefined) filled[k] = null;
    list[i] = filled;
  });
}

/** argv fields never take a string: there is no `shell` switch for them. */
function normalizeArgvField(obj: Record<string, unknown>, path: string[], label: string, problems: string[]): void {
  let parent: unknown = obj;
  for (const key of path.slice(0, -1)) parent = isPlainObject(parent) ? parent[key] : undefined;
  const last = path[path.length - 1]!;
  if (isPlainObject(parent) && typeof parent[last] === 'string') {
    problems.push(`${label}: must be an argv array (it is never run through a shell)`);
    parent[last] = [parent[last]];
  }
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return clone(base);
  if (isPlainObject(base) && isPlainObject(override)) {
    const out: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(override)])) {
      out[key] = deepMerge(base[key], override[key]);
    }
    return out;
  }
  return clone(override);
}

function clone(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out;
  }
  return value;
}

function findDangerousKeys(value: unknown, path: string, problems: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findDangerousKeys(v, `${path}[${i}]`, problems));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    const here = path ? `${path}.${key}` : key;
    if (DANGEROUS_KEYS.has(key)) problems.push(`${here}: key name is not allowed`);
    else findDangerousKeys(value[key], here, problems);
  }
}

// ---------------------------------------------------------------------------
// Schema

let compiled: ValidateFunction | null = null;

function schemaValidator(): ValidateFunction {
  if (compiled) return compiled;
  // verbose: an error carries the offending value and its schema, so a message can name the value and the nearest valid one.
  const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true, verbose: true });
  // The schema uses "format": "date" (review.security.exceptions[].expires); strict mode refuses a format it does not know.
  addFormats(ajv);
  compiled = ajv.compile(configSchema as object);
  return compiled;
}

function describeSchemaErrors(errors: ErrorObject[] | null | undefined): string[] {
  const list = errors ?? [];
  // `oneOf: [null, {...}]` reports a "must be null" branch failure and a summary
  // line alongside the real error; keep only the error that says what is wrong.
  const meaningful = list.filter((e) => !(e.keyword === 'type' && (e.params as { type?: string }).type === 'null'));
  const out: string[] = [];
  for (const e of meaningful) {
    if (e.keyword === 'oneOf' && meaningful.some((o) => o !== e && o.instancePath.startsWith(e.instancePath) && o.keyword !== 'oneOf')) continue;
    const where = pointerToPath(e.instancePath) || '(top level)';
    if (e.keyword === 'additionalProperties') {
      const key = (e.params as { additionalProperty: string }).additionalProperty;
      const known = Object.keys((e.parentSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {});
      const near = closest(key, known);
      out.push(`${where}: unknown key "${key}"${near ? `; did you mean "${near}"?` : ''}`);
    } else if (e.keyword === 'enum') {
      const allowed = (e.params as { allowedValues: unknown[] }).allowedValues ?? [];
      const given = e.data;
      const near = typeof given === 'string' ? closest(given, allowed.filter((v): v is string => typeof v === 'string')) : null;
      out.push(`${where}: must be one of ${allowed.map((v) => JSON.stringify(v)).join(', ')}, got ${JSON.stringify(given)}${near ? `; did you mean "${near}"?` : ''}`);
    } else if (e.keyword === 'const') {
      out.push(`${where}: must be ${JSON.stringify((e.params as { allowedValue: unknown }).allowedValue)}`);
    } else if (e.keyword === 'propertyNames') {
      out.push(`${where}: key ${JSON.stringify((e.params as { propertyName: string }).propertyName)} is not a valid name`);
    } else {
      out.push(`${where}: ${e.message ?? e.keyword}`);
    }
  }
  return out;
}

function pointerToPath(pointer: string): string {
  return pointer
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map((s) => (/^\d+$/.test(s) ? `[${s}]` : s))
    .join('.')
    .replace(/\.\[/g, '[');
}

// ---------------------------------------------------------------------------
// Semantic rules. Each pushes human-readable problems and may assume nothing
// about shape beyond what it checks itself; a throw is treated as "nothing to add".

export type Rule = (c: OrbitConfig, problems: string[]) => void;

const SEMANTIC_RULES: readonly Rule[] = Object.freeze([
  function modeAllowsActions(c, problems) {
    // An unknown mode is already reported by the schema; judging actions against it would only add noise.
    if (!RUN_MODES.includes(c.mode)) return;
    for (const action of DELIVERY_ACTIONS) {
      if (c.actions[action] === true && !DELIVERY_MODES.has(c.mode)) {
        problems.push(`actions.${action}: is true but mode "${c.mode}" does not deliver; use mode autonomous-delivery or release, or set it to false`);
      }
    }
    for (const action of RELEASE_ACTIONS) {
      if (c.actions[action] === true && c.mode !== 'release') {
        problems.push(`actions.${action}: requires mode "release" (mode is "${c.mode}")`);
      }
    }
  },
  function releaseRules(c, problems) {
    const release = c.release ?? null;
    if (c.mode === 'release') {
      if (release === null) problems.push('release: required in mode "release" (merge settings and the deploy environments)');
      if (c.actions.merge !== true && c.actions.deploy_production !== true) {
        problems.push('mode: "release" needs actions.merge or actions.deploy_production to be true; without either, use autonomous-delivery');
      }
    }
    if (release === null) return;
    const envs = Object.entries(release.environments);
    if (c.actions.deploy_production === true && envs.length === 0) {
      problems.push('release.environments: actions.deploy_production is true but no environment is defined to deploy to');
    }
    for (const [name, env] of envs) {
      const where = `release.environments.${name}`;
      if (env.deploy_command.length > 0 && env.deploy_command[0]!.trim() === '') problems.push(`${where}.deploy_command: the program must not be empty`);
      if (env.verify_command && env.verify_command[0]!.trim() === '') problems.push(`${where}.verify_command: the program must not be empty`);
      env.network_hosts.forEach((h, i) => {
        const p = hostEntryProblem(h);
        if (p) problems.push(`${where}.network_hosts[${i}]: ${JSON.stringify(h)} ${p}`);
        else if (!hostEntryCovered(h, c.network.allowed_hosts)) problems.push(`${where}.network_hosts[${i}]: ${JSON.stringify(h)} is not covered by network.allowed_hosts`);
      });
      if (env.allowed_branches.length === 0) problems.push(`${where}.allowed_branches: is empty, so nothing could ever be deployed to ${name}`);
    }
  },
  function staticSecurityRules(c, problems) {
    const s = c.static_security;
    if (!s) return;
    s.exceptions.forEach((e, i) => {
      if (e.path_glob !== null) {
        const p = globProblem(e.path_glob);
        if (p) problems.push(`static_security.exceptions[${i}].path_glob: ${JSON.stringify(e.path_glob)} ${p}`);
      }
    });
  },
  function deliveryChainIsConsistent(c, problems) {
    const a = c.actions;
    if (a.push_task_branch && !a.commit) problems.push('actions.push_task_branch: requires actions.commit (there is nothing to push without a commit)');
    if (a.rebase_task_branch && !a.commit) problems.push('actions.rebase_task_branch: requires actions.commit (a rebase rewrites the task branch commits)');
    if (a.open_pull_request && !a.push_task_branch) problems.push('actions.open_pull_request: requires actions.push_task_branch (a pull request needs a pushed task branch)');
    if (a.repair_ci && !a.push_task_branch) problems.push('actions.repair_ci: requires actions.push_task_branch (CI runs on a pushed task branch)');
    if (a.repair_ci && !a.read_ci_logs) problems.push('actions.repair_ci: requires actions.read_ci_logs (repairs are driven by the CI logs)');
    if (a.open_pull_request && c.delivery.pull_request === 'none') problems.push('delivery.pull_request: is "none" but actions.open_pull_request is true');
  },
  function isolationForMode(c, problems) {
    if (c.isolation.provider === 'none' && UNATTENDED_MODES.has(c.mode) && c.isolation.allow_unisolated !== true) {
      problems.push(`isolation.provider: "none" is refused in mode "${c.mode}" unless isolation.allow_unisolated is true`);
    }
    if (c.isolation.provider === 'container' && c.isolation.container === null) {
      problems.push('isolation.container: required when isolation.provider is "container" (at least an image)');
    }
  },
  function reviewIsConsistent(c, problems) {
    const r = c.review;
    if (r.independent_provider_required === true && r.fallback_same_provider_allowed === true) {
      problems.push('review: independent_provider_required and fallback_same_provider_allowed contradict each other; an independent review cannot fall back to the same provider');
    }
    if (r.preferred_provider !== undefined && !Object.hasOwn(c.providers, r.preferred_provider)) {
      problems.push(`review.preferred_provider: "${r.preferred_provider}" is not defined under providers`);
    }
    const list = r.providers ?? [];
    list.forEach((id, i) => {
      if (!isSupportedReviewProvider(id)) {
        problems.push(`review.providers[${i}]: "${id}" is not a supported independent review provider; supported: ${SUPPORTED_REVIEW_PROVIDERS.join(', ')} (another provider needs an Orbit adapter before it can review)`);
      } else if (!Object.hasOwn(c.providers, id)) {
        problems.push(`review.providers[${i}]: "${id}" is not defined under providers`);
      }
    });
    if (list.length === 0 && r.when_unavailable === 'block') {
      problems.push('review.providers: is empty and review.when_unavailable is block, so every run would block at review; list an independent provider, or set review.when_unavailable to claude or ask');
    }
  },
  function providerTiers(c, problems) {
    for (const [id, provider] of Object.entries(c.providers)) {
      // Rejected rather than ignored: a tier that silently did nothing would read as confinement that is not there.
      if (!isPlainObject(provider) || provider.tier === undefined) continue;
      const family = providerFamily(id);
      if (family === 'claude') {
        problems.push(`providers.${id}.tier: is a setting of the Codex and Muse reviewers only; Claude workers choose their own tier (os-sandbox with an exported credential and sandbox-runtime, else claude-sandbox)`);
      } else if (family === 'codex' && provider.tier === 'muse-sandbox') {
        problems.push(`providers.${id}.tier: muse-sandbox is a Muse tier; a Codex provider takes auto, os-sandbox or codex-sandbox`);
      } else if (family === 'muse' && provider.tier === 'codex-sandbox') {
        problems.push(`providers.${id}.tier: codex-sandbox is a Codex tier; a Muse provider takes auto, os-sandbox or muse-sandbox`);
      }
    }
  },
  function providerReviewEfforts(c, problems) {
    for (const [id, provider] of Object.entries(c.providers)) {
      if (!isPlainObject(provider) || provider.review_reasoning_effort === undefined) continue;
      const family = providerFamily(id);
      if (family !== 'codex') {
        const own = family === 'muse' ? `a Muse reviewer's effort is providers.${id}.reasoning_effort` : `a Claude reviewer's effort comes from providers.${id}.reasoning_effort and the router`;
        problems.push(`providers.${id}.review_reasoning_effort: is a setting of the Codex reviewer only; ${own}`);
      } else if (!REVIEW_REASONING_EFFORTS.includes(provider.review_reasoning_effort as string)) {
        problems.push(`providers.${id}.review_reasoning_effort: ${JSON.stringify(provider.review_reasoning_effort)} is not one of ${REVIEW_REASONING_EFFORTS.join(', ')}`);
      }
    }
  },
  function museEfforts(c, problems) {
    for (const [id, provider] of Object.entries(c.providers)) {
      if (!isPlainObject(provider) || providerFamily(id) !== 'muse') continue;
      const effort = provider.reasoning_effort;
      if (effort !== null && effort !== undefined && !MUSE_REASONING_EFFORTS.includes(effort as string)) {
        problems.push(`providers.${id}.reasoning_effort: ${JSON.stringify(effort)} is not one of ${MUSE_REASONING_EFFORTS.join(', ')}`);
      }
    }
  },
  function scopeGlobs(c, problems) {
    globList(c.scope.allowed_paths, 'scope.allowed_paths', problems);
    globList(c.scope.protected_paths, 'scope.protected_paths', problems);
    // Credential paths match repository-relative names only; an absolute or escaping entry would silently protect nothing.
    globList(c.scope.credential_paths ?? [], 'scope.credential_paths', problems);
    globList(c.scope.generated_paths ?? [], 'scope.generated_paths', problems);
    if (c.actions.edit && c.scope.allowed_paths.length === 0) problems.push('scope.allowed_paths: is empty, so actions.edit would allow nothing; list paths or set actions.edit to false');
  },
  function networkHosts(c, problems) {
    c.network.allowed_hosts.forEach((h, i) => {
      const p = hostEntryProblem(h);
      if (p) problems.push(`network.allowed_hosts[${i}]: ${JSON.stringify(h)} ${p}`);
    });
  },
  function dependencyRules(c, problems) {
    if (c.dependencies.add_packages && !c.dependencies.change_lockfile) {
      problems.push('dependencies.add_packages: requires dependencies.change_lockfile (adding a package rewrites the lockfile)');
    }
  },
  function checkDefinitions(c, problems) {
    for (const [id, check] of Object.entries(c.checks)) {
      const where = `checks.${id}`;
      const cwdProblem = relativeDirProblem(check.cwd);
      if (cwdProblem) problems.push(`${where}.cwd: ${cwdProblem}`);
      if (check.command.length > 0 && check.command[0]!.trim() === '') problems.push(`${where}.command: the program must not be empty`);
      check.network_hosts.forEach((h, i) => {
        const p = hostEntryProblem(h);
        if (p) problems.push(`${where}.network_hosts[${i}]: ${JSON.stringify(h)} ${p}`);
        else if (!hostEntryCovered(h, c.network.allowed_hosts)) problems.push(`${where}.network_hosts[${i}]: ${JSON.stringify(h)} is not covered by network.allowed_hosts`);
      });
      for (const name of Object.keys(check.env)) {
        if (FORBIDDEN_CHECK_ENV.has(name)) problems.push(`${where}.env.${name}: delivery and publishing credentials must not be given to checks`);
      }
    }
  },
  function uiReferences(c, problems) {
    if (c.ui === null) return;
    globList(c.ui.ui_paths, 'ui.ui_paths', problems);
    globList(c.ui.visual.baseline_globs, 'ui.visual.baseline_globs', problems);
    for (const id of c.ui.journey_check_ids) {
      const check = c.checks[id];
      if (!check) problems.push(`ui.journey_check_ids: "${id}" is not defined under checks`);
      else if (check.kind !== 'playwright') problems.push(`ui.journey_check_ids: "${id}" must be a check of kind "playwright"`);
    }
  },
  function routingReferences(c, problems) {
    for (const [work, model] of Object.entries(c.routing.overrides)) {
      if (!modelPermitted(model, c.routing.allowed_models)) problems.push(`routing.overrides.${work}: "${model}" is not permitted by routing.allowed_models`);
    }
    const implementers = c.routing.implementers ?? [];
    implementers.forEach((id, i) => {
      const family = providerFamily(id);
      if (family === null || (family === 'claude' && id !== 'claude')) problems.push(`routing.implementers[${i}]: "${id}" is not claude or a codex or muse provider`);
      else if (!Object.hasOwn(c.providers, id)) problems.push(`routing.implementers[${i}]: "${id}" is not defined under providers`);
      // A partner always goes before the Claude ladder, so one listed after claude would not mean what the order says.
      else if (family !== 'claude' && implementers.slice(0, i).includes('claude')) problems.push(`routing.implementers[${i}]: "${id}" comes after claude; list partners first (Claude is always the fallback)`);
    });
  },
  function retentionPatterns(c, problems) {
    c.retention.redact_patterns.forEach((p, i) => {
      let re: RegExp;
      try {
        re = new RegExp(p, 'u');
      } catch (err) {
        problems.push(`retention.redact_patterns[${i}]: not a valid regular expression (${(err as Error).message})`);
        return;
      }
      // core/redact skips such a pattern (it would tag every position), so accepting it would leave the user's secrets unredacted.
      if (re.test('')) problems.push(`retention.redact_patterns[${i}]: matches the empty string, so it cannot be applied; require at least one character (for example + instead of *)`);
    });
  },
  function notificationRules(c, problems) {
    const env = c.notifications?.webhook?.url_env;
    // The webhook URL is read from this variable and posted to; a credential's variable would send the credential away.
    if (env !== undefined && FORBIDDEN_CHECK_ENV.has(env)) problems.push(`notifications.webhook.url_env: ${env} holds a credential, not a webhook URL; name a variable that holds only the URL (for example ORBIT_WEBHOOK_URL)`);
  },
  function repositoryBranches(c, problems) {
    const { base_branch, branch_prefix } = c.repository;
    if (base_branch.startsWith(branch_prefix)) {
      problems.push(`repository.branch_prefix: "${branch_prefix}" also matches the base branch "${base_branch}"; task branches must never be able to name the base branch`);
    }
  },
  function budgetsFitCaps(c, problems) {
    const caps = c.scheduler.hard_limits;
    for (const [k, v] of Object.entries(c.scheduler.initial_allowances)) {
      if (v > caps.implementation_attempts) problems.push(`scheduler.initial_allowances.${k}: ${v} exceeds hard_limits.implementation_attempts (${caps.implementation_attempts})`);
    }
    const tc = c.scheduler.turn_cap;
    if (tc) {
      if (tc.floor > tc.ceiling) problems.push(`scheduler.turn_cap.floor: ${tc.floor} exceeds turn_cap.ceiling (${tc.ceiling})`);
      if (tc.ceiling > caps.worker_turns_per_session) problems.push(`scheduler.turn_cap.ceiling: ${tc.ceiling} exceeds hard_limits.worker_turns_per_session (${caps.worker_turns_per_session})`);
      if (tc.default < tc.floor || tc.default > tc.ceiling) problems.push(`scheduler.turn_cap.default: ${tc.default} is outside turn_cap.floor..ceiling (${tc.floor}..${tc.ceiling})`);
    }
    if (c.agents.default_parallelism > caps.parallel_workers) {
      problems.push(`agents.default_parallelism: ${c.agents.default_parallelism} exceeds scheduler.hard_limits.parallel_workers (${caps.parallel_workers})`);
    }
    if (c.delivery.max_ci_repair_cycles > caps.ci_repair_cycles) {
      problems.push(`delivery.max_ci_repair_cycles: ${c.delivery.max_ci_repair_cycles} exceeds scheduler.hard_limits.ci_repair_cycles (${caps.ci_repair_cycles})`);
    }
  },
]);

/**
 * Run semantic rules, collecting their problems. A rule that throws on a
 * malformed section has nothing to add (the schema already reported that
 * section); on a well-formed config a throwing rule is a check that did not
 * run, so it becomes a problem and the config is refused, never accepted
 * unchecked.
 */
export function applySemanticRules(rules: readonly Rule[], config: OrbitConfig, shapeOk: boolean, problems: string[]): void {
  for (const rule of rules) {
    try {
      rule(config, problems);
    } catch (err) {
      if (shapeOk) problems.push(`internal: the ${rule.name || 'semantic'} check could not run (${(err as Error).message}); the config is refused rather than accepted unchecked`);
    }
  }
}

function globList(globs: readonly string[], where: string, problems: string[]): void {
  globs.forEach((g, i) => {
    const p = globProblem(g);
    if (p) problems.push(`${where}[${i}]: ${JSON.stringify(g)} ${p}`);
  });
}

function relativeDirProblem(dir: string): string | null {
  if (dir.includes('\0')) return 'contains a NUL byte';
  if (dir.includes('\\')) return 'must use forward slashes';
  if (posix.isAbsolute(dir) || dir.startsWith('~')) return 'must be relative to the worktree root';
  const norm = posix.normalize(dir);
  if (norm === '..' || norm.startsWith('../')) return 'must stay inside the worktree';
  return null;
}

/** A model reference is permitted when listed exactly, or when it is a `claude-<family>-...` id whose family is listed. */
export function modelPermitted(model: string, allowed: readonly string[]): boolean {
  if (allowed.includes(model)) return true;
  const family = /^claude-([a-z]+)-/.exec(model)?.[1];
  return family !== undefined && allowed.includes(family);
}

// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}
