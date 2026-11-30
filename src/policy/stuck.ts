/**
 * Stuck sessions (issue #320): a worker that repeats itself is stopped before its turn cap, by rules over the tool calls
 * its transcript records, with no model asked. Claude Code's own transcript (the guard hook's `transcript_path`) and the
 * stream-json log Orbit keeps share the shapes read here: `assistant` messages carry `tool_use` blocks, `user` messages
 * the matching `tool_result` blocks.
 *
 *   repeat        the last REPEAT_LIMIT calls were this same call (tool and input) with the same result
 *   alternation   two calls alternated for ALTERNATION_CYCLES cycles with unchanged results, and this call continues it
 *   denied-retry  this same call was already denied by the guard hook: a denial is final
 *   denials       DENIAL_LIMIT denials in a row end the session, naming the pattern of the last
 *
 * A successful Edit, Write or NotebookEdit resets repeat and alternation: reading a file again or running a check again
 * after an edit is not a repeat. The limits are fixed until the benchmark shows a reason to tune them (ADR 0024).
 */
import { redact } from '../core/redact.ts';

export const REPEAT_LIMIT = 4;
export const ALTERNATION_CYCLES = 6;
export const DENIAL_LIMIT = 3;

export type StuckPattern = 'repeat' | 'alternation' | 'denied-retry' | 'denials';

export interface ToolCall {
  name: string;
  /** The tool and its input, as one comparable string. */
  key: string;
  input: Record<string, unknown>;
  result: string;
  isError: boolean;
  /** The guard hook denied it. */
  denied: boolean;
}

export interface StuckVerdict {
  pattern: StuckPattern;
  /** Why the call is denied; null when the policy's own denial stands as the reason. */
  reason: string | null;
  /** This denial is the DENIAL_LIMIT-th in a row: the session is ended. */
  end: boolean;
}

/** The text of a guard hook denial, as the hook writes it (guard-hook.ts) and the transcript returns it. */
const HOOK_DENIAL = /Orbit (policy \(|stuck)/;
/** The denial that ends a session; its tool result is how the controller tells a stuck session from any other end. */
export const STUCK_END_PREFIX = 'Orbit stuck, session ended';
const STUCK_END = /Orbit stuck, session ended \(([a-z-]+)\)/;
const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);

export function callKey(name: string, input: unknown): string {
  return `${name} ${JSON.stringify(input ?? {})}`;
}

/** The session's tool calls that have a result, in order. A call still waiting for its result (this one) is left out. */
export function toolCalls(events: readonly Record<string, unknown>[]): ToolCall[] {
  const uses = new Map<string, { name: string; input: Record<string, unknown> }>();
  const out: ToolCall[] = [];
  for (const e of events) {
    const message = isObject(e.message) ? e.message : null;
    const content = message && Array.isArray(message.content) ? (message.content as unknown[]) : [];
    for (const b of content) {
      if (!isObject(b)) continue;
      if (e.type === 'assistant' && b.type === 'tool_use' && typeof b.id === 'string') {
        uses.set(b.id, { name: typeof b.name === 'string' ? b.name : 'unknown', input: isObject(b.input) ? b.input : {} });
      } else if (e.type === 'user' && b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        const use = uses.get(b.tool_use_id);
        if (!use) continue;
        uses.delete(b.tool_use_id);
        const result = textOf(b.content);
        const isError = b.is_error === true;
        out.push({ name: use.name, key: callKey(use.name, use.input), input: use.input, result, isError, denied: isError && HOOK_DENIAL.test(result) });
      }
    }
  }
  return out;
}

/**
 * The verdict on the call about to run, given the session's calls so far and whether the policy already denies it.
 * Null: nothing stuck, the policy decision stands as it is.
 */
export function stuckVerdict(calls: readonly ToolCall[], next: { name: string; input: unknown }, policyDenied: boolean): StuckVerdict | null {
  const key = callKey(next.name, next.input);
  let pattern: StuckPattern | null = null;
  let reason: string | null = null;
  // A policy denial is final for the session; a stuck denial lasts only until the next successful edit.
  const deniedBefore = (c: ToolCall) => c.denied && c.key === key;
  if (calls.some((c) => deniedBefore(c) && !c.result.startsWith('Orbit stuck')) || sinceLastEdit(calls).some(deniedBefore)) {
    pattern = 'denied-retry';
    reason = 'this exact call was already denied, final. Do not try it again or work around the denial with another command; take another approach, or return your structured output saying what blocks you.';
  } else if (!policyDenied) {
    const window = sinceLastEdit(calls);
    if (repeats(window, key)) {
      pattern = 'repeat';
      reason = `this exact call already ran ${REPEAT_LIMIT} times in a row with the same result; running it again will not change it. Do something different: read the result, change the code, or return your structured output saying what blocks you.`;
    } else if (alternates(window, key)) {
      pattern = 'alternation';
      reason = `this call and another have alternated ${ALTERNATION_CYCLES} times with unchanged results. Do something different: change the code, or return your structured output saying what blocks you.`;
    }
  }
  if (pattern === null && !policyDenied) return null;
  let tail = 0;
  for (let i = calls.length - 1; i >= 0 && calls[i]!.denied; i--) tail++;
  return { pattern: pattern ?? 'denials', reason, end: tail + 1 >= DENIAL_LIMIT };
}

/** How a session ended stuck, from its transcript: the pattern and the call the hook ended it on. Null for any other end. */
export function stuckEnd(events: readonly Record<string, unknown>[]): { pattern: StuckPattern; tool: string; target: string | null } | null {
  for (const c of toolCalls(events).reverse()) {
    const m = c.isError ? STUCK_END.exec(c.result) : null;
    if (m) return { pattern: m[1] as StuckPattern, tool: c.name, target: targetOf(c.input) };
  }
  return null;
}

function sinceLastEdit(calls: readonly ToolCall[]): readonly ToolCall[] {
  for (let i = calls.length - 1; i >= 0; i--) if (EDIT_TOOLS.has(calls[i]!.name) && !calls[i]!.isError) return calls.slice(i + 1);
  return calls;
}

function repeats(window: readonly ToolCall[], key: string): boolean {
  const last = window.slice(-REPEAT_LIMIT);
  return last.length === REPEAT_LIMIT && last.every((c) => c.key === key && c.result === last[0]!.result && c.isError === last[0]!.isError);
}

/** The last 2 x ALTERNATION_CYCLES calls go A, B, A, B, ... with unchanged results, and `key` is the next A. */
function alternates(window: readonly ToolCall[], key: string): boolean {
  const last = window.slice(-2 * ALTERNATION_CYCLES);
  if (last.length < 2 * ALTERNATION_CYCLES || last[0]!.key === last[1]!.key || last[0]!.key !== key) return false;
  return last.every((c, i) => i < 2 || (c.key === last[i - 2]!.key && c.result === last[i - 2]!.result && c.isError === last[i - 2]!.isError));
}

function targetOf(input: Record<string, unknown>): string | null {
  for (const k of ['file_path', 'notebook_path', 'path', 'command', 'pattern', 'url']) {
    const v = input[k];
    if (typeof v === 'string' && v.length > 0) {
      const r = redact(v);
      return r.length > 300 ? `${r.slice(0, 300)}...` : r;
    }
  }
  return null;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (isObject(c) && typeof c.text === 'string' ? c.text : '')).join('\n');
  return '';
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
