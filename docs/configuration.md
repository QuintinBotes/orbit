# Configuration

Orbit is configured by one file, `.orbit/config.yaml`, created by `orbit init`
from `templates/config.yaml`. The authoritative description of every key is the
JSON Schema in `schemas/config.schema.json`; the template carries a comment for
each setting.

The file is trusted input. At run start Orbit validates it, applies defaults,
and freezes the result into `.orbit/runs/<run-id>/policy.json`, read-only and
hashed. Editing the file never changes a run in progress. `orbit policy show
<run-id>` prints the frozen policy and verifies its hash. Unknown keys, wrong
types and contradictory settings are errors, all reported at once. Validate
with `orbit doctor`. Workers can never edit this file: it is a built-in
protected path.

## policy_examples

Use `policy_examples` to check an expectation against the resolved configuration whenever Orbit loads it. Each example accepts exactly one of `command`, `read`, `write` or `host`, and an `expect` value of `allow` or `deny`. Give examples a name for the doctor and run diagnostics. Path and shell examples are evaluated from the repository root, using the current filesystem.

```yaml
policy_examples:
  - name: read-project-manifest
    read: package.json
    expect: allow
  - name: delivery-belongs-to-controller
    command: git push
    expect: deny
```

## mode

```yaml
mode: autonomous
```

| Mode | Behaviour |
|---|---|
| `supervised` | Ask for material decisions and unauthorized actions. |
| `autonomous` | Do preauthorized work; resolve reversible, low-risk ambiguity. Never pushes: the result is a local branch. |
| `autonomous-delivery` | Also commit, push a task branch, open a pull request, observe and repair CI. |
| `release` | Also merge and deploy, each only when its action is true. |

The starter template sets `autonomous`, so a new repository never pushes until
you change it. A file with no `mode` key at all is read as
`autonomous-delivery`. `orbit run --mode <mode>` overrides the file and is
validated as if the file said it.

The delivery actions (`commit`, `push_task_branch`, `open_pull_request`,
`repair_ci`, `read_ci_logs`) follow the mode: when the file does not mention
them they are on in `autonomous-delivery` and `release` and off in the other two.
The starter template leaves them out, so it validates under every mode and
`--mode` works from any starting point. Setting one of the first four to `true`
in `supervised` or `autonomous` is an error, and so is setting `merge` or
`deploy_production` to `true` outside `release`.

## repository

```yaml
repository:
  base_branch: main
  branch_prefix: orbit/        # task branches are orbit/<run-id>
  allow_dirty_start: false
  allow_stale_start: false     # refuse to start from a commit behind base_branch
  remote: origin
```

A run starts from the commit checked out when it starts and delivers into
`base_branch`. When that commit lacks commits of `base_branch` (it is behind
it, or diverged from it), PREFLIGHT refuses the run before any model spend,
naming both commits: it would build and verify on code the base branch has
moved past. Check out `base_branch`, or start from a worktree of it; set
`allow_stale_start: true` to start anyway (the run then records a
`preflight.stale-start` decision). A commit ahead of `base_branch` (a branch
on top of it) starts as before. `orbit doctor` warns about a checkout behind
`base_branch`.

Orbit only pushes branches with the prefix, and the prefix may not match the
base branch. `orbit queue run --base <branch>` sets `base_branch` for the runs
it starts, validated as if this file said it
([operations](operations.md#working-a-backlog)).

## scope

```yaml
scope:
  allowed_paths: ["apps/**", "packages/**", "tests/**", "docs/**"]
  protected_paths: [".github/**", "infra/**", ".orbit/config.yaml", "**/.env*"]
  credential_paths: []
  generated_paths: []
```

`scope.credential_paths` (list of globs, default empty): files workers may never
read, enforced by the OS read-deny list, the Read tool and the Bash read check,
in addition to the built-in credential patterns. Use it for credentials whose
names do not say so.

`scope.generated_paths` (list of globs, default empty): committed generated
files, such as a bundle a mandatory check rebuilds and compares. Their changed
lines are reported apart (`generated_lines` in the scope report) and do not count
against `scheduler.hard_limits.changed_lines`; the files still count against
`changed_files` and still need `allowed_paths`. Only this list marks a file as
generated, never a file in the candidate such as `.gitattributes`. List only
files a check regenerates, since a worker's hand edits there are not counted
either.

The template's `allowed_paths` are examples (`apps/`, `packages/`, `tests/`,
`docs/`) that match nothing in most repositories, and a worker can then change
nothing. `orbit init` replaces them with globs derived from your tracked files
and says so, and `orbit doctor` warns (`scope`) when `allowed_paths` match no
tracked file. Review the result: it must include the directories your tests live
in, because the tests a worker adds are changes too.

A worker may change only `allowed_paths`; anything else fails the scope gate.
A goal contract can narrow the scope but never widen it. Protected paths win
over allowed ones. Built-in protections you cannot remove: `.orbit/**`, `.git`,
nested `.git` directories, `.claude/settings*.json`, `.mcp.json`, the partner
CLIs' project config `.codex/**`, `.muse/**` and `.agents/**`, `**/.env*`,
`**/*.pem`, SSH keys, `**/.npmrc` and `**/.netrc`.

## actions

The block below is the full set as it reads in a delivery mode. In the starter
template the five delivery actions are commented out so they follow the mode
(see [mode](#mode)).

```yaml
actions:
  edit: true
  test: true
  commit: true
  push_task_branch: true
  rebase_task_branch: false
  open_pull_request: true
  repair_ci: true
  read_ci_logs: true
  merge: false
  deploy_production: false
  change_secrets: false
  change_permissions: false
```

`commit`, `push_task_branch`, `open_pull_request` and `repair_ci` need mode
`autonomous-delivery` or `release`. `merge` and `deploy_production` need `release`.

`rebase_task_branch` (default `false`) is the permission to rebase the task
branch onto a base branch that has moved on. It needs `commit`. While it is
`false`, a moved base branch is reported and never rebased over.

`change_secrets` is reserved: workers never hold or change secrets, so only
`false` is accepted. `change_permissions` is read by the authorization layer:
while it is `false`, commands that change file modes, owners, ACLs or flags
(`chmod`, `chown`, `chgrp`, `chflags`, `chattr`, `setfacl`) are denied. Setting
it to `true` allows them inside the worktree; protected paths and setuid bits
stay denied.

## release

```yaml
release:
  merge:
    method: squash            # squash | merge | rebase
    require_checks: [build]   # CI checks that must be green before merging
    delete_branch: true
    mark_ready: true          # mark a draft pull request ready for review before merging
  environments:
    production:
      deploy_command: [npm, run, deploy]   # argv, never run through a shell
      verify_command: null                 # argv that exits 0 when the deploy took effect
      allowed_branches: [main]             # default: the base branch
      require_ci_green: true
      network_hosts: []                    # must be covered by network.allowed_hosts
      timeout_seconds: 1800
```

A run can name the one environment it deploys to with `orbit run --environment
<name>`; the name must be a key of `environments`, and the contract carries it
as `delivery.environment` (see [operations.md](operations.md#release-mode-safeguards)).
Without it a run deploys every environment its branch is allowed for.

Default `null`. Mode `release` requires it (not null) and needs
`actions.merge` or `actions.deploy_production` to be true; without either, use
`autonomous-delivery`. `actions.deploy_production: true` needs at least one
environment, and an environment with no `allowed_branches` is an error, since
nothing could ever be deployed to it. Left-out merge settings and environment
fields take the defaults shown; `deploy_command` has none.

`merge.mark_ready` (default `true`): when the pull request is still a draft,
release mode marks it ready for review as its own ledgered action before it
merges. Set it to `false` to have a person do that.

`verify_command` (default `null`) is a trusted command that reports whether a
deploy took effect: exit 0 means it did, any other exit means it did not. It is
used to reconcile a deploy whose outcome is UNKNOWN (for example after a crash
in the middle of it). It runs like `deploy_command`, in isolation and with the
environment's `network_hosts`. With `null`, an UNKNOWN deploy waits for a
person.

Both commands get the toolchain profile (see [Toolchain
caches](#toolchain-caches-and-build-state)): dependency caches of their own,
which they fill on the environment's `network_hosts`, with the repository's
read-only beneath them where the tool reads a second cache (NuGet, Go, Gradle,
Maven), build state private to the command and removed after it, and for .NET
a private home prepared as a check's, the NIS domain name rule on macOS, and
`-m:1` in the command, which `orbit doctor` asks for in mode `release`
(`release.environments.<name>.deploy_command` and `.verify_command`). So what
the run's install never fetched (a package a merge commit adds, a deploy tool
such as `go run tool@version`, a .NET tool in a Node repository) is fetched on
those hosts, as it was before the toolchain profile; inside `srt` on macOS Go
and .NET cannot verify TLS certificates (see
[troubleshooting](troubleshooting.md)), so there they read what the
repository's cache holds. Cargo and pip start with empty caches, so a Rust or
Python deploy needs its registry hosts (`index.crates.io` and
`static.crates.io`; `pypi.org` and `files.pythonhosted.org`) in
`network_hosts`. A deploy that MSBuild records a
refused worker node for is stopped at once and fails with the note and the
fixed command, instead of waiting out MSBuild's five minutes and ending
UNKNOWN; a verify command stopped that way leaves the deploy UNKNOWN.

## dependencies and network

```yaml
dependencies:
  install_existing_lockfile: true
  install_command: null              # argv list, or null to detect
  add_packages: false
  change_lockfile: false
  install_scripts: deny-unless-allowlisted   # deny | deny-unless-allowlisted | allow
  install_script_allowlist: []
  audit:
    enabled: false
    fail_on: high                    # critical | high | moderate | low
    license_allowlist: null          # SPDX ids, or null for no license policy
    exceptions: []                   # {id, reason, expires}

network:
  allowed_hosts: [github.com, api.github.com, registry.npmjs.org]
```

Hosts are exact names, IPv4 addresses, or `*.example.com` (subdomains only).
No ports, schemes or bare `*`. Everything else is blocked by the sandbox.
`add_packages` also needs `change_lockfile`.

On macOS a worker may not listen, on any address, in either tier, and there is
no setting for it. Many test runners listen on loopback: `dotnet test` on
every run (VSTest's test host connects back to it), Gradle's test workers,
Maven Surefire's TCP fork channel, and any test that starts a server (Go's
`httptest`, a Node or Python server). Neither worker sandbox on macOS can limit
a listener to loopback (a server on 0.0.0.0 would be reachable from the
network, measured; see [security](security.md)), and workers run model-driven
commands, so there a worker's own run of those tests is refused and the worker
reports them as not run. The checks run them (a check's `local_binding`,
below), on every candidate, and `orbit doctor` (`workers.loopback`) warns for
a .NET or Gradle repository. On Linux `srt` starts every worker sandbox in a
network namespace of its own (`bwrap --unshare-net`, from `srt`'s source, not
measured by Orbit), with a loopback nothing outside it can reach, so workers
there can run them too. Runners
that talk to their workers over pipes or IPC need no listener and run in
workers everywhere: `go test -json`, pytest-xdist, Jest's and Vitest's
workers, and Surefire's default fork channel. The guard hook refuses a command
that names a loopback address, such as `curl http://127.0.0.1:3000`, because
loopback is not in `allowed_hosts`.

The dependency install is `npm ci` from an npm lockfile, or
`install_command` when set (for another ecosystem: `cargo fetch --locked`,
`dotnet restore --locked-mode -m:1`, a virtual environment plus `pip install -r
requirements.txt`, `./gradlew dependencies`). It reaches the npm registry and,
for a configured command, the registries of the toolchains its command and
the repository use (`proxy.golang.org`, `sum.golang.org`; `index.crates.io`,
`static.crates.io`; `pypi.org`, `files.pythonhosted.org`; Maven Central and
the Gradle portal; `api.nuget.org`). It is the only step that may write the
repository's toolchain caches; see [Toolchain caches](#toolchain-caches-and-build-state).

The same install runs at PREFLIGHT in the implementer's worktree, so workers
can run the checks there; workers cannot install packages themselves. It is
not evidence for any candidate, and a failure there is a decision in the
report, never a block. It runs only when `git status` shows the worktree
clean, and what it leaves that git does not ignore (including output hidden by
an edited `.gitignore`, which is restored) is removed, so it cannot enter a
candidate: ignore the install's output (`node_modules/`, `.venv/`) in a
committed `.gitignore` for workers to get it. Parallel work units' worktrees
get no install.

`dependencies.audit` is the vulnerability and license policy of the baseline
and dependency gates (npm lockfiles). When enabled, `npm audit --json
--package-lock-only` runs inside isolation (registry network only, no
scripts) on the base revision, and the result is recorded in `baseline.json`
together with the packages whose lockfile license is not on
`license_allowlist`. A candidate that changes `package.json` or the lockfile
is audited again; its install is refused, with one recorded failure per
finding for the repair brief, when it introduces a vulnerability at or above
`fail_on` or a package with a license not on the allowlist. Vulnerabilities
below `fail_on` are reported as advisory, and findings the base already had
are never blamed on the candidate. A license expression `A OR B` is allowed
when either side is, `A AND B` only when both are, and a package with no
license is not allowed.

An exception names an advisory (`GHSA-xxxx-xxxx-xxxx`, or `npm:<source id>`
when the advisory has no GHSA id) or a license finding (`license:<package>`
or `license:<package>@<version>`), with a `reason` of at least ten
characters and an optional `expires` date. An expired exception is reported
and not applied.

## ambiguity

```yaml
ambiguity:
  plan_approval: never
  resolve_reversible_choices: true
  require_evidence_for_behavior_changes: true
  block_security_or_data_semantics: true
```

With `plan_approval: always`, Orbit waits for an owner decision after planning and before the first implementation attempt. `complex` enables the gate for plans assessed as complex. The default is `never`. Pass `orbit run --approve-plan` to require approval for one run. Queued runs use the repository setting.

With `resolve_reversible_choices: true`, an inquisitor can name a reversible default for a material choice and explain how to undo it. Orbit records the choice in the run report and uses it while work proceeds. At delivery, use `orbit questions <run-id>` to read the pending choices, answer each with `orbit decide`, then run `orbit resume`. An alternative answer sends the candidate through repair, verification and review. Questions involving risk, scope, authority, or fail-before approval still require a decision before affected work can proceed.

## scheduler

```yaml
scheduler:
  hard_limits:
    implementation_attempts: 12
    diagnostic_experiments: 16
    review_rounds: 4
    ci_repair_cycles: 3
    worker_turns_per_session: 30
    wall_minutes: 120
    model_cost_usd: 30
    parallel_workers: 4
    changed_files: 40
    changed_lines: 2000
    infrastructure_retries: 5
    recovery_attempts: 3
  initial_allowances: {simple_attempts: 2, medium_attempts: 4, complex_attempts: 6}
  extension:
    attempts_per_extension: 1
    require_measurable_progress: true
    require_new_hypothesis: true
    preserve_final_verification_reserve: true
  replan_on_stall: true
  repeated_failure_threshold: 2
  final_reserve_fraction: 0.2
```

Hard limits are copied into the policy snapshot and never change during a run,
with one addition for `review_rounds`. The rounds a reviewer spent on a candidate
before it was replaced at run time do not eat the next reviewer's allowance: each
`review.reviewer-failed` decision records them as `rounds_granted`, and the
effective `review_rounds` cap is the configured value plus every grant. Every
attempt still counts as used, and reports and cap messages print the effective cap
and say what it includes (`hard cap 8, including 4 for replaced reviewers`). This
is bounded: a listed reviewer fails at most once until a resume, and resumes that
start reviewers again spend `recovery_attempts`. The cost, wall-clock and every
other hard limit stay as they are.

`changed_files` and `changed_lines` bound each candidate against the base
revision, counting every text line added or deleted, except the lines of
files listed in `scope.generated_paths`.
A candidate over either limit is denied before any check runs; the denial and
the repair brief name the five files with the most changed lines. When a repair
comes back with the same tree, the run blocks and names the limit instead of
spending more attempts: if one of those files is a generated file the task
requires, list it in `scope.generated_paths` (or raise the limit) and start a
new run.
`worker_turns_per_session` is passed to every Claude worker session as
`--max-turns`; the curator also keeps its smaller six-turn cap. Every attempt
is a new session, never a resumed one, so the cap applies to each session
whole. A turn is a model request, which is what `--max-turns` counts. Reports
show each session's model requests, counted from its transcript, and the
largest count across sessions, rather than a sum. The CLI's own `num_turns`
counts the prompt and every tool result, so a session that calls tools in
parallel reports far more (a session that kept to `--max-turns 30` reported
61). A result recorded before 0.3.1 has no request count, and 0.3.0 recorded its
`num_turns` as the session's turns: its requests are counted from its transcript
and replace that record, once, recorded as `budget.session-turns-recounted`.
Only a session whose transcript is gone (its run's artifacts were pruned) keeps
its `num_turns`, listed apart as `num_turns:<session>` (`num_turns_sessions` in
the report's budget and the status JSON), never compared with the cap and never
the run's largest count. A session the cap ended, or one whose model requests
went past the cap, adds a `budget.exhausted` event for the session. Missing
counts are unavailable, never an assumed zero. The Codex adapter does not enforce this turn cap or
report session turns.

Within that hard cap, each session's `--max-turns` follows the task: it is the
75th percentile of the model requests that earlier successful sessions of the
same role and difficulty took in this repository, kept within
`scheduler.turn_cap.floor` and `ceiling`, and `default` when there is no
history. A session that ended at its cap, or asked to continue, counts as the
ceiling: counting only the sessions that finished would lower the cap run after
run, since none of them can have taken more turns than the cap allowed.
Once a session of a role in a run has done so, the run's later sessions of that
role (a retry of a planner or a review, the next implementation attempt) get the
ceiling, since under the same cap they would stop again. Without a `turn_cap` section the floor is 10 and the ceiling and the
default are `worker_turns_per_session`, so a repository with no history runs as
before. Each session's cap is recorded as a `worker.turn-cap` event. From
`reminder_fraction` (0.8) of its cap on, Orbit's guard hook tells the session
before each tool call how many turns it has left. An implementer that returns
`next_action` `continue-implementation` with what remains, after that point,
gets one more session of the same attempt in the same worktree
(`budget.turn-extension`), once per attempt, instead of having its unfinished
work verified and diagnosed. The inquisitor and the curator keep their own caps.

A session that repeats a call, or retries one the guard hook denied, is stopped
before its cap with no setting to change: the limits (4 identical calls, 6
alternation cycles, 3 denials in a row) are fixed until the benchmark shows a
reason to tune them. See [stuck worker sessions](operations.md#stuck-worker-sessions).

```yaml
scheduler:
  turn_cap: {floor: 10, ceiling: 30, default: 30, reminder_fraction: 0.8}
```

`floor <= default <= ceiling <= worker_turns_per_session`, and
`reminder_fraction` lies strictly between 0 and 1.

Once `review_rounds` is spent and the last review did not clear the candidate,
the run ends `EXHAUSTED` at that point: neither a repair attempt nor an
Inquisition into the review's findings starts, because nothing either produced
could be reviewed again. Two model sessions can still start. One is an inquiry
into review claims on a tree that an approving review is on: if the inquiry
refutes the claims, the tree is cleared without another round, so that inquiry
still runs, and when it does not, the run ends `EXHAUSTED` after it. The other
is the curator, which records what the run learned once the run has ended,
whatever the outcome: it changes nothing in the candidate, runs only when the
closing reserve can pay for it, and is capped at `knowledge.curator_budget_usd`.

With `scheduler.replan_on_stall` enabled (the default), a run whose repairs
stop making progress can return to planning once. The read-only planner sees
the failed checks, failure fingerprints, and ruled-out hypotheses. Its ordered
steps must fit the existing contract. The planner spends from the ordinary
work budget and the repair uses a remaining implementation attempt. A second
stall ends the repair loop. Set this option to `false` to stop at the first stall.

Starting allowances must fit under `implementation_attempts`. One more attempt
is granted only with measurable progress and a new, evidence-backed hypothesis,
and never from the final verification reserve. After
`repeated_failure_threshold` equivalent failures Orbit stops and interrogates
the plan.

### Wall-time admission per implementation attempt

One implementation attempt needs the implementer role's 30 minute wall-time
ceiling before the closing reserve. The minimum `wall_minutes` is therefore
the smallest whole minute for which the total wall time minus the
`final_reserve_fraction` (rounded to milliseconds) still leaves 30 minutes.
With the default 20% reserve, the minimum is 38 minutes. `orbit doctor` reports
and `orbit run` refuses a lower value before a run is created, naming the
minimum that applies to the effective policy.

### Cost admission and the role ceilings

Before it starts a worker, Orbit checks that the session fits in what is left of
`model_cost_usd` (after the share held back by `final_reserve_fraction`). It does
not know in advance what the session will cost, so it reserves a ceiling for it,
and when the session ends it charges what the session actually cost and releases
the rest. The ceilings, used only when nothing better is known:

| Role | planner | implementer | verifier | reviewer | inquisitor | curator | explorer |
|---|---|---|---|---|---|---|---|
| Ceiling (USD) | 2 | 6 | 2 | 4 | 2 | 1 | 3 |

Two rules keep a small cap usable. A session is never presumed to cost more than
half of `model_cost_usd`, and never less than $1, so `model_cost_usd: 2` or `4`
admits its first session, while a cap too small for any honest session (below
about $1.25 once the closing reserve is held back; $0.05 and $0.50 are) stops the
run `EXHAUSTED` before any work starts. The ceilings are not configurable.

What a session is charged afterwards, in order of preference: the cost the
provider reported; a session that ended before any request reached a model (it
failed at launch, at authentication, or exited before any model output, with no
token counts) costs a measured $0, recorded as `budget.cost-zero-no-model`;
otherwise, for a provider that reports tokens but no cost
(Codex under a ChatGPT login), what those tokens would cost at the model's price
in the registry (the dearest listed price when the model has none), recorded as
`budget.cost-token-estimated`; otherwise, with no usable token counts, the
ceiling. Inquisitor sessions are charged the same way, by the same rules: the
Inquisition records their usage itself, and the controller charges it when the
inquiry settles or fails. Every charge marks the usage record it covers
(`budget.usage-charged`, with the amount and whether it was the reported cost,
an estimate or a ceiling) in the transaction that charges it, whichever path
charged it, and a marked record is never charged again. A session whose result
was stored with no usage record (one reconciliation collected after a controller
restart, or one the watchdog stopped) has its usage recorded from that result
and charged once, at the start of the next step at the latest, and for a run
that has ended when the controller next starts, with the report written again; a
launched session stopped with nothing to collect is recorded unmeasured the same
way. A worker the controller stops is charged as it stops: mid-run (obsolete
review or verification, a cancelled unit, an exploration out of time), before
the next session is funded, and as the run ends, so the run's end leaves no
session out. One with nothing to collect is charged as unmeasured, its spend
cap, and one that never started is no session and costs nothing. A lost
worker that reconciliation restarts has what the lost attempt spent recorded
with the restart and charged before the next step, and a lost session with
nothing to collect is charged as unmeasured: its spend cap, at most the role's
ceiling. This accounting applies to runs started on 0.3.1 or later, which record
it when they are created (`accounting` in the `run.created` event). A run
started before 0.3.1 keeps the accounting of the version that started it when a
later version resumes it: a session is charged and then recorded, nothing is
marked, recorded from a stored result or settled at the run's end, and its
precharge stands as it was. The session whose
charge crosses the reserve or the cap is recorded with its usage before the run
ends `EXHAUSTED`, so the spend line names it. An authentication failure still
blocks on credentials when its charge reaches the cap. Spend from before PLANNING creates the
budget (the contracting planner, say) is charged when PLANNING completes, in one
transaction with its marks, so a controller that dies part way charges nothing
twice when PLANNING resumes. A
run that stops before then has measured spend and nothing charged, and the
spend line says why (`uncharged_reason` in the report's `budget.spend` and the
status JSON's `spend`): a run blocked before PLANNING created the budget has
that spend charged if it is resumed, and a run that ended before then never
charges it.

The report, `orbit status` and the timeline give one spend line: the amount
charged to the cost budget, which is the figure the cap is checked against,
and what it is made of: what providers reported, what was estimated from tokens
for sessions that reported no cost, and the ceilings charged for sessions that
could not be priced. Each session counts as the charge its usage record's mark
names, so a lost attempt and its restart, two sessions of one worker, are
counted apart, and every session no provider measured (charged at a ceiling, or
with no reported cost) is named. So the cap bounds spend but is not an exact
spend guarantee, and the line says how far the charge is from the reported
spend. A run started before 0.3.1 recorded no marks: its line gives the figures
as recorded, what its usage records say and the stand-in charges its budget
recorded, matched to nothing, and says the run is accounted under the rules of
the version that started it.

An inquisitor is admitted like any other session before it starts, and runs
under a spend cap of its own (`worker.spend-cap`). An inquiry that returns to
REVIEWING belongs to that stage: like a reviewer, its inquisitor is admitted and
charged in the closing phase, which may spend the reserve; any other inquiry
leaves the reserve held. With no budget left for it, no inquisitor starts and
the run stops saying why. Before PLANNING creates the budget there is
nothing to admit against, and an inquisitor then runs without a spend cap, as
the contracting planner does.

A run that money stops does not end: once something is charged, a run whose
charged cost reaches `model_cost_usd` (less the reserve outside the closing
phase), or whose next session cannot be funded from what is left, waits
`BLOCKED` for a person to approve more spend (docs/operations.md, "Spend
requests"). Sessions are funded below that limit, so the second is the usual
case. A cap too small to fund even one session, less the reserve, still ends
the run `EXHAUSTED`, as does a run with nothing charged. An approval adds the run's original `model_cost_usd` to that run's
cap only, and the reserve is the same fraction of the raised cap. No setting
controls this, and the other limits end a run as before.

Each Claude session also gets its own spend cap (`--max-budget-usd`). The CLI
checks it after each request, so a session can overshoot it by one request, and
Orbit holds that request back from the budget. The request is priced from what
the session can really carry: the context its own cap can pay for plus 200000
tokens it did not pay for (system prompt, tools, one turn of tool results), at
most the whole window, at the dearest prompt rate, plus the role's output budget
doubled once (the overflow retry). A $5 cap therefore funds a Sonnet or Opus
implementer. When even a session with no budget of its own would not fit, the
run stops `EXHAUSTED` with "cap $X is below one session's worst case $Y".

## agents and review

```yaml
agents:
  default_parallelism: 1
  require_independent_work_units: true  # cannot be turned off
  isolate_writers: true                 # cannot be turned off
  prohibit_shared_worktree_writes: true # cannot be turned off
  cancel_obsolete_workers: true
  allowed_plugins: []                   # exact name@marketplace ids
  allow_managed_plugins: false          # accept every organisation-managed plugin

review:
  providers: [codex]          # independent reviewers, in preference order
  when_unavailable: claude    # claude | ask | block
  mode: default               # default | review-voice
  review_voice:               # needed by mode: review-voice
    command: [review-voice, review-diff]   # prints a review-output document for --base/--head
    timeout_s: 900            # 1 to 1200 seconds per run; the CLI is tried twice
  block_unresolved_high_impact_findings: true
```

`review.mode: review-voice` (off by default) makes Review Voice the same-family
review pass of a risky change. The controller runs `review.review_voice.command`
with `--base <base revision> --head <candidate commit> --json` appended, on the
exact candidate diff and outside any worker, and records the `review-output`
findings it prints (blocking is high, important medium, minor low, nit and
question info). The reviewer workers stay read-only and Review Voice's corpus
never enters a worker session. The cross-model pass is unchanged. When the CLI is
not installed, not set up, or fails twice, the default same-family session runs
instead and a `review.review-voice-fallback` decision records why. Each run of
the CLI is killed after `timeout_s` (default 900, at most 1200): it is tried
twice and both tries must fit the 45 minute step timeout. The output is
untrusted: at most 100 findings, text up to 1000 characters, and a finding on a
file the candidate did not change (or at an unsafe path) is dropped and named in
a `review.review-voice-dropped` decision. Orbit numbers the findings `RV-n`.
`orbit doctor` reports it (`review.review-voice`).

`review.providers` lists the independent reviewers (a provider family other than
the one that wrote the change) in preference order. The first that is installed,
logged in, `data_policy_eligible` and has a qualified model and a tier that can
run reviews. Only
providers Orbit has an adapter for can be listed: today that is `codex` and
`muse` (or a second configuration of either, such as `codex-review`, defined
under `providers`), in any order, for example `providers: [codex, muse]`.
Any other id, such as `gemini`, is a configuration error that names the
supported ones. Each listed id must be defined under `providers`. Muse
needs Muse 1.4.11 or later; see
`providers.muse` under [isolation and providers](#isolation-and-providers)
and [ADR 0017](decisions/0017-muse-reviewer.md), replaced by
[ADR 0022](decisions/0022-partner-implementers.md).

Independence is computed from who implemented in the run: when a partner
(`routing.implementers`) implemented, Claude counts as an independent reviewer
after the listed ones, and a tree two families wrote is reviewed independently
only by a third. A risky change (the planning assessment classes it `complex`)
gets a second review: after the cross-model review, the implementer's own
family reviews it again in a fresh session, and the final report names it as
the "Same-family review". The cross-model reviewer of a risky change must be its
provider's top tier (a Claude model at the opus-class floor, or Codex's
recommended model in its live catalog); with only a weaker one, the
cross-model pass is skipped, the report says why under "Cross-model review
skipped", and `when_unavailable` decides as for any review that is not
independent.

A reviewer that is selected but then fails at run time (a timeout, a non-zero
exit, a malformed answer once its regenerations are used, or a used-up
allowance, at once) is recorded with
the reason as a `review.reviewer-failed` decision, and the selection runs again
without it: the next listed reviewer reviews under its own name, and with none
left `review.when_unavailable` applies. The final report's `Reviewer:` line
names every reviewer that failed in the run and why, those from before a resume
included; when no review of the tree stands it says so instead of naming a
reviewer. Each session that ran is charged and counts as a review round, and
the replaced reviewer's rounds raise the effective `hard_limits.review_rounds`
(see [scheduler](#scheduler)). A failed reviewer is not selected again
in that run until `orbit resume`; a run resumed after it blocked because every
listed reviewer failed tries them in order again. When security and UI review
run as separate units, the next reviewer reviews every unit, so one reviewer
reviews the whole change. A review set aside this way never counts again: after
a resume its unit runs a new session, and the run cannot clear until every unit
has a standing review.

`review.when_unavailable` decides what happens when none of them is usable at
run time ([ADR 0007](decisions/0007-reviewer-availability.md)):

| Value | What happens |
|---|---|
| `claude` (default) | Claude reviews in a separate reviewer session at the safety-review quality floor (opus-class or above, never routed down). A different tier than the implementer's is preferred when one is allowed. |
| `ask` | The run blocks on a material question ("no independent reviewer is usable: allow a same-provider review for this run?"). Only a person's `yes` (`orbit decide <run> <question> yes`, then `orbit resume <run>`) lets the Claude review run; `no` keeps the run blocked. |
| `block` | The run blocks until an independent reviewer is usable. |

Every report, the `review.select` decision, the environment gate and
`orbit doctor` state which reviewer was used. A same-provider review is never
presented as independent: the final report's `Reviewer:` line and its residual
risks say it was not independent and why the independent reviewer was
unavailable, and who approved it under `ask`. `orbit doctor` warns for `claude`
and `ask` when no independent reviewer is usable, and fails for `block`.

The keys this replaced still work and map onto `when_unavailable`:
`independent_provider_required: true` without
`fallback_same_provider_allowed: true` is `block`; any other combination is
`claude`. Setting a legacy key next to a `when_unavailable` that says otherwise
is a configuration error, and so is the legacy pair that contradicts itself. A
legacy `preferred_provider` becomes the preference list.

Delivery needs a review that returns `APPROVE`. A `REPAIR_REQUIRED` review
whose open findings are all advisory (below the blocking severities, which
can include a medium finding under the default policy) clears the gate without approving, so its advisory findings go to
the repair loop like any other repair. The repaired tree is reviewed again and
is delivered only when that review approves. A review that also raised a note
under `evidence-classification` gets its one fresh review instead, as
`verification.fail_before` describes. The `review_rounds` cap and the
non-progress check apply as usual. A `BLOCK` review with only advisory
findings still ends the run `BLOCKED`.

### Human policy decisions in auto mode

A person, not an agent, must make any edit to `agents.allowed_plugins`,
`providers.codex.data_policy_eligible` or
`providers.muse.data_policy_eligible` in `.orbit/config.yaml`.
`agents.allowed_plugins` permits a plugin's hooks and tools in worker sessions;
`providers.codex.data_policy_eligible` confirms that sending sanitized code to
Codex is permitted. An auto-mode classifier may flag worker launches. Review
that prompt yourself rather than asking an agent to apply either edit.
Orbit does not enforce this: only worker sessions are blocked from editing
`.orbit/config.yaml`, so a person's edit and an interactive agent's edit look the same to it.

### Plugins in worker sessions

Workers start with `--setting-sources ""`, so user, project and local plugins
never load; Claude Code's built-ins and organisation-managed plugins (scope
`managed`) still do. A plugin can add hooks and tools to every worker, so a
session that loaded anything else is refused, and its output not used, unless
`agents.allowed_plugins` names the plugin's exact `name@marketplace` id or the
plugin is managed and `agents.allow_managed_plugins` is `true`. The refusal
names each plugin and the config line that would allow it. The scope is read
from the session's `system/init` entry when it has one; Claude Code does not
report it there today, so it comes from `claude plugin list --json`. Every
non-built-in plugin a worker loaded is recorded in its result and listed under
"Worker plugins" in the final report, with a residual risk for each allowed
one; a session that loaded none adds none, and the report says nothing then.
`orbit doctor` lists, before any run, the plugins a worker would load (a
managed one) or may load (one of a scope it cannot place, such as one the
plugin list gives no scope: workers start with no user, project or local
settings, and sessions have been seen to load none of those) and whether the
policy allows them; what a session really loaded is in its own record and the
report. A plugin of scope `synced` is not reported: workers start with no user,
project or local settings, which leaves it out (worker sessions on a machine
with synced plugins installed have loaded only Claude Code's built-ins), and a
session that did load one would still be refused.

A run is not started when doctor would fail that check (`claude.plugins`:
workers would load a managed plugin the policy does not allow, so every session
would be refused). `orbit run --foreground` refuses before a run exists, with
every plugin id and the config line that allows it, and creates no run and
calls no model. A run handed to the service (`--detach`) is judged by its
controller at the start of PREFLIGHT, in the service's own environment, and
ends BLOCKED with nothing spent: no check ran on the base revision, no
question was raised, no worker or curator was started. The policy is frozen
with a run, so the way out is to allow the plugin in `.orbit/config.yaml` and
start a new run (or remove the plugin from Claude Code's configuration and
`orbit resume <run-id> --force`). A plugin whose scope doctor cannot place
("may load", a warning) does not stop a run from starting; if its session is
refused after it started, the refusal is not retried: the run ends BLOCKED
after that one session, the outcome names every plugin and the line that allows
it, and no curator is started (it would be refused the same way).

## static_security

```yaml
static_security:
  block_severities: [critical, high]   # critical | high | medium | low
  exceptions:
    - {rule_id: generic-api-key, path_glob: "tests/fixtures/**", reason: "revoked sample keys for parser tests", expires: 2026-12-31}
```

Severity and exception rules for the static security gate. Every secret-scan
finding has a severity: credentials for an account, a cloud or a signing
identity (private keys, cloud keys, GitHub, GitLab, model provider and
payment tokens) are `critical`, any other detected secret is `high`. The baseline retains the rule, file and scanner fingerprint or flagged line hash for each SARIF finding. The candidate report shows new, pre-existing and fixed findings. Only new findings are evaluated against blocking severities and exceptions. If the base SARIF is unavailable, Orbit evaluates every candidate finding. SAST
checks (`category: sast`) that write SARIF (`*.sarif` or `*.sarif.json`) to
`$ORBIT_ARTIFACTS_DIR` are judged by finding: severity comes from the
`security-severity` score when the tool writes one (9.0 and up critical, 7.0
high, 4.0 medium), otherwise from the level (error high, warning medium, note
low). Findings at a listed severity block; the rest are reported as advisory.

An exception waives the findings of one rule (`rule_id` is the gitleaks rule
id, the built-in scanner's kind such as `github-token`, or the SARIF rule id),
under one path glob when `path_glob` is set, until `expires`. The waiver and
its reason are recorded with the evidence; an expired exception is reported
and not applied.

A changed file the scanner could not read (its size is unknown, or it is above
the 1 GiB streaming limit) is reported as an `unscannable-file` finding. It
blocks and leaves the scan incomplete whatever `block_severities` lists; only
an exception for that rule and path waives it.

## delivery

```yaml
delivery:
  provider: github       # github | fake
  pull_request: draft    # draft | ready | none
  pull_request_body: full    # full | minimal
  commit:
    sign: false
    signoff: false
    attribution: none       # none | trailer
  max_ci_repair_cycles: 3   # may not exceed scheduler.hard_limits.ci_repair_cycles
  ci_timeout_minutes: 60
  require_ci: false
```

The full pull request body includes criterion-level evidence, checks, browser journeys, review findings, assumptions and residual risks. Headings from the base revision's pull request template precede those sections. Choose `minimal` for the compact run summary.

Signing applies to delivery commits, including a delivery after rebase. Configure Git's `gpg.format` and `user.signingkey` on the controller. Doctor and run startup check whether that identity can sign without an interactive prompt. Sign-off uses the controller's Git identity. Trailer attribution records the Orbit version and each provider that ran an implementation session.


Delivery uses `git` and the `gh` CLI with the controller's `GH_TOKEN` only; a
worker never sees it. With `require_ci: false`, "no CI observed" is reported as
unverified; with `true`, such a delivery cannot succeed.

## checks

Checks are the only commands Orbit runs as evidence. A goal contract may name
only check ids defined here; a command written by a model is never executed.

```yaml
checks:
  lint:
    command: [npm, run, lint]
    category: lint
    timeout_seconds: 300
  unit-tests:
    command: [npm, test]
    category: test
    flaky_reruns: 1
  build:
    command: "npm run build && test -f dist/index.js"
    shell: true
    category: build
  ui-journeys:
    command: [npx, playwright, test, --reporter=json, --update-snapshots=none]
    kind: playwright
    timeout_seconds: 1200
```

| Key | Meaning |
|---|---|
| `command` | argv list run without a shell; a string needs `shell: true` and runs with `/bin/sh -c` |
| `cwd` | relative to the worktree root (default `.`) |
| `timeout_seconds` | default 600 |
| `network_hosts` | hosts the check may reach; must be covered by `network.allowed_hosts` |
| `local_binding` | default true: the check may listen (a test suite that starts an HTTP server, `dotnet test`'s test host); other hosts are still reachable only through `network_hosts`. On macOS the permission is not limited to 127.0.0.1: a listener on 0.0.0.0 can be reached from the network while the check runs, and the check can reach services listening on any address of this machine, its network address included, over TCP and UDP (see [security](security.md)). Set false for a check that never serves. Workers may not listen |
| `env` | extra environment; delivery credentials such as `GH_TOKEN` are refused |
| `mandatory` | default true; a run cannot succeed while it fails. A check marked false runs only in a run whose contract requires it (a criterion cites it as proof), and then as a mandatory one does: on the base revision before any change, where it blocks the run when it cannot run ([ADR 0012](decisions/0012-contract-checks-and-judged-trees.md)), so marking a check optional does not make one that cannot run in the sandbox harmless |
| `flaky_reruns` | 0 to 5; reruns are used only to classify flakiness |
| `kind` | `command` (default) or `playwright` |
| `category` | what the check evidences: `test` (default), `lint`, `typecheck`, `build`, `sast`, `ui` (the default of a `playwright` check) or `other`. Only a command check of category `test` is run by the [fail-before probe](#verification) and by the repair probe, so only such a check can show that a test a repair wrote for a review finding tells the repaired tree from the one before; `sast` checks feed the static security gate |
| `tests_command` | argv, run without a shell, that runs only the test files appended to it (one argument each, relative to `cwd`): `[node, --test]`, `[npx, vitest, run]`, `[pytest]`. Under `verification.fail_before: required` each criterion's mapped tests run alone with it, so that each criterion's fail-before is its own (issue #200). Without it, a criterion citing only this check cannot be probed on its own, and its fail-before is not established |

Set `category` on every check that is not a test suite.
A check without a category is treated as `test` and is probed: a lint or
typecheck check written without one is run on the base revision with the new
tests as if it were a test suite, and its result shows up in each criterion's
`fail_before` entry. `orbit init` writes the category of every check it
proposes.

A review finding a repair addressed is resolved by the repair's test only
when the finding's own test tells the repaired tree from the one before it
([ADR 0015](decisions/0015-repair-evidence.md)). The finding's tests are the
ones the implementer's report names for it by its fingerprint or its id as a
whole word (a test named for `TEST-10` is not one for `TEST-1`). A test file
named for more than one finding resolves none of them, since a check runs whole
files: put each finding's test in a file of its own. Each required command
check of category `test` that passed on the repaired tree, whose `cwd` holds
such a test, and whose latest run on the pre-repair candidate passed without a
rerun, runs on three probe trees in one probe checkout. Two are built from the
pre-repair candidate's tree, its production code left as it was: the control
tree, with the repair's test-owned files (as the
[fail-before probe](#verification) takes them) in their repaired state except
every test named for a finding, and the finding's tree, the control tree with
the finding's tests. The third is the repaired tree itself, so the tests fail
before and pass after in the same checkout. A failing run is repeated once. The
finding is resolved only when such a check passed on the control tree and on
the repaired tree in the probe checkout, failed on the finding's tree on every
attempt, with no environment signal and its logs read whole, and passed on the
repaired candidate, so the failure is the finding's own tests'.
Exit statuses alone decide: Orbit reads no test output to tell which tests
ran, so any test reporter works. A test that is skipped, that the check's
command does not run (`node --test "tests/unit/*.test.mjs"` at the root runs
nothing under `tests/integration`), or that does not check the fix passes on
both trees, and the finding stays open and blocking with the resolution "the
repair's test passes on the pre-repair tree too, so it does not tell the trees
apart". A check that fails on the control tree (another finding's test, a
test change named for nothing, or a pre-repair tree that fails by itself)
leaves it open with "fails on the pre-repair tree without the finding's tests
too, so its failure cannot be tied to them", and a check that did not pass
cleanly on the pre-repair candidate is not probed. Anything not established
leaves it open too, with the cause: a timeout, an `ERROR`, an environment
signal, a log that cannot be read whole, the probe's bound, or a repair that
changes a dependency manifest or lockfile outside test-owned files. As with
the fail-before probe, a test that fails to load on the pre-repair tree (it
imports a symbol the repair adds) counts as failing: the probe shows that the
test depends on the repair, not that each assertion checks it. A test can also
fail on a probe tree for a reason that is neither the fix nor the repair (the
probe commits and their refs differ, and a test can read them; the checkout's
directory cannot be that reason, since the repaired tree runs there too), and
exit statuses cannot tell. The
review of the repaired tree is the only defence against both. A reviewer who
raises the finding again on the repaired tree, or on any later tree that has
the test, keeps it open whatever the probe showed, and that test never
resolves it on a later tree. The repair probe runs whatever
`verification.fail_before` says, within `verification.fail_before_timeout_seconds`
for each probe tree, and its attempts are recorded apart from the run's checks.

### Checks that `orbit init` proposes

A new repository does not need its checks written by hand. When `orbit init`
creates `.orbit/config.yaml` it reads what the repository declares and writes
a check for each tool that is on `PATH`, each under a comment that says init
proposed it and that the person should review it before the first run. It
prints what it proposed and why, and `--json` carries the same in
`checks.proposed` (id, ecosystem, command, category, timeout_seconds, reason)
and `checks.not_proposed` (a declared tool that was not found, for example).
Init also reads the repository's own instructions: the tracked root
`AGENTS.md`, then `CLAUDE.md` (issue #178). A command either documents in a
fenced code block or an inline code span is read as a check when it starts with
a tool init knows (`npm`, `pnpm`, `yarn`, `npx`, `dotnet`, `pytest`, `python`,
`ruff`, `mypy`, `uv`, `go`, `cargo` and the like), needs no shell (no pipe,
redirection, quote, variable or leading `NAME=value`), and names a check
(`test`, `vitest`, `pytest`, `lint`, `clippy`, `vet`, `typecheck`, `tsc`,
`mypy`, `build`), and sets up nothing (`install`, `add`, `ci`, `sync` and the
like mean it is no check). A tool name alone (`ruff`, `mypy`) is a mention, not
a command, except `pytest`, which is a whole check. It takes the
place of the command derived from the manifests for the same ecosystem and kind
of check (for .NET projects without one solution, the one for the project it
names), or is added when the manifests give none; the first one documented
wins, so `AGENTS.md` comes before `CLAUDE.md`. A documented `dotnet` command
gets `-m:1`, as the derived ones do. Two are left out: one that is only the
leading part of the derived command (`go test` of `go test ./...`), which keeps
the derived one, and a `cargo clippy` command where init found clippy is not
installed.
Its reason says where it was read (`documented in AGENTS.md line 7, in place of
pnpm test from the manifests`), and init lists the files it read in its output
and in `checks.read_docs` in `--json`. A documented command whose tool is not
on `PATH` is named in `checks.not_proposed`. Prose is never parsed into a
command. Init does not read Codex's `AGENTS.override.md`: when it proposes
checks and git tracks one at the root, it names it in a warning and in
`checks.unread_docs`, and `/orbit:init` offers to compare the commands
documented there. It edits the config only with your agreement.

An existing config is never touched: init proposes only for a config it
writes, so checks you wrote or edited stay exactly as they are, and when it
already defines checks init says so (`checks_defined` in `--json`) instead of
asking you to define them. The starter sets `providers.codex.data_policy_eligible:
false`, so Codex does not review until you set it to `true` (only if sending
sanitized code and diffs to Codex is permitted for this repository); init says
so when it writes the config, and until then Claude reviews in a separate
session and every report says the review was not independent.

| Ecosystem | Declared by | Proposed (id, command, category) |
|---|---|---|
| Node | root `package.json` scripts; the package manager comes from `pnpm-lock.yaml`, `yarn.lock` or `package-lock.json` (else the `packageManager` field, else npm) | `lint` (script `lint`), `typecheck` (script `typecheck`, `type-check` or `check-types`; else `tsc --noEmit` when there is a root `tsconfig.json` and a `typescript` dependency), `unit-tests` (script `test`, never the `npm init` placeholder), `build` (script `build`) |
| .NET | a solution (`.sln`, `.slnx`), else the project files | `build`: `dotnet build <solution> -m:1`; `unit-tests`: `dotnet test <solution> -m:1` when a project references `Microsoft.NET.Test.Sdk` (`-m:1` keeps MSBuild on one node, which the check sandbox needs) |
| Python | pytest in `pytest.ini`, `pyproject.toml`, `setup.cfg` or `tox.ini`; ruff or flake8 by their config files; mypy by `mypy.ini`, `pyproject.toml` or `setup.cfg`; any of them listed as a dependency | `unit-tests` (`pytest`), `lint` (`ruff check .`, else `flake8`), `typecheck` (`mypy .`) |
| Go | `go.mod`, or `go.work` | `build` (`go build ./...`), `vet` (`go vet ./...`, category lint), `unit-tests` (`go test ./...`) |
| Rust | `Cargo.toml` | `build` (`cargo build`), `unit-tests` (`cargo test`), `clippy` (`cargo clippy --all-targets -- -D warnings`, category lint, only when `cargo clippy` works) |

Timeouts are 300 seconds for lint and typecheck (600 for mypy), 600 for a Node
build, 900 for tests, clippy and Go and .NET builds, and 1200 for a Rust build
or test.
A repository with several ecosystems gets checks for each, with the ecosystem
in the id (`node-unit-tests`, `go-build`) so they cannot collide; with one
ecosystem the ids are the plain names above. A monorepo gets root-level
commands, never one check per package: a root script when the root declares
one, else for an npm or pnpm workspace one command that runs the script in
every package that has it (`npm run test --workspaces --if-present`,
`pnpm -r --if-present run test`), a solution rather than its projects, a Cargo
workspace as `--workspace`, and a `go.work` as one command over its modules.
A repository with many .NET projects and no solution gets no .NET check.

A tool that is not on `PATH` is never proposed; init says so instead. The
proposals are root-level, run without a shell, and ask for no network, so a
Go, Rust or .NET project whose dependencies are not already available to the
check (vendored or cached) needs `network_hosts` added, with the host also in
`network.allowed_hosts`. `orbit doctor` already starts each configured check's
tool in the sandbox it would get (`checks.sandbox`), so a tool the sandbox
refuses shows there before the first run. Proposals are a starting point:
change a command, tighten a timeout or delete a check as you would any other.

A check that fails on a candidate exactly as it failed on the base revision,
with a sandbox or environment denial in its output (`EPERM`, "operation not
permitted", an srt violation marker, or `EACCES` on a path outside the
worktree), is an environment failure, not a defect in the change. The run ends
`BLOCKED` before the repair loop instead of spending attempts on it. The outcome
reason names the check and the cause and offers two ways forward: fix the
environment or the check definition and start a new run (a run's policy and
recorded check results are frozen), or approve the baseline
exception question that PREFLIGHT raised for the pre-existing failure with
`orbit decide`, then `orbit resume`. A plain pre-existing code failure, with no
such signal, keeps the repair loop.

On the base revision PREFLIGHT goes further and classifies every failing
mandatory check before it calls one pre-existing
([ADR 0010](decisions/0010-base-failure-classification.md)). A check whose
tool rejected its command line (a misconfigured check: an MSBuild command-line
error such as `MSB1008`, a go or cargo usage error) and a check the environment refused before it ran anything of the
repository (a denial outside its checkout, EACCES included; a socket refused in
the tool's own startup; a .NET named pipe refused under `/tmp`, an MSBuild
worker node's or `dotnet format`'s build host's; a connection the sandbox's
proxy refused; a program not installed where it runs, exit 127, or one the
sandbox does not let it start, exit 126 with "Operation not permitted", see
[Tool environments](#tool-environments)) both end the
run `BLOCKED` at PREFLIGHT with the first error line. A check whose command
names something that does not exist yet (a missing target: no project, `npm
error Missing script`, a missing test file, an option of a pytest plugin not
installed yet) is expected to flip when the
contract names it, and blocks at CONTRACTING as misconfigured, with advice of
its own, when it does not (a goal meant to create the target says so in a new
run; a target a tool provides that is not installed or restored yet needs a new
run once it is). None of them is ever accepted as a baseline exception. Only the check's own direct invocation of the tool
counts: a `command` that is a shell chain or pipeline, or that runs a script of
the repository which then fails this way, is read as a failure of the code. The
reason of a misconfigured check blocked at PREFLIGHT names `checks.<id>.command`:
the command is wrong, so fix it there. A missing target blocked at CONTRACTING
says by cause what to do, because the command may be right. A program in a
folder the check sandbox denies that the check could not start (exit 126 or
127) is an environment failure even where the shell's words also read as a
script that does not exist yet.

Recognising a base-revision check that could not start its program is
best-effort: Orbit reads the shapes of shell commands and the messages
launchers print, and neither tells it everything. A case it misses is classified
a pre-existing failure, which is offered to you as a baseline-exception
question that shows the failing log, and is never accepted silently.

PREFLIGHT runs the mandatory checks. A check the contract requires that the
policy does not mark mandatory (a criterion cites it as proof) is run on the
base revision at PLANNING, before any attempt, and added to the baseline (a
baseline amendment, [ADR 0012](decisions/0012-contract-checks-and-judged-trees.md));
one a contract amendment adds later is run there at VERIFYING, before the
candidate is judged. It is classified and handled as PREFLIGHT handles a
mandatory check: an environment failure or a misconfigured check blocks the
run there (the reason says the contract requires the check), a missing target
is settled against the contract while the contract requires the check, a
pre-existing failure gets its question, and a pass makes a failure on a
candidate the change's. `orbit resume` after an environment block runs the
check on the base revision again. When the fix is a change to a check's
definition (`-m:1` on its command, a `dotnet format` check removed or put in
the form that loads no project, a program moved out of the repository), the
reason, the closing line, `orbit status` and
the report say to cancel the run and start a new one instead: the run keeps the
policy it started with, so a resume would run the same check again. A network
denial is not such a fix: a pinned dependency restore may need only its cache
filled outside the sandbox, so the reason names both remedies, filling that
cache and resuming, or adding the host to the check's `network_hosts` in
`.orbit/config.yaml` and starting a new run, and keeps the resume.

A repair attempt that ends on a tree an earlier attempt produced, which
verification judges `FAIL` exactly as before, ends the run `EXHAUSTED` as
non-progress at once, instead of another diagnosis and attempt on the same
tree (`BLOCKED` instead when an open material question blocks a criterion).
A repair whose session stopped before it finished (max turns, a timeout) is
not such a stop: the existing budget rules decide whether another attempt
runs.

A mandatory check, or a check the contract requires, that could not execute at
all is an environment failure too, with or without a base-revision comparison:
its process (or the UI application under test) was killed by a crash signal
such as `SIGABRT` before it printed anything of its own, or the runner could
not start it. A required check blocks at its base-revision step before an
implementer session; a candidate-only failure blocks before the Inquisition
and the repair loop. The reason names the check, the cause and the log. Only
the first way forward applies, since a check that never ran has no failure to
except. A check that ran and failed, an application that threw while loading,
or a crash after test output keeps the repair loop.

A check that fails then passes on rerun is reported as flaky. With
`verification.allow_flaky_pass: false` (the default) a flaky pass cannot make the
verdict PASS.

### Tool environments

A check runs in a checkout of its own, outside the repository, and under
`sandbox-runtime` its sandbox may read neither the repository nor the folder
that holds it and its sibling projects (unless that folder is the filesystem
root, holds your home directory, or holds a shared temporary directory, when
only the repository is denied). So a tool environment the checks run, such as a
Python virtualenv, cannot live in the repository or in a folder beside it and be
run by its absolute path: the program cannot start in a check (on macOS exit
126, "Operation not permitted", even when it links to an interpreter
elsewhere; on Linux the denied folder is empty in the sandbox, so exit 127,
"No such file or directory"). A tool environment may live:

- inside each checkout, built there by the dependency install, and run by a
  path relative to the check's `cwd`. The install runs in every checkout Orbit
  makes, the base revision's and each candidate's, before its checks:

  ```yaml
  dependencies:
    install_command: ["/bin/sh", "-c", "python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"]
  checks:
    unit-tests:
      command: [.venv/bin/python, -m, pytest]
  ```

- or outside the folder that holds the repository, run by its absolute path, in
  a place the check sandbox reads (not one of the credential folders it denies,
  such as `~/.ssh`, or Orbit's home, `~/.orbit`). The checks then share one
  environment that no run rebuilds.

A tool environment activated in the shell Orbit runs from puts its folder on
the PATH Orbit runs its checks with, so a check that runs a bare name (`pytest`
rather than a path) finds it there. In the repository or beside it, that
program cannot start in a check either: the sandbox hides it (exit 127, "not
found") or refuses it (exit 126). Run Orbit from a shell where it is not
activated (a service keeps the PATH `orbit service install` recorded, so
install it again from such a shell), or build the environment in each checkout
as above.

`orbit doctor` (`checks.sandbox`) warns about a check whose program, its
argv's or one its shell command starts (any command of a chain or pipeline, one
`exec` starts, one a wrapper such as `timeout 600`, `nice`, `nohup`, `stdbuf`
or `xargs` starts, one of the script a shell it starts with `-c` runs, a quoted
path with a space), is an absolute path in the repository or in the folder
beside it, or a link from elsewhere to a program there, whatever the tool,
gives the fix, and starts nothing of it. Doctor judges this from the command's
text alone, which cannot show for certain that a run reaches the program
(`/usr/bin/true || /path/to/repo/tool` never does), so it never fails the check
for it; its detail says when it cannot read the command for certain either (a
command substitution, a here-document, `eval`, a case statement, a function, a
`[[` test, a parameter expansion, an array, shells nested more than three
scripts deep) or the path holds no executable file. A run whose check could
not start for that reason blocks at PREFLIGHT with no baseline-exception
question, and its reason names the repository and the folder the sandbox
denies; PREFLIGHT reads the programs of a command the way doctor does, and
reads a refusal or a "not found" in those folders from the check's output
whatever the command looks like (`eval "$CMD"`, `make test`, a script of the
repository), a link that leads there included (one the repository commits and
the check runs by a relative path, too, when the link's target is an absolute
path there or a relative one that leads out of the repository; a relative link
that stays in the repository moves with the checkout). The lines of a unified
diff a comparison prints are never read as such a refusal. When the fix
changes the check's command, which the run's frozen policy keeps, it needs a
new run. When the program was found on the PATH Orbit runs
its checks with, the reason names that PATH and keeps `orbit resume`, since a
shell without the tool environment may be the fix; when the check's `env` sets
that PATH, the fix changes `checks.<id>.env` and needs a new run.

### Toolchain caches and build state

A check runs with a private, empty `HOME` and `TMPDIR`. For the toolchains it
uses (named by any word of its command, such as `go`, `cargo`, `python3`,
`pytest`, `java`, `./gradlew`, `dotnet`, or by marker files at the checkout
root or in its `cwd`, such as `go.mod`, `Cargo.toml`, `pyproject.toml`,
`requirements.txt`, `pom.xml`, `build.gradle`, a `.csproj`) Orbit also sets
where the tools keep their state (ADR 0009):

| toolchain | dependency cache (read-only) | private to the check attempt |
|---|---|---|
| .NET | `NUGET_PACKAGES` | `NUGET_HTTP_CACHE_PATH`, `NUGET_PLUGINS_CACHE_PATH` (and `NuGetAudit=false` where NuGet's vulnerability audit cannot reach nuget.org: on macOS, or without `api.nuget.org` in the check's `network_hosts`) |
| Go | `GOMODCACHE` | `GOCACHE`, `GOPATH` |
| JVM | `GRADLE_RO_DEP_CACHE`, `-Dmaven.repo.local.tail` in `MAVEN_OPTS` | `GRADLE_USER_HOME`, `-Dmaven.repo.local`, `JDK_JAVA_OPTIONS=-Djava.io.tmpdir=<TMPDIR>` (and `JAVA_HOME` set to your JDK, read-only) |
| Python | `PIP_CACHE_DIR` | `PYTHONPYCACHEPREFIX`, `PYTHONUSERBASE` (and `POETRY_VIRTUALENVS_IN_PROJECT`, `PIPENV_VENV_IN_PROJECT`) |
| Rust | `CARGO_HOME` | `CARGO_TARGET_DIR` (and `RUSTUP_HOME` set to your rustup installation, read-only) |

The dependency caches are `<orbit home>/toolchains/<repo key>/<cache>`, one
set per repository, never your own `~/.cargo`, `~/go`, `~/.m2` or
`~/.nuget/packages`. Only the dependency install writes them; every other
check and every worker reads them and cannot write them. Build state is
created for each check attempt and removed with it, so `cargo build` and
`cargo test` in two checks each compile. A Claude worker builds in a directory
of its own in its private temp directory under the temp root, which it may
write in either worker tier. The temp root is `/tmp/orbit-<uid>` for every
Orbit process of a user, whatever its `$TMPDIR`, so a foreground run and the
service agree on it. It is short so that socket paths below it stay under
macOS's 104-byte limit. Only Orbit code running inside an Orbit check (its own
test suite as a check) puts it in the check's private temp directory, the one
temp location the check may write, when the root there is at most 46 bytes
long. Read-denials and `orbit gc` cover `/tmp/orbit-<uid>` and `orbit-<uid>`
in `$TMPDIR` both; inside an Orbit check that nests its root, only that root,
since the check's own temp directory lies in `/tmp/orbit-<uid>` (#206). Orbit
makes a new one for every session of the
worker and removes the earlier one, so a restarted worker compiles again. No
check and no other Claude worker can read it: their sandboxed commands are
read-denied the whole temp root (but for a worker's own directory), and the
guard hook denies a worker's Read tool anywhere in the root outside its own
directory. A Codex or Muse reviewer under `srt` is read-denied it too; in the
`codex-sandbox` or `muse-sandbox` tier its reads are not confined, so it can.
`orbit gc` removes it with the run, and skips and reports a run whose temp root
or worker temp directory is a link or not yours. A check's `env` overrides any of these variables, for example
`CARGO_TARGET_DIR: target` to build inside the checkout. `orbit doctor`
(`checks.sandbox`) lists each toolchain, whether it starts in the sandbox (for
.NET: whether three generated projects build there) and where its caches live.

The other commands Orbit starts in a sandbox built from the check profile get
the same profile, found the same way from their command and the checkout's
marker files (ADR 0009, addendum, item 14): the application under test
(`ui.environment.start_command`, for the journeys and for exploration), a
release environment's `deploy_command` and `verify_command`, and an operation a
person approved once in a supervised run. Each keeps its build state private.
The application reads the repository's caches, as a check does (it keeps your
`HOME`, and your Python user site-packages with it). A release command and an
approved operation may fetch on the hosts their sandbox allows, so each gets
dependency caches of its own, removed after it, with the repository's read-only
beneath them where the tool reads a second cache (ADR 0009, addendum, item 16):

| toolchain | the command's own | the repository's, read-only beneath it |
|---|---|---|
| .NET | `NUGET_PACKAGES` | `NUGET_FALLBACK_PACKAGES` |
| Go | `GOMODCACHE` | first entry of `GOPROXY` (`file://<cache>/gomod/cache/download`, then Go's defaults) |
| JVM | `GRADLE_USER_HOME`, `-Dmaven.repo.local` | `GRADLE_RO_DEP_CACHE`, `-Dmaven.repo.local.tail` |
| Python | `PIP_CACHE_DIR` | none (pip reads no second cache) |
| Rust | `CARGO_HOME` | none (Cargo reads no second registry cache) |

An approved command that is itself a package install with a toolchain it uses
(`dotnet add package`, `cargo add`, `pip install`, `go get`) is the install for
that toolchain, and may write the repository's cache of that toolchain only, as
the dependency install does; its network stays the policy's hosts plus the one
approved, and its output says whose cache was writable. A command that runs
.NET with a private home of its own (an approved operation, a release command)
gets that home prepared as a check's, so the SDK's first-run steps do not reach
the named mutex under `/tmp/.dotnet` that the sandbox refuses.

A .NET check pins MSBuild to one node in its own command: `-m:1` on `dotnet
build`, `test`, `publish`, `pack`, `restore`, `clean` and `msbuild` (and on
`dependencies.install_command`), since a worker node needs a named pipe under
`/tmp` that no check sandbox may create (ADR 0009, addendum). Put it before
any `--`: after the `--` of `dotnet test` it goes to the test runner. `dotnet
run` hands the switch to the program, so a check that runs a project builds
first: `["dotnet build -m:1 && dotnet run --no-build"]` with `shell: true`.
`orbit doctor` fails a mandatory check without it and prints the fixed command,
and judges `ui.environment.start_command` and a release environment's
`deploy_command` and `verify_command` the same way, always as mandatory: those
fields are argvs, so a fix that needs a shell line is a `sh -c` script, such as
`[sh, -c, "dotnet build Web -m:1 && dotnet run --project Web --no-build"]`.
Orbit does not change a check's processor count: `DOTNET_PROCESSOR_COUNT=1` in
a check's own `env` also keeps MSBuild on one node, and doctor accepts it, but
the test host gets one processor too, where xunit before 2.8 deadlocks a test
that blocks on async code (doctor's `checks.dotnet-tests` names such test
projects). A `dotnet format` check under `sandbox-runtime` is `[dotnet,
format, whitespace, --folder, --verify-no-changes]` (with the folder of the
solution or project it formats, and its `--include` and `--exclude`): with
SDK 9 and later every other form loads the project through a build host whose
named pipe under `/tmp` the sandbox refuses, and doctor fails a mandatory one
with that command as the fix. On macOS that form cannot list the folders above
a run's checkout, which sits in the read-denied Orbit home, so there doctor
fails every mandatory `dotnet format` check with SDK 9 and later and names
running it in CI. With SDK 8 pinned by a `global.json`, which loads
the project in dotnet format's own process, any form runs once its restore is
pinned: `["dotnet restore -m:1 && dotnet format --verify-no-changes
--no-restore"]` with `shell: true`. On macOS the
checks, the dependency install, workers, doctor's probes, approved operations,
the application under test and release commands that run .NET may also read
the NIS domain name, which .NET's HTTP clients need, and open IPv4 sockets
(`DOTNET_SYSTEM_NET_DISABLEIPV6=1` unless a check's `env` sets it), whose
loopback connects the sandbox allows on every macOS release, and their file
watchers poll (`DOTNET_USE_POLLING_FILE_WATCHER=1`, likewise), since the
sandbox keeps the FSEvents service a native watcher asks out of reach and an
ASP.NET Core host hung at startup without it; a NuGet restore
from nuget.org still cannot verify TLS there, so fill the repository's NuGet
cache outside the sandbox with the command doctor's `checks.dotnet-packages`
prints (it restores local tools too; a check that runs one restores it first,
from the cache, since its home is its own). NuGet's vulnerability audit is
off only where it cannot reach its source: in every .NET process on macOS
(.NET under `srt` cannot verify nuget.org's certificate) and, on Linux, in a
check without `api.nuget.org` in its `network_hosts` and a worker without it in
`network.allowed_hosts`. There its warning `NU1900` would fail a repository
that treats warnings as errors; the check's record says the audit was off. The
dependency install on Linux or in a container, and a Linux check that lists the
host, run the audit as the repository configures it, so a vulnerable package
fails there as it does in CI. A project that sets `NuGetAudit` itself overrides
Orbit's setting, and doctor's `checks.dotnet-audit` names the change on
macOS. See [troubleshooting](troubleshooting.md#run-problems), ".NET builds
and MSBuild worker nodes", "dotnet format under the sandbox" and ".NET HTTP
clients and NuGet restore on macOS".

## ui

```yaml
ui:
  required_when_ui_changes: true
  ui_paths: ["apps/web/**/*.tsx", "apps/web/**/*.css"]
  browsers: [chromium]
  viewports:
    - {width: 1440, height: 900}
    - {width: 390, height: 844}
  environment:
    base_url: http://127.0.0.1:3000
    start_command: [npm, run, dev]
    ready_timeout_seconds: 120
    isolated_test_data: true
    production_accounts: false
  journey_check_ids: [ui-journeys]
  accessibility: {enabled: true, fail_on_new_serious_or_critical: true}
  visual:
    enabled: true
    baseline_changes_require_review: true
    baseline_globs: ["**/*-snapshots/**"]
  visual_baseline_auto_accept: false
  exploration: {enabled: false, max_minutes: 15, budget_usd: 2}
```

`ui: null` turns UI verification off. `exploration` (off by default) lets an
explorer look for UI defects beyond the journeys, within the time and spend
ceilings; its findings are unproven until reproduced as a failing test. Accessibility scans and visual checks have
limited coverage; Orbit reports that rather than claiming complete accessibility.

`environment.start_command` is an argv, never run through a shell, and the
application gets the toolchain profile of a check (see [Toolchain
caches](#toolchain-caches-and-build-state)). A .NET application that `dotnet
run` builds starts MSBuild worker nodes the sandbox refuses, so build it on
one node first and run it without building:
`[sh, -c, "dotnet build Web -m:1 && dotnet run --project Web --no-build"]`.
`orbit doctor` fails `[dotnet, run, ...]` with that command, and an application
whose build MSBuild records a refused node for is stopped at once, with the
same fix in the run's reason, instead of never becoming ready within
`ready_timeout_seconds`.

## isolation and providers

```yaml
isolation:
  provider: sandbox-runtime    # sandbox-runtime | container | none
  allow_unisolated: false
  container: {image: "node:22-bookworm", memory_mb: 4096, cpus: 2, pids: 512}  # required for container
  limits:
    cpu_seconds: 3600          # CPU time per process
    max_processes: 2048         # processes of the user id (RLIMIT_NPROC)
    max_file_mb: 2048          # largest file a process may write
    memory_mb: 4096            # resident memory of the command's processes (watchdog)
  require_resource_limits: false   # true: refuse a provider that cannot enforce a configured limit

providers:
  claude:
    command: claude
    data_policy_eligible: true
    model: null
    reasoning_effort: null
    extra_args: []
  codex:
    command: codex
    data_policy_eligible: false   # true only if sending sanitized code to this provider is permitted
    model: null
    reasoning_effort: null
    extra_args: []
    tier: auto                    # auto | os-sandbox | codex-sandbox (Codex only)
    review_reasoning_effort: medium   # low | medium | high | xhigh | max (Codex only)
  muse:                           # opt in: present only when you add it
    command: muse
    data_policy_eligible: false   # true only if sending sanitized code to this provider is permitted
    model: muse-wonder-full-1.0
    reasoning_effort: high        # minimal | low | medium | high | xhigh | max | ultra
    extra_args: []
    tier: auto                    # auto | os-sandbox | muse-sandbox (Muse only)
```

`providers.<id>.tier` is the isolation tier of the Codex reviewer (ADR 0001,
"Codex reviewer tiers" and "Second live finding"). It is chosen by login type,
because Codex inside `srt` cannot use a ChatGPT login (it connects, then fails
with "workspace routing discovery failed"):

| value | what runs | when |
| --- | --- | --- |
| `auto` (default) | `os-sandbox` when `CODEX_API_KEY` or `OPENAI_API_KEY` is set (not blank) in the worker environment and `srt` starts here; otherwise `codex-sandbox` | the usual choice |
| `os-sandbox` | `codex exec --sandbox danger-full-access` inside `srt`, which is then the only sandbox | refuses with `ISOLATION_UNAVAILABLE` when `srt` is not in use or does not start; it never falls back to an unwrapped Codex. With no API key in the environment it still runs, and records that a ChatGPT login cannot work there (an API-key login stored in `CODEX_HOME` can) |
| `codex-sandbox` | `codex exec --sandbox read-only`, never wrapped in `srt`, even when `srt` and an API key are available | reads are unrestricted, and the worker record says so |

Both API key variables are passed to a Codex worker (and to no other worker).
The worker record always carries the tier and its limitations, and `orbit
doctor` reports the tier the reviewer will use and why (`codex.worker-tier`),
as a warning when `auto` falls back to `codex-sandbox`. The key exists for
Codex providers only (`codex`, or an id starting with `codex-` or `codex_`):
`providers.claude.tier` is rejected with a config error, not ignored, because
Claude workers choose their own tier (`os-sandbox` with an exported credential
and `sandbox-runtime`, else `claude-sandbox`; see [installation](installation.md#isolation-tiers))
and a setting that silently did nothing would read as confinement that is not
there. A config without the key (an older snapshot) reads as `auto`.

An approval whose recorded review depth shows no tool call does not clear the
tree (ADR 0016): the review answered from the packet alone. The tree gets its
one fresh review at `high` effort, told to open the changed files and tests
before its verdict; if that review inspects nothing either, or no review round
is left, the run blocks and says so. A review whose depth was not recorded is
unaffected.

`providers.<id>.review_reasoning_effort` is the reasoning effort of the Codex
reviewer's sessions (`low`, `medium`, `high`, `xhigh` or `max`; default
`medium`). Orbit passes it to the Codex CLI as `model_reasoning_effort`. At the
CLI's own default a retest review of a 21,000 token packet answered in 17
reasoning tokens with no tool call, which is why the default is `medium`; raise
it for a risky change, or lower it to save cost. It replaces `reasoning_effort`
for reviews: a config that sets only `reasoning_effort` keeps that effort for
reviews, and a config that sets neither reviews at `medium`. The key exists for
Codex providers only; `providers.claude.review_reasoning_effort` is rejected
with a config error. A config without the key (an older snapshot) reviews at
the effort it was selected with. The report's review table shows what each
review session did (tool calls made and reasoning tokens, read from the
provider's transcript by the parser of its family, so `codex-review` is read as
Codex) and flags a review that made no tool calls, so a reviewer that judged
from the packet alone is visible; see
[operations](operations.md#the-final-report).

`providers.muse` configures Muse as an independent reviewer
([ADR 0017](decisions/0017-muse-reviewer.md); the verified CLI surface is
[interfaces/muse](interfaces/muse.md)). The adapter runs read-only review
tasks, and implements only when `routing.implementers` lists it, in the
os-sandbox tier (`META_API_KEY` plus srt; [ADR 0022](decisions/0022-partner-implementers.md)).
It needs Muse 1.4.11 or later (last measured on 1.4.14). There is no
`muse` provider in the defaults; adding the block (under `muse`, or an id
starting with `muse-` or `muse_`) creates it with the defaults shown above.
The model is passed through unchanged (Muse has no model catalog command, so
Orbit never substitutes another), and the reasoning effort of a review is
`reasoning_effort` itself: `review_reasoning_effort` on a Muse provider is
rejected, since that key is the Codex reviewer's. `reasoning_effort: none` is
rejected too, because the meta provider refuses it. The invocation is fixed:
`extra_args` flags are refused, and the review always runs `muse exec` with
`--permission-profile :read-only`, writes and web tools and the question tool
disabled, the packet in `--prompt-file`, `--output-schema` and a cap of 200
model steps. The worker environment passes `META_API_KEY` and
`XDG_CONFIG_HOME` (the login is a file at `$XDG_CONFIG_HOME/muse/auth.json`,
and the key wins over it), sets `MUSE_NO_AUTO_UPDATE=1`, and refuses every
other `MUSE_*` variable. `providers.muse.tier` is the isolation tier of the
Muse reviewer, chosen the way the Codex tier is, by credential:

| value | what runs | when |
| --- | --- | --- |
| `auto` (default) | `os-sandbox` when `META_API_KEY` is set (not blank) in the worker environment and `srt` starts here; otherwise `muse-sandbox` | the usual choice |
| `os-sandbox` | `muse exec` inside `srt`: writes to the worker directory only, egress to `api.meta.ai` only, the user's Muse login directory denied, a private config directory as `XDG_CONFIG_HOME` | when `srt` is not in use or does not start, or `META_API_KEY` is not set (the login file is denied there), Muse reports as unavailable with a reason that names this setting, so selection moves on to the next listed reviewer or `review.when_unavailable`; it never falls back to an unwrapped Muse, and a launch that gets this far refuses with `ISOLATION_UNAVAILABLE` |
| `muse-sandbox` | `muse exec` never wrapped in `srt`, under its own `:read-only` profile with the shell disabled, against the review checkout Orbit has write-protected on disk | the adapter refuses a checkout with any writable directory or file; outside the checkout only Muse's own profile applies for writes. Reads are not confined: measured on Muse 1.4.14, `read_file` reads files outside the checkout, so nothing stops it reading other files, including credentials the login user can read, and a prompt in the candidate could steer them into a review or to the Meta API. The worker record, `orbit doctor` and the final report say so |

Each family accepts only its own tier names: `muse-sandbox` on a Codex
provider and `codex-sandbox` on a Muse provider are configuration errors, and
`tier` on a Claude provider stays one. Use `os-sandbox` (`META_API_KEY` plus
`srt`) where unconfined reads matter; it has not yet been run live
([interfaces/muse](interfaces/muse.md)). `orbit doctor` reports the tier the
Muse reviewer will use and why, the credential source, the model and the
eligibility (`muse.worker-tier`), and the final report names the tier, why and
its limitations for a Muse reviewer. As with Codex, a person, not an agent, must
make any edit to `providers.muse.data_policy_eligible`.

`isolation.limits` is on by default. Set a value to `null` to turn that limit
off. It sets hard per-process limits on every worker shell command and check.
With `sandbox-runtime` and `none` the first three are applied by `bash` with
`ulimit` right before the command starts (inside the sandbox, so srt itself is
not limited); with `container` they become `docker --ulimit` flags next to the
container's own memory, CPU and pids limits. A wrapped command cannot raise
them again. `max_processes` is the kernel's per-user limit: it counts every
process of your user id, not only the command's, so if your account already
runs more than 2048 processes (a desktop with many applications can), raise it
or the command will fail to start processes. When limits are set and no
`bash` is found, the command is refused rather than run without them.

`memory_mb` cannot be a ulimit (RLIMIT_AS breaks node, the JVM and Go, and
macOS ignores RLIMIT_RSS), so under `sandbox-runtime` a watchdog starts the
command, samples the resident memory of the command's process group and
descendants with `ps` every 500 ms, and kills them all with SIGKILL when the
sum passes the limit. The check or worker is then recorded as a resource-limit
failure that names the limit. It samples, so a command that allocates faster
than that can overshoot before it is stopped, and it sums resident sets, so
memory shared between processes counts once per process. Without `ps` (or
node), the command is refused rather than run without the limit.

What each provider enforces:

| limit | sandbox-runtime | container | none |
| --- | --- | --- | --- |
| `cpu_seconds` | ulimit | `--ulimit cpu` | ulimit |
| `max_processes` | ulimit | `--ulimit nproc`, plus `container.pids` | ulimit |
| `max_file_mb` | ulimit | `--ulimit fsize` | ulimit |
| `memory_mb` | resident-memory watchdog | not used; `container.memory_mb` is enforced by Docker | not enforced |

`none` runs commands with every permission of the Orbit user and applies only
the ulimit limits; it enforces no memory limit. The wall-clock timeout is the
caller's job under every provider.

`require_resource_limits` (default `false`) turns a gap in that table into a
refusal. By default a limit the provider cannot enforce is only stated in the
evidence record. With `true`, the environment gate at preflight blocks the run
(before any worker starts) when a limit that is not `null` cannot be enforced,
and `orbit doctor` fails its isolation check with the same message. The
ulimit-based limits are enforced by every provider, so only `memory_mb` can be
refused:

- `sandbox-runtime` is refused: its watchdog samples resident memory and a fast
  allocation can overshoot it, so it is not a hard cap.
- `none` is refused: it enforces no memory limit.
- `container` is accepted when `container.memory_mb` (Docker's hard cap, which
  replaces `limits.memory_mb`) is no higher than `limits.memory_mb`, and refused
  when it is higher or `container` is not set.

To satisfy it, use the `container` provider, set `limits.memory_mb: null` to
run without a memory limit (the other limits stay required), or set
`require_resource_limits: false`.

## routing and retention

```yaml
routing:
  allowed_models: [opus, sonnet, haiku]   # fable is excluded on purpose
  overrides: {}                           # work kind -> family or exact id, within allowed_models
  output_budgets:                         # output tokens per role, 100 to 200000
    planner: 16000
    implementer: 24000
    verifier: 8000
    reviewer: 12000
    inquisitor: 6000
    curator: 8000
    explorer: 6000
  learning:                               # measured outcomes may move work to a cheaper model
    enabled: true                         # false: routing reads no outcomes; they are still recorded
    min_samples: 20                       # judged outcomes of one model in one task class, 1 to 100000
    min_pass_rate: 0.8                    # measured pass rate needed to displace the table's choice, 0 to 1
    window_days: 90                       # older outcomes are not read, 1 to 3650
  implementers: [claude]                  # who may implement, in order; partners off until a benchmark shows they help

retention:
  keep_runs_days: 30
  redact_patterns: []                     # extra regular expressions redacted from logs and artifacts
```

`learning` decides when the measured outcomes of earlier implementation
attempts may displace the routing table's choice; the rules are in
[the learning layer](learning.md#routing-from-measured-outcomes). It only
chooses among `allowed_models`, and an entry in `overrides` always wins over
it. The settings are read from the policy frozen at the start of a run, like
every other setting.

`implementers` lists the providers that may implement a bounded unit
(routine coding and focused tests), in preference order (issue #176,
[ADR 0022](decisions/0022-partner-implementers.md)). The default, `[claude]`,
keeps partner implementers off: they stay off until a full benchmark shows they
help. Each entry is `claude` or a Codex or Muse provider defined under
`providers`, partners before `claude` (a partner listed after it is a config
error); with `[codex, claude]` an attempt goes to Codex on
`providers.codex.model` and `providers.codex.reasoning_effort`, in its own
writable worktree, and Claude's verification decides whether its candidate is
kept. Claude is always the fallback: once two of a partner's candidates in a
run failed verification or review, for the rest of a run once its quota or
login failed (classed `credentials`, recorded as `routing.partner-skipped`,
and charged to no candidate: the attempt goes on with Claude), when its
measured pass rate for the task class falls below `learning.min_pass_rate`, or
when its data policy is not attested. Codex implements under its own
`workspace-write` sandbox, or inside srt; Muse implements only inside srt
(`META_API_KEY` plus srt), so without them preflight skips it. Independence of
review is computed from who implemented, so Claude reviews a partner's work.

`output_budgets` defaults follow the token-efficiency table in
[the architecture](architecture.md); a partial map overrides only the roles it
names. A value is the most a worker may emit in one response: Orbit sets it as
the provider's per-response limit and states it in the worker's prompt. When a response exceeds its cap (the Claude CLI
reports "Claude's response exceeded the N output token maximum"), the unit is
retried once with the cap doubled, up to 32000, and the decision is recorded as
`worker.output-cap-raised`. A unit is raised once; a second overflow, or a cap
already at 32000, fails the unit as any other failed session would.
The `usage.output-budget-exceeded` event compares the final structured output,
estimated from its JSON at about four characters a token, with the budget. A
session's total output counts every response and every file it writes, so it is
recorded with the event but never judged against the budget (ADR 0016).

`redact_patterns` are JavaScript regular expressions (compiled with the `u`
flag). From the moment a run's policy is frozen or verified, every redaction
in that process applies them as well as the built-in secret shapes: the
controller log, worker prompts, check and CI logs, review packets and
`final.md`. A match becomes `[REDACTED:custom]`. A pattern that can match the
empty string is refused when the configuration is loaded, because it could
never be applied.

`keep_runs_days` is the artifact retention period. The retention pass
(`orbit gc`; `pruneExpiredRuns` in `src/storage/retention.ts`) removes
`.orbit/runs/<id>/`, the run's worktrees under `$ORBIT_HOME/worktrees/` and its
workers' private temp directories under the temp roots (`/tmp/orbit-<uid>`, and `orbit-<uid>` in `$TMPDIR`) for runs that ended (`SUCCEEDED`, `EXHAUSTED`, `IMPOSSIBLE` or `CANCELLED`) more than
that many days ago. `orbit gc --keep-days 0` prunes every finished run now. The
database rows stay and are marked with a `run.artifacts_pruned` event. A
`BLOCKED` run is never pruned, and neither is a run whose controller still holds
its lease. A run whose worktrees are still there is released first, the way its
end releases it (below), so its unfinished work is pinned in refs before
anything is deleted; a run whose release keeps a checkout is skipped with why.

Worktrees are separate from retention. A run that ends `SUCCEEDED` or
`CANCELLED` removes its own worktrees when it ends, since its result is the
branch and the candidate refs (`refs/orbit/<run>/candidates/<n>`), not the
checkout. A run that ends `EXHAUSTED` or `IMPOSSIBLE` keeps them for the
person who continues by hand, with a `worktrees.retained` event naming each,
and `orbit gc` removes them after retention. Nothing is lost when worktrees are
removed: every implementer checkout first has its
unfinished work (tracked changes, untracked files the repository does not
ignore, and commits made in the checkout that no ref holds) pinned in a ref, the
run's worktree as a candidate and each parallel unit's worktree under
`refs/orbit/<run>/unsaved/<worker>`; a checkout whose work could not be pinned
is kept. A checkout a worker may still be writing in (stopping it was not
confirmed) or a check may still run in is kept too, until a later controller
start confirms the worker stopped or closes the check, and `orbit gc` skips the
run until then. A release that a crash cut short is finished by the next
controller start, or by `orbit gc` before it removes anything. The final
report of an `EXHAUSTED` run says its worktree and evidence are preserved, names
the latest candidate ref, and says that `orbit gc` removes them after retention;
every report's next action names every pinned ref and every kept checkout with
why. A run that
stops `BLOCKED`, or is paused, keeps its worktrees, because it may resume from
them; those stay until the run is resumed to an end or cancelled.

## knowledge and guard

```yaml
knowledge:
  enabled: true
  share_globally: false
  max_advisory_tokens: 800
  curator_budget_usd: 0.25
  eval_budget_usd: 0          # 0 disables replay evaluations and automatic overlay adoption
  auto_adopt_overlays: true
  # lessons_in_prompts: false   # unset: verified planner lessons only; false: none; true: enable all participating roles
  max_prompt_lessons: 3       # with lessons_in_prompts: at most this many validated lessons per prompt
  lesson_expiry_days: 28      # a lesson with no supporting run for this long is not eligible
  # shared_memory:           # off when absent; see docs/learning.md, The shared memory store
  #   enabled: true
  #   command: [memory]

guard:
  terms_file: null            # null means ~/.config/publish-guard/terms.txt
  allowed_emails: []

verification:
  allow_flaky_pass: false
  fail_before: required
  fail_before_timeout_seconds: 900
```

See [the learning layer](learning.md). The guard reads a private-terms list that
Orbit never prints and never copies into a repository. The `verification` keys
are described in [verification](#verification).

## verification

```yaml
verification:
  allow_flaky_pass: false             # a pass that needed a rerun cannot make the verdict PASS
  fail_before: required               # off | advisory | required
  fail_before_timeout_seconds: 900    # 30 to 86400: the one bound of a whole probe
  check_parallelism: 1                # 1 to 16: checks run at once
```

`check_parallelism` is how many of the policy's checks run at once: the
candidate's checks in verification and the baseline at PREFLIGHT (the
fail-before probes still run one check at a time). No check reads another
check's output, so any of them may run together, which cuts a verification
round to roughly its slowest check. They still share the machine and the
checkout, so keep 1 when a suite is timing-sensitive under load. A check
that rewrites a tracked file while others run voids the evidence of the whole
set (STALE_EVIDENCE), as it would stop the next check when they run one at a
time. The dependency install always runs first, alone. `orbit doctor` says
when it is above 1.

`allow_flaky_pass` is described with the checks above. `fail_before` decides
what Orbit does with the question a new test raises: does it fail without the
change ([ADR 0014](decisions/0014-fail-before.md)). Once a candidate is
otherwise acceptable (every required check passed, or failed exactly as its
approved baseline exception records) and changes a test, Orbit
runs each command check of category `test` that a criterion cites, and that
passed on the base revision, on a probe tree: the base tree with the
candidate's test-owned files (test files, and what only a test build reads:
test directories, Go `testdata/`, JVM test source sets and their `resources/`,
a .NET test project's folder and project file). A failing run is repeated once.
Each probed check is **failed-before** (every attempt failed, at least two, with
no environment signal in the output), **passed-before** (every attempt passed)
or **not established** (a timeout, an `ERROR`, mixed results, an environment
signal anywhere in the output, a failed install, a probe tree git refuses, the
probe's bound, or a failing log that cannot be read whole in one pass of the
environment classifier: cut short, or longer than 200,000 lines). Every
attempt's log, a passing one's too, is scanned for environment signals however
long it is, and an `ERROR` or an environment signal is never offered for
acceptance. The locked install that prepares the probe tree keeps to the same
bound. An install attempt the bound cuts short is the budget's, which a person
may accept; an install that failed, even once before its retry was cut short,
is an install failure, which is never accepted. An install whose log shows an
environment signal stops the probe as an environment cause even when it exits
0, and one whose log was cut short stops it as unscanned: on the probe tree a
failing test is the evidence, so a half-built tree must not produce one. A criterion citing several
probed checks takes every open check's cause into account. A
candidate that changes a dependency manifest or lockfile outside test-owned
files is not probed, also when a person authorized the change once. The judgement is by exit status only: a compile or import
error counts as failing, so failed-before means "the tests depend on the
change", not "an assertion failed".

| `fail_before` | What it does |
|---|---|
| `off` | No probe; `unverified` says it was not run. |
| `advisory` | The probe runs and each criterion's `fail_before` entry in the report carries its outcome; `unverified` gains one line when a criterion's new tests passed on the base revision or could not be probed. Nothing else changes: the reviewer and the Inquisition are shown nothing of the probe. |
| `required` (default) | failed-before supports the criterion, whatever the failure: a compile, collection or import failure of a new symbol counts and is not a review finding. The review packet shows the lines of each probe log that report a failure (the log is check-wide), and the reviewer reviews the new tests' quality only (a tautology, an assertion that cannot fail with any implementation). passed-before leaves it unverified and goes to repair; when the repair attempts run out, the run asks a person whether to accept the criterion without fail-before for that tree. Not established blocks the run with a question per criterion; an environment, `ERROR` or install cause is never offered for acceptance: fix it and `orbit resume` runs the probe again. |

Under `required`, a plan that maps tests to criteria (every plan a planner
writes since issue #200) is judged per criterion, not per check: each
criterion's mapped test files run alone with their check's `tests_command`, on
the probe tree, where a change criterion's tests must fail and a keep
criterion's must pass, and on the candidate, where both must pass. One mapped
test that does not leaves the criterion unproven, whatever the others showed. A
UI criterion keeps the browser probe. Before delivery, the
[proof gate](spec.md#completion-proof) then audits each criterion in a fresh
reviewer session that sees only the criterion and its tests, checks each MUST of
the goal against quoted lines of the candidate, and checks the pull request body
and the changed documents against the candidate; an open result goes to repair,
and nothing is delivered before it closes. Under `advisory` and `off` neither the
per-criterion probe nor the proof gate runs.

In every mode, `off` included, a criterion mapped to a test that is not a file
in the candidate's commit is never supported (issue #261). Its `fail_before`
entry is not established with the cause `missing`, the report leaves it
unverified and names each such file ("AC-1's test tests/acceptance/x.test.ts is
not in the candidate"), and no person is asked to accept it: a repair that adds
the file is the way on. Under `required`, the other mapped tests of such a
criterion are still run alone as any mapped test is: only when a check can run
one alone, the candidate is otherwise acceptable and it changes no dependency
manifest or lockfile outside test-owned paths. A UI criterion's mapped tests are
never run alone. A person-checked criterion has no test, so this does not apply
to it.

Only a person sets it, in this file or for one run with `orbit run
--fail-before <mode>`, which can raise the policy's mode (`off` < `advisory` <
`required`) and is refused when it would lower it. It is frozen in the run's
policy snapshot; a run started before the key existed reads it as `off`. The
probe costs one install and one or two runs of each affected check per
candidate, and its time counts against `wall_minutes`: it is skipped (not
established) when less wall time is left than `fail_before_timeout_seconds`.
Its attempts are recorded apart from the run's checks, and a later candidate
with the same probe tree (a repair of production code only) reuses them. The
same probe judges a review repair's test on the pre-repair tree (see
[checks](#checks)), within the same bound for each probe tree and whatever the
mode.

Browser journeys are probed too (ADR 0016). A journey check (`ui.journey_check_ids`,
or a check of kind `playwright`) whose directory holds a journey the candidate adds
or changes runs on the base revision with the candidate's test-owned changes,
through the same ui runner and app fixture as verification. The baseline runs
command checks only, so the probe first runs the journeys on the base revision
alone, once per run (reused by the base tree), and a failure counts only after
that control passed. Only a failed journey is a failure (a skipped one is not),
a browser that never started or a process that never reached the repository's
code establishes nothing, one deadline covers the control and each attempt, and
with no `ui.environment.start_command` the journeys are not probed, since they
would run against a server Orbit did not start from the probe's checkout.

A criterion that states its tests fail on the base revision, and an assumption
that a check runs the new tests, are Orbit's to establish, so the probe decides
them (ADR 0016). Such a criterion is supported only when its fail-before outcome
is failed-before, never by a passing log; such an assumption is supported only
when each check it names (or every probed check, when it names none) failed
before, and one that names a check that is not configured stays unverified. An
unverified one blocks under `required` and is a residual risk under `advisory`
or `off`. The wording only selects these statements, and only to make Orbit
stricter: a negated statement is not one of them. A changed assumption makes the
evidence stale.

In every mode, a review finding is a note if and only if the reviewer files it
under the category `evidence-classification`, no check confirms it and no
report of it has a security id (`SEC-`), since a security finding fails closed.
The reviewer brief reserves that category for a finding that disputes a
classification Orbit recorded of its own evidence, or a criterion's promise of
one (today the fail-before outcome, for example "the fail-before evidence shows
only a load failure"), and asks for nothing a change to the candidate can give; a finding about the tests'
content, coverage or assertions or the code's behaviour, or one that mixes
both, uses its normal category. A note is a `review.finding.noted` decision and
never blocks, goes to repair or goes to the Inquisition: a repair changes the
candidate, not the base revision. The claim's wording is never read to decide
it, since a wording rule can silence a real defect however it is tightened, and
any other category, one an older reviewer writes included, is an ordinary
finding. A review that asked for repair only through such notes approves
nothing, so the tree first gets one fresh review (a `review.fresh` decision,
charged to `review_rounds` like any review), told that the recorded outcome is
not a finding. It is an ordinary review: its `APPROVE` lets the run go on, and
a defect of the candidate it reports goes to repair as any review's would. If
it again asks for repair only through such notes, or at the `review_rounds`
cap, the run ends `BLOCKED` naming the findings, and a resume starts no second
fresh review, so the way forward is a new run. The planner does not write a
criterion that the new tests fail on the base revision, since that is this
setting's to establish, and the Inquisition never requires fail-before
mechanics such as a mutant run or a stub implementation. Orbit never removes a
criterion: one the planner writes all the same stays as written. So the
reviewer brief, the packet under `advisory` and `off` and the fresh review's
prompt say, whatever the criteria say, that a criterion's promise that the new
tests fail on the base revision is not a finding against the candidate and does
not withhold `APPROVE`; its other clauses are judged as usual ([ADR 0014,
addendum](decisions/0014-fail-before.md)).

## notifications

```yaml
notifications:
  desktop: true               # Linux notify-send only; skipped on macOS (use the webhook)
  webhook: null               # or { url_env: ORBIT_WEBHOOK_URL }
  github_comment: false       # comment on the run's pull request, else on remote_answers.issue; and on the issue a run was started from
  remote_answers:
    enabled: false            # accept "/orbit answer <question-id> <choice>" comments
    issue: null               # an issue linked to every run started under this policy
    poll_seconds: 120         # 30 to 3600
```

When a run ends or asks a question, Orbit notifies through these channels
([operations](operations.md#notifications-and-remote-answers), ADR 0008). The
payload holds the run id, state, a short redacted reason, the next action and
the open question ids, nothing else. `webhook.url_env` names the environment
variable that holds the URL: the URL itself is never written in this file, and
a credential variable (`GH_TOKEN` and the like) is refused. The webhook must be
`https` (plain `http` only to a loopback host), its host must be covered by
`network.allowed_hosts`, and redirects are not followed. The body is JSON with
a Slack-compatible `text` field and the payload under `orbit`. Comments and
remote answers go through `GH_TOKEN`; with `delivery.provider: fake` they use
`.orbit/fake-github-threads.json` instead. A run started with
`orbit run --issue` also posts its outcome on that issue when it ends, only
with `github_comment: true`
([operations](operations.md#running-an-issue)). A run keeps the settings it started
with, like the rest of its policy; a run whose frozen policy no longer verifies
notifies on the desktop only (Linux; nothing on macOS).

## repo_map

```yaml
repo_map:
  history: false              # advisory file associations from first-parent Git history
  max_commits: 1000           # maximum first-parent commits to consider
  min_support: 3              # eligible commits changing both files
  min_confidence: 0.6         # proportion of changes to the first file that also changed its partner
  prompt_slice: false         # off until a full benchmark shows the slice helps
  prompt_slice_tokens: 1500   # 100 to 8000
  prompt_slice_min_files: 500 # repositories with fewer tracked files get no slice
```

Use `orbit map build --history` for a one-time index. `orbit map query <path>` lists partners with support and directional confidence for the indexed commit. Enabling `repo_map.history` also records missing partners against each candidate's frozen base. Merge commits, changes touching more than 30 files, and generated paths are excluded. In shallow clones only available parent diffs contribute. The report labels partners as advisory. The review prompt includes them when `prompt_slice` is enabled.


For JavaScript and TypeScript, the map reads the nearest `tsconfig.json` or `jsconfig.json`, including local relative `extends`, `baseUrl` and `paths`. It also reads package-local `#imports` and package names in the root npm or pnpm workspace. Workspace entries resolve through `exports`, `main`, or an index file. Ambiguous conditional entries are omitted. All configuration comes from the mapped Git tree.

C# namespace imports link to type declarations in the importing project and its directly referenced projects. A namespace import supplies test evidence only for a type named in the test. Java and Kotlin explicit type imports resolve to a unique declaration under a module's `src/main` or `src/test` Java or Kotlin root. Wildcard JVM imports and ambiguous declarations supply no import evidence.

The repository map (`orbit map build`, `orbit map query <path>`) lists a
tree's files with their sizes, which are generated, which tests cover each
source file, the imports of TypeScript, JavaScript, Python, Rust, Go, C#, Java and Kotlin files,
and the paths each check names. It is built from git objects with no model
call and cached by tree hash in the clone's git directory. Two gates always use
it: scope inspection leaves files marked generated in both the base and the
candidate tree out of `changed_lines` (mark a committed bundle with
`dist/** linguist-generated` in `.gitattributes`; a TypeScript, JavaScript,
Python, Rust or Go file up to 1 MiB may instead carry, in its first kilobyte,
a comment line with an unquoted `@generated`, or a line that says both
generated and `DO NOT EDIT`), and a review finding filed as `missing-test` is refuted
when the map links a test in the candidate to its file. `prompt_slice` adds
the map's slice for the files a goal names to the planner and reviewer
prompts, and tells the implementer about `orbit map query`. When a goal names no
tracked path, each eligible file earns a point per importing file and per
distinct matching goal word of four or more letters. Ties sort by path.
Tests and generated files are excluded from the ranking. Compare this feature
on the demo with `orbit bench --tier lab --without repo-map`.

## Environment variables

| Variable | Effect |
|---|---|
| `ORBIT_HOME` | Orbit's user directory (default `~/.orbit`): logs, worktrees, global knowledge. |
| `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY` | Provider credentials, passed through to workers and nothing else. |
| `GH_TOKEN` | Delivery credential, used by the controller only. |
| `ORBIT_DEBUG` | Print stack traces for internal errors. |
| `ORBIT_NOTIFICATIONS` | `off` turns every notification channel off (CI, test suites). |
| the variable `notifications.webhook.url_env` names | The webhook URL; read by the controller only. |
