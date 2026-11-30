import { authorize, type AuthorizationPolicy } from './authorize.ts';
import type { AuthorizationDecision, BudgetRole, Operation, PolicyQuery } from './types.ts';

export const POLICY_SCOPE = 'Orbit policy only. Provider tool grants and the OS sandbox also apply.';

function operation(query: PolicyQuery): Operation {
  if ('command' in query) return { kind: 'bash', command: query.command };
  if ('write' in query) return { kind: 'edit', path: query.write };
  if ('read' in query) return { kind: 'read', path: query.read };
  return { kind: 'network', host: query.host };
}

/** Roles share the frozen Orbit authorization rules. Their provider tool grants are applied separately. */
export function inspectPolicy(policy: AuthorizationPolicy, query: PolicyQuery, root: string, role: BudgetRole, home?: string) {
  const parts: ({ command: string } & AuthorizationDecision)[] = [];
  const decision = authorize(policy, operation(query), { worktreeRoot: root, cwd: root, home,
    onBashPart: (command, part) => parts.push({ command, ...part }) });
  return { ...decision, role, scope: POLICY_SCOPE, parts };
}
