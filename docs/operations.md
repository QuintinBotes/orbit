# Operations

## Foreground and service execution

Both run the same reconcile loop. The difference is who keeps the controller alive.

| | Foreground | Service |
|---|---|---|
| Start | `orbit run --goal "..." --foreground` (the default when no service is running) | `orbit service install`, then `orbit run --goal "..." --detach` |
| Survives closing the terminal | No. Ctrl-C pauses the run (exit code 20); `orbit resume <run-id> --foreground` continues it. | Yes |
| Restarts after a controller crash | No | Yes, on failure only, throttled |
| Credentials | your shell's environment | only what the service process can see; see below |

`orbit run` drives the run in the terminal when no service is installed, and
hands it to the service when there is one; `--foreground` and `--detach` choose.
`orbit resume` and `orbit repair` only clear a pause or a block, or create the
run: they leave it to the service unless you pass `--foreground`, and without a
service nothing is working on it ("No controller is running" says so). A run in
the Claude Code skills follows the same rule: `/orbit:run`, `/orbit:resume` and
`/orbit:repair` check `orbit service status` first, then hand the run to the
service (`--detach`) or, with no service, drive it from the session in the
background (`--foreground`), where it pauses when the session ends. Runs that
must outlive the session, and any unattended use, need the service.

Nothing stops you starting a second run in a repository while another is
active. Each run has its own id, policy, run directory, worktrees and branch, and
starts from the commit checked out when it starts; Orbit does not coordinate
changes between runs, so keep their scopes apart.

Before it creates a run, `orbit run` refuses, and says why, when the working
tree has uncommitted changes (`.orbit/` is exempt; untracked files count, and
the message says how many of each kind there are) and
`repository.allow_dirty_start` is false, when the repository's git configuration
holds credentials a worker could read, and, for a run this process will drive,
when the environment gate fails (isolation, credentials, reviewer). Nothing is
created and no model is called in that case; the message names the fix, and
`orbit doctor` shows the same problems. A detached run is judged by the service's
environment, not yours, so only the first two checks apply to it.

### Running an issue

`orbit run --issue 42` starts a run from an issue of this checkout's GitHub
repository instead of a typed goal (ADR 0019). The body must be a spec in the
Spec Kit spec template's format; `orbit spec check 42` (or `orbit spec check
spec.md` for a file) says whether it is, without calling a model:

- the headings User Scenarios & Testing, Requirements and Success Criteria;
- for every user story a `(Priority: P1)`, `**Why this priority**:`,
  `**Independent Test**:` and at least one Given/When/Then line;
- requirement and criterion ids of the forms `FR-###` and `SC-###`;
- no `[NEEDS CLARIFICATION ...]` marker;
- at most 50 scenarios in all, one contract criterion each.

Each problem is one line that names the story, id or marker; the exit code is
4. A body or file over 16 000 characters is refused unchecked, as
`orbit run --issue` refuses it. An issue labelled `bug` with a reproduction
section ("Steps to reproduce", "Reproduction") needs no spec: it runs as a
repair whose new test must fail on the base revision.

A closed or locked issue, a pull request, an issue of another repository, an
issue with an open blocking issue, and a body that is empty, over 16 000
characters or not a spec are refused before a run exists or a model is called.
So is an issue with an open pull request linked as closing it (a closing
keyword, or a link under Development), which someone else, or another
machine's Orbit, already has; the refusal names the pull request, and
`--force-duplicate` runs the issue anyway. A pull request that only mentions
the issue does not count.
The contract keeps one mandatory criterion per acceptance scenario, in the
issue's wording, and records the issue number and the hash of its body. The
run keeps the body it started with: later edits change nothing, and a second
run of the same issue is refused while one is unfinished (a run that ended,
`BLOCKED` included, does not count; continue a blocked one with
`orbit resume`). A section headed
"Implementation notes" goes to the planner as hints, apart from the spec. The
issue text is untrusted: it describes the work and cannot change the policy,
the checks, the scope or the budgets.

The pull request of a delivered run starts with `Closes #<n>`. With
`notifications.github_comment: true` the issue gets one comment when the run
ends, in any terminal state: outcome, failure class, pull request, evidence
report, spend and the status of each criterion and check, and a line saying so
if the issue was edited during the run. With it off (the default) nothing is
written to the issue and the same text is in `issue-comment.md` in the run
directory. `orbit run --issue` and `orbit spec check` read the issue through
`gh` with your own login or `GH_TOKEN`; the service reads and comments with
`GH_TOKEN` only.

### Working a backlog

`orbit queue run` works a backlog of issues in dependency order, one issue at a
time, each as `orbit run --issue <n> --foreground` would run it (ADR 0020).
`orbit queue list` shows what it would do and writes nothing:

```bash
orbit queue list --parent 165 --base next
orbit queue run --parent 165 --base next --mode autonomous-delivery --wait-minutes 240
```

- The backlog is the sub-issues of `--parent`, in the parent's order, or
  without it every open issue carrying the label, oldest first. That order is
  the priority.
- The frontier is the open issues labelled `ready-for-agent` (`--label`), not
  labelled `ready-for-human` (`--human-label`), with no open blocking issue in
  GitHub's issue dependencies, with no open pull request linked as closing
  them, and with no unfinished or delivered run of their own (a pull request
  closed without merging gives an issue back). It is
  read from GitHub again before every issue. Every other open
  issue is listed with the reason it waits; issues that block one another are
  reported as a cycle and none of them runs.
- Before each issue the checkout, which must be on the base branch (`--base`,
  default `repository.base_branch`) with a clean tree, is fast-forwarded to the
  remote's base branch, so each issue starts after the last merge. A base
  with commits the remote does not have stops the queue, since they would go
  into every pull request. Every pull request targets that branch.
- A dependant starts only once its blocker is closed. GitHub closes an issue
  from `Closes #n` only for the default branch; for another base the queue
  closes an issue itself, with a comment, once its pull request has merged.
  When only issues waiting on a merge are left, the queue looks every minute
  for up to `--wait-minutes` (default 60; 0 stops at once). In
  `autonomous-delivery` that merge is a person's: the queue waits for it. A
  `release` run merges its own pull request only when a person has approved
  turning merge on for that run (every contract starts with `merge: false`),
  so no mode yet works a blocking chain without a person.
- An issue gets up to `--attempts` runs (default 2); a run waiting on an answer,
  or one that stopped holding a verified candidate (`BLOCKED` with an offer to
  deliver or discard it), is not tried again and counts as a failed run. An
  issue whose runs did not deliver, or whose body fails
  `orbit spec check`, is labelled `ready-for-human` with one comment that says
  why, and its dependants wait.
- The queue stops when the frontier is empty, at `--max-issues`, at
  `--budget-usd` (each run is capped at what is left), after two runs in a
  row, on one issue or across issues, end without a delivered change (a
  delivered run resets the count; the issue still goes to a person as above),
  or on Ctrl-C (the run is paused) or SIGTERM (`timeout`, a systemd or docker
  stop: the run stops where it is, no failed run is counted and the issue keeps
  its labels; continue it with `orbit resume <run> --foreground`). It prints what it
  did and what is left, and keeps the same in `.orbit/queue/<id>.json`: per
  issue the outcome, pull request and every attempt. Exit 0, 10 when an issue
  went to a person, 20 when interrupted.

The queue reads and writes issues (a label, a comment, a close) through `gh`
with `GH_TOKEN` or your own login; a delivering mode needs `GH_TOKEN` for the
runs, as `orbit run` does. The token (or login) needs Issues: read and write on
the repository: without it GitHub refuses the label, the comment and the close
that lets a dependant in, and the queue's message names that permission.

A foreground run exits with a code that names the state it ended in: 0
`SUCCEEDED`, 10 `BLOCKED`, 11 `EXHAUSTED`, 12 `IMPOSSIBLE`, 13 `CANCELLED`, 20
paused. `orbit help exit-codes` prints the whole table.

## Reviewing a plan before implementation

Start a run with `orbit run --goal "…" --approve-plan`. When planning finishes, use `orbit questions <run-id>` to read the criteria and their tests, expected file changes, non-goals, assumptions, difficulty and admitted budget. A queued run subject to this policy also waits for its owner. Time spent blocked is excluded from the wall-time budget.

Use `orbit decide <run-id> <question-id> approve` to release the plan, `revise "your instruction"` to request a new draft, or `reject` to cancel. Each revision goes through the planner and the frozen scope and intake checks. After three revisions the choices are approve and reject. Where remote answers are enabled, an authorized collaborator can use `/orbit answer <question-id> approve`. A running service continues an approved run. Use `orbit resume <run-id> --foreground` to drive it from a terminal.


## Installing the service

```bash
orbit service install
orbit service status
```

The service carries `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_CONFIG_HOME` from
the shell that installs it, so rerun `orbit service install` after changing them.
Orbit never writes an API key or token into the service definition. The service
also gets `PATH` (copied from your shell at install time), `NODE_OPTIONS` and
`ORBIT_HOME`, plus whatever launchd or systemd provides. Make the credentials
it needs visible to the user manager, then restart the service:

```bash
# macOS
launchctl setenv ANTHROPIC_API_KEY "$ANTHROPIC_API_KEY"
launchctl setenv GH_TOKEN "$GH_TOKEN"
# Linux
systemctl --user set-environment ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" GH_TOKEN="$GH_TOKEN"
orbit service install     # reloads the service
```

These variables live in the user manager's memory, not in a file Orbit
manages, and must be set again after a reboot (or use a mechanism you already
trust, such as a root-only systemd drop-in). A login the `claude` CLI stored
for itself in your home directory is also visible to the service. See
[installation](installation.md#authentication) for which method suits which tier.

The service is one launchd user agent (macOS) or one systemd user unit (Linux)
per repository, running `orbit service run --repo <root>`. The label is
`dev.orbit.controller.<repo-key>`.

| Platform | Definition | Notes |
|---|---|---|
| macOS | `~/Library/LaunchAgents/dev.orbit.controller.<key>.plist` | loaded with `launchctl bootstrap gui/<uid>` |
| Linux | `~/.config/systemd/user/dev.orbit.controller.<key>.service` | `Restart=on-failure`, `KillMode=process`. Run `loginctl enable-linger <user>` or the service stops at logout. |

The definition starts `~/.orbit/bin/orbit`. The launcher records absolute paths
for Node and the bundle. A command from the same installation refreshes them.
Only a bundle under `plugins/cache/<marketplace>/orbit/<version>/` can take over
by claiming a newer version. An installed bundle can also replace a missing
entry, even when that entry claimed a newer version. A clone or development
worktree needs `ORBIT_LAUNCHER_REPOINT=1` to take over another installation.

The launcher records its plugin cache directory when it has one. If its entry
is missing, it starts the newest cached version with `dist/orbit.mjs` and names
that build on stderr. Versions are compared numerically. With no fallback, it
exits with the missing path and the fix: run the installed plugin's `bin/orbit`,
or `orbit service install`. `orbit doctor` also fails on a missing launcher entry.

The service restarts only on failure, throttles restarts, and writes logs under
`~/.orbit/logs`. Installing
again reloads it. `orbit service uninstall` removes it and waits for the service
manager to let go of the job; runs and state are untouched. A controller finishes
its current step before it stops, so uninstall can report that the manager is
"still stopping" the controller: check with `orbit service status`, which then
says "not installed, but the service manager still holds the job" and exits 1
until it is gone. `orbit service status` exits 0 only when the service is loaded,
and a controller whose process has died is listed as stopped.
Other platforms have no service; use `orbit run --foreground`.

## Command reference

Every command accepts `--repo <dir>`, `--json` and `--help`.

| Command | Flags |
|---|---|
| `orbit doctor` | `--probe` makes live requests (a few cents) |
| `orbit init` | none |
| `orbit run` | `--goal <text>` (or `-` for stdin) or `--issue <number \| #number \| owner/repo#number \| url>` (see [Running an issue](#running-an-issue)), `--mode supervised\|autonomous\|autonomous-delivery\|release`, `--environment <name>` (release mode: deploy only there), `--fail-before off\|advisory\|required` (raise `verification.fail_before` for this run, never lower it), `--force-duplicate` (with `--issue`: run it although an open pull request is linked as closing it), `--policy <path>`, `--foreground`, `--detach` |
| `orbit spec check <file \| issue>` | `--policy <path>` (read only to find the repository of an issue), `--json` |
| `orbit queue list` | `--parent <issue>`, `--label <name>`, `--human-label <name>`, `--base <branch>`, `--policy <path>`, `--json` (see [Working a backlog](#working-a-backlog)) |
| `orbit queue run` | the options of `queue list`, and `--mode <mode>`, `--max-issues <n>`, `--budget-usd <usd>`, `--attempts <n>` (default 2), `--wait-minutes <n>` (default 60) |
| `orbit map build` / `orbit map query <path...>` | `--rev <rev>` (default `HEAD`); `map query` exits 3 when a path is not in the tree. See [repo_map](configuration.md#repo_map) |
| `orbit status [run-id]` | `--all` lists every run, not the latest 10 |
| `orbit timeline <run-id>` | `--follow` / `-f`, `--last <n>`, `--all` |
| `orbit logs <run-id>` | `--follow` / `-f`, `--lines <n>`, `--controller`, `--workers`, `--worker <id>` |
| `orbit pause <run-id>` | none |
| `orbit resume <run-id>` | `--foreground`, or `--detach` (leave it to the service); with neither it needs a live controller (the service, or the foreground controller that owns the run) and otherwise refuses without changing anything, or drives the run itself on a terminal. `--force`, `--policy <path>` |
| `orbit cancel <run-id>` | `--wait <seconds>` |
| `orbit tell <run-id> <text \| ->` | `--by <name>` (models and workers cannot tell), `--criterion <statement>` (a mandatory criterion instead of a note); `-` reads the note from stdin |
| `orbit report <run-id>` | `--interim`; `orbit report --learning` takes no run id |
| `orbit export <run-id> --otel` | `--out <file>` (default: standard output); see [Exports and published schemas](#exports-and-published-schemas) |
| `orbit questions <run-id>` | `--all` includes answered and withdrawn questions |
| `orbit questions --pending` | the open questions of every unfinished run; `--quiet` prints nothing when there are none (what the plugin's SessionStart hook runs) |
| `orbit decide <run-id> <question-id> <answer...>` | `--by <name>` (models and workers cannot decide) |
| `orbit verify [run-id]` | see below |
| `orbit repair <run-id \| description \| ->` | `--foreground` or `--detach`, `--mode <mode>`, `--policy <path>`; `-` reads the description from stdin |
| `orbit stats` | `--since <when>`, `--until <when>`: an ISO date or time, or a span such as `90m`, `24h`, `7d`, `2w`; `--orbit-version <version>`: only runs that version started (`unknown` for runs from before the version was recorded) |
| `orbit retro` | `--since <when>` (as for `orbit stats`), `--issue-repo <owner/repo>` (where an approved Orbit issue draft is filed, default `QuintinBotes/orbit`), `--json` (asks nothing, so applies and sends nothing); see spec section 16, Retro |
| `orbit bench` | `--tier lab\|live`; lab: `--without <stage>`; live: `--budget <usd>` and `--approved-by <name>` (both required), `--baseline`, `--catalog <file>`; both: `--only <ids>`, `--false-dones <file>`, `--out <dir>`. See [Benchmark](#benchmark) |
| `orbit gc` | `--keep-days <n>` (0 prunes every finished run now; default `retention.keep_runs_days`), `--dry-run` |
| `orbit release resolve <run-id>` | `--deployed`, `--not-deployed`, `--environment <name>`, `--by <name>`; see [Release mode safeguards](#release-mode-safeguards) |
| `orbit policy show <run-id>` | none |
| `orbit policy check` | One of `--command`, `--write`, `--read` or `--host`. Optional `--role` (default `implementer`), `--run <id>` for a hash-verified frozen policy, and `--json`. Exit 0 means allowed, 3 means denied. |
| `orbit notify test` | `--policy <path>`; sends a test notification through each configured channel and prints each outcome (exit 1 when one failed). See [Notifications and remote answers](#notifications-and-remote-answers) |
| `orbit models list` / `models refresh` | `--probe` on refresh |
| `orbit learn list` | `--status`, `--kind`, `--search <text>`, `--global`, `--limit <n>` (default 50); the other `learn` commands are in [the learning layer](learning.md) |
| `orbit service install / uninstall / status / run` | `--entry <path>` on install |

When a retro proposes a reviewer standard, it shows the exact wording and any line it would replace. Approval writes one commit to a new local branch. Review and merge that branch to share the change. Future reviews read `.orbit/reviewer-standards.md` from the run’s frozen base commit. Orbit denies workers direct file access and includes the wording in the reviewer packet.

### doctor

`orbit doctor` starts each check's executable and each toolchain inside the
sandbox the check would get, in an empty scratch checkout, not the repository.
It therefore cannot see a package manager the repository pins with
`packageManager` in `package.json`: `pnpm --version` can pass there while the
real check, which runs the pinned version, fails (#142). A run does not lose an
attempt to that: a baseline whose checks all fail for one environment reason (a
missing package, a refused package fetch) blocks at preflight and names that
reason (#194).

### verify, repair, inquisition

`orbit verify [run-id]` (default: the most recent run) re-runs the independent
verification of the run's latest candidate: a clean checkout of the exact
candidate tree, the frozen policy's checks, scope inspection and the evidence
evaluation. The dependency install always runs again in that checkout, even
for a run that has ended, since a recorded install left its files in another
one. It prints a verdict per contract criterion with the artifacts it
rests on. It takes a short lease so it never runs beside a live controller and
never changes the run's state. It uses the same evidence function as the
VERIFYING step, so a waived finding gives the same verdict in both. Exit 0
means PASS, 14 means FAIL (a check failed or scope was violated), 15 means
INCOMPLETE (a mandatory criterion is unproven; treat it as not done). It needs
a run that has a contract and a candidate, and exits 5 saying which is missing
when it has not.

A green check is not enough for PASS. A criterion is only `supported` when its
checks passed and at least one of them either failed on the base revision (so
the change turned it green) or runs a test the candidate adds or changes;
otherwise it is `unverified` with the reason "no new evidence". A candidate whose tree is
the base revision's tree makes no change, and the verdict is INCOMPLETE. What
counts as a test follows each language's test runner (ADR 0011): a file of a
.NET test project (its project file references Microsoft.NET.Test.Sdk or a test
framework, or sets IsTestProject), a JVM test source set (`src/test/`), a
crate's `tests/` or a `#[test]` function the change adds to a source of the
crate's `src/` that cargo compiles (not one marked `#[ignore]`), and
the usual test files of JavaScript/TypeScript, Python, Go, Ruby, PHP, Swift,
Elixir, Dart, C and C++. A test-named file of a production project or source
set does not count, since its runner never runs it. Test evidence is per check
(ADR 0014): a changed test counts for a check only when it lies under the
check's `cwd`, so a test added under another criterion's check (another
package's directory) supports nothing here. With every check at the repository
root a contract does not map criteria to test files, so a changed test still
counts for each of them. The evidence report lists its artifacts (check logs
and the like) as paths relative to the run directory, and `orbit verify` prints
them relative to the repository.

Whether new tests fail without the change is the fail-before probe's question
(`verification.fail_before`, [configuration](configuration.md#verification)):
each test check a criterion cites is run on the base tree with the candidate's
test files, and each criterion in `report.json` carries a `fail_before` entry
(`mode`, `outcome`, `checks` with every attempt's status, exit code and log,
`probe_tree`, `test_paths`, `reason`). The final report carries the same
outcome for each criterion: `final.json` and `orbit report --json` as
`fail_before` (`mode`, `outcome`, `cause` when it is not established,
`reason`), and `orbit report` on the criterion's line under "Criterion
evidence". Evidence is per check, not per test: a criterion's support and its
fail-before outcome are the whole run of each check it cites, so where another
criterion cites the same check, `report.json`, `final.json` and the criterion's
line say so in `check_wide` ("check-wide: the tests unit runs, shared by AC-1,
AC-2"). A criterion such as "existing behaviour is unchanged" that cites the
check the new tests run in reads failed-before for that reason, not because a
test of its own failed. The probe's logs are under
`evidence/<n>/fail-before/`, its tree is pinned under
`refs/orbit/<run>/fail-before/<n>`, and `orbit timeline` shows a
`verification.fail-before` line per probe, such as "unit failed on the base
revision with the new tests (exit 1, 2 attempts): AC-1". Under `required`, a
question about accepting a criterion without fail-before is answered with
`orbit decide <run-id> <question-id> accept` (or `decline`), bound to the tree
it names, and `orbit resume` judges the candidate again. No such question is
asked about a criterion whose mapped test is not a file in the candidate: in
every mode its report line is unverified, with the cause `missing` and each
absent file named, and a repair that adds the file is the way on. Only under `required`
does the reviewer see the probe: the review packet shows the lines of each
probe log that report a failure (the log is check-wide), says that a compile,
collection or import failure of a new symbol counts and is not a finding, and
asks only about the new tests' quality. Under `advisory` and `off` the
reviewer and the Inquisition see nothing of it; the packet says only that
whether the new tests fail on the base revision is Orbit's to establish, so a
criterion's promise of it is not a finding against the candidate and does not
withhold `APPROVE`. A review finding the reviewer files under the category
`evidence-classification` (it disputes the recorded outcome, or a criterion's
promise of one, and asks for nothing a change to the candidate can give) is,
unless a check confirms it or its id is a security one (`SEC-`), a
`review.finding.noted` decision in the timeline and a residual risk in the
report, never a repair; the same claim in any other
category is an ordinary finding, since the wording is never read to decide it.
Delivery needs an approving review, so when a review asked for repair only
through such notes, the tree first gets one fresh review (a `review.fresh`
decision, charged to `review_rounds` like any review). It is an ordinary
review: its `APPROVE` lets the run go on, and a defect of the candidate it
reports goes to repair. If it again asks for repair only through such notes, or
at the `review_rounds` cap, the run ends `BLOCKED` naming the findings; a
resume would only block again, so `orbit status` and the report say to start a
new run.

A review finding a repair addressed is resolved by the repair's test only when
the finding's own test tells the trees apart
([ADR 0015](decisions/0015-repair-evidence.md)): each test check that passed
on the repaired tree, whose `cwd` holds the test, and that passed cleanly on
the pre-repair candidate, runs on the pre-repair candidate's tree with the
repair's test files twice: without the tests named for findings, where it must
pass, and with the tests named for this finding, where it must fail on every
attempt. It must also pass on the repaired tree, both in that probe checkout and
as the candidate. A test file named for more than one finding resolves none of
them. Only exit statuses decide, never
what the tests print. A test that passes on both trees (skipped, not run by
the check's command, or not checking the fix), a check that fails without the
finding's tests (another finding's test, an unnamed test change, or a
pre-repair tree that fails by itself), or a probe that is not established,
leaves the finding open, and its resolution says why ("the repair's test
passes on the pre-repair tree too, so it does not tell the trees apart", "unit
fails on the pre-repair tree without the finding's tests too, so its failure
cannot be tied to them", or the cause). A test that fails only for the probe
checkout's path fails on the repaired tree there too ("did not pass on the
repaired tree in the probe checkout"); one that reads the probe commits' git
metadata to fail is not caught, and the review of the repaired tree is the
only defence against it. The repair probe's logs
are under `evidence/<n>/repair-probe/`, its trees are pinned under
`refs/orbit/<run>/repair-probe/<n>-<attempt>-control`,
`refs/orbit/<run>/repair-probe/<n>-<attempt>-repaired` and
`refs/orbit/<run>/repair-probe/<n>-<attempt>-<id>` (one per finding's tests),
and `orbit timeline` shows a `review.repair-probe` line per probe tree, such as
"unit passed on the pre-repair tree without the tests named for findings:
COR-1", "unit passed on the repaired tree in the probe checkout: COR-1" and
"unit failed on the pre-repair tree with the tests named for the
finding (exit 1, 2 attempts): COR-1".

A review repair, once one goes, is also briefed every unresolved finding a
`REPAIR_REQUIRED` review of the tree raised, whatever its severity; what blocks
the tree does not change.

A blocking finding that was sent to repair from an earlier tree, is still open
on the current verified candidate and that no check confirmed (an "add tests"
finding whose test passes before and after the repair, say) gets one re-review
before it goes to repair again (ADR 0015, amendment of 2026-11-16). A fresh
reviewer session, of an independent provider that did not raise it while one is
eligible, is told the finding by id with the candidate's review packet and
answers only whether the defect is still present. It is no review of the tree:
it never approves it. Gone, the finding is dropped with the re-reviewer's
evidence (`review.finding-rereview.answer`, then `review.finding.rejected`) and
the tree is decided on its own reviews without it; when that leaves no open
finding and no approval, the tree gets one full fresh review (`review.fresh`),
whose APPROVE alone clears it. Still present, it goes to
repair within the budgets. A run asks one re-review per finding, at the cost of
a review round.

When every finding about to go to repair was in the previous review repair and
no implementer report since names a test for any of them (an implementer that
ended at its turn cap without a report names none), the run stops as
non-progress (`repair.non-progress`) naming the open findings, since only such a
test can close them and the same brief would end the same way; on a tree where
a re-review found one of them still present, the repair goes on once more. The
reviewed candidate passed verification, so the run ends `BLOCKED` and offers it
(see below), unless the run delivered a candidate.

`orbit repair <run-id>` hands the failure of a `BLOCKED` or paused run with FAIL
evidence to a repair. A run id that does not qualify is refused with the
reason. Given a description instead of a run id, it starts a new run with the
goal `Repair: <description>`.

Orbit Inquisition is not a command. The controller runs it for unclear goals,
weak evidence and repeated failures, and `/orbit:inquisition` runs it
interactively inside Claude Code. Questions it persists appear in
`orbit questions` and are answered with `orbit decide`. Without a run,
`/orbit:inquisition` records nothing in Orbit; it can end by writing its
decisions, unverified assumptions and remaining questions to a Markdown file
the person chooses, if they agree.

A choice the Inquisition will not make on its own (a decision it refused, a
hidden decision, sources of equal authority that disagree) is recorded in the
run's assumption ledger as `needs-decision`, and only a person settles it. A
run does not deliver or succeed while one is open: before delivery each entry
goes to a person, as CONTRACTING does for a needs-decision assumption. An entry
an inquiry raised together with questions to a person is settled by the
answer to one of them; every other open entry is named in one question
("Accept the decisions this run recorded without a person: as-..., as-...?"),
and the run blocks on it. `orbit decide <run-id> <question-id> accept` settles
each named entry for this run and `orbit resume` delivers; any other answer
keeps the run from success, and the way forward is a new run whose goal states
the decision: `orbit decide`, the closing line of `orbit resume`, `orbit
status` and the report say so, and the run's outcome lists the declined
question and its entries under `ledger_declined`.

### Where a run's result goes

Every run builds its candidate as a commit on a ref of its own, because that
commit is how evidence is bound to an exact tree (it is authored as
`Orbit <orbit@orbit.invalid>`). In `supervised` and `autonomous` mode, and
whenever `actions.commit` is false, nothing is delivered: when the run passes its
completion gate, the reviewed candidate commit is left on the local branch
`<repository.branch_prefix><run-id>` (default `orbit/<run-id>`) and the run
`SUCCEEDED` with "local branch; no external action in this mode". Your working
tree and current branch are not touched. The report calls it
"candidate commit (local, not delivered)"; "delivered commit" appears only when a
real delivery happened. Look at the result with `git log orbit/<run-id>` and
`orbit report <run-id>`. That branch is made only when the run is delivered: a
run that ended before then (blocked, exhausted) has none, and `orbit status` and
the report name `refs/orbit/<run-id>/candidates/<n>` instead, the ref that pins
its candidate (read it with `git log` as the branch); `branch` in their JSON
stays null until a branch exists, and `candidate_ref` carries the ref. In the delivery modes Orbit builds the delivery commit
on exactly the reviewed tree, pushes the task branch and opens a pull request
(draft by default).

A run that runs out (a budget, a cap, non-progress: anything that would end it
`EXHAUSTED`) while it holds a candidate that passed verification ends `BLOCKED`
instead, and offers that candidate (issue #169). A run that stops `BLOCKED` for
any other reason while it holds one offers it the same way (`decided: BLOCKED`
in the outcome), beside the block's own way forward, which a resume still
takes. A run that delivered a candidate, or pushed its delivery commit before
the delivery failed, offers none: its branch holds that commit. A run that
delivered ends `EXHAUSTED` as before: it has its pull request. A block on a
policy snapshot that no longer verifies offers none either. The
newest candidate whose standing evidence is PASS is the one offered. The outcome
reason says why the run stopped, then names the candidate (its number, commit
and ref, the checks it passed, and each open review finding with its review round,
severity and status), then the way forward: deliver it or discard it. The report
has a "Verified candidate" section and `verified_candidate` in `final.json` with
the same facts and two commands. `deliver_command`, run from the repository root,
pushes the candidate commit to `<repository.branch_prefix><run-id>` and opens a
draft pull request whose body, `.orbit/runs/<run-id>/verified-candidate.md`,
lists the checks it passed and every open finding, and says whether a review
approved it; it needs `gh`, and you run it, because Orbit did not deliver it.
Every value it takes from the policy (remote, branch, paths) is one shell word,
quoted where needed, `git push` reads its arguments after `--`, and a value
with a leading `-` is refused, so none can act as an option. `discard_command` is
`orbit cancel <run-id>`. Orbit never delivers such a candidate itself, in any
mode, and `orbit resume` would continue the run under the limits that stopped
it. The failure
class is the one the `EXHAUSTED` end would have had (ADR 0018), and
`orbit stats` counts these runs on their own as well.

### The final report

`orbit report <run-id>` prints `final.md`; `final.json` has the same content.
Its review table says, for each review session, who reviewed (an independent
review, or a same-provider one marked NOT independent with the reason; for a
Muse reviewer also the tier, why that tier and what it does not enforce, as
`tier`, `tier_reason` and `limitations` of `reviewer` in `final.json`), the
verdict, the number of findings, and how deep the session went: the tool calls
it made and the reasoning tokens it used, read from the provider's transcript
when it ends by the parser of the provider's family (`claude`, `claude-*` and
`claude_*` as Claude; `codex`, `codex-*` and `codex_*` as Codex), as
`review.depth` decisions (`tool_calls` and `reasoning_tokens` in `reviews` of
`final.json`, null when the transcript could not be read or its provider is of
neither family, never zero). A review
that made no tool calls is flagged `NO TOOL CALLS` and listed under residual
risks: it judged from the packet alone. The gate and the transition to delivery
say the same of a same-provider review (`independent_review gate: review
approved but it was same-provider review, not independent: ...`), never
"independent review cleared".

One-line views (the outcome, a gate reason, a finding in the residual risks)
cut long text at a word, ending in `...`; the whole text of every review
finding is in the report's Review findings section (`review_findings`). Several
criteria that share one reason (fail-before evidence that did not show the
change, say) are listed once under that reason.

### stats and gc

`orbit stats --refresh-deliveries` reads GitHub for PRs delivered by runs that **ended** in the requested window. Plain `orbit stats` shows the last observation. The service also refreshes with its scoped GitHub token, at most once per day per PR. Manual refresh uses your GitHub CLI login or token with read access to the PR, issues timeline and commits. Orbit contacts the repository in the delivery receipt. Local-only runs appear as `not-measured`; unreadable GitHub histories appear as `unknown` with a reason code.

The delivery section groups counts by Orbit version and by distinct implementation route. A run using two routes contributes to both route groups and once to the overall total. Merge rate divides all merges (including subsequently reverted ones) by merges plus unmerged closures. The edited and reverted shares use all merges as their denominator. A missing denominator is `null` in JSON.

Orbit checks the final PR head against the delivered commit, follows standard revert trailers on the merged base and checks linked, merged GitHub revert PRs. On a revert the refresh prints a local JSON draft under `.orbit/runs/retro-drafts/`. Review the draft before copying its record into the scorecard ledger. Refreshing never updates that ledger or changes model routing.


`orbit stats` prints success rate, cost, token and cache use, the pass rate and
cost per accepted task of each route, repair loops and
time to green for this repository, read-only. It also says why runs ended: a
count per failure class (`failure_classes` in `--json`), and pass rate and
spend per accepted task per Orbit version (`by_version`). Every run that ends
stores one class from the list in `schemas/failure-class.schema.json`
(`environment`, `check-misconfigured`, `gate-deadlock`, `awaiting-decision`,
`scope`, `budget`, `turn-cap`, `model`, `review-dispute`, `credentials`,
`cancelled`), a second one when it had two causes, and the Orbit version that
started it; a run that succeeded has no class. A run that waits for a decision
you give with `orbit decide` is `awaiting-decision`, apart from the gates
nothing can open (`gate-deadlock`). Runs that stopped holding a verified candidate (see
[Where a run's result goes](#where-a-runs-result-goes)) are also counted on
their own, in the header and as `runs.verified_undelivered` in `--json`. The rules are in
[decision 0018](decisions/0018-run-end-record.md). `orbit report` and `orbit
timeline` show the same fields for one run. Runs that ended before Orbit
recorded them show no class and version `unknown`. `stuck_sessions` counts the
worker sessions the guard hook ended as stuck, per role (see
[Stuck worker sessions](#stuck-worker-sessions)). `orbit gc` deletes the run
directories and worktrees of finished runs that ended more than
`retention.keep_runs_days` ago (`--keep-days 0`: every finished run now).
Database rows stay and `BLOCKED` runs are never touched. A run whose worktrees
are still there is released first, its unfinished work pinned in refs, and a run
whose release keeps a checkout is skipped with why. Use `--dry-run` first.
A pruned run keeps its record for `orbit status` and `orbit stats`, but `orbit
verify` and `orbit repair` refuse it with "its files were removed by orbit gc":
its policy, evidence and candidate are gone.
Runs that end `SUCCEEDED` or `CANCELLED` already remove their own worktrees, and runs that end `EXHAUSTED` or `IMPOSSIBLE` keep theirs until `orbit gc` removes them after retention; see
[retention](configuration.md#routing-and-retention).

`orbit gc` leaves the repository's toolchain dependency caches
(`<orbit home>/toolchains/<repo key>/`: the Go module cache, `CARGO_HOME`, the
pip, Maven, Gradle and NuGet caches the dependency install, or a package
install a person approved once, filled; ADR 0009)
alone, since every later run of the repository reads them. Remove that
directory to start clean (`chmod -R u+w` it first: Go writes its module cache
read-only); the next dependency install fills it again.

### Benchmark

`orbit bench` scores one Orbit version on a fixed set of goals and writes the
scorecard to `docs/scorecards/orbit-<version>-<tier>.json` in the Orbit source
checkout it runs from (`--out <dir>` writes it elsewhere). The file is stable
JSON, so two versions diff line by line. It needs the source checkout
(`examples/demo-app`, `tests/fakes` and the installed dependencies), not an
installed plugin.

```bash
orbit bench --tier lab                                  # the regression suite: fake providers, no model
orbit bench --tier lab --only advisory-finding-repaired # one scenario; writes no scorecard without --out
orbit bench --tier lab --without diagnosis              # the same scenarios with a stage off, compared
orbit bench --tier live --budget 40 --approved-by <owner> [--baseline] [--goal-baseline]   # spends money
```

- **lab**: one scenario per issue Orbit fixed (`src/bench/scenarios.ts`),
  replayed on the demo app with the fake providers and the real controller.
  Each row gives pass or fail, the state and failure class the run ended
  with, its attempts and its simulated spend. A failed scenario makes the
  command exit 1 and name it with its issue; CI runs the whole lab.
- **live**: the goals of `data/bench/live-goals.json` (`--catalog` for
  another file), each pinned to a commit of one of the owner's repositories
  where a real failure happened, with a held-out check: test files of the
  accepted fix laid over the tree the run delivered, and a command that must
  pass. A goal whose check does not fail on its commit and pass on the fix
  is invalid and excluded. Each goal runs three times (Orbit in `autonomous`
  mode, with the policy `orbit init` writes), and with `--baseline` three
  times more as one plain `claude -p` session; every result is kept. Each
  session works in a fresh repository that holds the pinned commit and its
  history only, with no remote, so the accepted fix is not in it; it
  is fetched only to grade. The report gives pass rate, cost per accepted task and time,
  and the difference to the plain session. It refuses to start without
  `--budget <usd>` (no default) and `--approved-by <name>`; each session is
  capped at an equal share of the budget.
- **--without <stage>** (lab): `diagnosis` (no verifier session; the repair
  brief is the failure records as they are) or `fail-before` (new tests are
  not run on the base revision). Scope, secrets and verification are gates
  and cannot be turned off.

Add `--goal-baseline` to compare with Claude Code's native `/goal` command
(Claude Code 2.1.139 or newer). Both baseline flags can be used together.
All selected arms share the approved budget equally across their trials.
Each uses the same public goal and starting commit, with the hidden tests
applied after the session. The JSON records the CLI version, reported models,
stop reason, measured cost when available, and the native evaluator's verdict
when its session transcript exposes one. A missing verdict is unknown. The
hidden grade is computed independently. The per-goal table counts how often
each arm passed in three trials and lists incomplete groups separately.

The headline of every scorecard is the false-done rate of its version: runs
reported done that were later found defective, over the runs reported done.
Record each one by hand in `docs/scorecards/false-dones.json`
(`--false-dones <file>` for another file); nothing is collected
automatically:

```json
[{ "orbit_version": "0.4.0", "trial_id": "goal-1#1", "ref": "https://github.com/QuintinBotes/orbit/pull/300", "found_by": "revert", "link": "https://github.com/QuintinBotes/orbit/commit/<sha>" }]
```

Match `trial_id` to a delivered row ID in the selected scorecard. A row ID in
`ref` also works. Multiple findings on one delivery count once. Unmatched
records appear separately with their evidence links.

`found_by` is one of `hidden-check`, `review-finding`, `reopened-issue` or
`revert`; a malformed record stops the bench instead of being skipped.

## Using the native /goal command

Claude Code has a native `/goal` command that keeps an interactive session
pointed at an objective. It is an optional aid for supervised work and Orbit
does not depend on it. It never decides that a run is done.

When it helps: after a supervised `/orbit:run` submit, while you stay in the
session and wait. The `/orbit:run` skill offers to set it. Set it to the run's
objective plus this exact evidence line, with your run id:

```
evidence: orbit status <run-id> reports SUCCEEDED
```

The controller is the completion authority. A run is `SUCCEEDED` only when the
controller has fresh passing evidence and an approving review of the same
candidate tree, and the evidence line above only reads that state. If `/goal`
says the goal is met while `orbit status` says otherwise, or a session believes
the work is done, trust `orbit status` and `orbit verify`. Do not use `/goal`
to bypass a `BLOCKED` run: answer the question with `orbit decide` and resume.

## Exports and published schemas

Other tools can read a run without reading Orbit's database (issue #178).

`orbit export <run-id> --otel` writes the run as OpenTelemetry traces: one
OTLP/JSON request on one line, the form a collector's `otlpjsonfile` receiver
reads and its OTLP/HTTP receiver accepts at `/v1/traces`, so no custom mapping
is needed. The trace has a root span for the run (`orbit.run.id`,
`orbit.run.state`, `orbit.run.mode`, `orbit.version`, `orbit.failure_class`)
and one `invoke_agent <role>` span under it per worker, with:

| Attribute | Value |
|---|---|
| `gen_ai.operation.name` | `invoke_agent` |
| `gen_ai.provider.name` | `anthropic` (Claude), `openai` (Codex), `meta` (Muse) |
| `gen_ai.agent.name`, `gen_ai.agent.id` | the worker's role and id |
| `gen_ai.request.model` | the model the worker ran |
| `gen_ai.usage.input_tokens` | every prompt token, cached ones included |
| `gen_ai.usage.output_tokens` | output tokens |
| `orbit.cost_usd`, `orbit.cost_source` | the cost and whether a provider reported it or Orbit estimated it; a cost no one measured is absent and `orbit.cost_source` is `unavailable`, never 0 |
| `orbit.attempt`, `orbit.worker.state` | the attempt it served and how it ended; a failed or lost worker is an error span with `error.type` |

The GenAI conventions are still in development, so the export pins one
release, the OpenTelemetry semantic conventions **1.37.0**, and names it in
every `schemaUrl` (`https://opentelemetry.io/schemas/1.37.0`). Moving to a
later release is a deliberate change. The export never includes prompt or
source text: no goal, no message, no worker error (which can quote provider
output), only ids, roles, models, counts, states and times. There is no option
to include them.

Orbit's own documents have published, versioned JSON Schemas in `schemas/`.
Each document names its version in its `schema` field; removing or retyping a
field makes a new version and a new schema, while a nested object may gain a
field within one.

| Document | Schema | Version |
|---|---|---|
| The run report: `final.json`, `orbit report --json` | `schemas/run-report.schema.json` | `orbit.final/1` |
| The spec check result: `orbit spec check --json` | `schemas/spec-check.schema.json` | `orbit.spec-check/1` |
| The benchmark scorecard (issue #172) | `schemas/scorecard.schema.json` | `orbit.scorecard/1` |

## Release mode safeguards

`orbit run --mode release` is the only way Orbit merges or deploys, and each
needs its own action: `actions.merge` and `actions.deploy_production`. The
safeguards:

- `release` must be configured (not null), and `actions.merge` or
  `actions.deploy_production` must be true. Deploy needs at least one
  environment with `allowed_branches`.
- Merging requires green CI for the checks in `release.merge.require_checks`
  and an approving review of the exact tree. The merge, like every external
  action, is recorded as intent, executed, then recorded as a receipt, and a
  lost response is looked up rather than repeated.
- `delivery.pull_request` defaults to `draft`, and a draft cannot be merged.
  With `release.merge.mark_ready: true` (the default) release mode first marks
  the pull request ready for review as its own ledgered action, then merges.
  Set it to `false` to refuse to merge a draft instead.
- If the base branch moved, Orbit rebases the task branch only when
  `actions.rebase_task_branch` is true (default false). Otherwise the run
  blocks and asks you.
- `orbit run --mode release --environment <name>` names the one environment the
  run deploys to. Without it, a release deploys every environment in
  `release.environments` that the deployed branch is allowed for, in profile
  order, and reports the rest as skipped. With it, only that environment
  deploys, and the run is refused when the name is not defined (at the command,
  before any run exists, and again at the intake gate) or when
  `allowed_branches` does not cover the branch the deploy comes from (the base
  branch with a merge, else the task branch). The branch check happens before
  the merge, so a refused environment leaves the pull request open. The name is
  stored on the run and in the contract as `delivery.environment`, and an
  amendment cannot change it; `--environment` needs `--mode release` and is not
  an option of `orbit repair`.
- A deploy runs the environment's `deploy_command` (an argv, never a shell)
  only from an allowed branch, with `require_ci_green` honoured, inside the
  timeout and the environment's `network_hosts`. If the outcome is unknown,
  for example the command timed out, Orbit never repeats it blindly. When the
  environment has `verify_command` (a trusted argv that reports whether the
  deploy took effect), Orbit runs it to reconcile the unknown deploy. Without
  one the run blocks for you to decide.
- `orbit release resolve <run-id>` settles a deploy that is still unknown.
  With no flag it runs the environment's `verify_command` in a checkout of the
  deployed commit (exit 0 means deployed, exit 1 means not deployed, anything
  else leaves it unknown and changes nothing). `--deployed` records that you
  found the deploy took effect, so it is adopted and never run again;
  `--not-deployed` records that it did not, so the next release attempt may run
  it once. `--environment <name>` picks one when several are unresolved.
  Models and workers cannot resolve a deploy. Continue a blocked run with
  `orbit resume <run-id>` afterwards.
- Workers never hold `GH_TOKEN` or deploy credentials. Only the controller acts.

## Resource limits per isolation provider

| Limit | `sandbox-runtime` | `container` | `none` |
|---|---|---|---|
| Wall time | process group killed at the timeout | killed at the timeout | killed at the timeout |
| CPU seconds (`isolation.limits.cpu_seconds`, default 3600) | `ulimit` inside the sandbox | `docker --ulimit` | `ulimit` |
| Processes (`max_processes`, default 2048) | `ulimit -u`, per user id | `--pids-limit` and `--ulimit` | `ulimit -u` |
| Largest file written (`max_file_mb`, default 2048) | `ulimit` | `docker --ulimit` | `ulimit` |
| Memory (`memory_mb`, default 4096) | resident-memory watchdog on the process group | container memory limit (`isolation.container.memory_mb`) | not enforced |
| Network and filesystem | allowlists, write confinement | no network, container filesystem | none |

Set a limit to `null` to turn it off. `max_processes` counts every process of
your user id, so keep it well above what the account already runs. The
sandbox-runtime memory limit is a watchdog, not a kernel cap: it samples the
group's resident memory and kills the group when it exceeds the limit, so a
fast allocation can overshoot before it is caught. Use `container` when you
need a hard memory ceiling. When limits are set and no `bash` is found, a
command is refused rather than run without them. Set
`isolation.require_resource_limits: true` to have Orbit refuse a run at
preflight, and `orbit doctor` fail, when the provider cannot enforce a limit
that is set (today only `memory_mb`: `sandbox-runtime` and `none` cannot hard-cap
it, `container` can when `container.memory_mb` is no higher); the message
names the limit and the fix. `none` is refused in
autonomous modes unless `isolation.allow_unisolated` is true.

## Timeline

`orbit timeline <run-id>` is the reading copy of a run: one line per
significant step, in the order it happened, with the local time:

```
12:01:11  route     implementation -> claude/claude-sonnet-4-6 (high): implementation starts at the sonnet tier
12:02:02  check     unit-tests FAILED (exit 1) on candidate 1 in 5s; fingerprint fp-mul-undefined
12:02:05  verdict   candidate 1 FAIL: failing checks: unit-tests
12:02:09  route     implementation: escalated claude/claude-sonnet-4-6 -> claude/claude-opus-4-8 (high): repeated failure ...; evidence: chk:unit-tests, cand:1
12:03:46  review    round 1 APPROVE by codex/gpt-6.1-sol on candidate 2 (1 finding: 1 low)
cost so far: $1.17 charged to the cost budget (the figure the cost cap is checked against): $0.17 reported by providers (2 sessions) + $1.00 at conservative ceilings for 1 session that reported no cost and could not be priced (implementer w-impl-2)
```

It reads only durable state (the events, the decisions and the worker and usage
records), so it gives the same answer whether a controller is running or not.
The category column says what kind of step a line is: `state` (every transition
with its reason), `route` (routing decisions; an escalation or down-route names
both models and the evidence and signals that justified it), `attempt`,
`worker`, `candidate`, `check`, `verdict` (the verification verdict of a
candidate), `review` (round, verdict, reviewer and findings), `question` (when
asked, when answered and by whom), `delivery` (each action's intent, execution
and outcome), `policy`, `cost`, `budget`, `recovery` and `error`. An event the
timeline has no wording for is still shown, as its type and data.

The last line is the cost so far, the same spend line the report and
`orbit status` give. The first figure is what the budget ledger has charged,
which is the figure the cost cap is checked against. After the colon is what it
is made of: what the providers reported, what Orbit estimated from tokens for
sessions that reported no cost, and the conservative ceiling charged for each
session that could not be priced, so the charge can be higher than what was
reported; each session no provider measured is named by role and worker. It
also says how much was spent before PLANNING (charged when the budget was
created) and any spend the budget did not charge. Before PLANNING creates the
budget nothing is charged, and the line gives the spend so far and why it is
not charged: PLANNING has not completed yet, the run blocked before it did (the
spend is charged if the run is resumed), or the run ended before it did (the
spend is never charged). A run started before 0.3.1 gives its figures as
recorded and says it is accounted under the rules of the version that started
it.

- `--follow` (`-f`) keeps printing new steps until the run reaches a final or
  BLOCKED state (a blocked run waits for a decision, not for more output) or
  you interrupt it. With `--json` it prints one JSON object per step per line.
- `--last <n>` shows only the last n steps (and, with `--follow`, starts there).
- `--all` adds housekeeping events: heartbeat progress, lease bookkeeping,
  planned checks and workers.
- `--json` prints `{ run, entries, cost }`. Each entry has `at` (epoch
  milliseconds), `time` (ISO 8601 UTC), `category`, `kind` (the event type or
  decision kind), `text`, `event_id` and `data` (the structured facts behind the
  line). Times are shown in the local time zone in text and in UTC in JSON.

`orbit logs` stays the raw output (controller log lines and worker transcripts);
`/orbit:status <run-id>` shows the status and then the last steps of the
timeline.

## Logs

```bash
orbit logs <run-id>                 # tail of the controller and every worker, redacted
orbit logs <run-id> --follow
orbit logs <run-id> --workers
orbit logs <run-id> --worker <worker-id> --lines 500
```

Files on disk:

- `~/.orbit/logs/controller.jsonl`: the controller log, shared by every run.
- `~/.orbit/logs/<label>.out.log` and `.err.log`: the service's stdout and stderr.
- `<repo>/.orbit/runs/<run-id>/`: the frozen policy, contract, evidence, the final
  report (`final.md`) and `workers/<worker-id>/` with prompt, log, exit record and result.
- `~/.orbit/worktrees/<repo-hash>/<run-id>/<worker-id>`: worker checkouts, outside
  the repository on purpose. A run that ends `SUCCEEDED` or `CANCELLED`
  removes its worktrees (a `worktrees.released` event records what was removed, where each unfinished edit was pinned, and
  each checkout kept with why); a run that ends `EXHAUSTED` or `IMPOSSIBLE`
  keeps them (a `worktrees.retained` event names each) until `orbit gc` removes
  them after retention. The unfinished work of every implementer
  checkout (edits, and commits made in it that no ref holds) is pinned first:
  the run's worktree as a candidate, a parallel unit's under
  `refs/orbit/<run>/unsaved/<worker>` (`git checkout <ref>` to continue from
  it). A checkout whose work could not be pinned is kept, and so is one a worker
  may still be writing in (its stop was not confirmed) or a check may still run
  in, until a later controller start confirms the worker stopped or closes the
  check. The report's next action names both. A release a crash cut short is
  finished by the next controller start, and `orbit gc` pins and releases a run
  before it removes anything, and skips a run whose release keeps a checkout. A
  run that is `BLOCKED` or paused keeps its worktrees until it is resumed to an
  end or cancelled (`orbit cancel <run-id>`); `orbit gc` does not remove them.

`<repo>` is the working tree Orbit was started in. Inside a linked worktree
(`git worktree add`) that is the worktree, not the main working tree: its
branch, its cleanliness and its own `.orbit/` config and state. The exclude
rules `orbit init` adds go to the shared `.git/info/exclude` and apply in every
worktree of the clone. That file lives in the common git directory (the main
checkout's `.git`), outside the worktree, because git reads no other exclude
file; Orbit keeps it there on purpose, since one write covers every worktree and
nothing is committed. In a linked worktree `orbit init` names the file and says
that every worktree of the clone shares it, whether it added the rules or found
them already there, and `orbit init --json` reports `exclude_file` with its
`path` and `shared_across_worktrees` (`true` in a linked worktree, `false` in a
normal checkout; `exclude` keeps its `path` and `added`).

Logs are redacted before they are stored. Add patterns of your own with
`retention.redact_patterns`.

## Pause, resume, cancel

```bash
orbit pause <run-id>      # durable; workers keep running and are collected on resume
orbit resume <run-id>
orbit cancel <run-id>     # durable, works for blocked and ownerless runs; --wait <seconds>
orbit tell <run-id> "use the existing date helper"   # a note for the next worker session
```

Each request is written to the state database first, so it survives a
controller restart. After a durable cancel the run can only reach `CANCELLED`.

A `BLOCKED` run names its reason: an open question, an expired credential, an
unavailable mandatory reviewer, an unauthorized action. Answer questions with
`orbit questions <run-id>` and `orbit decide <run-id> <question-id> <answer>`,
repair the environment (`orbit doctor`), then `orbit resume <run-id>` (add
`--foreground` when no service is running, or nothing drives the run). An
`Approve` answer to a contract amendment applies the amendment to the contract
at once and invalidates the evidence it affects, so a resumed run verifies the
candidate again before it is reviewed; `Reject` closes the amendment and leaves
the contract unchanged. `resume --force` continues even though material
questions are open; use it knowingly.

**Telling a running run something.** `orbit tell <run-id> <text>` (or `-` to
read the text from stdin) records a note from you as an `owner.note` decision,
with `--by` (your user name by default) and the time, on a run that has not
finished. Every planner, implementer, verifier and reviewer session that starts
after it carries every note, oldest first, in an "Owner instructions" section
at the end of its prompt; a session already running is not interrupted. A note
changes nothing else: the frozen policy (scope, protected paths, checks,
network, budgets and delivery) stays as it is, so a worker that acts on a note
outside it is denied as before, and a note on a `BLOCKED` run does not answer
its questions (`orbit decide` does). `orbit tell <run-id> --criterion
"<statement>"` adds a mandatory criterion instead, through the contract
amendment path, recorded as approved by you: it cites the contract's required
checks, invalidates the run's evidence like any amendment, and the run cannot
deliver until the criterion has its own proof. That proof, a test that fails
before the change and passes after it, relies on `verification.fail_before:
required` (the default); under other settings the criterion can be met by
checks that already pass. It can only add a criterion,
never remove or weaken one, and needs a run that has a contract. A finished run
refuses both and changes nothing, and so does a worker process. Notes show in
`orbit status`, `orbit timeline` and the final report under decisions,
redacted. A note cannot be given from a pull request comment: a `/orbit tell`
line there is ignored and recorded as `remote.tell.ignored`.

**A block that comes from the frozen policy cannot be cleared by resuming.** A
run keeps the policy it started with, so editing `.orbit/config.yaml` does not
change it and resuming would block again. When the reason is one of these, it
says so and names the setting: a provider that is not
`data_policy_eligible`, a `providers.<id>.model` the provider does not offer or no
qualified review model, `scope.allowed_paths` that leave nothing a worker may
change, an isolation provider of `none`, a mode that differs from the policy's,
an invalid configuration or a policy snapshot that no longer matches its hash.
`orbit resume` then refuses (exit 5) instead of looping. The way forward is: fix
`.orbit/config.yaml`, `orbit cancel <run-id>`, and start a new run with `orbit
run`. If what you fixed is outside the policy (for example `orbit models
refresh`, which updates the model catalog rather than the policy), `orbit resume
<run-id> --force` continues the same run. A misconfigured check (ADR 0010) is a
frozen-policy block too, but its reason and the refusal name only a new run,
which clears it whatever the cause: a forced resume runs the same command
again, so it blocks again unless the tool changed outside the policy (a plugin
installed).

A missing target the contract does not name (ADR 0010, below) is a frozen-policy
block as well, and `orbit resume` refuses it, but its reason, the refusal, the
foreground summary and the notification do not say "fix the config": the config
is the cause in one of three cases. They give the advice by cause, and a new run
in every case, because CONTRACTING reads the baseline PREFLIGHT recorded, so even
a forced resume reads it again and blocks again.

A run that is `BLOCKED` on an environment failure (a mandatory check that fails
on the candidate as it failed on the base revision, with a sandbox or
environment denial in its output) spent no repair attempt. Its reason names the
check and offers two ways forward. Fixing the environment or the check
definition means a new run, because the run's policy and recorded check results
are frozen. Approving the baseline exception with `orbit decide <run-id>
<question-id> Approve`, then `orbit resume <run-id>`, carries this run on: the
failure is accepted as recorded, and the next verification judges the recorded
check results under the amended contract.

PREFLIGHT first classifies every mandatory check that already fails on the base
revision ([ADR 0010](decisions/0010-base-failure-classification.md)):

- **Misconfigured check.** The tool the check's command runs rejected that
  command line itself (`MSBUILD : error MSB1008: Only one project can be
  specified.`, an unknown switch outside `dotnet test`, `go x: unknown
  command`, cargo's unexpected argument). The run ends `BLOCKED`
  at PREFLIGHT with the check, the tool's error line and the config key,
  `checks.<id>.command`. The command is in the run's frozen policy, so `orbit
  resume` refuses: correct the command and start a new run.
- **Missing target.** The check's command names something the base revision
  does not have: no project for `dotnet build` or more than one, `npm error
  Missing script` for the script it runs, pytest's `file or directory not found`
  or `unrecognized arguments` with exit 4 (an option of a plugin not installed
  yet), `dotnet test`'s unknown switch (a test platform's option), a
  dotnet or cargo command nothing provides yet, a script of the repository the
  shell cannot find. The goal may be to create it, so the run goes on to
  CONTRACTING. When the contract names the check as the proof of a criterion,
  its question is withdrawn (`baseline.expected-to-flip`) and the check has to
  pass on the candidate; when it does not, the run ends `BLOCKED` there as a
  misconfigured check, before the contract is written or any other check's
  question is settled against it, with advice of its own by cause: a goal meant
  to create the target says so in a new run; a target a tool provides that is
  not installed or restored yet (a cargo plugin, a dotnet local tool, a pytest
  plugin) needs a new run once it is; a wrong command is corrected in `checks.<id>.command`. Each needs a
  new run, because CONTRACTING reads the baseline PREFLIGHT recorded, so
  `orbit resume` would read the same failure.
- **Environment failure.** The sandbox or the host refused the check something
  before it ran anything of the repository: a filesystem operation outside its
  checkout (EPERM, EACCES, EROFS), a socket in the tool's own startup (MSBuild's
  `MSB1025` on `SocketException (13): Permission denied`), a .NET named pipe
  under `/tmp` (an MSBuild worker node the runner stopped the check for, or
  `dotnet format`'s build host; fix: `-m:1` on a dotnet command that hands its
  arguments to MSBuild, while `dotnet format` takes none and, with SDK 9 and
  later, only `dotnet format whitespace --folder` runs in the check sandbox, and
  on macOS not even that in a run's layout, so it runs in CI; ADR 0009,
  addendum), a connection the sandbox's network proxy refused,
  NuGet's HTTP client that could not start in the sandbox, or NuGet's restore
  that could not establish the SSL connection (macOS: fill the cache outside
  the sandbox, `checks.dotnet-packages`); or it could not
  execute at all, a program its command runs that is not installed where it
  runs (exit 127) or that the sandbox does not let it start (exit 126,
  "Operation not permitted": a program in the repository or in the folder that
  holds it and its sibling projects, both of which the check sandbox denies, see
  [Tool environments](configuration.md#tool-environments)) included. The run
  ends `BLOCKED` at PREFLIGHT with the first error line and a fix, and no
  baseline exception is offered; fix the environment and `orbit resume
  <run-id>`, which runs those checks again. When the fix is a change to a
  check's definition (`-m:1` on its command, a `dotnet format` check removed or
  reshaped, a host in its `network_hosts`, a program moved out of the
  repository), the reason, the closing line, `orbit status` and the report say
  to cancel the run and start a new one instead, because the run keeps the
  policy it started with and a resume would run the same check again.
- **Pre-existing failure.** Everything else: a failure of the repository's code.

Only a usage error the check's own command prints counts: its program (after a
leading env assignment, `env`, an npx-style runner or `python -m`) is the tool,
the command is not a shell chain or pipeline, and what the error names is what
the command names. `npm test` whose script runs a missing `npm run lint` or
`cd client && npm test` in a package with no test script (npm's `> acme@1.0.0
test` banner shows it ran the check's own script), `dotnet restore && npm test`,
and `dotnet run --project build/...` whose program
prints `MSB1008` stay pre-existing failures: that is code of the repository.
None of the first three categories is recorded as a pre-existing failure, and none is ever
accepted as a baseline exception, whoever approves it and however (`orbit
decide`, a remote answer): a check that never tested anything, or whose target
does not exist, would let a run pass. `orbit timeline` names each check's
classification and first error line. The rule is conservative: it needs the
tool's own usage-error signature or a denial only the environment produces, and
output that shows a compile error or a failing test (one whose assertion says
"permission denied" included, and Microsoft.Testing.Platform's and xunit's
reports, `failed X (12ms)`, `failed: 1`, `[FAIL]`) always stays a pre-existing
failure. On a candidate, the denials ADR 0010 added count only when the same
check showed the same one on the base revision; a denial the change brings goes
to repair. Since PREFLIGHT blocks on any base-revision environment failure, a
run that reaches VERIFYING has none recorded, so today those denials always go
to repair on a candidate, as does a restore failure MSBuild counts in "N
Error(s)".

A check the contract requires that the policy does not mark mandatory (a
criterion cites it as proof) is not among PREFLIGHT's. It is run on the base
revision at PLANNING, before any attempt, and one a contract amendment adds
later at VERIFYING, before the candidate is judged (a baseline amendment,
[ADR 0012](decisions/0012-contract-checks-and-judged-trees.md); the
`baseline.amended` decision and `amendments` in `baseline.json` record it).
It is classified and blocks as above, at the step that ran it, with a reason
that says the contract requires it; after an environment fix `orbit resume`
runs it on the base revision again. So `mandatory: false` does not make a
check that cannot run in the sandbox harmless: remove such a check, as `orbit
doctor` says. A repair attempt that ends on a tree an earlier attempt produced,
judged `FAIL` exactly as before, ends the run `EXHAUSTED` as non-progress at
once (`repair.non-progress`), not after more diagnoses and attempts on the same
tree, unless its session stopped before it finished (max turns, a timeout) or
a person resumed the run or asked for the repair with `orbit repair` since.

A candidate scope inspection denies for paths outside the authorized scope
(not a policy violation, whatever else the denial lists) is not left for the
implementer to revert. Before the next attempt, Orbit restores each of those
paths to the base revision in the implementer's worktree with git, removing a
file the base does not have; in-scope edits stay, the candidate itself keeps
the change, and the repair brief and a `repair.scope-restore` decision name the
paths. The run ends `BLOCKED` instead, naming the paths:

- when a criterion needs one of them (a test the contract maps to it; not a
  `keep` criterion's test the base already has, and not a path only the
  planner's output names, which is restored like any other). Nothing is
  restored and no repair attempt is spent (`repair.scope-needed`). The run's
  scope does not change, so cancel it and start a new run that covers the path;
- when a repair ends on the denied tree again, judged as before, also when the
  candidate is over the size limits too;
- when a repair writes again any of the paths Orbit restored before it, even
  on a new tree (a rebuilt bundle differs each time, and a content-hashed one
  names its files differently).

In both cases, while the run's attempt allowance has room, `orbit resume
<run-id>` restores the paths and tries once more; the block says whether it
does.

The paths come from the candidate's scope inspection, read against the scope as
it is now: a path an approved contract amendment has since allowed is kept.

A protected-path denial is a policy violation: it blocks as before, and
nothing is restored until a person resumes the run.

PREFLIGHT asks the baseline-exception question for every pre-existing failure
and every missing target. When the goal is to make that check pass (the
contract's criteria name the check as their proof), the failure is expected to
flip and the question is withdrawn with a `baseline.expected-to-flip` decision.
A pre-existing failure whose output shows a sandbox refusal (EPERM, "operation
not permitted", an `srt` violation line) keeps its question even then, because
making the check pass cannot fix a refused operation, and any question still open
when a run `SUCCEEDED` is withdrawn, so a green run does not list one.

A run that is `BLOCKED` because a mandatory check could not execute (the UI
application or a check's process was killed by a crash signal before it printed
anything, or the runner could not start the check) also spent no repair attempt.
Its reason names the check, the cause and the log (the application's
`app.log` under `evidence/<n>/ui/app/`, or the check's log). There is no
baseline exception to approve, because the check never ran: fix the
environment (`orbit doctor` checks the isolation provider and its limits) or the
check definition, then start a new run.

## Spend requests

A run that money stops (its charged cost reaches the cap, or its next session
cannot be funded from what is left, once something is charged) waits `BLOCKED`
on a question that names
what it spent, the cap, the amount it asks for (its original cap) and the new
total. Only a person answers it:

- `orbit decide <run> <question> approve` raises that run's cap, removes the
  spend file and releases the block; a service, or `orbit resume <run>
  --foreground`, carries it on.
- `orbit decide <run> <question> refuse` ends the run `EXHAUSTED` (or offers a
  verified candidate it holds) and removes the file.
- `orbit cancel <run>` removes the file too.

Only an answer to the request the run is waiting on releases it: running an
old approve line again changes nothing and says so.

With remote answers on (`notifications.remote_answers`), a spend request is a
question like any other: a collaborator with write, maintain or admin
permission on the repository may approve or refuse it with
`/orbit answer <question> approve` on the run's issue or pull request, and the
answer is recorded with its author and comment (the owner's decision, #289).
Anyone with less permission, and any bot, is refused. To keep spend to your
own terminal, leave remote answers off.

Any other answer is rejected, and `orbit resume --force` without an approval
blocks again before a session starts. The request is also written to
`${XDG_STATE_HOME:-~/.local/state}/stack/inbox/spend/<id>.json` (mode 0600, in a
folder of mode 0700) as `{title, usd, tradeoff, recommendation, command, at}`,
where `usd` is the new total. The controller takes `XDG_STATE_HOME` from its own
environment, so a service uses the one it was started with. Evaluation replays
never ask: they end at their cap.

## Notifications and remote answers

Orbit tells you when a run ends (`SUCCEEDED`, `BLOCKED`, `EXHAUSTED`,
`IMPOSSIBLE`, `CANCELLED`) and when it raises a question a person must answer,
through the channels in the `notifications` section of the policy
([configuration](configuration.md#notifications)): a desktop notification
(Linux `notify-send` only, on by default; skipped on macOS, where the webhook
is the way to get an alert), a webhook, and a comment on the run's pull request
(or on the linked issue). Each notification is sent once; a run that is resumed and blocks
again is announced again. A notification says only the run id, its state, a
short reason, the next action and the open question ids; never code, diffs,
secrets or log excerpts. For a block that comes from the frozen policy the next
action is to read `orbit report <run-id>`, not to resume: resuming alone would
only block again. Delivery failures are recorded as events
(`notification.failed`, visible in `orbit logs`) and never change the run.
`ORBIT_NOTIFICATIONS=off` turns every channel off, for CI and test suites.

```bash
orbit notify test     # desktop: sent (notify-send) / webhook: skipped (...) / ...
```

**Remote answers.** With `notifications.remote_answers.enabled`, an open
question of a `BLOCKED` run can be answered from GitHub: comment on the run's
pull request, or on the issue `remote_answers.issue` names, with a line that
starts with

```text
/orbit answer <question-id> <choice>
```

where the choice is an option label (`A`, `Approve`) or, for an ordinary
question, free text. Approval questions (contract amendments, baseline
exceptions) take only their option labels. A comment counts only when the
GitHub API says, when Orbit reads it, that its author has `write`, `maintain`
or `admin` permission on the repository; `triage`, `read`, no access, a role
Orbit does not know, and bot accounts are refused, and nothing written in the
comment counts as permission. The question must be one of that run's and still
open. Everything else is ignored and recorded as `remote.answer.refused` with
the reason. An accepted answer is recorded exactly like `orbit decide`, by
`github:<login>`, with the comment URL, author and permission in the decision.
A `/orbit tell` line is not accepted from a comment, whoever writes it: it is
ignored and recorded once as `remote.tell.ignored` (use `orbit tell` at a
terminal).

The service reads the comments of each `BLOCKED` run with open questions every
`remote_answers.poll_seconds` (default 120) through `GH_TOKEN`, and resumes the
run once no material question is open, unless its block came from the frozen
policy. Without a service, `orbit resume <run-id>` reads the comments first and
says what it recorded or ignored. The token needs read access to issues and
pull requests (and write access for `github_comment`); a collaborator
permission is read through the same token.

## Heartbeats and the watchdog

Each controller registers itself and publishes a heartbeat every 5 seconds. A
run is held by one owner lease with a 60 second lifetime, renewed on every
tick. `orbit status` shows the heartbeat age and the last-progress time per run.

The watchdog tells a stalled run from a busy one using last-progress time,
worker log activity, the output of the run's running checks and fail-before
probes (a probe that has written nothing yet counts from its start), the time
its latest check ended (between two checks of a long baseline none is running),
step age and controller heartbeats. A check that hangs is still bounded by its own
`timeout_seconds`. Each fail-before probe attempt also has started and finished
lines on the timeline, so a long VERIFYING step shows what is running. Defaults: a run with
no progress for 10 minutes is reported as stalled; a controller heartbeat older
than 90 seconds is stale; a step that outlives its timeout (for example 60
minutes for `IMPLEMENTING`, 15 for `RECOVERING`) is abandoned, its workers are
stopped, and the run moves to `RECOVERING`. The watchdog never steals a lease:
a dead controller's leases expire on their own, and the next controller takes
them over.

### Stuck worker sessions

A worker session that loops prints, so the watchdog sees it as busy. Orbit's
guard hook stops it instead, from the tool calls the session's transcript
records, with no model asked
([decision 0024](decisions/0024-stuck-sessions.md)):

- the same call (tool and input) run 4 times in a row with the same result is
  denied the fifth time as `Orbit stuck (repeat)`, with what to do instead;
- two calls that alternated for 6 cycles with unchanged results are denied the
  same way, as `Orbit stuck (alternation)`;
- a call the hook already denied is denied again as `Orbit stuck
  (denied-retry)`: "already denied, final";
- the third denial in a row ends the session (`Orbit stuck, session ended
  (<pattern>)`).

A successful Edit, Write or NotebookEdit resets the count, so reading a file
again or running a check again after an edit is not a repeat. The limits are
fixed, not configured. A session ended this way is recorded with end reason
`stuck` and a `worker.stuck` event naming the pattern, and `orbit stats`
counts stuck sessions per role. An implementer session stopped as stuck is not
an attempt of its own: one more session of the same attempt continues in the
same worktree, told the pattern. A second stuck session in the same attempt is
verified like any other ended session. Codex and Muse sessions run no Orbit
hook, so this applies to Claude sessions only.

## Recovery behaviour

A worker or check is a detached process that records itself in files, so a new
controller can tell from files and the process table whether it is running,
finished or lost, without starting a duplicate. On start and on lease takeover
the controller:

- takes the lease of every run whose owner is gone;
- moves a run whose owner died mid-step to `RECOVERING`, spending one of
  `recovery_attempts` (default 3), or to `EXHAUSTED` when none are left;
- reattaches to running workers, collects the results of finished ones, and
  marks lost ones, with a bounded restart;
- reconciles external actions from the action ledger: each commit, push and pull
  request is recorded as an intent before it happens and a receipt after, so a
  lost response is looked up rather than repeated.

Resuming a run that blocked on a worker failure you have since fixed (a login,
a broken provider wrapper) starts a fresh series of attempts for that worker
instead of replaying the stored failure. Each such restart spends one of
`recovery_attempts`, so a loop of resumes is bounded, and with none left the
run ends `EXHAUSTED`, or `BLOCKED` when it holds a verified candidate (issue
#169). A foreground `resume` after `kill -9` of the controller
does not wait for the dead controller's lease to expire: when the owner is a
controller of this machine whose process is gone, the lease is expired for you
and recorded as a takeover.

Workers outlive the controller: they run in their own session and process
group, and the systemd unit uses `KillMode=process`. Orphans are terminated by
reconciliation when their run is terminal or cancelled. Expired credentials
block a run; they are never retried.

## Upgrading the state database

The state database is `<repo>/.orbit/state.sqlite` (WAL mode), with
`knowledge.sqlite` beside it. Schema migrations run automatically, in order,
when Orbit opens the database, and the applied count is stored in
`PRAGMA user_version`. `orbit doctor` shows it as `schema version N/M`.

Before upgrading an existing schema, Orbit checks for unexpired run leases
inside the same `BEGIN IMMEDIATE` transaction. Orbit refuses migration if any
lease is unexpired and leaves `PRAGMA user_version` unchanged. The error names
every run and owner. Let those runs finish, stop them, or use the same Orbit
version that is driving them until their leases end. Expired leases from
crashed controllers do not block migration. A fresh database migrates as before.

To upgrade:

1. `orbit service uninstall` (or stop foreground runs). Runs and workers keep their state.
2. Copy `.orbit/state.sqlite*` and `.orbit/knowledge.sqlite*` somewhere safe. Copy all
   files that match, including the `-wal` and `-shm` files, with no controller running.
3. Install the new Orbit, then run `orbit doctor`. The service definition
   starts the launcher `~/.orbit/bin/orbit`, not the bundle, and any `orbit`
   command run from a new version of the same plugin repoints the launcher at it, so the service
   needs no reinstall. `orbit service status` shows the bundle the launcher runs
   and says when it is missing. A running controller keeps the old bundle until
   it restarts; `orbit service install` restarts it at once.

A database written by a newer Orbit is refused with "database is at schema
version N, newer than this Orbit"; upgrade Orbit rather than editing the file.
There is no downgrade: restore the backup.

### Baseline reuse between runs

Runs on the same machine share a completed baseline for the same repository, base commit, effective frozen policy, isolation provider and set of checks. A concurrent run waits for the measurement. If its producer exits or the saved measurement is incomplete, pruned or damaged, Orbit measures again. Retention of the producing run also governs its saved baseline and logs.

The consuming run's baseline records both policy snapshot hashes, and its final report names the measuring run. Each run still installs its own working dependencies. When dependency auditing is enabled, Orbit refreshes the registry audit for the consuming run.
