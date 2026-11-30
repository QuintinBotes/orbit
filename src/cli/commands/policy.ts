/** `orbit policy show <run-id>`: the frozen policy a run is acting under, and whether it still verifies. */
import { OrbitError } from '../../core/errors.ts';
import { redactValue } from '../../core/redact.ts';
import { verifySnapshot } from '../../policy/snapshot.ts';
import { describeReviewPolicy } from '../../policy/review.ts';
import { listAmendments } from '../../inquisition/index.ts';
import { getDecision } from '../../storage/decisions.ts';
import { existsSync } from 'node:fs';
import { AGENT_ROLES } from '../../adapters/prompt.ts';
import { inspectPolicy } from '../../policy/inspect.ts';
import { loadConfig } from '../../policy/config.ts';
import { effectiveProtectedPaths } from '../../policy/builtin.ts';
import type { BudgetRole, PolicyQuery } from '../../policy/types.ts';
import type { Args, OptionSpec } from '../args.ts';
import { findRunByPrefix, resolveRepo, withState, type CliContext } from '../context.ts';
import { EXIT, UsageError } from '../exit.ts';
import { json, line } from '../io.ts';

export async function policyShowCommand(args: Args, ctx: CliContext): Promise<number> {
  const [id] = args.expect(1);
  if (!id) throw new UsageError('a run id is required', 'orbit policy show <run-id>');
  const repo = await resolveRepo(ctx, args.str('repo'));
  return withState(repo, (db) => {
    const run = findRunByPrefix(db, id);
    // A snapshot that no longer matches its recorded hash is reported, never shown as if it were authoritative.
    const snap = verifySnapshot(run.policyPath, run.policyHash);
    const amendments = listAmendments(db, run.id).map((a) => ({ id: a.id, status: a.status, field: a.record.field, reason: a.record.reason, approved_by: a.approvedBy }));
    if (args.bool('json')) {
      json(ctx.io, { run_id: run.id, policy_hash: run.policyHash, policy_path: run.policyPath, verified: true, snapshot: redactValue(snap), amendments });
      return EXIT.OK;
    }
    const c = snap.config;
    const on = (o: Record<string, boolean>) => Object.entries(o).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none';
    const off = (o: Record<string, boolean>) => Object.entries(o).filter(([, v]) => !v).map(([k]) => k).join(', ') || 'none';
    line(ctx.io, `policy of run ${run.id} (verified against hash ${run.policyHash})`);
    line(ctx.io, `file:        ${run.policyPath}`);
    line(ctx.io, `mode:        ${c.mode}`);
    line(ctx.io, `scope:       may edit ${c.scope.allowed_paths.join(', ') || 'nothing'}`);
    line(ctx.io, `protected:   ${snap.effective_protected_paths.join(', ')}`);
    line(ctx.io, `actions on:  ${on(c.actions)}`);
    line(ctx.io, `actions off: ${off(c.actions)}`);
    line(ctx.io, `network:     ${c.network.allowed_hosts.join(', ') || 'none'}`);
    line(ctx.io, `isolation:   ${c.isolation.provider}${c.isolation.allow_unisolated ? ' (unisolated runs allowed)' : ''}`);
    line(ctx.io, `models:      ${c.routing.allowed_models.join(', ') || 'none'}`);
    line(ctx.io, `providers:   ${Object.entries(c.providers).map(([k, v]) => `${k}${v.data_policy_eligible ? '' : ' (not data-policy eligible)'}`).join(', ')}`);
    line(ctx.io, `review:      ${describeReviewPolicy(c.review)}`);
    line(ctx.io, `delivery:    ${c.delivery.provider}, pull request ${c.delivery.pull_request}, up to ${c.delivery.max_ci_repair_cycles} CI repair cycle(s)`);
    line(ctx.io, `checks:      ${Object.values(c.checks).map((k) => `${k.id}${k.mandatory ? '' : ' (optional)'}`).join(', ') || 'none defined'}`);
    const h = c.scheduler.hard_limits;
    line(ctx.io, `hard limits: ${h.implementation_attempts} attempts, ${h.wall_minutes} min, $${h.model_cost_usd}, ${h.parallel_workers} parallel workers, ${h.changed_files} files, ${h.changed_lines} lines, ${h.ci_repair_cycles} CI repair cycles`);
    line(ctx.io, `knowledge:   ${c.knowledge.enabled ? 'on' : 'off'}${c.knowledge.share_globally ? ', shares code-free lessons globally' : ''}`);
    line(ctx.io, `amendments:  ${amendments.length === 0 ? 'none' : amendments.map((a) => `${a.id} [${a.status}] ${a.field}`).join(', ')}`);
    return EXIT.OK;
  }).catch((err: unknown) => {
    if (err instanceof OrbitError && err.code === 'POLICY_TAMPERED') ctx.io.err('The frozen policy does not match its recorded hash; the run cannot act under it. Nothing below it can be trusted.\n');
    throw err;
  });
}


export const POLICY_CHECK_USAGE = 'orbit policy check (--command <shell> | --write <path> | --read <path> | --host <name>) [--role <role>] [--run <run-id>] [--json]';
export const POLICY_CHECK_OPTIONS: OptionSpec = {
  command: { type: 'string', valueName: 'shell', description: 'shell command to inspect statically' },
  write: { type: 'string', valueName: 'path', description: 'path to check for editing' },
  read: { type: 'string', valueName: 'path', description: 'path to check for reading' },
  host: { type: 'string', valueName: 'name', description: 'network destination to check' },
  role: { type: 'string', valueName: 'role', description: 'worker role (default implementer)' },
  denial: { type: 'string', valueName: 'decision-id', description: 'read a recorded denial from the verified run when the original operation cannot be reconstructed' },
  run: { type: 'string', valueName: 'run-id', description: 'use this run’s verified policy snapshot' },
};

export async function policyCheckCommand(args: Args, ctx: CliContext): Promise<number> {
  args.expect(0);
  const role = args.str('role') ?? 'implementer';
  if (!AGENT_ROLES.includes(role as BudgetRole)) throw new UsageError('unknown worker role: ' + role, POLICY_CHECK_USAGE);
  const entries = (['command', 'write', 'read', 'host'] as const).flatMap(key => {
    const value = args.str(key);
    return value === undefined ? [] : [[key, value] as const];
  });
  const denial = args.str('denial');
  if (denial !== undefined) {
    const id = args.str('run');
    if (!id || entries.length || args.str('role')) throw new UsageError('--denial takes only --run and a recorded decision id', POLICY_CHECK_USAGE);
    const repo = await resolveRepo(ctx, args.str('repo'));
    return withState(repo, db => {
      const run = findRunByPrefix(db, id);
      verifySnapshot(run.policyPath, run.policyHash);
      const record = getDecision(db, denial);
      if (!record || record.runId !== run.id || record.kind !== 'policy.deny') throw new OrbitError('NOT_FOUND', 'no such denial in this run');
      const data = record.data as { rule?: string; reason?: string } | null;
      const result = { allowed: false, rule: data?.rule ?? 'policy.deny', reason: data?.reason ?? record.summary, recorded: true };
      if (args.bool('json')) json(ctx.io, redactValue(result));
      else line(ctx.io, String(redactValue(`Recorded denial (${result.rule}): ${result.reason}`)));
      return 3;
    }, {readOnly: true});
  }
  if (entries.length !== 1 || !entries[0]![1].trim()) throw new UsageError('supply exactly one nonempty command, write path, read path or host', POLICY_CHECK_USAGE);
  const query = Object.fromEntries(entries) as PolicyQuery;
  const repo = await resolveRepo(ctx, args.str('repo'));
  const id = args.str('run');
  const result = id === undefined ? (() => {
    const config = loadConfig(repo);
    return inspectPolicy({ config, effective_protected_paths: effectiveProtectedPaths(config) }, query, repo, role as BudgetRole, ctx.homeDir);
  })() : await withState(repo, db => {
    const run = findRunByPrefix(db, id);
    const policy = verifySnapshot(run.policyPath, run.policyHash);
    const root = run.worktreePath && existsSync(run.worktreePath) ? run.worktreePath : repo;
    return inspectPolicy(policy, query, root, role as BudgetRole, ctx.homeDir);
  }, {readOnly: true});
  if (args.bool('json')) json(ctx.io, redactValue(result));
  else {
    const summary = (d: typeof result | typeof result.parts[number]) => `${d.allowed ? 'allowed' : 'denied'} (${d.rule}) ${d.reason}`;
    line(ctx.io, String(redactValue(`${role}: ${summary(result)}`)));
    if (result.parts.length > 1) for (const part of result.parts) line(ctx.io, String(redactValue(`  ${part.command}: ${summary(part)}`)));
    line(ctx.io, result.scope);
  }
  return result.allowed ? EXIT.OK : 3;
}
