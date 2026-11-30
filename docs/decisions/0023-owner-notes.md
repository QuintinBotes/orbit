# 0023. Owner notes on a running run

Status: accepted (2026-11-30). Issue #310.

## Context

While a run worked, its owner could pause, cancel or answer a question the run
chose to ask, but could not tell it anything on their own initiative ("use the
existing date helper", "do not touch the public API"). The only way was to
cancel and start again with a longer goal, losing the work and the budget spent.

## Decision

`orbit tell <run-id> <text | ->` records an `owner.note` decision (by, time,
text, stored redacted) on a run that has not finished; a finished run refuses
it and changes nothing. Every planner, implementer, verifier and reviewer
session that starts afterwards carries every note, oldest first, in an "Owner
instructions" section appended to the end of its task prompt
(`adapters/prompt.ts:withOwnerNotes`, applied once in
`controller/workers.ts`). The end of the prompt keeps the stable part of a
role's prompt cacheable (#177). Each line of a note is quoted, so a note cannot
start a section of its own.

A note is trusted text, but it is not authority:

- It never changes the frozen policy or the contract. The block says so, and
  says that where a note conflicts with them the worker follows the contract and
  the policy and reports the conflict. Enforcement does not depend on the
  worker: the guard, the scope check and the protected paths deny what a note
  asks for outside the policy, exactly as without it.
- A session that is already running is not interrupted; the note reaches the
  next one. An `--interrupt` option can come later.
- A note on a `BLOCKED` run does not answer its questions.
- `orbit tell` is refused inside a worker process, like every mutating command,
  so a worker cannot write its own instructions. The CLI still cannot tell a
  person from an agent in the owner's session (as for `orbit run`).
- A note is not accepted from a pull request comment: a `/orbit tell` line is
  ignored and recorded as `remote.tell.ignored`.

`orbit tell <run-id> --criterion "<statement>"` adds one mandatory criterion
through the existing amendment operation `add_criterion`
(`contract/amend.ts:ownerCriterionProposal`). The note's decision is the
approval the amendment records; the decision, the applied amendment (with the
contract hashes before and after, so a restart replays it), the contract and
the invalidation of the run's evidence commit in one transaction, guarded
against a concurrent contract change. The criterion cites the contract's
required checks, so an executed check can prove it, and under
`verification.fail_before: required` (the default) its proof must be its own
tests failing before the change; until then the run cannot deliver. It can only
add: removing or weakening a criterion still needs the Inquisition's approval
question. A run without a contract yet refuses `--criterion`.

## Consequences

Notes show in `orbit status`, and as decisions in `orbit timeline` and the final
report, redacted like other text. A note that contradicts the contract is left
to the worker to report; a dedicated rule that makes the planner or the
Inquisition raise such a conflict as a question is not part of this change.
