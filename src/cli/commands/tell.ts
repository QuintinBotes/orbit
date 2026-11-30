/**
 * `orbit tell` (issue #310): the owner adds a note, or a mandatory criterion, to a run that is still going, without
 * cancelling it. The note reaches the next worker session's prompt and changes nothing else: the frozen policy, the
 * open questions and the running session stay as they are (docs/decisions/0023-owner-notes.md).
 */
import { dirname } from 'node:path';
import { OrbitError } from '../../core/errors.ts';
import { isTerminal } from '../../controller/states.ts';
import { addOwnerCriterion, MAX_NOTE_CHARS, recordOwnerNote } from '../../controller/owner-notes.ts';
import { isHumanActor } from '../../inquisition/actors.ts';
import { openQuestions } from '../../inquisition/questions.ts';
import type { Args, OptionSpec } from '../args.ts';
import { continueCommand, findRunByPrefix, resolveRepo, withState, type CliContext } from '../context.ts';
import { EXIT, UsageError } from '../exit.ts';
import { json, line } from '../io.ts';

export const TELL_USAGE = 'orbit tell <run-id> <text... | -> [--by name]   |   orbit tell <run-id> --criterion <statement> [--by name]';

export const TELL_OPTIONS: OptionSpec = {
  criterion: { type: 'string', description: 'add a mandatory criterion through the contract amendment path instead of a note; it can only add, never remove or weaken', valueName: 'statement' },
  by: { type: 'string', description: 'who is telling (default: your user name). Models, workers and subsystems cannot', valueName: 'name' },
};

export async function tellCommand(args: Args, ctx: CliContext): Promise<number> {
  const [runRef, ...rest] = args.positionals;
  if (!runRef) throw new UsageError('a run id is required', TELL_USAGE);
  const criterion = args.str('criterion')?.trim();
  let text = rest.join(' ').trim();
  if (criterion !== undefined && text) throw new UsageError('give either a note or --criterion, not both', TELL_USAGE);
  if (text === '-') text = (await ctx.io.readStdin()).trim();
  const body = criterion ?? text;
  if (!body) throw new UsageError(criterion !== undefined ? '--criterion needs a statement' : 'a note is required (text, or - to read it from stdin)', TELL_USAGE);
  if (body.length > MAX_NOTE_CHARS) throw new UsageError(`a note is at most ${MAX_NOTE_CHARS} characters (this one has ${body.length}); every later session reads it`, TELL_USAGE);
  const by = (args.str('by') ?? ctx.user).trim();
  if (!isHumanActor(by)) throw new OrbitError('POLICY_DENIED', `"${by}" is not a person: models, workers and subsystems cannot tell a run anything`);
  const repo = await resolveRepo(ctx, args.str('repo'));
  return withState(repo, (db) => {
    const run = findRunByPrefix(db, runRef);
    if (isTerminal(run.state) && run.state !== 'BLOCKED') throw new OrbitError('TRANSITION_INVALID', `run ${run.id} is ${run.state}; a note can no longer change anything (start a new run with "orbit run")`);
    const scope = { db, clock: ctx.clock, runId: run.id, runDir: dirname(run.policyPath) };
    const actor = `cli:${ctx.user}`;
    const added = criterion !== undefined ? addOwnerCriterion(scope, { by, statement: criterion, actor }) : null;
    const decision = added?.decision ?? recordOwnerNote(scope, { by, text: body, actor });
    const open = openQuestions(db, run.id);
    if (args.bool('json')) {
      json(ctx.io, { run_id: run.id, decision_id: decision.id, by, criterion_id: added?.criterionId ?? null, amendment_id: added?.amendmentId ?? null, run_state: run.state, open_questions: open.map((q) => q.id) });
      return EXIT.OK;
    }
    if (added) line(ctx.io, `recorded ${decision.id}: ${by} added mandatory criterion ${added.criterionId} (amendment ${added.amendmentId}). The run's evidence is checked again, and it cannot deliver until ${added.criterionId} has its own proof.`);
    else line(ctx.io, `recorded ${decision.id}: a note from ${by}`);
    line(ctx.io, 'The next planner, implementer, verifier or reviewer session of the run reads it in its prompt; a session already running is not interrupted. The policy (scope, protected paths, checks, network, budgets and delivery) does not change.');
    if (open.length > 0) line(ctx.io, `This does not answer the run's ${open.length} open question(s) (${open.map((q) => q.id).join(', ')}): answer with orbit decide ${run.id} <question-id> <answer>.`);
    if (run.state === 'BLOCKED') line(ctx.io, `The run is BLOCKED. Continue it with: ${continueCommand(db, run.id, ctx.clock.now())}`);
    else if (run.paused) line(ctx.io, `The run is paused. Continue it with: orbit resume ${run.id}`);
    return EXIT.OK;
  });
}
