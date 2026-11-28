/**
 * Evidence (spec §11). Every result is bound to the exact candidate tree and
 * to the hashes of the configuration that produced it. Evidence whose bindings
 * do not match the current candidate is stale and can authorize nothing.
 */

/** A candidate is an exact tree, materialized as a commit on refs/orbit/<run>/candidates/<seq>. */
export interface Candidate {
  id: string;
  runId: string;
  seq: number;
  attempt: number;
  commitSha: string;
  treeHash: string;
  parentSha: string;
}

export interface EvidenceBinding {
  candidateId: string;
  treeHash: string;
  checkConfigHash: string;
  policyHash: string;
}

export type CheckStatus = 'PASSED' | 'FAILED' | 'ERROR' | 'TIMEOUT' | 'CANCELLED';

export interface CheckResult {
  id: string;
  checkId: string;
  kind: 'command' | 'playwright';
  binding: EvidenceBinding;
  command: string[];
  cwd: string;
  isolation: string;
  isolationLimitations: string[];
  startedAt: number;
  endedAt: number;
  exitCode: number | null;
  status: CheckStatus;
  timedOut: boolean;
  cancelled: boolean;
  /** Passed only after a rerun: reported as flaky, never as a clean pass. */
  flaky: boolean;
  logPath: string;
  logSha256: string;
  /** Normalized failure signature; null when the check passed. */
  fingerprint: string | null;
  /** Sanitized, bounded excerpt of the failure for briefs and model context. */
  excerpt: string | null;
  artifacts: { path: string; sha256: string; kind: string }[];
}

export interface ScopeReport {
  cochange_missing?: import('../repomap/history.ts').MissingPartner[];
  cochange_unavailable?: true;
  allowed_paths_pass: boolean;
  forbidden_paths_changed: string[];
  out_of_scope_paths_changed: string[];
  changed_files: number;
  /** Added plus deleted lines, without those of generated files (generated_lines). */
  changed_lines: number;
  /** Only when generated files changed: files the policy names in scope.generated_paths, or files the repository maps of both trees flag as generated (#157). Their added plus deleted lines, left out of changed_lines and largest_changes, and their paths. */
  generated_lines?: number;
  generated_paths?: string[];
  within_size_limits: boolean;
  /** Only when over a size limit: the five files with the most added plus deleted lines, heaviest first. */
  largest_changes?: { path: string; lines: number }[];
  lockfile_changed: boolean;
  dependency_manifest_changed: string[];
  symlinks_escaping: string[];
  /** Signals that tests or oracles were weakened (removed assertions, .skip, raised timeouts, snapshot edits). */
  weakening_signals: { path: string; signal: string; detail: string; conditional_in_new_file?: true }[];
  visual_baseline_changes: string[];
  /** Only when an instruction file changed (INSTRUCTION_FILE_GLOBS, issue #235): the changed paths, sorted. */
  instruction_files_hidden_text?: { path: string; lines: number[] }[];
  instruction_files_changed?: string[];
  /** Those of them that no entry of the goal's scope names (a catch-all names nothing): held when a partner changed them. */
  instruction_files_unnamed?: string[];
}

export type CriterionStatus = 'supported' | 'unsupported' | 'unverified' | 'blocked';

export interface CriterionEvidence {
  criterion_id: string;
  status: CriterionStatus;
  artifacts: string[];
  note?: string;
  /**
   * Present when a check the criterion cites is cited by other criteria too ("check-wide: the tests unit runs, shared by
   * AC-1, AC-2"): its support is that check's whole run, which also supports them (ADR 0014 section 4).
   */
  check_wide?: string;
  /** Whether the criterion's new tests fail on the base revision (docs/decisions/0014-fail-before.md); absent without a base comparison. */
  fail_before?: CriterionFailBefore;
}

/** A criterion's fail-before entry in report.json (ADR 0014 section 5). */
export interface CriterionFailBefore {
  /** verification.fail_before of the run's policy. */
  mode: 'off' | 'advisory' | 'required';
  /**
   * failed-before, passed-before or not-established from the probe; not-run when the policy turned the probe off;
   * not-applicable when the criterion's support does not rest on new tests.
   */
  outcome: 'failed-before' | 'passed-before' | 'not-established' | 'not-run' | 'not-applicable' | 'kept';
  /** Each probed check the criterion cites, with every attempt on the probe tree. */
  checks: { id: string; outcome: 'failed-before' | 'passed-before' | 'not-established'; cause?: string; attempts: { status: CheckStatus; exit_code: number | null; log: string | null }[] }[];
  /** The probe tree (the base tree with the candidate's test-owned paths); null when no probe tree was built. */
  probe_tree: string | null;
  /** The criterion's new tests: the first 20, and how many there are. */
  test_paths: { paths: string[]; count: number };
  reason: string;
  /** Why the outcome is not established, when it is not. */
  cause?: string;
  /** A person accepted the criterion without fail-before for this candidate tree (its question and who answered). */
  accepted?: { question_id: string; by: string };
  /** Present when a probed check is cited by other criteria too: the outcome is that check's, shared by each of them. */
  check_wide?: string;
  /**
   * Per criterion (issue #200): each mapped test run alone, on the base tree with the new tests and on the candidate. Its
   * presence means the outcome is the criterion's own: failed-before (change) or kept (keep) only when every test agrees.
   */
  tests?: { path: string; check_id: string | null; base: 'failed' | 'passed' | 'not-established'; candidate: 'failed' | 'passed' | 'not-established'; reason: string }[];
}

/**
 * A contract assumption the evidence report evaluated from the fail-before probe (ADR 0016, item 1): one that states a
 * check runs the new tests, supported only when every check it names (or every probed check, when it names none)
 * failed before. Present only for such an assumption; every other assumption keeps the contract's own status.
 */
export interface AssumptionEvidence {
  assumption_id: string;
  /** The statement as the report evaluated it: an amendment that later changes it must not inherit this status. */
  statement: string;
  status: 'supported' | 'unverified';
  reason: string;
  checks: string[];
}

/** Spec §11 example shape, extended with the bindings. */
export interface EvidenceReport {
  sast?: { check: string; comparison: import('../controller/security.ts').SastComparison | null; note: string | null }[];
  task_id: string;
  run_id: string;
  attempt: number;
  candidate_revision: string;
  tree_hash: string;
  check_config_hash: string;
  policy_hash: string;
  scope: ScopeReport;
  checks: { id: string; status: CheckStatus; exit_code: number | null; flaky: boolean; log: string }[];
  ui: { journey: string; status: CheckStatus; artifacts: string[] }[];
  repair_scope?: { attempt: number; scope: string[]; outside: string[] };
  acceptance_evidence: CriterionEvidence[];
  /** The contract assumptions the fail-before probe decided (ADR 0016, item 1); absent when none was evaluated. */
  assumptions?: AssumptionEvidence[];
  /**
   * Hash of the contract's assumptions the report saw (their ids and statements, in order); present only with
   * `assumptions`, so an amendment to one of them makes the evidence stale instead of crediting the new wording.
   */
  assumptions_hash?: string;
  verdict: 'PASS' | 'FAIL' | 'INCOMPLETE';
  /** Things the report could not establish, stated rather than implied. */
  unverified: string[];
}

/** Spec §14. A repair brief must carry all of these to be accepted. */
export interface RepairBrief {
  verdict?: { id: string; status: string }[];
  reason?: string;
  scope?: string[];
  fingerprint: string;
  evidence: string[];
  hypotheses: { statement: string; supporting: string; refuting?: string }[];
  experiment: string;
  expected_observation: string;
  scoped_fix: string;
  post_fix_checks: string[];
  preserved_constraints: string[];
}
