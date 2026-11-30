# 0023. Stuck worker sessions are stopped by the guard hook

Status: accepted (2026-11-30). Issue #320.

## Context

A worker session that repeats itself was stopped only by its turn cap. The
watchdog cannot tell it from a busy one, since it prints, and non-progress
detection compares attempts, not the calls inside one session. Issues #67 and
#132 record implementer turns lost to denied Bash commands tried again.
Elsewhere, OpenHands, Goose, SWE-agent and Codex all stop on repeated calls or
consecutive denials, and research on agent trajectories finds repeated states,
not length, to be the usable failure signal.

## Decision

The PreToolUse guard hook (`policy/guard-hook.ts`) reads the session's
transcript (`transcript_path`, already read for the turn reminder) and judges
the call about to run against the calls before it, by fixed rules in
`policy/stuck.ts`. No model is asked.

- **repeat**: the last 4 calls were this call (same tool, same input) with the
  same result. Denied with a reason that says so and what to do instead.
- **alternation**: the last 12 calls alternated between two calls with
  unchanged results (6 cycles), and this call continues it. Denied the same way.
- **denied-retry**: an identical call was already denied by the hook. Denied as
  "already denied, final", whatever the policy says of it now.
- **denials**: the third denial in a row also answers `{"continue": false}`
  with a `stopReason`, which ends the session. The denial's text starts
  `Orbit stuck, session ended (<pattern>)`.

A successful Edit, Write or NotebookEdit resets repeat and alternation, so a
re-read or a check run again after an edit is not a repeat. The stuck check
never turns a denial into an allow, and without a readable transcript the
decision stands as it was.

The Claude adapter classifies a transcript with that ending denial as end
reason `stuck` (status `failed`) carrying the pattern, unless the session went
on to give its answer anyway. The controller records a `worker.stuck` event
with the worker, role, attempt and pattern in the transaction that settles the
session, and `orbit stats` counts them per role (`stuck_sessions`). An
implementer session stopped as stuck is not an attempt of its own: the first
one of an attempt gets one more session of the attempt in the same worktree,
whose prompt names the pattern. A second one is verified like any other ended
session.

Stuck denials say `Orbit stuck`, not `Orbit policy`, so they are not recorded as
`policy.deny` decisions and never become supervised-mode questions; a policy
denial that ends a session keeps its `Orbit policy (<rule>)` text inside.

## Alternatives

- **Configurable limits.** Left out until the lab benchmark shows a reason to
  tune them; the issue left this open.
- **Detection on the controller's event stream, stopping the process.** It is
  the only way for Codex and Muse sessions, which run no Orbit hook; deferred.
  Claude sessions are stopped by the hook, which sees each call before it runs.

## Consequences

- The fake CLI runs no hooks, so no test drives the hook through a live
  session: the hook is proven by unit tests with transcript fixtures, and the
  controller by a fake transcript carrying the denials the hook gives.
- How the real `claude -p` writes a session a hook ended with
  `continue: false` is documented (claude-code-plugin.md section 4) but not
  probed. Classification rests on the hook's denial appearing as a tool result,
  as denial ingestion already does (`controller/denials.ts`). If it does not,
  the session ends without an answer and is handled as today.
- The hook now reads the transcript on every call, not only once a turn cap
  is set. A long transcript costs more to parse; reading only its tail is a
  later optimization if the 10 second ceiling is ever approached.
- The hook only sees the tools its matcher names (Bash, PowerShell, Edit,
  Write, NotebookEdit, Read); a loop of Grep or Glob calls is not stopped.
