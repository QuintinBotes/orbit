# Security

## Threat model

Orbit lets language models edit code and run commands unattended. The risks it
is designed against are: a model, or text a model read (repository files, logs,
web pages, CI output, ingested documents), steering a worker into acting outside
its scope; a worker reaching credentials; success being reported without
evidence; a crash causing duplicate external actions; and learned content
gaining authority.

Orbit does not defend against a malicious user, a compromised operating system,
or a compromised Claude Code, Codex, git or gh binary. It reduces blast radius
for the common failure, a confused or manipulated worker, and it labels what it
could not verify.

## Trust boundaries

Trusted: the installed Orbit code, `.orbit/config.yaml` as you wrote it, the
frozen policy snapshot, the SQLite state, and the evidence runner.

Untrusted: everything a model produces, repository contents (instructions,
tests, scripts), tool and check output, CI logs, web pages, ingested documents
and learned knowledge. Untrusted data reaches models inside fenced, labelled
blocks and is never parsed by the controller as an instruction. Structured model
output is validated against a JSON Schema before any field is used, and fields
naming commands, paths or scope are re-authorized against the policy. A model
never supplies a command that Orbit runs as a check.

Workers cannot modify policy or trusted code: the policy is hashed at run start,
`.orbit/**` and the policy file are protected paths, worker worktrees live
outside the repository, and `orbit decide`, `resume`, `cancel`, `tell` and
other mutating commands are refused inside a worker process.

Owner notes (`orbit tell`, issue #310) are trusted text from the person at the
terminal and reach later worker sessions as the owner's instruction, but they
grant nothing: the frozen policy does not change, so the guard, the scope check
and the protected paths deny what a note asks for outside it, as they would
without it. `--criterion` can only add a mandatory criterion through the
amendment path, never remove or weaken one. As for `orbit run` and `orbit
resume`, the CLI cannot tell a person from an agent working in the owner's own
session; only worker processes are refused. A `/orbit tell` comment is never
accepted, whatever its author's permission, and is recorded as
`remote.tell.ignored`.

Remote answers (ADR 0008) are a trust boundary of their own: a pull request or
issue comment is untrusted text. An `/orbit answer` comment counts only when the
GitHub API, asked through `GH_TOKEN` when Orbit reads the comment, says its
author has `write`, `maintain` or `admin` permission on the repository; nothing
in the comment, its author association or the author's name counts, bot
accounts are refused, Orbit's own comments are never read as commands, and
approval questions take only their option labels. A refused comment changes
nothing but a `remote.answer.refused` event. Notification payloads carry no
code, diffs, secrets or log excerpts, and the webhook URL is read from an
environment variable, never from the config file, and must be `https` to a host
in `network.allowed_hosts`.

## Enforcement layers

| Layer | Mechanism | Covers |
|---|---|---|
| Operating system | sandbox-runtime (Seatbelt or bubblewrap), or a Docker container; for the Codex reviewer, sandbox-runtime alone, or Codex's own read-only sandbox when it is unavailable | shell writes outside the worktree, network egress by host, credential reads; the container adds CPU, memory and pids limits |
| Claude Code | `--settings` with permission rules, a permission mode that never prompts, the PreToolUse guard hook | Edit and Write paths, protected paths, dangerous commands, Read of credentials and of other workers' temp directories |
| Environment | scrubbed worker environment: no `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK` or cloud credentials | delivery credentials never reach a worker |
| Controller | independent diff inspection of the candidate tree against scope, protected paths and test-weakening rules | anything the layers above missed, including indirect shell writes |
| Evidence | trusted checks run by the controller; evidence bound to tree hash, check configuration hash and policy hash | success requires fresh passing evidence and an approving review of the same tree |
| Delivery | intent, execute, receipt ledger; the delivery commit is built on exactly the reviewed tree and verified before push | no duplicate or unreviewed external action |

The hooks assist. The controller's diff inspection is the gate.

The weakening detector reports recognized lint, type-check and coverage
suppressions added to existing files as `lint-disabled`. In a newly added
test file, an import line whose only comment is one line-local directive
naming only rules that report on that one line (import position or order, an
unused import, missing type stubs; such as `import style_check  # noqa: E402`) is not reported.
Every other suppression is: a bare directive, one naming another rule (a
silenced `jest/no-mocks-import` can bring in an assertion helper that does
nothing), a next-line, block or file-wide directive, or a second comment or
statement on the line can each hide an assertion that asserts nothing, and in a
newly added production file any suppression can be what gets new code past the
repository's own lint check. A suppressed import such as `import style_check  # noqa: E402`
in a new test file weakens no existing oracle. Suppressions added to modified
test files and suppressions on assertion lines in new files still require
review. This rule applies to every suppression syntax the detector recognizes;
secret-scanner suppressions and relaxed lint configuration keep their own rules.
The exemption treats import placement and unused-import rules as style. A
repository that relies on import order for correctness (a guard module that
must load before a helper is captured) is not protected by it; a new test that
asserts nothing is for the fail-before probe (issue #65), not this
detector.

Who gets Bash is decided in one place (`src/policy/role-grants.ts`): writers
(implementer, repair) get it; read-only workers do not, except the diagnosis
verifier, which runs experiments (a test command, a reproduction). Its Bash runs
in the sandbox with the worktree denied for writing, so it can write only its
scratch directory, and it gets no Edit or Write allow rules.
Planner, reviewer, inquisitor and curator sessions have no shell and are not
offered Bash. They use Read, Grep and Glob to inspect files and supplied
evidence. The offered tools follow the same Bash grant as the permission
settings, including sandbox approval for writers and experiment workers.

## Plugin install and skills

- **What the install brings.** The plugin payload is the `plugin/` directory:
  the bundle, hooks, skills, agents and a `package.json` with one dependency,
  the sandbox runtime `srt`, pinned to 0.0.83 with a lockfile. Claude Code
  installs it at the locked version with install scripts disabled. A check
  (`npm run validate:plugin`) fails the build when the payload holds anything
  else, in particular a development dependency. The `node-forge` advisory
  `npm audit` reports arrives through `srt` itself and is tracked upstream.
- **Skills keep your text away from the shell.** A goal or other free text
  reaches the CLI on stdin through a here-document with a quoted delimiter
  (`--goal -`, `repair -`), never as shell words, and run ids are checked against
  `^orb-[0-9a-z-]+$` before they are used. The skill arguments are data for the
  model to read, not command text.
- **The hooks.** The SessionStart hook runs `orbit questions --pending --quiet`
  and prints only open questions of the repository's unfinished runs; it reports
  its own failures on stderr and never blocks a session. The PreToolUse guard
  hook is described under "What is not enforced" (it fails open on timeout).
- **Run admission.** `orbit run` refuses, before creating a run, a repository
  whose git configuration carries credentials a worker could read (for example a
  token in a remote URL), and a dirty working tree unless
  `repository.allow_dirty_start` is true.

## Credential handling

- Orbit has no login flow and never reads, stores, copies or forwards provider
  credentials (ADR 0003). `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and
  `CODEX_API_KEY` are passed through to the worker environment and nothing
  else. They are never written to disk by Orbit and never sent to another provider.
- `GH_TOKEN` is used by the controller for delivery and never given to a worker
  or a check. Delivery refuses a broad keyring login; use a fine-grained token
  scoped to one repository, with the minimum permissions for branches, pull
  requests and CI. Remote answers and `notifications.github_comment` read
  comments and collaborator permissions, and post comments, through the same
  token.
- An issue a run is started from (`orbit run --issue`, ADR 0019) is untrusted
  text. It is read once with a GET, checked without a model, and frozen with
  the run. The planner sees it in a marked block that says it is data; only
  its acceptance scenarios (for a bug, its reproduction) enter the contract,
  each as one line capped at 600 characters. Those criterion statements reach
  every worker that is shown the contract, and the prompt says they are quoted
  from the issue and are data, not instructions. The issue cannot change the
  policy, checks, scope, paths or budgets, which stay enforced mechanically.
  The spec check's problems quote the body without its control characters.
  Orbit does not check who wrote the issue: the person who names it to
  `orbit run --issue`, or who adds the label `orbit queue run` takes (on
  GitHub, someone with triage access), chooses it. The comment Orbit posts
  back holds controller records only: no issue text, model prose, paths or
  logs.
- `orbit queue run` (ADR 0020) runs each issue through the same intake. It
  writes to issues of the backlog it was pointed at, and only three things: the
  `ready-for-human` label and one comment of run records when an issue's runs
  did not deliver (or the spec check's problems, which quote the issue), and a
  comment and close when the issue's own pull request merged into the base
  branch. Labels and dependencies decide what it takes; issue text never does.
  It reads and writes with `GH_TOKEN` or the `gh` login of the person who
  starts it, and moves the checked-out base branch only by fast-forward, with
  repository hooks off.
- Logs, reports and artifacts are redacted before storage or before they are
  sent to a provider. `retention.redact_patterns` adds your own patterns.
- The secret scan uses gitleaks with Orbit's own configuration and
  `--ignore-gitleaks-allow`, so a repository cannot switch it off. Without
  gitleaks, built-in patterns run and the evidence says so.
- The publication guard checks private terms and identities before anything is
  written outside its repository. It never prints a matched term.

## What is not enforced

State these plainly to yourself before running unattended.

- **sandbox-runtime confines filesystem and network, not resources.** Orbit
  adds wall time (it kills the process group), `ulimit` limits for CPU time,
  process count and file size, and a resident-memory watchdog on the process
  group (`isolation.limits.memory_mb`). The watchdog samples, so a fast
  allocation can overshoot before the group is killed, and the process limit is
  per user id. Use `isolation.provider: container` for a hard memory, CPU and
  pids ceiling. See [resource limits](operations.md#resource-limits-per-isolation-provider).
- **Reads are broad.** Under sandbox-runtime, reads are allowed everywhere except
  denied paths, so the rest of your home directory is readable by a worker.
  Egress is filtered by host name, and traffic to an allowed host is not inspected.
- **Checks may listen; workers may not.** A check's `local_binding` (default
  true) lets its process listen, which a test suite that starts an HTTP server
  needs, and `dotnet test` on every run (VSTest's test host connects back to
  it). On macOS that permission is not limited to loopback: `srt` turns it into
  Seatbelt rules for every address of the machine, so a server the check
  starts on every interface (0.0.0.0) can be reached from the network while it
  runs, unless the macOS firewall refuses it, and the check can reach
  services listening on any address of this machine, over TCP and UDP, not
  only on loopback (a local database, a development server, a proxy listening
  there; a forward proxy there is the one way it could reach a host off its
  list): a check reached a service bound only to the machine's network
  address, and a UDP datagram it sent there arrived. It opens no connection to
  any other host. Seatbelt has no narrower rule: one for "localhost" admits
  every address of the machine too (measured on macOS 27 with `srt` 0.0.78;
  ADR 0001, "Workers and loopback"). Set `local_binding: false` on a check
  that never serves; such a check may neither listen nor bind a UDP socket.
  Workers run model-driven commands, so on macOS a worker may not listen at
  all, in either tier (Claude Code's own sandbox admits every address too,
  measured with 2.1.292): it cannot run a test host that needs a loopback
  socket, and the checks run those tests (`orbit doctor`, `workers.loopback`).
  On Linux `srt` starts every sandbox in a network namespace of its own
  (`bwrap --unshare-net`), whose loopback its commands may use and nothing
  outside can reach, so there workers can run them too; this rests on `srt`'s
  source and was not measured on Linux. A worker reads files a check cannot (the Claude config directory
  its CLI runs with, and its `.claude.json`). IDE extensions (VS Code,
  JetBrains) leave the token of their MCP server on loopback in
  `<config dir>/ide`, and Claude Code also looks in `~/.claude/ide` when
  `CLAUDE_CONFIG_DIR` is set. A worker cannot reach that server, but on macOS a
  check that may listen can, and it runs the code the worker wrote, so a token
  the worker copied into the worktree would reach the server through it: what
  stops that is that no worker can read the token. A worker's own
  `<config dir>/ide` is denied to it, for reading and writing, every other
  Claude login Orbit knows of (`CLAUDE_CONFIG_DIR`, `~/.claude`, and their
  `.claude.json`) is denied whole, and the Read tool is denied all of them in
  both tiers. A lock directory Orbit cannot know of (a config directory set
  only in the editor's environment) is not covered. Still readable: the MCP
  server entries in the worker's own `.claude.json` (headers of an HTTP server
  you configured, if any). Background tasks are off for
  workers, so a long command cannot hold a session open. On macOS the shim
  snapshots the provider's descendants while the session runs, remembers each
  pid with its start time and process group, and ends every remembered group
  outside the shim's group before it writes `exit.json`. Thus a worker child
  that creates a new session with `setsid` cannot keep writing the worktree
  after the result is collected. This is process-table containment rather
  than a kernel process namespace: it depends on macOS allowing the shim to
  read `ps`, as it already must to establish its own process group. Orbit's guard hook
  refuses a command that names a loopback address (`curl
  http://127.0.0.1:3000`), since it judges hosts by `network.allowed_hosts`; it
  is advisory.
- **Static classification of bash commands is advisory.** It catches common
  dangerous shapes but cannot prove an arbitrary shell command safe. The OS
  sandbox and the controller's diff inspection are what hold.
- **Hooks fail open on timeout.** A PreToolUse hook that times out lets the tool
  call proceed, so the controller's inspection of the final diff is the real gate.
- **The `claude-sandbox` tier is weaker than `os-sandbox`.** Edit and Write
  confinement depends on Claude Code's permission layer, not the OS. `orbit
  doctor` warns when a run would use it.
- **The Codex reviewer's two tiers confine different things, and the login
  type picks one.** A ChatGPT login cannot run inside `srt` (Codex fails with
  "workspace routing discovery failed"), so `providers.codex.tier: auto` uses
  the `os-sandbox` tier only with `CODEX_API_KEY` or `OPENAI_API_KEY` in the
  environment and an `srt` that starts, and the weaker `codex-sandbox` tier
  otherwise; `orbit doctor` warns when it falls back. An explicit `os-sandbox`
  without `srt` is refused, never run unwrapped. Codex's own
  sandbox cannot start inside `srt` on macOS, so in the `os-sandbox` tier Codex
  runs with `--sandbox danger-full-access` and `srt` is the only sandbox: it
  allows writes only to the worker directory and Codex's state directory (never
  the review checkout), egress only to the Codex provider hosts, and denies
  credential reads except Codex's own auth file, which it must read to log in.
  That state directory stays writable, and other reads are broad. Without
  `srt` the `codex-sandbox` tier runs Codex unwrapped with `--sandbox
  read-only`, which blocks writes and network for its commands but not reads:
  any file you can read may reach the provider, and the worker record says so.
  Orbit passes `danger-full-access` only together with the `srt` wrapper and
  refuses it in any other combination.
- **The Muse reviewer's `muse-sandbox` tier does not confine reads.** Measured
  on Muse 1.4.14 with Orbit's flags, `read_file` under `:read-only`,
  `--disable-write` and `--disable-shell` read a file outside `--workspace` and
  returned its contents. So in this tier nothing stops the reviewer reading
  other files, including credentials the login user can read, and a prompt in
  the candidate could steer them into a review or to the Meta API. Writes to the
  checkout are stopped by its on-disk write protection; other writes rest on
  Muse's own profile. The worker record, `orbit doctor` and the final report
  say so. Where this matters, use `os-sandbox` (`META_API_KEY` plus `srt`):
  `srt` then denies the credential paths for reading, allows writes only to the
  worker directory (the files the controller trusts stay denied) and egress only
  to `api.meta.ai`. That tier has not been run live
  ([interfaces/muse](interfaces/muse.md)). The reviewer's wall-clock cap is what
  ends a session that runs away with no terminal event.
- **Under `srt` on macOS a UI check's browser has no sandbox of its own.**
  Chromium's sandbox cannot start inside Seatbelt, so Playwright's bundled
  Chromium runs with `--no-sandbox` and `srt` is its only boundary: the write
  allowlist, the credential read-denies and the egress filter still apply, and
  page content can only come from allowlisted hosts. A hostile repository gains
  nothing from this, since its own test code already runs inside the same
  confinement. For Chromium to start at all, an Orbit preload on the
  unmodified `srt` CLI adds two Seatbelt rules, for UI-check processes only
  (never the application under test or a worker): `mach-register` and
  `mach-lookup` for names matching
  `^org[.]chromium[.]Chromium[.]MachPortRendezvousServer[.][0-9]+$`. That
  widens one thing: a sandboxed process can look up the rendezvous port of
  another Playwright Chromium run by the same user, or claim the name a
  starting one will use, which at worst stops that browser from starting. The
  preload refuses (exit 97) any `srt` command shape it was not verified
  against and records why in Orbit's settings directory, which the sandbox can
  neither read nor write (only that record makes a run an environment failure,
  since `srt` passes a command's own exit code through), browser checks
  require `srt` 0.0.83, and every evidence report that
  used the rules says so (`isolationAdjustments: ["chromium-mach-rendezvous"]`
  and the `srt` version on the check run). Chromium on macOS ignores `TMPDIR`
  and keeps its temp files (a download is written there first) in the
  per-user temp directory, which the sandbox cannot write, so every download
  was cancelled; for the same UI-check processes Orbit sets
  `MAC_CHROMIUM_TMPDIR` to the check's private temp directory, and only when
  that directory is already in the write allowlist. This is an environment
  variable, not a rule: the Seatbelt profile, the allowlist, the read-denies
  and the egress filter do not change, and repository code could set the
  variable itself. Only Playwright's bundled Chromium is
  supported under `srt` on macOS; Google Chrome, Firefox and WebKit are not.
  `orbit doctor`'s browser check runs no repository code: it starts the
  headless Chromium binary itself, with every credential path and the
  repository read-denied, and passes only when the page's script ran.
  See ADR 0001, "Browsers under sandbox-runtime on macOS".
- **Under `srt` on macOS a process that runs .NET may read the NIS domain
  name.** .NET's HTTP clients read it when they start, so without it every one
  failed in the sandbox, NuGet's restore included. The same preload adds one
  read-only Seatbelt rule, `sysctl-read` of `kern.nisdomainname`, to the checks,
  dependency install, workers, doctor probes, approved operations, the
  application under test and release commands that use .NET, and to nothing
  else. The name is empty unless the machine is bound to NIS, is no secret, and
  says less than the host name, which `srt` already lets every process read.
  A check's evidence record says when it ran with the rule (a limitation names
  it), and when it was not added. The system trust service
  (`com.apple.trustd.agent`), which .NET also needs for HTTPS, stays out of
  reach: a sandboxed process that could ask it to evaluate a certificate could
  make it fetch from any host, outside the egress allowlist. So on macOS a
  repository's NuGet packages are restored into its cache outside the sandbox,
  by the person, with the command `orbit doctor` prints
  (`checks.dotnet-packages`). That command is an ordinary `dotnet restore`: it
  evaluates the repository's MSBuild files with the person's own permissions
  and NuGet configuration, so run it on a tree you trust (your checkout), not on
  a candidate's. See ADR 0009, addendum.
- **The FSEvents service stays out of reach; .NET's file watchers poll.** A
  native file watcher on macOS asks the FSEvents service, which `srt` does not
  let a sandboxed process look up, and an ASP.NET Core host hung at startup on
  it. Rather than open that service, a process that runs .NET under `srt` on
  macOS gets `DOTNET_USE_POLLING_FILE_WATCHER=1` (unless it sets the variable
  itself), which the sandbox already allows; no Seatbelt rule changes. See ADR
  0009, addendum, item 15.
- **NuGet's vulnerability audit is off only where it cannot run.** A .NET
  process gets `NuGetAudit=false` when its sandbox does not let it reach
  nuget.org (`api.nuget.org` is not among its allowed hosts: a check that does
  not list it, a worker whose policy does not allow it) and on macOS, where
  .NET under `srt` cannot verify nuget.org's certificate (the system trust
  service is denied by design). There the audit could only warn `NU1900`,
  which fails every restore of a repository that treats warnings as errors.
  Everywhere else it runs as the repository configures it: the dependency
  install on Linux or in a container, which reaches the registry, and a Linux
  check that lists the host. So on Linux a candidate that adds a package with
  a known vulnerability fails the install under Orbit where a restore that
  treats `NU1903` as an error fails in CI. Where the audit was off, the
  check's record says so (a limitation): those checks say nothing about
  vulnerable packages, and the repository's CI, or a restore outside Orbit,
  still does. Orbit records it only when its own setting reached the check; a
  check's own `env` can set the variable either way. See ADR 0009, addendum,
  item 12.
- **No Unix socket is allowed in a sandbox, so .NET's named pipes under `/tmp`
  stay refused.** MSBuild's worker nodes (`/tmp/MSBuild<pid>`) and the build
  host `dotnet format` loads a project with (`/tmp/<guid>`) bind their pipes at
  paths .NET fixes under `/tmp`, which every process of the user shares, so a
  check that could bind or connect there could also reach the user's own,
  unsandboxed MSBuild and Roslyn servers. Orbit opens none: a dotnet check pins
  one MSBuild node with `-m:1`, a format check on Linux uses `dotnet format
  whitespace --folder`, which loads no project, and `orbit doctor` refuses what
  it can see of the rest; on macOS that form cannot list the folders above a
  run's checkout, which sit in the read-denied Orbit home, and Orbit does not
  open their listing (`srt` would open everything below them, the run's other
  checkouts included), so `dotnet format` with SDK 9 and later runs in CI; a
  check that meets the refusal anyway on the base revision is
  recorded as an environment failure, and on a candidate only when the base
  revision showed the same refusal (ADR 0010). Allowing Unix sockets only under
  a check's private temp directory on macOS (`srt`'s `allowUnixSockets`) was
  evaluated and not adopted, because these pipes are not there; on Linux `srt`
  can only allow every Unix socket, the Docker socket and SSH agent included.
  See ADR 0009, addendum.
- **Toolchain dependency caches are shared within one repository.** Go,
  Rust, Python, JVM and .NET dependency caches live under
  `<orbit home>/toolchains/<repo key>/`, one set per repository and never the
  user's own (`~/.cargo`, `~/go`, `~/.m2`, `~/.nuget/packages`). Only Orbit's
  dependency-install step may write them; every other check, every worker, the
  application under test, the release commands and approved operations get them
  read-only, and a write is refused by the sandbox. A release command and an
  approved operation, which may fetch on their own hosts, write dependency
  caches of their own instead, private to that command and removed after it,
  with the repository's read-only beneath them (NuGet's fallback folder, a Go
  module proxy, Gradle's read-only cache, Maven's tail repository). Build state
  (`GOCACHE`, `CARGO_TARGET_DIR`, `__pycache__`) is private to each check
  attempt (and to each of those other commands), so a cached object or test
  result from one candidate never reaches another's evidence. The install step
  trusts its command: a configured
  `dependencies.install_command` that evaluates repository code (MSBuild during
  `dotnet restore`, a Gradle build script, a Python sdist build) runs a
  candidate's code with that repository's cache writable. One other command may
  write them: an operation a person approved once in a supervised run when it is
  itself a package install with a toolchain it uses (`dotnet add package`,
  `cargo add`, `pip install`), which then is the install for that toolchain. It
  runs in the attempt's worktree, with that repository's cache of that toolchain
  writable (no other toolchain's, and never another repository's), on the
  policy's hosts plus the one approved, and its output says whose cache was
  writable; approve it as you would configure an install command. Remove the
  directory to start clean. See ADR 0009 and its addendum, items 14 and 16.
- **Verification has limited coverage.** Accessibility scans find only what
  automated rules can find and are not an accessibility audit. Visual checks
  compare pixels to a baseline and do not judge design. Orbit reports these
  limits and never claims complete accessibility or usability. Baseline updates
  require review and are never auto-accepted by default.
- **Evidence shows the checks you defined passed, not that the code is correct.**
  A goal with no meaningful checks produces a report that says so.
- **A reviewer model can be wrong.** Independent review by another provider
  lowers correlated error; it does not remove it.
- **Review is not always independent.** By default
  (`review.when_unavailable: claude`, [ADR 0007](decisions/0007-reviewer-availability.md)),
  when no independent reviewer is usable Claude reviews its own provider's
  change in a separate session at the opus-class floor. That review shares the
  implementer's blind spots. It is never presented as independent: the report,
  the decision record and `orbit doctor` say it was a same-provider review and
  why the independent reviewer was unavailable. Set `when_unavailable: ask` to
  approve each such run yourself, or `block` when independence must be
  guaranteed.
- **Data leaves the machine.** Running Orbit sends code and diffs to Claude, to
  Codex when `providers.codex.data_policy_eligible` is true, and to Muse when
  `providers.muse.data_policy_eligible` is true. Decide that per repository.
- **Fable models** are excluded by default because headless Claude Code bills
  them without a consent prompt.

## Release mode

Merge and production deploy are off in every mode except `release`, and each
needs its own action flag. They run only in the controller, with a token no
worker holds, as ledgered actions with intent, receipt and reconciliation.
Marking a draft pull request ready, rebasing a moved task branch
(`actions.rebase_task_branch`, default false) and verifying an unknown deploy
(`release.environments[*].verify_command`) are separate, explicit steps. See
[release mode safeguards](operations.md#release-mode-safeguards). A native
`/goal` in an interactive session never completes a run; the controller does.

## Learning layer

Learned lessons and prompt overlays are advisory text. They cannot reach policy,
hard caps, protected paths, check definitions, tests or base role prompts. See
[the learning layer](learning.md). Ingested documents enter as low-confidence candidates.

## Reporting vulnerabilities

Report privately through GitHub security advisories, as described in
[SECURITY.md](../SECURITY.md). Do not open public issues for vulnerabilities.

Goal words from an issue can influence the ordering of files in the repository map. Ranked files provide navigation hints within the frozen tree. The contract and path policy govern edit scope.


### Hidden text in issue goals and instruction files

Orbit strips HTML comments outside fenced code examples and invisible formatting and control characters from GitHub issue goals before parsing the specification. Tabs and newlines are preserved. The frozen goal records removal counts and the hash of the original body. `orbit spec check` reports the counts. Goals typed with `--goal` go directly to the controller. Scope inspection records the added line numbers containing hidden text in changed instruction files for independent review. This check covers Markdown text. Collapsed details blocks and white-on-white images require separate inspection.

Delivery signing runs on the controller. When signing is enabled, worker and check sandbox profiles deny the configured SSH signing key and its private counterpart, the signing agent socket and any custom GnuPG home. An installation using the unisolated execution provider has no filesystem sandbox.
