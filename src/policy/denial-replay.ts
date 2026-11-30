import { isAbsolute, relative, sep } from 'node:path';
import { redact } from '../core/redact.ts';
import type { DecisionRecord } from '../storage/decisions.ts';

const shellArg = (s: string) => /^[a-zA-Z0-9._/@:+-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";

/** A report is often pasted into a shell. Only option names come from code; recorded targets are redacted and quoted. */
export function denialReplays(runId: string, worktree: string | null, decisions: readonly DecisionRecord[]) {
  const lines = new Map<string, string>();
  const prefix = 'orbit policy check --run ' + shellArg(runId);
  for (const decision of decisions) {
    if (decision.kind !== 'policy.deny') continue;
    const d = (decision.data ?? {}) as {source?: string; tool?: string; role?: string; rule?: string; target?: string; reason?: string;
      scope?: { forbidden_paths_changed?: string[]; out_of_scope_paths_changed?: string[] }};
    const query = (flag: string, target: string) => {
      const rel = worktree && isAbsolute(target) ? relative(worktree, target) : null;
      const value = flag !== 'command' && rel && rel !== '..' && !rel.startsWith('..' + sep) ? rel : target;
      return prefix + ' --role ' + shellArg(d.role ?? 'implementer') + ' --' + flag + '=' + shellArg(value);
    };
    const flag = ({ Bash: 'command', Read: 'read', Write: 'write', Edit: 'write', NotebookEdit: 'write' } as Record<string,string>)[d.tool ?? ''];
    if (d.source === 'guard-hook' && flag && typeof d.target === 'string' && d.target.length <= 300 && !/[\r\n]/.test(d.target) && redact(d.target) === d.target && !/\[REDACTED[^\]]*\]/i.test(d.target)) {
      const command = query(flag, d.target);
      lines.set(JSON.stringify([command, d.rule]), command);
      continue;
    }
    const paths = [...(d.scope?.forbidden_paths_changed ?? []), ...(d.scope?.out_of_scope_paths_changed ?? [])];
    for (const path of paths) {
      const command = query('write', redact(path));
      lines.set(command, command);
    }
    // Some SDK and final diff gates do not correspond to a checkable command or path. Their stored decision
    // can still be read exactly, including for historical records with a truncated or redacted target.
    if (!paths.length) {
      const key = JSON.stringify([d.source, d.tool, d.role, d.rule, d.target, d.reason ?? decision.summary]);
      if (!lines.has(key)) lines.set(key, prefix + ' --denial=' + shellArg(decision.id));
    }
  }
  return [...lines.values()];
}
