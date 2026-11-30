/**
 * Trusted configuration (`.orbit/config.yaml`) after validation and defaults.
 * Mirrors schemas/config.schema.json. At run start the resolved config is
 * frozen into a policy snapshot (policy.json, mode 0444) whose hash every gate
 * re-verifies; workers can neither read the live config's authority nor change
 * the snapshot.
 */
import type { ReviewFallback, ReviewMode } from './review.ts';
import type { RoutingLearning } from '../routing/types.ts';

export type { ReviewFallback } from './review.ts';

export type RunMode = 'supervised' | 'autonomous' | 'autonomous-delivery' | 'release';

export interface CheckDefinition {
  id: string;
  /** argv form; never interpreted by a shell unless `shell: true`. */
  command: string[];
  shell: boolean;
  /** Relative to the worktree root. */
  cwd: string;
  timeout_seconds: number;
  /** Hosts this check may reach. Empty = no network. */
  network_hosts: string[];
  /**
   * May the check listen on 127.0.0.1 (a test suite that starts an HTTP server)? Default true. It grants the
   * sandbox's loopback bind only; outbound reach stays exactly `network_hosts`. A definition frozen into a snapshot
   * written before the key existed has none, and reads as the default.
   */
  local_binding: boolean;
  /** Extra environment. The host environment is not inherited beyond a fixed safe set. */
  env: Record<string, string>;
  mandatory: boolean;
  /** Bounded reruns used only to classify flakiness; a flaky pass is disclosed, not clean. */
  flaky_reruns: number;
  kind: 'command' | 'playwright';
  /**
   * What the check evidences. Parsed configs always carry it (default 'test';
   * kind 'playwright' implies 'ui'); it is optional in the type only so
   * synthesized check definitions and older snapshots read as 'test'. The
   * controller's static security gate lists the 'sast' checks (sastCheckIds).
   */
  category?: CheckCategory;
  /**
   * argv that runs only some of this check's tests: a criterion's mapped test paths (relative to `cwd`) are appended, one
   * argument each, so each criterion's fail-before is read from that command's exit status alone (issue #200, FR-004).
   * Absent: no criterion citing this check can be probed on its own.
   */
  tests_command?: string[];
}

export type CheckCategory = 'test' | 'lint' | 'typecheck' | 'build' | 'sast' | 'ui' | 'other';

export const CHECK_CATEGORIES: readonly CheckCategory[] = ['test', 'lint', 'typecheck', 'build', 'sast', 'ui', 'other'];

/** What the fail-before probe decides (ADR 0014), weakest first: a run may raise its policy's mode, never lower it. */
export type FailBeforeMode = 'off' | 'advisory' | 'required';

export const FAIL_BEFORE_MODES: readonly FailBeforeMode[] = ['off', 'advisory', 'required'];

export interface HardLimits {
  implementation_attempts: number;
  diagnostic_experiments: number;
  review_rounds: number;
  ci_repair_cycles: number;
  worker_turns_per_session: number;
  wall_minutes: number;
  model_cost_usd: number;
  parallel_workers: number;
  changed_files: number;
  changed_lines: number;
  infrastructure_retries: number;
  recovery_attempts: number;
}

export interface UiConfig {
  required_when_ui_changes: boolean;
  /** Globs whose change marks a candidate as a UI change. */
  ui_paths: string[];
  browsers: string[];
  viewports: { width: number; height: number }[];
  environment: {
    base_url: string;
    start_command: string[] | null;
    ready_timeout_seconds: number;
    isolated_test_data: boolean;
    production_accounts: false;
  };
  /** Check ids of kind playwright that make up the journeys. */
  journey_check_ids: string[];
  accessibility: { enabled: boolean; fail_on_new_serious_or_critical: boolean };
  visual: { enabled: boolean; baseline_changes_require_review: boolean; baseline_globs: string[] };
  visual_baseline_auto_accept: false;
  /**
   * Exploratory UI testing (spec section 13). Parsed configs always carry it
   * (default disabled); optional in the type so older snapshots still read.
   * Findings are unproven until reproduced as a failing test.
   */
  exploration?: UiExplorationConfig;
}

export interface UiExplorationConfig {
  enabled: boolean;
  /** Wall-clock ceiling for one exploration session. */
  max_minutes: number;
  /** Spend ceiling for one exploration session. */
  budget_usd: number;
}

export type MergeMethod = 'squash' | 'merge' | 'rebase';

export interface ReleaseEnvironment {
  /** argv, never run through a shell. */
  deploy_command: string[];
  /**
   * Trusted argv that reports whether a deploy took effect: exit 0 means it
   * did, any other exit means it did not. Used to reconcile a deploy whose
   * outcome is UNKNOWN. null leaves that to `orbit release resolve`.
   */
  verify_command: string[] | null;
  /** Branches this environment may be deployed from; empty means none. */
  allowed_branches: string[];
  require_ci_green: boolean;
  /** Hosts the deploy command may reach; each must be covered by network.allowed_hosts. */
  network_hosts: string[];
  timeout_seconds: number;
}

/** Release mode only (spec section 5 Execution modes): how to merge and where to deploy. */
export interface ReleaseConfig {
  merge: {
    method: MergeMethod;
    require_checks: string[];
    delete_branch: boolean;
    /** Release mode marks a draft pull request ready for review, as a ledgered action, before merging it. */
    mark_ready: boolean;
  };
  environments: Record<string, ReleaseEnvironment>;
}

/** Roles with an output token budget (architecture "Token efficiency"). */
export type BudgetRole = 'planner' | 'implementer' | 'verifier' | 'reviewer' | 'inquisitor' | 'curator' | 'explorer';

export type AuditSeverity = 'critical' | 'high' | 'moderate' | 'low';

/** Vulnerability and license policy at the baseline and dependency gates (spec section 5). */
export interface DependencyAuditConfig {
  enabled: boolean;
  /** Findings at or above this severity that the candidate introduces block it. */
  fail_on: AuditSeverity;
  /** SPDX identifiers a newly introduced package may carry; null means no license policy. */
  license_allowlist: string[] | null;
  /** An advisory id (GHSA-..., or npm:<source>) or license:<package> that is accepted, with why and until when. */
  exceptions: { id: string; reason: string; expires: string | null }[];
}

export type StaticSeverity = 'critical' | 'high' | 'medium' | 'low';

/** Severity and exception rules for secret-scan and SAST findings (spec section 5). */
export interface StaticSecurityConfig {
  block_severities: StaticSeverity[];
  exceptions: { rule_id: string; path_glob: string | null; reason: string; expires: string | null }[];
}

/** Per-process resource limits applied inside the sandbox; null leaves a limit unset. */
export interface IsolationLimits {
  cpu_seconds: number | null;
  max_processes: number | null;
  max_file_mb: number | null;
  /**
   * Resident memory of the command's processes in MB, enforced by a watchdog
   * that samples them (isolation/memory.ts). Applied by sandbox-runtime; the
   * container provider uses isolation.container.memory_mb instead.
   */
  memory_mb: number | null;
}

/**
 * Isolation tier of the Codex reviewer (ADR 0001, "Second live finding"):
 * `auto` picks `os-sandbox` (srt around the whole codex process) only with an
 * API key in the worker environment and an srt that starts, else
 * `codex-sandbox` (unwrapped, Codex's own read-only sandbox).
 */
export type CodexTierSetting = 'auto' | 'os-sandbox' | 'codex-sandbox';

/**
 * Isolation tier of the Muse reviewer (ADR 0017): `auto` picks `os-sandbox` (srt around the whole muse process) only
 * with META_API_KEY in the worker environment and an srt that starts, else `muse-sandbox` (unwrapped, Muse's own
 * `:read-only` profile against the write-protected review checkout).
 */
export type MuseTierSetting = 'auto' | 'os-sandbox' | 'muse-sandbox';

export interface ProviderConfig {
  command: string;
  /** User attests that sending sanitized code and diffs to this provider is permitted. */
  data_policy_eligible: boolean;
  model: string | null;
  reasoning_effort: string | null;
  extra_args: string[];
  /**
   * Codex and Muse providers only (a Claude provider rejects the key; each family accepts only its own tier names).
   * Parsed configs carry it for every Codex and Muse provider; absent in older snapshots, which read as `auto`.
   */
  tier?: CodexTierSetting | MuseTierSetting;
  /**
   * Codex providers only: the reasoning effort of a review session (low, medium, high, xhigh or max; default medium). It
   * replaces `reasoning_effort` for reviews, which a person who set only that key keeps as this key's value. Absent in
   * older snapshots, which review at the selection's effort.
   */
  review_reasoning_effort?: string;
}

/** The repository map's prompt slice (#175); the map's deterministic uses take no settings. */
export interface RepoMapConfig {
  history?: boolean;
  min_support?: number;
  max_commits?: number;
  min_confidence?: number;
  /** Give the planner and the reviewer the map's slice for the files a goal names. Off until a full benchmark shows it helps. */
  prompt_slice: boolean;
  /** The slice's token limit. */
  prompt_slice_tokens: number;
  /** Repositories with fewer tracked files get no slice: there a map costs more than it saves. */
  prompt_slice_min_files: number;
}

/** Where Orbit tells a person that a run ended or needs an answer, and whether comments may answer (ADR 0008). */
export interface NotificationsConfig {
  /** Linux notify-send only; skipped silently on macOS and where notify-send is missing. */
  desktop: boolean;
  /** POST a small JSON payload; the URL is read from the environment variable `url_env` names, never from this file. */
  webhook: { url_env: string } | null;
  /** A comment on the run's pull request, or on the linked issue when there is no pull request. */
  github_comment: boolean;
  remote_answers: {
    /** Accept `/orbit answer <question-id> <choice>` comments from people with write access. */
    enabled: boolean;
    /** An issue linked to every run started under this policy; its comments may answer them too. */
    issue: number | null;
    /** How often the service reads the comments of a BLOCKED run with open questions. */
    poll_seconds: number;
  };
}

export type PolicyQuery = { command: string } | { write: string } | { read: string } | { host: string };
export type PolicyExample = PolicyQuery & { expect: 'allow' | 'deny'; name?: string; role?: BudgetRole };

export interface OrbitConfig {
  policy_examples?: PolicyExample[];
  version: 1;
  mode: RunMode;
  repository: {
    base_branch: string;
    branch_prefix: string;
    allow_dirty_start: boolean;
    /**
     * Start a run from a commit that lacks commits of base_branch (issue #273). Off by default: such a run builds and
     * verifies on code the base branch has moved past. Parsed configs always carry it; optional so older snapshots read.
     */
    allow_stale_start?: boolean;
    remote: string;
  };
  scope: {
    allowed_paths: string[];
    /** Always also includes the built-in protected set (see policy/builtin.ts). */
    protected_paths: string[];
    /** Credential locations workers may not read (OS read-deny, Read tool, Bash reads), in addition to the built-ins. */
    credential_paths?: string[];
    /** Committed generated files (a bundle a check rebuilds): their lines are reported apart and not counted against changed_lines. */
    generated_paths?: string[];
  };
  actions: {
    edit: boolean;
    test: boolean;
    commit: boolean;
    push_task_branch: boolean;
    /** Permission to rebase the task branch onto a base branch that moved on. */
    rebase_task_branch: boolean;
    open_pull_request: boolean;
    read_ci_logs: boolean;
    repair_ci: boolean;
    merge: boolean;
    deploy_production: boolean;
    /** Reserved: workers never hold or change secrets, so only false is accepted. */
    change_secrets: false;
    /** Read by authorize: when false, chmod-class commands (file modes, owners, ACLs, flags) are denied. */
    change_permissions: boolean;
  };
  dependencies: {
    install_existing_lockfile: boolean;
    install_command: string[] | null;
    add_packages: boolean;
    change_lockfile: boolean;
    install_scripts: 'deny' | 'deny-unless-allowlisted' | 'allow';
    install_script_allowlist: string[];
    /** Parsed configs always carry it (default disabled); optional in the type so older snapshots still read. */
    audit?: DependencyAuditConfig;
  };
  network: { allowed_hosts: string[] };
  ambiguity: {
    plan_approval?: 'never' | 'always' | 'complex';
    resolve_reversible_choices: boolean;
    require_evidence_for_behavior_changes: boolean;
    block_security_or_data_semantics: boolean;
  };
  scheduler: {
    hard_limits: HardLimits;
    initial_allowances: { simple_attempts: number; medium_attempts: number; complex_attempts: number };
    extension: {
      attempts_per_extension: number;
      require_measurable_progress: boolean;
      require_new_hypothesis: boolean;
      preserve_final_verification_reserve: boolean;
    };
    replan_on_stall?: boolean;
    repeated_failure_threshold: number;
    /** Share of cost and wall-time budgets held back for final verification, review and reporting. */
    final_reserve_fraction: number;
    /**
     * Bounds of the per-session turn cap, the 75th percentile of the turns successful sessions of the same role and
     * difficulty took, a session the cap stopped or that asked to continue counting as the ceiling (issue #177); `default` applies without history. floor <= default <= ceiling <=
     * hard_limits.worker_turns_per_session. When absent: floor 10, ceiling and default the hard cap, reminder 0.8.
     */
    turn_cap?: { floor: number; ceiling: number; default: number; reminder_fraction: number };
  };
  agents: {
    default_parallelism: number;
    /** Parallel writers always get disjoint work units; cannot be turned off (the scheduler enforces path ownership). */
    require_independent_work_units: true;
    isolate_writers: true;
    prohibit_shared_worktree_writes: true;
    cancel_obsolete_workers: boolean;
    /**
     * Plugins a worker session may load besides Claude Code's built-ins: exact name@marketplace ids. A plugin can
     * add hooks and tools to workers, so the default is none. Parsed configs always carry it; optional in the type
     * so older snapshots still read (as none).
     */
    allowed_plugins?: string[];
    /** Also accept every organisation-managed plugin (scope managed). Default false; absent in older snapshots reads as false. */
    allow_managed_plugins?: boolean;
  };
  review: {
    /** `review-voice` runs Review Voice's CLI as the same-family pass of a risky change (issue #231). Absent in older snapshots, which read as `default`. */
    mode?: ReviewMode;
    /** The Review Voice CLI: the command Orbit runs, with `--base <rev> --head <rev> --json` appended. Required by `mode: review-voice`. */
    review_voice?: { command: string[]; /** One run's time in seconds (1 to 1200, default 900); two attempts must fit the 45 minute step timeout. */ timeout_s?: number };
    /**
     * Independent review providers, in preference order (docs/decisions/0007-reviewer-availability.md). Parsed
     * configs always carry it; optional in the type so older snapshots, which have only preferred_provider, still
     * read. Read it through policy/review.ts `reviewProviderOrder`.
     */
    providers?: string[];
    /** What happens when no independent reviewer is usable. Parsed configs always carry it; read it through `reviewFallback`. */
    when_unavailable?: ReviewFallback;
    /** Legacy: the single preferred provider, replaced by `providers`. */
    preferred_provider?: string;
    /** Legacy: mapped onto when_unavailable (true without the fallback is block). */
    independent_provider_required?: boolean;
    /** Legacy: mapped onto when_unavailable. */
    fallback_same_provider_allowed?: boolean;
    block_unresolved_high_impact_findings: boolean;
    /** Spec §5: explicit severity and exception rules; a warning is not automatically a defect. */
    security: {
      block_severities: ('critical' | 'high' | 'medium' | 'low' | 'info')[];
      exceptions: { category: string; severities: ('critical' | 'high' | 'medium' | 'low' | 'info')[]; reason: string; location: string | null; expires: string | null }[];
    };
  };
  delivery: {
    commit?: { sign?: boolean; signoff?: boolean; attribution?: 'none' | 'trailer' };
    pull_request_body?: 'full' | 'minimal';
    provider: 'github' | 'fake';
    pull_request: 'draft' | 'ready' | 'none';
    max_ci_repair_cycles: number;
    ci_timeout_minutes: number;
    /** When true, a delivery with no CI checks observed before the timeout cannot succeed. */
    require_ci: boolean;
  };
  checks: Record<string, CheckDefinition>;
  ui: UiConfig | null;
  isolation: {
    provider: 'sandbox-runtime' | 'container' | 'none';
    /** 'none' is refused in unattended modes unless this is true. */
    allow_unisolated: boolean;
    container: { image: string; memory_mb: number; cpus: number; pids: number } | null;
    /** Parsed configs always carry it (all null by default); optional in the type so older snapshots still read. */
    limits?: IsolationLimits;
    /**
     * When true, a run refuses an isolation provider that cannot enforce every configured limit (isolation/limits.ts
     * `unenforcedLimits`), instead of running with the limit named in the evidence record as unenforced. Parsed
     * configs always carry it (false by default); optional in the type so older snapshots still read.
     */
    require_resource_limits?: boolean;
  };
  providers: Record<string, ProviderConfig>;
  routing: {
    allowed_models: string[];
    /** Work kind -> model family or exact id, overriding the default table. */
    overrides: Record<string, string>;
    /** Output token budget per role. Parsed configs always carry it; optional in the type so older snapshots still read. */
    output_budgets?: Record<BudgetRole, number>;
    /** When measured route outcomes may displace the table's choice. Parsed configs always carry it; older snapshots read the defaults. */
    learning?: Partial<RoutingLearning>;
    /**
     * Providers that may implement a bounded unit, in preference order (issue #176). Claude always remains the fallback.
     * Parsed configs always carry it (default `[claude]`: partners off); older snapshots read Claude only.
     */
    implementers?: string[];
  };
  /** Severity and exception rules for the static security gate. Parsed configs always carry it. */
  static_security?: StaticSecurityConfig;
  /** Merge and deploy settings; required (non-null) in mode release. Parsed configs always carry it (default null). */
  release?: ReleaseConfig | null;
  retention: { keep_runs_days: number; redact_patterns: string[] };
  verification: {
    /** A check that passed only on a rerun is disclosed as flaky; when false it cannot make the verdict PASS. */
    allow_flaky_pass: boolean;
    /**
     * Whether the candidate's new tests are run on the base revision (docs/decisions/0014-fail-before.md): `off`, `advisory`
     * (reported only) or `required` (the outcome decides whether new tests support a criterion). Only a person sets it,
     * in the config or raised per run with `orbit run --fail-before`. Parsed configs always carry it; optional in the type
     * so older snapshots still read (read it through policy/config.ts `failBeforePolicy`; absent reads as off).
     */
    fail_before?: FailBeforeMode;
    /** The one wall-clock bound of a whole fail-before probe. Parsed configs always carry it (default 900). */
    fail_before_timeout_seconds?: number;
    /**
     * How many of the policy's checks run at once, in verification and the baseline (issue #266); fail-before probes stay serial. Checks
     * read no other check's output, so they may run together; they still share the machine and the checkout. Parsed
     * configs always carry it (default 1); optional so older snapshots still read (read it through `checkParallelism`).
     */
    check_parallelism?: number;
  };
  /** Learning layer (ADR 0002). Nothing here can widen authority. */
  knowledge: {
    enabled: boolean;
    /** Off by default: only repositories the user marks shareable feed the global graph. */
    share_globally: boolean;
    max_advisory_tokens: number;
    /** Spend ceiling for end-of-run curation; skipped when the run's reserve needs it. */
    curator_budget_usd: number;
    /** Spend ceiling for one replay evaluation of a candidate overlay; 0 disables evaluations. */
    eval_budget_usd: number;
    /** ADR 0002: adopt overlays automatically when replay evals improve with no regression. */
    auto_adopt_overlays: boolean;
    /**
     * Unset selects verified local lessons for the planner. True enables lessons and overlays
     * for participating roles. False disables prompt advice, including on older frozen policies.
     */
    lessons_in_prompts?: boolean;
    /** Most lessons in one prompt; only validated lessons are shown. */
    max_prompt_lessons?: number;
    /** A lesson with no support for this many days is not eligible for a prompt. */
    lesson_expiry_days?: number;
    /**
     * Issue #233: the shared memory store. Absent or `enabled: false` is Orbit exactly as without it. With it on (and
     * lessons_in_prompts), recalled items join the advisory block, validated lessons are proposed to memory and a
     * contradicted item is reported through its feedback call; Orbit never activates an item.
     */
    shared_memory?: { enabled: boolean; command: string[] };
  };
  /**
   * Notifications and remote answers (ADR 0008). Parsed configs always carry it; optional in the type so older
   * snapshots still read (they read as the defaults: desktop on, everything else off).
   */
  notifications?: NotificationsConfig;
  /**
   * The repository map's prompt slice (#175). Parsed configs always carry it; optional in the type so older snapshots
   * still read (read it through policy/config.ts `repoMapPolicy`; absent reads as the defaults, the slice off).
   */
  repo_map?: RepoMapConfig;
  /** Publication guard (architecture "Publication guard"). */
  guard: {
    /** Private terms file; null means ~/.config/publish-guard/terms.txt. */
    terms_file: string | null;
    allowed_emails: string[];
  };
}

/** The frozen, hashed form stored at .orbit/runs/<id>/policy.json. */
export interface PolicySnapshot {
  schema: 'orbit.policy/1';
  run_id: string;
  created_at: string;
  repo_root: string;
  config: OrbitConfig;
  /** Built-in protections merged in, listed explicitly so the snapshot is self-describing. */
  effective_protected_paths: string[];
  /** Hash of each check definition, the "check-configuration hash" evidence binds to. */
  check_config_hashes: Record<string, string>;
}

export type Operation =
  | { kind: 'edit'; path: string }
  | { kind: 'read'; path: string }
  | { kind: 'bash'; command: string }
  | { kind: 'network'; host: string }
  | { kind: 'action'; action: keyof OrbitConfig['actions']; target?: string }
  | { kind: 'dependency'; change: 'add_package' | 'change_lockfile' | 'install_script'; detail: string };

export interface AuthorizationDecision {
  allowed: boolean;
  /** Stable machine-readable rule id, e.g. 'scope.protected', 'actions.merge'. */
  rule: string;
  reason: string;
}
