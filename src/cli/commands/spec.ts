/**
 * `orbit spec check <file|issue>`: the deterministic spec check (docs/decisions/0019-run-from-issue.md). It reads a
 * Markdown file, or the body of an issue of this repository, and says whether `orbit run --issue` would take it as a
 * spec. No model is called and nothing is written.
 */
import { visibleIssueText } from '../../core/text.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { OrbitError } from '../../core/errors.ts';
import { issueReaderFor, type IssueReader } from '../../intake/github.ts';
import { ISSUE_BODY_MAX_CHARS, looksLikeIssueRef, parseIssueRef, readIssue } from '../../intake/issue.ts';
import { checkSpec, scenariosOf } from '../../intake/spec.ts';
import type { OrbitConfig } from '../../policy/types.ts';
import type { Args, OptionSpec } from '../args.ts';
import { resolveRepo, type CliContext } from '../context.ts';
import { EXIT } from '../exit.ts';
import { json, line } from '../io.ts';
import { loadCommandPolicy } from '../policy-file.ts';

export const SPEC_CHECK_USAGE = 'orbit spec check <file | issue> [--policy <path>] [--json]';
export const SPEC_CHECK_OPTIONS: OptionSpec = {
  policy: { type: 'string', description: 'policy file (default: .orbit/config.yaml); read only to find the repository of an issue', valueName: 'path' },
};

/** A larger file is not a spec: refuse it instead of reading it. */
const FILE_MAX_BYTES = 1024 * 1024;

/** The reader for the checkout's repository: the test seam, else the one the policy selects. */
export async function issueReader(ctx: CliContext, repo: string, config: OrbitConfig): Promise<IssueReader> {
  return ctx.seams.issues ? ctx.seams.issues(repo, config) : issueReaderFor(repo, config, ctx.env);
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export async function specCheckCommand(args: Args, ctx: CliContext): Promise<number> {
  const [target] = args.expect(1);
  let body: string;
  let issueTitle: string | undefined;
  let prefix = '';
  let name: string;
  let source: Record<string, unknown>;
  // A word that reads as an issue reference is one; a file with such a name is named with a path (./42).
  if (looksLikeIssueRef(target!)) {
    const repo = await resolveRepo(ctx, args.str('repo'));
    const config = loadCommandPolicy(repo, ctx.cwd, args.str('policy'), {});
    const issue = await readIssue({ ref: parseIssueRef(target!), reader: await issueReader(ctx, repo, config) });
    body = issue.body;
    issueTitle = issue.title;
    prefix = `issue ${issue.repo}#${issue.number}: `;
    name = `the body of issue ${issue.repo}#${issue.number}`;
    source = { issue: { repo: issue.repo, number: issue.number, updated_at: issue.updatedAt } };
  } else {
    const path = resolve(ctx.cwd, target!);
    if (!existsSync(path) || !statSync(path).isFile()) throw new OrbitError('NOT_FOUND', `no such file: ${target} (an issue is named by its number, #number, owner/repo#number or URL)`);
    if (statSync(path).size > FILE_MAX_BYTES) throw new OrbitError('SCHEMA_INVALID', `${target} is larger than ${FILE_MAX_BYTES} bytes; that is not a spec`);
    body = readFileSync(path, 'utf8');
    name = target!;
    source = { file: target };
  }
  // The cap `orbit run --issue` applies: a longer body is refused before it is checked.
  if (body.length > ISSUE_BODY_MAX_CHARS) throw new OrbitError('SCHEMA_INVALID', `${name} is ${body.length} characters; Orbit runs a spec of at most ${ISSUE_BODY_MAX_CHARS}`);
  if (issueTitle !== undefined) {
    const clean = visibleIssueText(body);
    const title = visibleIssueText(issueTitle);
    const comments = clean.counts.comment_chars + title.counts.comment_chars;
    const invisible = clean.counts.invisible_chars + title.counts.invisible_chars;
    if (comments || invisible) {
      ctx.io.err(`${prefix}removed hidden text (${count(comments, 'HTML comment character')}, ${count(invisible, 'invisible character')})\n`);
      source.hidden_text = { comment_chars: comments, invisible_chars: invisible };
    }
    body = clean.text;
  }
  const check = checkSpec(body);
  const scenarios = scenariosOf(check.parsed);
  if (args.bool('json')) {
    // A published, versioned shape (schemas/spec-check.schema.json, issue #178).
    json(ctx.io, { schema: 'orbit.spec-check/1', ok: check.ok, ...source, problems: check.problems, stories: check.parsed.stories.length, scenarios: scenarios.map((s) => s.key), requirements: check.parsed.requirements.map((r) => r.id), success_criteria: check.parsed.successCriteria.map((c) => c.id), implementation_notes: check.parsed.hints !== null });
  } else if (check.ok) {
    line(ctx.io, `${prefix}spec check passed: ${count(check.parsed.stories.length, 'story', 'stories')}, ${count(scenarios.length, 'acceptance scenario')}, ${count(check.parsed.requirements.length, 'requirement')}, ${count(check.parsed.successCriteria.length, 'success criterion', 'success criteria')}`);
  } else {
    ctx.io.err(`${prefix}spec check failed: ${count(check.problems.length, 'problem')}\n`);
    for (const p of check.problems) ctx.io.err(`  - ${p}\n`);
  }
  return check.ok ? EXIT.OK : EXIT.CONFIG;
}
