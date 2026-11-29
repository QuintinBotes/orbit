/**
 * The final report (spec section 19) and the end-of-run learning hook.
 *
 * final.md is for a person; final.json is its machine-readable twin. Both
 * are built only from durable records (run row, contract, evidence reports,
 * reviews, decisions, budget counters, usage, delivery receipts), so a
 * report written by a restarted controller says the same thing. Anything
 * that was not established is listed as unverified, and missing cost
 * measurement is stated as such.
 *
 * Learning (ADR 0002) runs after the terminal transition and never changes
 * the outcome: extract, curate when the budget reserve allows, settle the
 * lessons that were shown, and promote to the global graph only when the
 * repository opted in and the publication guard clears the text.
 */
import { describePartner, type MissingPartner } from '../repomap/history.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OrbitError } from '../core/errors.ts';
import { atomicWrite, atomicWriteJson, readJsonIfExists } from '../core/fsx.ts';
import { sha256 } from '../core/hash.ts';
import { redact, redactValue } from '../core/redact.ts';
import { appendEvent } from '../storage/events.ts';
import { denialReplays } from '../policy/denial-replay.ts';
import { listDecisions } from '../storage/decisions.ts';
import { finishWorker, listWorkers, markWorkerRunning, planWorker, type WorkerRecord } from '../storage/workers.ts';
import type { OrbitDb } from '../storage/db.ts';
import type { Clock } from '../core/clock.ts';
import type { EvidenceReport } from '../evidence/types.ts';
import { listEvidenceReports } from '../evidence/store.ts';
import { listFindings, listReviews } from '../review/store.ts';
import { readSecurityPolicy } from '../review/resolve.ts';
import { REVIEWER_FAILED_KIND, SAME_PROVIDER_APPROVED_KIND, type ReviewerFailure, type ReviewerSelection } from '../review/select.ts';
import { provisionalChoices } from '../inquisition/provisional.ts';
import { listLedger, listQuestions } from '../inquisition/store.ts';
import { summarizeUsage, usageByRole } from '../routing/usage.ts';
import { BudgetLedger, grantNote, spendBreakdown } from '../scheduling/budget.ts';
import { spendHeld } from './spend-request.ts';
import type { BudgetSnapshot } from '../scheduling/budget.ts';
import type { SpendBreakdown } from '../scheduling/types.ts';
import { DELIVERY_MODES, isIndependentReviewer, outputBudgets, providerFamily } from '../policy/config.ts';
import type { PolicySnapshot } from '../policy/types.ts';
import type { GoalContract } from '../contract/types.ts';
import { MODEL_OUTPUT_SCHEMAS } from '../contract/model-outputs.ts';
import { clipAtWord } from '../core/text.ts';
import { REVIEW_DEPTH_KIND, describeDepth, type ReviewDepth } from './review-depth.ts';
import { WORKTREE_PRESERVED_EVENT, WORKTREES_RELEASED_EVENT, WORKTREES_RETAINED_EVENT, type PreservedEdits, type WorktreesReleased, type WorktreesRetained } from './worktree-cleanup.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { learnFromRun, type LearnReport } from '../knowledge/learn.ts';
import { settleRun } from '../knowledge/feedback.ts';
import { contradictedLessons, runEndObservation, touchedArea } from '../knowledge/extract.ts';
import { DEFAULT_LESSON_EXPIRY_DAYS, recheckLessons } from '../knowledge/recheck.ts';
import { promoteToGlobal } from '../knowledge/global.ts';
import { checkPublication, loadPublicationGuard } from '../guard/publication.ts';
import { profileForWorker } from '../isolation/profiles.ts';
import { renderSystemPrompt } from '../adapters/prompt.ts';
import { LAUNCH_FILE, type LaunchRecord } from '../adapters/supervise.ts';
import type { TaskHandle, TaskResult, TaskSpec } from '../adapters/types.ts';
import { getRun, orbitVersionOf, type RunRecord } from './run-store.ts';
import { newRunNeeded } from './resume.ts';
import { createdBranch } from './run-refs.ts';
import { heldVerifiedCandidate, offerSection, type VerifiedCandidate } from './verified-candidate.ts';
import { candidateRef } from '../evidence/candidate.ts';
import { currentCandidate, type ControllerDeps, type RunContext } from './context.ts';
import { assertLeaseHeld } from './run-store.ts';
import { accountWorkerTurns, finishAndSettle, OUTPUT_CAP_CEILING, outcomeOf, outputCapExceeded, raiseOutputCap, recordSpendCap, settleRunUsage, storedResult } from './workers.ts';
import { autoEvaluateOverlays } from './eval-runner.ts';
import { PROOF_RESULT_KIND, type ProofResult } from '../review/proof.ts';
import { notifyRunEnded, resolveNotifyDeps } from '../notify/notify.ts';
import { checkLiveOverlays, globalKnowledgePath, repoKnowledgePath, shareWithMemory } from './knowledge-hooks.ts';

export interface FinalReport {
  schema: 'orbit.final/1';
  run_id: string;
  outcome: string;
  outcome_reason: string | null;
  /**
   * Why the run ended, from schemas/failure-class.schema.json; null when it succeeded, has not ended, or ended before
   * the class was recorded. These three fields are absent only in a report saved before Orbit recorded them.
   */
  failure_class?: string | null;
  /** The second cause of a run that had two. */
  failure_secondary?: string | null;
  /** The Orbit version that started the run; `unknown` for a run created before it was recorded. */
  orbit_version?: string;
  mode: string;
  original_goal: string;
  objective: string | null;
  /**
   * `check_wide` and `fail_before` come from the evidence report (evidence/<seq>/report.json), whose criterion entries
   * carry them in full: whether the criterion's support is a check other criteria share, and whether its new tests fail
   * on the base revision (ADR 0014). Each is absent where the evidence report has none.
   */
  criteria: { id: string; statement: string; mandatory: boolean; status: string; artifacts: string[]; check_wide?: string; fail_before?: ReportFailBefore }[];
  sast?: EvidenceReport['sast'];
  ui?: EvidenceReport['ui'];
  checks: { id: string; status: string; exit_code: number | null; flaky: boolean; log: string }[];
  /**
   * Whether the candidate is done (issue #200, FR-012): per criterion its audit verdict and reason and its own fail-before
   * outcome, per MUST its quotes or why it is unmet, and each caller and artifact finding. The latest proof result of the
   * candidate's tree (or of any tree when it has none); absent when the proof gate never ran.
   */
  proof?: ProofResult;
  cochange_missing?: MissingPartner[];
  cochange_unavailable?: true;
  evidence: { report_id: string; verdict: string; tree_hash: string; candidate_revision: string } | null;
  reviews: { id: string; provider: string; model: string | null; verdict: string; tree_hash: string; findings: number; tool_calls?: number | null; reasoning_tokens?: number | null }[];
  /**
   * On `reviews`, `tool_calls` and `reasoning_tokens` say how deep each review session went (read from the provider's
   * transcript when it ended; null when that was unavailable; absent in reports written before they existed).
   */
  /** Every review finding with its whole claim: the one-line views (outcome, gates, residual risks) cut long claims at a word. Absent in reports written before it existed. */
  review_findings?: { id: string; review_id: string; severity: string; status: string; claim: string }[];
  /**
   * Who reviewed (docs/decisions/0007-reviewer-availability.md). A same-provider review is never presented as
   * independent: it carries why the independent reviewer was unavailable, and who approved it when a person was
   * asked. Null when no review of the tree stands; absent in reports written before decision 0007.
   */
  reviewer?: ReportReviewer | null;
  /** A reviewer ran or was tried, yet no review of the tree stands. Absent otherwise. */
  no_standing_review?: { failed_reviewers: FailedReviewer[] };
  policy_checks?: string[];
  decisions: { kind: string; summary: string; at: number }[];
  assumptions: { id: string; statement: string; status: string; reason?: string }[];
  /** The engineering practices (spec section 5) the plan selected or omitted, with the reason for each; empty for a contract that predates the selection. */
  practices?: { practice: string; applicable: boolean; justification: string }[];
  repairs: { attempt: number; source: string; fingerprint: string | null }[];
  /**
   * Every plugin other than Claude Code's built-ins that a worker session loaded, with the policy key that admitted
   * it (null: refused, so that worker's output was not used) and how many workers loaded it. Absent in reports
   * written before it existed.
   */
  worker_plugins?: WorkerPluginLine[];
  revision: {
    base: string | null;
    baseline_reused_from?: string;
    candidate: string | null;
    tree: string | null;
    /** The task branch, only when delivery created it: PREFLIGHT chooses the name, which is no branch until then. */
    branch: string | null;
    /** The ref that pins the current candidate, refs/orbit/<run>/candidates/<seq>; absent in reports written before it existed. */
    candidate_ref?: string | null;
    delivered_commit: string | null;
    pull_request: { number: number; url: string | null } | null;
  };
  budget: {
    counters: BudgetSnapshot['counters'];
    sessions?: BudgetSnapshot['sessions'];
    /** Sessions recorded before 0.3.1 whose transcript is gone, by num_turns; absent when there are none. */
    num_turns_sessions?: BudgetSnapshot['sessions'];
    cost_measurement: string;
    cost_usd: number;
    cost_complete: boolean;
    tokens: { input: number; output: number; cache_read: number; cache_write: number };
    /** What the cost budget charged and what that adds to the reported spend; absent in reports written before it existed. */
    spend?: SpendBreakdown;
    /** Input, cached input, output and cost per role with its cache hit ratio, and cost per accepted task (issue #177); absent in older reports. */
    usage_by_role?: RoleUsageReport;
  } | null;
  unverified: string[];
  residual_risks: string[];
  /**
   * The run's checkouts after it ended: where the unfinished edits of each removed implementer checkout were pinned, and
   * every checkout kept, with why (the run ended EXHAUSTED or IMPOSSIBLE, a worker that may still be writing in it,
   * edits that could not be pinned). Absent when nothing was released or retained, and in reports written before it existed.
   */
  worktrees?: { preserved: { worktree: string; ref: string }[]; retained: { worktree: string; path: string; why: string }[] };
  /**
   * The candidate that passed verification and was not delivered, which a run that ran out offers to a person (issue
   * #169): its commit and ref, the checks it passed, its open findings, and the commands that deliver or discard it.
   * Present only while the run is BLOCKED holding one.
   */
  verified_candidate?: VerifiedCandidate;
  next_action: string;
  generated_at: number;
}

/** A criterion's fail-before entry as the final report carries it: the evidence report's, without the probe's attempts. */
export interface ReportFailBefore {
  mode: string;
  outcome: string;
  /** Why the outcome is not established, when it is not. */
  cause?: string;
  reason: string;
  check_wide?: string;
}

export interface WorkerPluginLine {
  id: string | null;
  scope: string | null;
  allowed_by: string | null;
  workers: number;
}

export interface ReportReviewer {
  provider: string;
  model: string | null;
  independent: boolean;
  /** For a same-provider review: why no independent reviewer could be used. */
  why_not_independent: string | null;
  /** review.when_unavailable: ask: the person who said yes. */
  approved_by: string | null;
  /** Every reviewer of this run that failed at run time, oldest first (#116). Absent when none, and in older reports. */
  failed_reviewers?: FailedReviewer[];
  /** The isolation tier a Muse reviewer ran in, as its adapter recorded at launch; absent for any other provider. */
  tier?: string;
  /** Why that tier was chosen. */
  tier_reason?: string;
  /** What that tier does not enforce. */
  limitations?: string[];
  /** A risky change (issue #176): the fresh same-family pass beside the cross-model review, as `provider/model`. Absent otherwise. */
  same_family_reviewer?: string;
  /** A risky change whose cross-model pass was skipped, with why. Absent otherwise. */
  cross_model_skipped?: string;
}

export interface FailedReviewer {
  provider: string;
  model: string | null;
  reason: string;
}

export interface WriteReportOptions {
  runDir: string;
  clock: Clock;
  /** The verified snapshot, when there is one; a report for a run whose policy failed verification omits budget limits. */
  snapshot?: PolicySnapshot | null;
}

/** A role whose cached share of prompt tokens is under this is warned about: its cache prefix is likely broken. */
export const CACHE_HIT_WARNING_RATIO = 0.5;

export interface RoleUsageReport {
  roles: { role: string; sessions: number; input_tokens: number; cached_input_tokens: number; output_tokens: number; cost_usd: number; cache_hit_ratio: number | null }[];
  cache_hit_threshold: number;
  /** One line per role whose cache hit ratio is under the threshold. */
  warnings: string[];
  /** The run's model cost when its one task was accepted (the run SUCCEEDED); null otherwise. */
  cost_per_accepted_task: number | null;
}

function roleUsageReport(db: OrbitDb, runId: string, acceptedCostUsd: number | null): RoleUsageReport {
  const roles = usageByRole(db, runId).map((t) => ({ role: t.role, sessions: t.records, input_tokens: t.inputTokens, cached_input_tokens: t.cacheReadTokens, output_tokens: t.outputTokens, cost_usd: t.costUsd, cache_hit_ratio: t.cacheHitRatio }));
  const warnings = roles
    .filter((r) => r.cache_hit_ratio !== null && r.cache_hit_ratio < CACHE_HIT_WARNING_RATIO)
    .map((r) => `${r.role}: cache hit ratio ${r.cache_hit_ratio} is under ${CACHE_HIT_WARNING_RATIO}; check that its prompt keeps a stable prefix and its model is not switched mid-session`);
  return { roles, cache_hit_threshold: CACHE_HIT_WARNING_RATIO, warnings, cost_per_accepted_task: acceptedCostUsd };
}

/**
 * Build and write final.md and final.json. Idempotent: the same records produce the same report.
 * Both files, and the returned report, carry the redacted form (see `buildFinalReport`).
 */
export function writeFinalReport(db: OrbitDb, runId: string, opts: WriteReportOptions): FinalReport {
  const run = getRun(db, runId);
  const report = buildFinalReport(db, run, opts);
  atomicWriteJson(join(opts.runDir, 'final.json'), report);
  atomicWrite(join(opts.runDir, 'final.md'), renderMarkdown(report));
  return report;
}

/**
 * The report as built from the durable records, deeply redacted with the policy redactor (S3.28): every string,
 * at any depth, passes through `redactValue`, which applies the built-in secret shapes and the
 * `retention.redact_patterns` in force. A goal, outcome reason, decision summary or finding that quoted a secret
 * is therefore never stored in final.json, printed by `orbit report --json`, or read by the learning layer.
 */
export function buildFinalReport(db: OrbitDb, run: RunRecord, opts: WriteReportOptions): FinalReport {
  return redactValue(assembleFinalReport(db, run, opts)) as FinalReport;
}

function assembleFinalReport(db: OrbitDb, run: RunRecord, opts: WriteReportOptions): FinalReport {
  const contract = parseContract(run.contractJson);
  const cand = currentCandidate(db, run.id);
  const reports = listEvidenceReports(db, run.id);
  const ev = (cand ? reports.filter((r) => r.candidateId === cand.id).at(-1) : null) ?? reports.at(-1) ?? null;
  const criteria = (contract?.acceptance_criteria ?? []).map((c) => {
    const e = ev?.report.acceptance_evidence.find((a) => a.criterion_id === c.id);
    const fb = e?.fail_before;
    const failBefore: ReportFailBefore | undefined = fb ? { mode: fb.mode, outcome: fb.outcome, ...(fb.cause ? { cause: fb.cause } : {}), reason: fb.reason, ...(fb.check_wide ? { check_wide: fb.check_wide } : {}) } : undefined;
    return { id: c.id, statement: c.statement, mandatory: c.mandatory, status: e?.status ?? 'unverified', artifacts: e?.artifacts ?? [], ...(e?.check_wide ? { check_wide: e.check_wide } : {}), ...(failBefore ? { fail_before: failBefore } : {}) };
  });
  // A contract assumption the latest evidence report evaluated from the fail-before probe (ADR 0016, item 1) shows
  // that status and reason, not the contract's own, only while its statement is still the one the report evaluated;
  // every other assumption and ledger entry keeps its own status.
  const evaluatedAssumptions = new Map((ev?.report.assumptions ?? []).map((a) => [a.assumption_id, a] as const));
  const reviews = listReviews(db, run.id, { includeInvalidated: true });
  const depths = new Map(listDecisions(db, run.id, { kind: REVIEW_DEPTH_KIND }).map((d) => [(d.data as ReviewDepth).review_id, d.data as ReviewDepth] as const));
  const findings = listFindings(db, run.id);
  const records = listDecisions(db, run.id);
  const policyChecks = denialReplays(run.id, run.worktreePath, records);
  const decisions = records.map((d) => ({ kind: d.kind, summary: d.summary, at: d.createdAt }));
  const delivery = readJsonIfExists<{ commit: string; branch: string; pr: { number: number; url?: string } | null }>(join(opts.runDir, 'delivery.json'));
  const baseline = readJsonIfExists<{ runId: string; policyHash: string; baseRevision: string; reusedFrom?: { runId: string } }>(join(opts.runDir, 'baseline.json'));
  const baselineSource = baseline?.runId === run.id && baseline.policyHash === run.policyHash && (!run.baseRevision || baseline.baseRevision === run.baseRevision)
    ? baseline.reusedFrom?.runId : undefined;
  const outcomeJson = parseJson<{ branch?: string; commit?: string }>(run.outcomeJson);

  let budget: FinalReport['budget'] = null;
  const usage = summarizeUsage(db, run.id);
  const spend = spendBreakdown(db, run.id);
  if (opts.snapshot && db.get('SELECT 1 AS x FROM budget_counters WHERE run_id = ? LIMIT 1', run.id)) {
    try {
      const ledger = new BudgetLedger(db, opts.clock).attach(run.id, opts.snapshot);
      for (const w of listWorkers(db, { runId: run.id })) accountWorkerTurns({ ledger }, w, storedResult(w));
      const snap = ledger.snapshot();
      budget = {
        counters: snap.counters,
        sessions: snap.sessions,
        ...(snap.num_turns_sessions ? { num_turns_sessions: snap.num_turns_sessions } : {}),
        cost_measurement: snap.cost_measurement.note,
        cost_usd: usage.totals.costUsd,
        cost_complete: usage.costComplete,
        tokens: tokens(usage.totals),
        spend,
      };
    } catch {
      budget = null;
    }
  }
  if (!budget) budget = { counters: [], cost_measurement: usage.note, cost_usd: usage.totals.costUsd, cost_complete: usage.costComplete, tokens: tokens(usage.totals), spend };
  budget = { ...budget, usage_by_role: roleUsageReport(db, run.id, run.state === 'SUCCEEDED' ? usage.totals.costUsd : null) };

  const unverified = [...(ev?.report.unverified ?? [])];
  for (const c of criteria) if (c.mandatory && c.status !== 'supported') unverified.push(`${c.id} is ${c.status}`);
  const risks: string[] = [];
  const env = readJsonIfExists<{ gate?: { notes?: string[] } }>(join(opts.runDir, 'environment.json'));
  risks.push(...(env?.gate?.notes ?? []));
  if (!usage.costComplete || budget.cost_measurement.includes('unmeasured')) risks.push(`model spend: ${budget.cost_measurement}`);
  for (const f of findings.filter((x) => x.status === 'advisory' || x.status === 'open' || x.status === 'claim_pending')) risks.push(`review finding ${f.externalId ?? f.id} (${f.severity}, ${f.status}): ${clipAtWord(f.claim, 200)}`);
  // Confirmed defects not yet resolved are blocking; they must never vanish from the report.
  for (const f of findings.filter((x) => x.status === 'accepted')) risks.push(`review finding ${f.externalId ?? f.id} (${f.severity}, accepted, unresolved, blocking): ${clipAtWord(f.claim, 200)}`);
  let exceptions: { expires?: string }[] = [];
  try {
    if (opts.snapshot) exceptions = readSecurityPolicy(opts.snapshot).exceptions;
  } catch {
    exceptions = [];
  }
  for (const f of findings.filter((x) => x.status === 'excepted')) {
    const ex = (f.resolutionJson as { exception?: { index?: unknown; reason?: unknown } } | null)?.exception;
    const index = typeof ex?.index === 'number' ? ex.index : -1;
    const expires = exceptions[index]?.expires;
    const reason = typeof ex?.reason === 'string' ? ex.reason : (f.resolution ?? 'no reason recorded');
    risks.push(`review finding ${f.externalId ?? f.id} (${f.severity}, excepted by policy): ${clipAtWord(f.claim, 200)}; exception reason: ${clipAtWord(reason, 160)}; expires: ${expires ?? 'never'}`);
  }
  for (const r of reviews) {
    const d = depths.get(r.id);
    if (d?.tool_calls === 0) risks.push(`review depth: ${r.provider}/${r.model ?? 'default'} review ${r.id} made no tool calls (${d.reasoning_tokens === null ? 'reasoning tokens unavailable' : `${d.reasoning_tokens} reasoning tokens`}), so it judged from the packet alone and read none of the code`);
  }
  const failedReviewers = listDecisions(db, run.id, { kind: REVIEWER_FAILED_KIND }).map((d) => d.data as ReviewerFailure).map((f) => ({ provider: f.provider, model: f.model, reason: f.reason }));
  const standing = reviews.filter((r) => r.invalidatedAt === null && (!cand || r.treeHash === cand.treeHash));
  const reviewer = reviewerOf(db, run.id, cand?.id ?? null, standing, failedReviewers);
  if (reviewer && !reviewer.independent && !risks.some((r) => r.startsWith('same-provider review:'))) {
    risks.push(`same-provider review: ${reviewer.why_not_independent ?? 'no independent reviewer was usable'}; ${reviewer.provider}/${reviewer.model ?? 'default'} reviewed in a separate session, so the review is not independent${reviewer.approved_by ? ` (approved by ${reviewer.approved_by})` : ''}`);
  }
  for (const q of listQuestions(db, run.id, { status: 'open' })) risks.push(`open question: ${clipAtWord(q.question, 200)}`);
  for (const c of ev?.report.checks.filter((x) => x.flaky) ?? []) risks.push(`check ${c.id} passed only on a rerun (flaky)`);
  const plugins = workerPluginsOf(listWorkers(db, { runId: run.id }));
  risks.push(...plugins.risks);

  const prNumber = delivery?.pr?.number ?? null;
  // Only a branch that exists: the one delivery made (delivery.json, or the local delivery's outcome). The name PREFLIGHT
  // chose is not one for a run that never delivered, which has its candidate ref instead (issue #33).
  const branch = delivery?.branch ?? outcomeJson?.branch ?? createdBranch(db, run);
  const candidateRefName = cand ? candidateRef(run.id, cand.seq) : null;
  const worktrees = worktreesOf(db, run.id);
  // orbit gc records `run.artifacts_pruned` when it removes a run's files after retention (storage/retention.ts).
  const pruned = db.get<{ x: number }>("SELECT 1 AS x FROM events WHERE run_id = ? AND type = 'run.artifacts_pruned' LIMIT 1", run.id) !== undefined;
  const offered = heldVerifiedCandidate(run);
  const proofs = listDecisions(db, run.id, { kind: PROOF_RESULT_KIND }).map((d) => d.data as ProofResult);
  const proof = proofs.filter((p) => cand !== null && p.tree_hash === cand.treeHash).at(-1) ?? proofs.at(-1) ?? null;
  return {
    schema: 'orbit.final/1',
    run_id: run.id,
    outcome: run.state,
    outcome_reason: run.outcomeReason,
    failure_class: run.failureClass,
    failure_secondary: run.failureSecondary,
    orbit_version: orbitVersionOf(run),
    mode: run.mode,
    original_goal: run.goal,
    objective: contract?.objective ?? null,
    criteria,
    ...(ev?.report.sast?.length ? { sast: ev.report.sast } : {}),
    ...(ev?.report.ui.length ? { ui: ev.report.ui } : {}),
    checks: ev?.report.checks.map((c) => ({ id: c.id, status: c.status, exit_code: c.exit_code, flaky: c.flaky, log: c.log })) ?? [],
    ...(proof ? { proof } : {}),
    ...(ev?.report.scope.cochange_missing ? { cochange_missing: ev.report.scope.cochange_missing } : {}),
    ...(ev?.report.scope.cochange_unavailable ? { cochange_unavailable: true } : {}),
    evidence: ev ? { report_id: ev.id, verdict: ev.verdict, tree_hash: ev.treeHash, candidate_revision: ev.report.candidate_revision } : null,
    reviews: reviews.map((r) => ({ id: r.id, provider: r.provider, model: r.model, verdict: r.verdict, tree_hash: r.treeHash, findings: findings.filter((f) => f.reviewId === r.id).length, ...depthOf(depths.get(r.id)) })),
    reviewer,
    ...(!reviewer && (reviews.length > 0 || failedReviewers.length > 0) ? { no_standing_review: { failed_reviewers: failedReviewers } } : {}),
    ...(policyChecks.length ? { policy_checks: policyChecks } : {}),
    decisions,
    review_findings: findings.map((f) => ({ id: f.externalId ?? f.id, review_id: f.reviewId, severity: f.severity, status: f.status, claim: f.claim })),
    assumptions: [
      ...(contract?.assumptions ?? []).map((a) => {
        const evaluated = evaluatedAssumptions.get(a.id);
        return evaluated && evaluated.statement === a.statement ? { id: a.id, statement: a.statement, status: evaluated.status, reason: evaluated.reason } : { id: a.id, statement: a.statement, status: a.status };
      }),
      ...provisionalChoices(db, run.id).map(d => ({ id: d.id, statement: d.statement, status: d.status === 'withdrawn' ? 'withdrawn' : d.answer === null ? 'needs-decision' : d.changed ? 'rejected' : 'supported' })),
      ...listLedger(db, run.id).map((l) => ({ id: l.id, statement: l.claim, status: l.status })),
    ],
    practices: (contract?.practices ?? []).map((p) => ({ practice: p.practice, applicable: p.applicable, justification: p.justification })),
    repairs: repairs(opts.runDir),
    worker_plugins: plugins.plugins,
    revision: {
      base: run.baseRevision,
      ...(baselineSource ? { baseline_reused_from: baselineSource } : {}),
      candidate: cand?.commitSha ?? null,
      tree: cand?.treeHash ?? null,
      branch,
      candidate_ref: candidateRefName,
      // Only a delivery action delivers. A local mode leaves the candidate commit on a local branch: that is the
      // `candidate` above, never a delivered commit.
      delivered_commit: delivery?.commit ?? (DELIVERY_MODES.has(run.mode) ? (outcomeJson?.commit ?? null) : null),
      pull_request: prNumber === null ? null : { number: prNumber, url: delivery?.pr?.url ?? null },
    },
    budget,
    unverified: [...new Set(unverified)],
    residual_risks: [...new Set(risks)],
    ...(worktrees ? { worktrees } : {}),
    ...(offered ? { verified_candidate: offered } : {}),
    next_action: `${nextAction(run, { branch, candidateRef: candidateRefName }, prNumber, listQuestions(db, run.id, { status: 'open' }).filter((q) => q.material), newRunNeeded(db, run), pruned)}${worktreeAdvice(worktrees, run.state === 'SUCCEEDED' ? candidateRefName : null)}`,
    generated_at: opts.clock.now(),
  };
}

/**
 * Every edit a release pinned (`worktree.preserved`, newest per ref) and the checkouts the run kept: the ones its last
 * release could not remove, and the ones a run that ended EXHAUSTED or IMPOSSIBLE retained (`worktrees.retained`). Null
 * when the run's checkouts were never released or retained and nothing was pinned. A release that failed (or was cut
 * short by a crash) after it pinned an edit has no `worktrees.released` event, but its pins are on record and are named.
 */
function worktreesOf(db: OrbitDb, runId: string): NonNullable<FinalReport['worktrees']> | null {
  const data = <T>(type: string): T[] => db.all<{ data_json: string | null }>('SELECT data_json FROM events WHERE run_id = ? AND type = ? ORDER BY id', runId, type).flatMap((r) => {
    const v = parseJson<T>(r.data_json);
    return v === null ? [] : [v];
  });
  const preserved = new Map<string, { worktree: string; ref: string }>();
  for (const p of data<PreservedEdits>(WORKTREE_PRESERVED_EVENT)) preserved.set(p.ref, { worktree: p.worktree, ref: p.ref });
  // Retentions and releases in the order they happened: a retention keeps the checkouts it names, and a later release
  // (orbit gc after retention) takes out the ones it removed and keeps the ones it could not.
  const settled = db.all<{ type: string; data_json: string | null }>('SELECT type, data_json FROM events WHERE run_id = ? AND type IN (?, ?) ORDER BY id', runId, WORKTREES_RETAINED_EVENT, WORKTREES_RELEASED_EVENT);
  if (settled.length === 0 && preserved.size === 0) return null;
  const kept = new Map<string, { worktree: string; path: string; why: string }>();
  for (const e of settled) {
    if (e.type === WORKTREES_RETAINED_EVENT) {
      const r = parseJson<Partial<WorktreesRetained>>(e.data_json);
      kept.clear();
      for (const k of r?.retained ?? []) kept.set(k.worktree, { worktree: k.worktree, path: k.path, why: k.why });
    } else {
      const r = parseJson<Partial<WorktreesReleased>>(e.data_json);
      for (const name of r?.removed ?? []) kept.delete(name);
      for (const k of r?.retained ?? []) kept.set(k.worktree, { worktree: k.worktree, path: k.path, why: k.why });
    }
  }
  return { preserved: [...preserved.values()], retained: [...kept.values()] };
}

/**
 * The sentences the next action gains from a release: where each pinned edit is, and which checkouts were kept and why.
 * `result` is the ref of a SUCCEEDED run's own candidate: the next action already names it, and it is not unfinished.
 */
function worktreeAdvice(w: FinalReport['worktrees'] | null, result: string | null): string {
  if (!w) return '';
  const out: string[] = [];
  const unfinished = w.preserved.filter((p) => p.ref !== result);
  if (unfinished.length > 0) out.push(`Unfinished edits were pinned in git: ${unfinished.map((p) => `${p.worktree} at ${p.ref}`).join('; ')} (git checkout <ref> to continue from one).`);
  if (w.retained.length > 0) out.push(`${w.retained.length === 1 ? 'A checkout was' : 'Checkouts were'} kept: ${w.retained.map((r) => `${r.path} (${r.why})`).join('; ')}.`);
  return out.length === 0 ? '' : ` ${out.join(' ')}`;
}

/**
 * The plugins recorded in the workers' results (ClaudeTaskResult.plugins), grouped by id, scope and the policy key
 * that admitted each, with a residual risk for every allowed one: a plugin can add hooks and tools to a worker.
 */
export function workerPluginsOf(workers: readonly Pick<WorkerRecord, 'resultJson'>[]): { plugins: WorkerPluginLine[]; risks: string[] } {
  const lines = new Map<string, WorkerPluginLine>();
  for (const w of workers) {
    const recorded = parseJson<{ plugins?: unknown }>(w.resultJson)?.plugins;
    if (!Array.isArray(recorded)) continue;
    const seen = new Set<string>();
    for (const p of recorded) {
      const r = (p !== null && typeof p === 'object' ? p : {}) as Record<string, unknown>;
      const line = { id: strOrNull(r.id), scope: strOrNull(r.scope), allowed_by: strOrNull(r.allowed_by) };
      const key = JSON.stringify(line);
      if (seen.has(key)) continue;
      seen.add(key);
      const cur = lines.get(key);
      if (cur) cur.workers += 1;
      else lines.set(key, { ...line, workers: 1 });
    }
  }
  const plugins = [...lines.values()];
  const risks = plugins
    .filter((p) => p.allowed_by !== null)
    .map((p) => `worker plugin ${p.id ?? 'unidentified'} (scope ${p.scope ?? 'unknown'}) was allowed by ${p.allowed_by} and loaded into ${p.workers} worker session(s); a plugin can add hooks and tools to a worker`);
  return { plugins, risks };
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/**
 * The reviewer selection behind the reviews: the one recorded for the current candidate, else the latest. Its
 * provider must be the one that reviewed, so a selection that never led to a review is not reported as one.
 */
function reviewerOf(db: OrbitDb, runId: string, candidateId: string | null, standing: readonly { provider: string; model: string | null; workerId: string | null }[], failed: FailedReviewer[]): ReportReviewer | null {
  if (standing.length === 0) return null;
  const selections = listDecisions(db, runId, { kind: 'review.select' }).filter((d) => (d.data as ReviewerSelection | null)?.decision === 'SELECT');
  // A reviewer selected after another failed at run time is recorded under the same id with a ~<n> suffix (#116).
  const own = `dec-${runId}-review-select-${candidateId}`;
  const recorded = selections.filter((d) => candidateId !== null && (d.id === own || d.id.startsWith(`${own}~`))).at(-1) ?? selections.at(-1);
  const tried = failed.length > 0 ? { failed_reviewers: failed } : {};
  const sel = recorded?.data as Extract<ReviewerSelection, { decision: 'SELECT' }> | undefined;
  // The selected reviewer's own review, not the fresh same-family pass that may have come after it (issue #176).
  const last = standing.findLast((r) => r.provider === sel?.provider) ?? standing.at(-1)!;
  const family = sel?.sameFamily ? standing.findLast((r) => r.provider === sel.sameFamily!.provider && r !== last) : undefined;
  const pair = { ...(family ? { same_family_reviewer: `${family.provider}/${family.model ?? 'default'}` } : {}), ...(sel?.crossModelSkipped ? { cross_model_skipped: sel.crossModelSkipped } : {}) };
  const approval = listDecisions(db, runId, { kind: SAME_PROVIDER_APPROVED_KIND }).at(-1)?.data as { approved_by?: unknown } | undefined;
  const approvedBy = typeof approval?.approved_by === 'string' ? approval.approved_by : null;
  if (sel && sel.provider === last.provider) {
    return { provider: sel.provider, model: sel.model ?? last.model, independent: sel.independent, why_not_independent: sel.independent ? null : (sel.independentUnavailable ?? 'no independent reviewer was usable'), approved_by: sel.independent ? null : approvedBy, ...tierEvidence(db, runId, last), ...tried, ...pair };
  }
  // No selection on record for this reviewer: independence is judged from who implemented, never assumed.
  const implementer = listWorkers(db, { runId, role: 'implementer' }).at(-1)?.provider ?? 'claude';
  const independent = isIndependentReviewer(last.provider, implementer);
  return { provider: last.provider, model: last.model, independent, why_not_independent: independent ? null : 'no independent reviewer was usable', approved_by: independent ? null : approvedBy, ...tierEvidence(db, runId, last), ...tried };
}

/** The tier the Muse adapter recorded in the reviewer's launch record. A report is written whatever that file holds. */
function tierEvidence(db: OrbitDb, runId: string, review: { provider: string; workerId: string | null }): Pick<ReportReviewer, 'tier' | 'tier_reason' | 'limitations'> {
  if (providerFamily(review.provider) !== 'muse') return {};
  const worker = listWorkers(db, { runId }).find((w) => w.id === review.workerId);
  if (!worker) return {};
  let meta: { tier?: unknown; tierReason?: unknown; limitations?: unknown } | undefined;
  try {
    meta = readJsonIfExists<LaunchRecord>(join(worker.workerDir, LAUNCH_FILE))?.meta;
  } catch {
    return {};
  }
  if (typeof meta?.tier !== 'string') return {};
  return {
    tier: meta.tier,
    ...(typeof meta.tierReason === 'string' ? { tier_reason: meta.tierReason } : {}),
    ...(Array.isArray(meta.limitations) ? { limitations: meta.limitations.filter((l): l is string => typeof l === 'string') } : {}),
  };
}

function triedLines(failed: readonly FailedReviewer[]): string {
  return failed.map((f) => `\n- Tried first: ${f.provider}/${f.model ?? 'default'}, which failed (${f.reason})`).join('');
}

/** `codex/model (independent)`, or the same-provider disclosure. */
export function reviewerLine(r: ReportReviewer): string {
  const who = `${r.provider}/${r.model ?? 'default'}`;
  const tier = r.tier === undefined ? '' : `. Tier: ${r.tier}${r.tier_reason ? ` (${r.tier_reason})` : ''}${r.limitations?.length ? `. Limitations: ${r.limitations.join(' ')}` : ''}`;
  const tried = triedLines(r.failed_reviewers ?? []);
  const familyLine = r.same_family_reviewer?.endsWith('/review-voice') ? `Review Voice review (its CLI, run by the controller on the candidate diff in place of a same-family session; the change is risky)` : r.same_family_reviewer ? `Same-family review: ${r.same_family_reviewer} (the implementer's family, in a fresh session; the change is risky)` : '';
  const pair = `${familyLine ? `\n- ${familyLine}` : ''}${r.cross_model_skipped ? `\n- Cross-model review skipped: ${r.cross_model_skipped}` : ''}`;
  if (r.independent) return `Reviewer: ${who} (independent)${tier}${tried}${pair}`;
  return `Reviewer: ${who} (same provider, NOT independent: ${r.why_not_independent ?? 'no independent reviewer was usable'}${r.approved_by ? `; same-provider review approved by ${r.approved_by}` : ''})${tier}${tried}${pair}`;
}

function tokens(t: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) {
  return { input: t.inputTokens, output: t.outputTokens, cache_read: t.cacheReadTokens, cache_write: t.cacheWriteTokens };
}

function repairs(runDir: string): FinalReport['repairs'] {
  const dir = join(runDir, 'briefs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^attempt-\d+\.json$/.test(f))
    .map((f) => readJsonIfExists<{ attempt: number; source: string; fingerprint: string | null }>(join(dir, f)))
    .filter((b): b is { attempt: number; source: string; fingerprint: string | null } => b !== null)
    .map((b) => ({ attempt: b.attempt, source: b.source, fingerprint: b.fingerprint }))
    .sort((a, b) => a.attempt - b.attempt);
}

function outcomeHas(run: RunRecord, key: string): boolean {
  try {
    const o: unknown = run.outcomeJson ? JSON.parse(run.outcomeJson) : null;
    return o !== null && typeof o === 'object' && key in o;
  } catch {
    return false;
  }
}

function nextAction(run: RunRecord, refs: { branch: string | null; candidateRef: string | null }, pr: number | null, openMaterial: readonly { id: string; question: string }[] = [], fresh: string | null = null, pruned = false): string {
  const { branch, candidateRef: ref } = refs;
  // Where no branch was recorded, the reviewed candidate is at its ref (and says so only when there is one).
  const candidate = ref !== null ? `the reviewed candidate at ${ref}` : 'the reviewed candidate';
  switch (run.state) {
    case 'SUCCEEDED':
      return DELIVERY_MODES.has(run.mode)
        ? `Review ${pr !== null ? `pull request #${pr}` : branch !== null ? `branch ${branch}` : candidate} and merge it if you accept it; Orbit does not merge.`
        : branch !== null
          ? `Inspect the local branch ${branch} (the reviewed candidate) and merge it yourself if you accept it.`
          : `Inspect ${candidate}${ref !== null ? ` (git log ${ref})` : ''} and merge it yourself if you accept it.`;
    case 'BLOCKED': {
      const why = run.outcomeReason ?? 'The run is blocked.';
      // A frozen-policy block already names the way forward (a new run), a run that holds a verified candidate how to
      // deliver or discard it (issue #169), and most others already name the resume command.
      // A spend request ends with its own command (issue #254): approving it releases the block, so no resume is advised.
      if (outcomeHas(run, 'frozen_policy') || outcomeHas(run, 'spend_request') || heldVerifiedCandidate(run, { exhausted: true }) !== null) return why;
      // A reason recorded without a closing full stop still reads as its own sentence.
      const sentence = /[.!?]$/.test(why.trim()) ? why.trim() : `${why.trim()}.`;
      // Where a resume cannot clear the block, the reason either says a new run already (an environment block) or is told so (issue #33).
      if (fresh !== null) return /start a new run/.test(why) ? why : `${sentence} Resuming would only block again (${fresh}): cancel this run (orbit cancel ${run.id}) and start a new run with orbit run.`;
      if (/orbit resume/.test(why)) return why;
      return `${sentence} Resolve that, then run \`orbit resume ${run.id}\`.`;
    }
    case 'EXHAUSTED': {
      const advice = exhaustedAdvice(run, ref, pruned);
      // A material question nobody answered may be the real obstacle: its answer is what a new run needs.
      const asked = openMaterial.length === 0 ? '' : ` Open material question(s) were never answered: ${openMaterial.slice(0, 5).map((q) => `${q.id}: ${clipAtWord(q.question, 200)}`).join(' | ')}. Put the answer in the goal of the new run.`;
      return `${advice}${asked}`;
    }
    case 'IMPOSSIBLE':
      return `${run.outcomeReason ?? 'No authorized way to meet the contract was found.'} ${pruned ? PRUNED : 'The worktree and evidence are preserved, and orbit gc removes them after retention.'} Revise the goal or the authorization before trying again.`;
    case 'CANCELLED':
      return 'Nothing further: the run was cancelled on request and its artifacts are preserved.';
    default:
      return `The run is ${run.state}; this report is provisional.`;
  }
}

/**
 * What an EXHAUSTED run ran out of, in words a person can act on (P17). Only a stop on money or time is a spent
 * budget; a refused extension, a failed diagnosis, a provider outage, spent recovery attempts and the attempt, review
 * and CI repair caps each name their own cause and way forward.
 */
/** What the report says once `orbit gc` has removed a run's files after retention (a `run.artifacts_pruned` event, storage/retention.ts). */
const PRUNED = 'orbit gc removed this run\'s worktree, evidence and candidate refs after retention; only its record remains, so start a new run to continue.';

function exhaustedAdvice(run: RunRecord, candidateRef: string | null, pruned = false): string {
  const reason = run.outcomeReason ?? 'see decisions';
  const why = `(${reason})`;
  // An EXHAUSTED run keeps its worktree: the way forward starts from it and from the candidate refs alike.
  const where = candidateRef !== null ? `the work is at ${candidateRef} (earlier candidates under refs/orbit/${run.id}/candidates/)` : 'no candidate was recorded';
  const kept = pruned ? PRUNED.replace(/\.$/, '') : `the worktree and evidence are preserved, and orbit gc removes them after retention; ${where}, and the evidence stays under .orbit/runs/${run.id}`;
  const Kept = `${kept[0]!.toUpperCase()}${kept.slice(1)}`;
  const from = candidateRef !== null ? `the candidate at ${candidateRef}` : 'the evidence';
  // Repeated non-progress is a stop on evidence, not on budget: saying the budget is spent would hide the cause.
  if (outcomeHas(run, 'non_progress')) return `The run stopped because repeated attempts made no measurable progress ${why}. More attempts would not change that; ${kept}. Revise the goal or the approach and start a new run.`;
  if (/^diagnosis produced no valid repair brief/.test(reason)) return `The diagnosis could not produce a usable repair brief ${why}: the failure is unexplained, not out of budget. ${Kept}; read the failing check logs and the diagnosis attempts under the run directory, then fix it by hand or start a new run with a narrower goal.`;
  if (outcomeHas(run, 'extension') || /\band no extension\b/.test(reason)) {
    const denied = /no extension(?: for the review repair)?: (.*?)(?:; open findings:|$)/.exec(reason)?.[1];
    return `The implementation attempt allowance is spent and no extension was granted${denied ? ` because ${denied}` : ''} ${why}. An extension needs measurable progress and a new hypothesis, so more of the same would not help. ${Kept}; continue by hand from ${from}, or start a new run with a revised goal or approach.`;
  }
  if (/provider kept failing transiently/.test(reason)) return `The model provider kept failing transiently until the infrastructure retries ran out ${why}; this is an outage, not spend. Check the provider's status and your connection, then start a new run (${kept}).`;
  if (/^recovery(_attempts| budget) exhausted/.test(reason)) return `The recovery attempts are spent ${why}: the run was restarted after failures as often as the policy allows. Fix what keeps failing (see the run log), then start a new run; ${kept}.`;
  if (/^review_rounds hard cap reached/.test(reason)) return `The review round cap is reached with review findings still open ${why}. ${Kept}; repair the open findings by hand, or start a new run with a higher scheduler.hard_limits.review_rounds or a revised goal.`;
  if (/^implementation attempts hard cap reached/.test(reason)) return `The implementation attempts hard cap is reached ${why}. ${Kept}; continue by hand from ${from}, or start a new run with a revised goal or a higher scheduler.hard_limits.implementation_attempts.`;
  if (/CI repair budget is spent/.test(reason)) return `CI kept failing after the authorized CI repairs ${why}. ${Kept}; read the CI logs and fix it by hand, or start a new run.`;
  return `The authorized budget is spent ${why}. ${Kept}; continue by hand from ${from} or start a new run with a revised goal or limits.`;
}

export function renderMarkdown(r: FinalReport): string {
  const out: string[] = [];
  const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '- none');
  out.push(`# Orbit run ${r.run_id}: ${r.outcome}`, '');
  out.push('## Outcome', '', `${r.outcome}${r.outcome_reason ? `: ${r.outcome_reason}` : ''}`, '');
  // A report saved before these fields existed has neither: it says so instead of printing "undefined".
  out.push(`Failure class: ${r.failure_class ?? 'none'}${r.failure_class && r.failure_secondary ? ` (secondary: ${r.failure_secondary})` : ''}`, '', `Orbit version: ${r.orbit_version ?? 'unknown'}`, '');
  if (r.verified_candidate) out.push('## Verified candidate', '', ...offerSection(r.verified_candidate), '');
  out.push('## Original goal', '', r.original_goal, '');
  if (r.objective) out.push('## Delivered behaviour', '', r.objective, '');
  out.push('## Criterion evidence', '', list(r.criteria.map(criterionLine)), '');
  if (r.proof) out.push('## Proof', '', ...proofSection(r.proof), '');
  out.push('## Checks', '', list(r.checks.map((c) => `${c.id}: ${c.status}${c.exit_code !== null ? ` (exit ${c.exit_code})` : ''}${c.flaky ? ', flaky' : ''}, log ${c.log}`)), '');
  if (r.sast?.length) {
    out.push('## Static analysis', '');
    for (const check of r.sast) {
      out.push(check.note ?? check.check, '');
      if (!check.comparison) continue;
      for (const [label, findings] of [['New', check.comparison.added], ['Pre-existing', check.comparison.existing], ['Fixed', check.comparison.fixed]] as const) {
        for (const f of findings) out.push(`- ${label}: ${f.rule} (${f.severity}) at ${f.file ?? '?'}:${f.line ?? '?'}`);
      }
      out.push('');
    }
  }
  if (r.cochange_missing?.length) out.push('## Files that usually change together', '', list(r.cochange_missing.map(describePartner)), '');
  if (r.cochange_unavailable) out.push('File co-change history was unavailable for this base revision.', '');
  if (r.evidence) out.push(`Evidence report ${r.evidence.report_id}: ${r.evidence.verdict} on tree ${r.evidence.tree_hash}.`, '');
  out.push('## Reviews', '');
  if (r.reviewer) out.push(reviewerLine(r.reviewer), '');
  else if (r.no_standing_review) out.push(`Reviewer: none, no review of this tree stands${triedLines(r.no_standing_review.failed_reviewers)}`, '');
  out.push(list(r.reviews.map((v) => `${v.provider}/${v.model ?? 'default'}: ${v.verdict} on tree ${v.tree_hash} (${v.findings} finding(s))${depthText(v)}`)), '');
  if (r.review_findings && r.review_findings.length > 0) out.push('## Review findings', '', list(r.review_findings.map((f) => `${f.id} (${f.severity}, ${f.status}): ${f.claim}`)), '');
  if (r.policy_checks?.length) out.push('## Inspect policy denials', '', ...r.policy_checks.map(command => '    ' + command), '');
  out.push('## Decisions', '', list(r.decisions.map((d) => `${d.kind}: ${d.summary}`)), '');
  out.push('## Assumptions', '', list(r.assumptions.map((a) => `${a.id} [${a.status}]: ${a.statement}${a.reason ? ` (${a.reason})` : ''}`)), '');
  if (r.practices && r.practices.length > 0) out.push('## Engineering practices', '', list(r.practices.map((p) => `${p.practice} [${p.applicable ? 'selected' : 'omitted'}]: ${p.justification}`)), '');
  if (r.worker_plugins && r.worker_plugins.length > 0) {
    const named = (p: WorkerPluginLine) => `${p.id ?? 'an unidentified plugin'} (scope ${p.scope ?? 'unknown'})`;
    out.push('## Worker plugins', '', list(r.worker_plugins.map((p) => (p.allowed_by ? `${named(p)}: allowed by ${p.allowed_by}, loaded by ${p.workers} worker(s)` : `${named(p)}: refused, so the output of ${p.workers} worker(s) was not used`))), '');
  }
  out.push('## Repairs', '', list(r.repairs.map((x) => `attempt ${x.attempt}: ${x.source} brief${x.fingerprint ? ` for ${x.fingerprint}` : ''}`)), '');
  const rv = r.revision;
  out.push('## Revision, branch and pull request', '', list([`base: ${rv.base ?? 'none'}`, ...(rv.baseline_reused_from ? [`baseline checks reused from run ${rv.baseline_reused_from}`] : []), `candidate: ${rv.candidate ?? 'none'} (tree ${rv.tree ?? 'none'})`, `branch: ${rv.branch ?? 'none'}`, ...(rv.candidate_ref ? [`candidate ref: ${rv.candidate_ref}`] : []), rv.delivered_commit === null && rv.candidate !== null ? `candidate commit (local, not delivered): ${rv.candidate}` : `delivered commit: ${rv.delivered_commit ?? 'none'}`, `pull request: ${rv.pull_request ? `#${rv.pull_request.number}${rv.pull_request.url ? ` ${rv.pull_request.url}` : ''}` : 'none'}`]), '');
  if (r.budget) {
    const b = r.budget;
    // A session's turns are its model requests, which is what the CLI's --max-turns counts and stops at.
    const counters = b.counters.map((c) => c.counter === 'worker_turns_per_session'
      ? `${c.counter}: ${c.used > 0 || (b.sessions?.length ?? 0) > 0 ? `${round(c.used)} model requests at most in one session` : 'usage unavailable'}; cap ${round(c.hard_cap)} per session, enforced by the Claude CLI (--max-turns)`
      : `${c.counter}: ${round(c.used)} used of ${round(c.allowance)} allowed (hard cap ${round(c.hard_cap)}${grantNote(c)})`);
    // One spend explanation (the figure the cap is checked against, and what it adds to the reported spend); a report
    // written before it existed still shows its model cost.
    const spend = b.spend ? `spend: ${b.spend.explanation}` : `model cost: $${b.cost_usd.toFixed(4)} (${b.cost_complete ? 'measured' : 'incomplete: some usage has no cost'}); ${b.cost_measurement}`;
    // A session recorded before 0.3.1 whose transcript is gone has only its num_turns, which is not what the cap counts.
    const numTurns = (b.num_turns_sessions ?? []).map((s) => `${s.counter}: ${round(s.used)} num_turns (the CLI's count of the prompt and every tool result, not model requests: the session's transcript is gone)`);
    const byRole = (b.usage_by_role?.roles ?? []).map((u) => `role ${u.role}: ${u.input_tokens} in, ${u.cached_input_tokens} cached in, ${u.output_tokens} out, $${u.cost_usd.toFixed(4)}, cache hit ratio ${u.cache_hit_ratio ?? 'unavailable'}`);
    const perTask = b.usage_by_role ? [`cost per accepted task: ${b.usage_by_role.cost_per_accepted_task === null ? 'none (no task accepted)' : `$${b.usage_by_role.cost_per_accepted_task.toFixed(4)}`}`] : [];
    const cacheWarnings = (b.usage_by_role?.warnings ?? []).map((w) => `warning: ${w}`);
    out.push('## Budget consumption', '', list([...counters, ...(b.sessions ?? []).map((s) => `${s.counter}: ${round(s.used)} model requests`), ...numTurns, spend, `tokens: ${b.tokens.input} in, ${b.tokens.output} out, ${b.tokens.cache_read} cache read, ${b.tokens.cache_write} cache write`, ...byRole, ...perTask, ...cacheWarnings]), '');
  }
  out.push('## Not verified', '', list(r.unverified), '');
  out.push('## Residual risks', '', list(r.residual_risks), '');
  out.push('## Next action', '', r.next_action, '');
  return redact(`${out.join('\n')}`);
}

/**
 * A criterion's evidence line: status and artifacts, the fail-before outcome when the evidence report has one, and,
 * when its check is shared, that the evidence is check-wide (the criterion's own note names every shared check it
 * cites, so it stands for the fail-before one too).
 */
function criterionLine(c: FinalReport['criteria'][number]): string {
  const fb = c.fail_before;
  const wide = c.check_wide ?? fb?.check_wide;
  return [
    `${c.id}${c.mandatory ? '' : ' (optional)'} [${c.status}]: ${c.statement}${c.artifacts.length ? ` (evidence: ${c.artifacts.join(', ')})` : ''}`,
    ...(fb ? [`fail-before (${fb.mode}): ${fb.outcome}${fb.cause ? ` (cause ${fb.cause})` : ''}: ${fb.reason}`] : []),
    ...(wide ? [wide] : []),
  ].join('; ');
}

/** The proof result (issue #200, FR-012): each criterion, each MUST and each finding, one line each. */
export function proofSection(p: ProofResult): string[] {
  const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`) : ['- none']);
  const criteria = p.criteria.map((c) => {
    if (c.status === 'waiting-on-person') return `${c.criterion_id} [waiting on a person]: person-checked, never proven by a test`;
    const audit = c.audit ? `audit: ${c.audit.answer ?? 'no answer'} (${c.audit.reason})` : 'audit: none';
    const fb = c.fail_before ? `fail-before: ${c.fail_before.outcome}${c.fail_before.accepted_by ? `, accepted by ${c.fail_before.accepted_by}` : ''} (${c.fail_before.reason})` : 'fail-before: none of its own';
    return `${c.criterion_id} [${c.status}] (${c.kind}; tests: ${c.tests.join(', ') || 'none'}): ${audit}; ${fb}`;
  });
  const requirements = p.requirements.map((r) => {
    const quotes = r.quotes.map((q) => `${q.path}:${q.start}-${q.end}`).join(', ');
    const callers = r.callers.map((c) => `${c.function} called from ${c.callers.join(', ') || 'nowhere found'}`).join('; ');
    return `${r.id} [${r.status}]: "${r.wording}"${quotes ? `; quoted: ${quotes}` : ''}${r.status === 'unmet' ? `; ${r.reason}` : ''}${callers ? `; callers: ${callers}` : ''}`;
  });
  const findings = [...p.caller_findings, ...p.artifact_findings].map((f) => `${f.id}${f.location ? ` at ${f.location}` : ''}: "${f.sentence}": ${f.claim}`);
  return [`Tree ${p.tree_hash}: ${p.open.length === 0 ? 'done' : `${p.open.length} open result(s)`}.`, '', 'Criteria:', ...list(criteria), '', 'Requirements (MUST):', ...list(requirements), '', 'Findings:', ...list(findings)];
}

/** The depth fields of a report review line; empty for a review with no record (an older run). */
function depthOf(d: ReviewDepth | undefined): { tool_calls?: number | null; reasoning_tokens?: number | null } {
  return d ? { tool_calls: d.tool_calls, reasoning_tokens: d.reasoning_tokens } : {};
}

function depthText(v: FinalReport['reviews'][number]): string {
  if (v.tool_calls === undefined) return '';
  return `; ${describeDepth({ tool_calls: v.tool_calls, reasoning_tokens: v.reasoning_tokens ?? null })}`;
}

function round(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function parseContract(json: string | null): GoalContract | null {
  return parseJson<GoalContract>(json);
}

function parseJson<T>(json: string | null): T | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Terminal hook

/** Report, notification, then learning. None of them may change the outcome or throw past this point. */
export async function finalizeRun(ctx: RunContext): Promise<void> {
  // A session no step looked at again (one the run's end stopped, one reconciliation collected) is in the report.
  settleRunUsage(ctx);
  try {
    writeFinalReport(ctx.db, ctx.run.id, { runDir: ctx.runDir, clock: ctx.clock, snapshot: ctx.policyVerified ? ctx.snapshot : null });
  } catch (err) {
    ctx.log.error('final report failed', { error: err instanceof Error ? err.message : String(err) });
  }
  // Before learning, which can take minutes: the person hears about the outcome as soon as it is recorded.
  try {
    await notifyRunEnded({ db: ctx.db, clock: ctx.clock, run: ctx.refresh(), runDir: ctx.runDir, config: ctx.policyVerified ? ctx.snapshot.config : null, deps: resolveNotifyDeps(ctx.deps), actor: ctx.ownerId });
  } catch (err) {
    ctx.log.warn('notification failed', { error: redact(err instanceof Error ? err.message : String(err)).slice(0, 300) });
  }
  if (!ctx.policyVerified) return;
  try {
    await learnAtTerminal(ctx);
  } catch (err) {
    ctx.db.tx(() => appendEvent(ctx.db, ctx.run.id, 'learning.failed', ctx.ownerId, { error: redact(err instanceof Error ? err.message : String(err)).slice(0, 500), in_prompts: ctx.snapshot.config.knowledge?.lessons_in_prompts === true }, ctx.clock.now()));
  }
  // The curator is charged after the report above was written, and `orbit report` prints that file, so its cost was
  // missing there while status and the timeline (read from the usage rows) had it (issue #33): write the report again.
  if (listWorkers(ctx.db, { runId: ctx.run.id, role: 'curator' }).length > 0) {
    try {
      writeFinalReport(ctx.db, ctx.run.id, { runDir: ctx.runDir, clock: ctx.clock, snapshot: ctx.snapshot });
    } catch (err) {
      ctx.log.error('final report failed after learning', { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

const CURATOR_TIMEOUT_MS = 5 * 60_000;
/**
 * Live curators needed 4 turns when they retried their structured output once (a schema miss counts as a turn), and
 * ended max_turns under the old 3 (e2e retest Nm6). Two retries plus a stray tool call still fit; the spend cap
 * (knowledge.curator_budget_usd) bounds the session either way.
 */
const CURATOR_MAX_TURNS = 6;

/** The doubled output cap for a curator whose response overflowed, recorded as a decision for a run's curator; null otherwise. */
function curatorRaisedCap(host: CuratorHost, ctx: RunContext | null, purpose: string | null, error: string | null): number | null {
  if (ctx && purpose) return raiseOutputCap(ctx, purpose, error);
  const over = outputCapExceeded(error);
  if (!over) return null;
  const previous = over.cap ?? outputBudgets(host.snapshot.config).curator;
  return previous >= OUTPUT_CAP_CEILING ? null : Math.min(previous * 2, OUTPUT_CAP_CEILING);
}

export async function learnAtTerminal(ctx: RunContext): Promise<void> {
  const k = ctx.snapshot.config.knowledge;
  if (!k?.enabled) return;
  const run = ctx.refresh();
  const store = KnowledgeStore.open(repoKnowledgePath(ctx), { clock: ctx.clock });
  const summary: { learn: LearnReport | null; skipped: string | null; observed: string | null; settled: unknown; rechecked: unknown; promoted: unknown; overlays: unknown; memory?: unknown } = { learn: null, skipped: null, observed: null, settled: null, rechecked: null, promoted: null, overlays: null };
  try {
    // Issue #173 FR-006: every run that did not succeed leaves an observation keyed by its failure class, before
    // anything that can be skipped (curation, the budget reserve) and without a model call.
    const observation = runEndObservation(ctx.db, run.id);
    if (observation) {
      store.recordObservation(observation);
      summary.observed = observation.id;
    }
    // Settling and re-checking read run records and the file system only, so a curator that fails cannot skip them.
    const ev = listEvidenceReports(ctx.db, run.id).at(-1);
    summary.settled = settleRun(store, run.id, {
      succeeded: run.state === 'SUCCEEDED',
      attempts: listWorkers(ctx.db, { runId: run.id, role: 'implementer' }).length,
      verifiedCriteria: ev?.report.acceptance_evidence.filter((a) => a.status === 'supported').map((a) => a.criterion_id) ?? [],
      contradictedLessonIds: contradictedLessons(ctx.db, run.id, store.retrievalsForRun(run.id)),
      touched: touchedArea(ctx.db, run.id),
      artifact: existsSync(join(ctx.runDir, 'final.md')) ? { path: 'final.md', sha256: sha256(readFileSync(join(ctx.runDir, 'final.md'))) } : { path: 'final.md', sha256: null },
    });

    // Re-check and expire every live lesson against the repository, whether or not lessons enter prompts.
    const lessons = store.listLessons({ statuses: ['candidate', 'validated'] });
    const eligible = recheckLessons(store, lessons, { root: ctx.run.repoRoot, checkIds: Object.keys(ctx.snapshot.config.checks), expiryDays: k.lesson_expiry_days ?? DEFAULT_LESSON_EXPIRY_DAYS });
    summary.rechecked = { lessons: lessons.length, stale: lessons.length - eligible.length };

    const admitted = curationAdmitted(ctx);
    // Issue #254: a run that waits on a spend request, or was refused one, starts no further model session.
    const noMoreSpend = spendHeld(ctx.db, run.id) !== null;
    if (run.state === 'CANCELLED') summary.skipped = 'cancelled runs are not curated';
    else if (noMoreSpend) summary.skipped = 'the run waits on, or was refused, more model spend, so no curator session starts';
    else if (refusedWithoutOutput(ctx.db, run)) summary.skipped = 'the run ended because a worker session was refused and produced nothing; the curator is a session in the same environment and would be refused the same way';
    else if (endedBeforeAnyWorker(ctx.db, run)) summary.skipped = 'the run ended before any worker session, so there is nothing of the repository to learn from; its gate decisions record the environment, not a lesson';
    else if (!admitted.ok) summary.skipped = admitted.why;
    else {
      const host = curatorHostFor(ctx);
      summary.learn = await learnFromRun({ store, runDb: ctx.db, runId: run.id, runDir: ctx.runDir, clock: ctx.clock, curatorModel: admitted.model ?? 'claude-default', runCurator: async (task) => (await runCurator(host, task, admitted.model)).output });
    }
    // Issue #233: off unless knowledge.shared_memory is on; a cancelled run shares nothing, as it is not curated.
    const shared = run.state === 'CANCELLED' ? null : await shareWithMemory(ctx, store, summary.learn);
    if (shared) summary.memory = shared;
    if (summary.skipped !== null) ctx.db.tx(() => appendEvent(ctx.db, ctx.run.id, 'learning.curation-skipped', ctx.ownerId, { reason: summary.skipped }, ctx.clock.now()));

    if (k.share_globally) {
      const guard = loadPublicationGuard(ctx.snapshot.config.guard.terms_file ? { termsPath: ctx.snapshot.config.guard.terms_file } : {});
      const global = KnowledgeStore.open(globalKnowledgePath(ctx), { clock: ctx.clock });
      try {
        summary.promoted = await promoteToGlobal(store, global, { shareGlobally: true, guard: (text) => checkPublication(text, { ...guard.options, allowedEmails: [...(guard.options.allowedEmails ?? []), ...ctx.snapshot.config.guard.allowed_emails] }) });
      } finally {
        global.close();
      }
    }

    // Overlays (ADR 0002): a settled run is live evidence about the active overlay, and the moment to try a waiting candidate.
    if (run.state !== 'CANCELLED') {
      // An overlay that no prompt carries (issue #173: lessons_in_prompts off) has no live runs to be judged by.
      const live = k.lessons_in_prompts === true ? checkLiveOverlays(ctx, store) : [];
      const evaluated = noMoreSpend ? { skipped: 'no model session starts for a run a spend request holds' } : await autoEvaluateOverlays(ctx, store);
      summary.overlays = { live, evaluated };
    }
  } finally {
    store.close();
  }
  atomicWriteJson(join(ctx.runDir, 'learning.json'), summary);
  ctx.db.tx(() => appendEvent(ctx.db, ctx.run.id, 'learning.completed', ctx.ownerId, { skipped: summary.skipped, created: summary.learn?.created.length ?? 0, merged: summary.learn?.merged.length ?? 0, in_prompts: k.lessons_in_prompts === true }, ctx.clock.now()));
}

/**
 * A run that ended because Orbit refused a worker session (a plugin the policy does not allow, issue #22) and left no
 * candidate. The curator is a Claude session in that same environment, so it would be refused too: starting it would
 * only spend a session to be told so.
 */
function refusedWithoutOutput(db: OrbitDb, run: RunRecord): boolean {
  return outcomeHas(run, 'worker_refusal') && db.get('SELECT 1 AS x FROM candidates WHERE run_id = ? LIMIT 1', run.id) === undefined;
}

/**
 * A run that ended before any worker session ran (blocked at PREFLIGHT, say): its decisions are the gates' records of the
 * environment, which cite the evidence they looked at and so reach the curator as observations, though nothing of the
 * repository was tried (issue #33). Starting a session to curate them only spends the curator's budget.
 */
function endedBeforeAnyWorker(db: OrbitDb, run: RunRecord): boolean {
  return db.get("SELECT 1 AS x FROM workers WHERE run_id = ? AND role <> 'curator' LIMIT 1", run.id) === undefined;
}

/** The curator for this run's learning: a recorded worker of the run, files under its learning/ directory. */
function curatorHostFor(ctx: RunContext): CuratorHost {
  return {
    deps: ctx.deps,
    clock: ctx.clock,
    snapshot: ctx.snapshot,
    policyPath: ctx.run.policyPath,
    policyHash: ctx.run.policyHash,
    runId: ctx.run.id,
    dir: join(ctx.runDir, 'learning'),
    budgetUsd: ctx.snapshot.config.knowledge.curator_budget_usd,
    recorded: ctx,
  };
}

/** Curation spends from the closing reserve only when the reserve can still pay for it; otherwise it is skipped and the reason recorded. */
function curationAdmitted(ctx: RunContext): { ok: true; model: string | null } | { ok: false; why: string } {
  const k = ctx.snapshot.config.knowledge;
  if (!(k.curator_budget_usd > 0)) return { ok: false, why: 'knowledge.curator_budget_usd is 0' };
  if (!ctx.deps.adapters.claude) return { ok: false, why: 'no claude adapter for the curator' };
  const ledger = ctx.ledger ?? (ctx.db.get('SELECT 1 AS x FROM budget_counters WHERE run_id = ? LIMIT 1', ctx.run.id) ? new BudgetLedger(ctx.db, ctx.clock).attach(ctx.run.id, ctx.snapshot) : null);
  if (ledger) {
    const d = ledger.admit({ role: 'curator', estimatedCostUsd: k.curator_budget_usd, phase: 'final' });
    if (!d.admitted) return { ok: false, why: `the budget reserve cannot pay for curation: ${d.reasons.join('; ')}` };
  }
  return { ok: true, model: curatorModelFor(ctx.deps.registry) };
}

/**
 * Everything the curator needs, so the same code runs it for a finished run
 * (a recorded worker of that run) and for `orbit learn ingest` (no run: only
 * its files and its usage return to the caller).
 */
export interface CuratorHost {
  deps: Pick<ControllerDeps, 'adapters' | 'registry' | 'orbitInstallDir' | 'agentsDir' | 'hostEnv' | 'homeDir'>;
  clock: Clock;
  snapshot: PolicySnapshot;
  policyPath: string;
  policyHash: string;
  /** The run id the worker is attributed to (an ingest id when there is no run). */
  runId: string;
  /** Where the curator's own files live: <dir>/cwd always, and <dir>/curator-<n> when it is not recorded. */
  dir: string;
  /** Spend ceiling for the curator's own budget flag (knowledge.curator_budget_usd). */
  budgetUsd: number;
  /** Host environment, for the provider's configuration directory. */
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  timeoutMs?: number;
  /**
   * When set, the curator is a recorded worker of this run: the row is planned
   * before the spawn (the workers table takes a curator on a terminal run and
   * no other role), finished with the adapter's classification, and its cost
   * charged to the run's final-phase budget and its usage recorded.
   */
  recorded?: RunContext;
}

export interface CuratorOutcome {
  output: unknown;
  model: string | null;
  workerId: string | null;
}

/** The Haiku model validated on the CLI surface, or null for the provider's default. */
export function curatorModelFor(registry: ControllerDeps['registry']): string | null {
  return registry.list().find((e) => e.provider === 'claude' && e.family === 'haiku' && e.surfaces.some((s) => s.surface === 'claude-cli' && s.available !== false))?.modelId ?? null;
}

/**
 * Run the curator on `task` and return its structured output. Throws an
 * OrbitError when the worker ends in anything but success (AUTH_EXPIRED for a
 * rejected credential, PROVIDER_UNAVAILABLE otherwise); a recorded worker row
 * and its usage are written before the error leaves.
 */
export async function runCurator(
  host: CuratorHost,
  task: { prompt: string },
  model: string | null = curatorModelFor(host.deps.registry),
  outputTokens?: number,
): Promise<CuratorOutcome> {
  const adapter = host.deps.adapters.claude;
  if (!adapter) throw new OrbitError('PROVIDER_UNAVAILABLE', 'no claude provider is configured; the curator runs on Claude');
  const ctx = host.recorded ?? null;
  const timeoutMs = host.timeoutMs ?? CURATOR_TIMEOUT_MS;
  const env = host.env ?? host.deps.hostEnv ?? process.env;
  const home = host.homeDir ?? host.deps.homeDir ?? homedir();
  const cwd = join(host.dir, 'cwd');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });

  let row: WorkerRecord | null = null;
  let workerId: string;
  let workerDir: string;
  let purpose: string | null = null;
  if (ctx) {
    const n = listWorkers(ctx.db, { runId: ctx.run.id, role: 'curator' }).length + 1;
    workerId = `${ctx.run.id}-curator-${n}`;
    purpose = `curate:${n}`;
    workerDir = join(ctx.runDir, 'workers', workerId);
    mkdirSync(workerDir, { recursive: true, mode: 0o700 });
    recordSpendCap(ctx, purpose, host.budgetUsd, 0);
    const ctxNow = ctx;
    row = ctx.db.tx(() => {
      assertLeaseHeld(ctxNow.db, ctxNow.run.id, ctxNow.ownerId, ctxNow.clock.now());
      return planWorker(ctxNow.db, { id: workerId, runId: ctxNow.run.id, role: 'curator', purpose, provider: adapter.id, model, effort: null, workerDir, cwd }, ctxNow.clock, ctxNow.ownerId);
    });
  } else {
    workerId = `${host.runId}-curator`;
    workerDir = join(host.dir, 'curator');
    mkdirSync(workerDir, { recursive: true, mode: 0o700 });
  }

  let handle: TaskHandle;
  try {
    // Built inside the try: a missing role prompt or sandbox profile must settle the planned row, or it holds a slot.
    const spec: TaskSpec & { maxBudgetUsd: number } = {
      runId: host.runId,
      workerId,
      role: 'curator',
      model,
      effort: null,
      cwd,
      workerDir,
      prompt: task.prompt,
      systemPrompt: renderSystemPrompt('curator', host.deps.agentsDir ? { agentsDir: host.deps.agentsDir } : {}),
      outputSchema: MODEL_OUTPUT_SCHEMAS.curator,
      readOnly: true,
      maxTurns: Math.min(CURATOR_MAX_TURNS, host.snapshot.config.scheduler.hard_limits.worker_turns_per_session),
      timeoutMs,
      sandbox: profileForWorker({ worktree: cwd, workerDir, snapshot: host.snapshot, provider: 'claude', claudeConfigDir: env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), homeDir: home, policyPath: host.policyPath, readablePaths: [host.deps.orbitInstallDir], env }),
      policyPath: host.policyPath,
      policyHash: host.policyHash,
      env: {},
      maxBudgetUsd: host.budgetUsd,
      ...(outputTokens === undefined ? {} : { outputTokens }),
    };
    handle = await adapter.startTask(spec);
  } catch (err) {
    if (ctx && row) finishWorker(ctx.db, row.id, { state: 'FAILED', resultStatus: 'failed', error: redact(err instanceof Error ? err.message : String(err)).slice(0, 2000) }, ctx.clock, ctx.ownerId);
    throw err;
  }
  if (ctx && row) row = markWorkerRunning(ctx.db, row.id, { pid: handle.pid, pgid: handle.pgid, procStart: handle.procStart }, ctx.clock, ctx.ownerId);

  const deadline = Date.now() + timeoutMs + 30_000;
  let result: TaskResult | null = null;
  let timedOut = false;
  for (;;) {
    result = await adapter.collectResult(handle, { outputSchema: MODEL_OUTPUT_SCHEMAS.curator });
    if (result) break;
    if (Date.now() > deadline) {
      timedOut = true;
      await adapter.cancelTask(handle);
      const stop = Date.now() + 5_000;
      while (!(result = await adapter.collectResult(handle, { outputSchema: MODEL_OUTPUT_SCHEMAS.curator })) && Date.now() < stop) await new Promise((res) => setTimeout(res, 100));
      break;
    }
    await new Promise((res) => setTimeout(res, 200));
  }

  if (ctx && row) {
    // The result, the usage record and the charge commit together: the curator runs after the report is written, and a
    // controller that dies between them would leave a stored result that nothing settles. One that never answered is
    // recorded unmeasured and charged its cap, as any lost session is.
    const lost = { state: 'LOST' as const, resultStatus: 'lost' as const, error: 'the curator did not stop after it timed out' };
    try {
      finishAndSettle(ctx, row, result, result ? outcomeOf(result) : lost, 'final');
    } catch (err) {
      ctx.log.warn('curator cost could not be charged', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!result || timedOut) throw new OrbitError('PROVIDER_UNAVAILABLE', 'the curator timed out');
  if (result.status !== 'succeeded') {
    // A response over its output cap fails the same way at the same cap: one more session with the cap doubled (Nm6).
    const raised = result.status === 'failed' && outputTokens === undefined ? curatorRaisedCap(host, ctx, purpose, result.error) : null;
    if (raised !== null) return runCurator(host, task, model, raised);
    throw new OrbitError(result.status === 'auth_failed' ? 'AUTH_EXPIRED' : 'PROVIDER_UNAVAILABLE', `the curator ended ${result.status}${result.error ? `: ${redact(result.error).slice(0, 200)}` : ''}`);
  }
  return { output: result.structured, model, workerId: ctx ? workerId : null };
}
