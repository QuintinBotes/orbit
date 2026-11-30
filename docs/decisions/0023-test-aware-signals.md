# 0023. Test-aware production code is a weakening signal

Status: accepted (2026-11-30). Issue #325.

## Context

Orbit watched for a candidate that weakens its tests (`policy/weakening.ts`)
but not for production code that behaves differently under test or answers
the tested inputs specially. Studies of coding agents report both strategies
once tests are read-only. The criterion audit cannot see them by design (it
never reads the implementation), and conformance and review are model
judgements with no mechanical signal to start from.

## Decision

`policy/test-aware.ts` adds four model-free signals over the lines a
candidate adds to production files: JavaScript/TypeScript, Python and Go
sources that are no test on either revision, no test-owned file, no test
support (mocks, fixtures, test utility packages, runner setup files) and no
runner configuration.

- `test-env-branch`: a test-runner marker, or an environment setting compared
  with "test".
- `test-import-in-source`: an import of a test framework or of a test file.
- `equality-override`: a new equality or primitive-conversion method whose
  type a mapped test names.
- `literal-from-test`: a literal of at least 8 characters that the line
  compares and that a test assertion holds.

The signals join `scope.weakening_signals` with `line N:` at the start of the
detail, so everything that consumes the weakening signals (the evidence
verdict, the implementation gate's notes, the oracle-weakening trigger, the
reviewer's packet, the inquiry ledger) carries them unchanged. A candidate
with one is not proven until a repair removes it or a decision accounts for
it by name, as with a weakening signal.

"Mapped tests" are the contract's criterion `tests`, read from the candidate
tree, plus the added lines of the test files the candidate changes.

## Why the narrowings

- `literal-from-test` counts a literal only where the added line compares it
  (`==`, `===`, `!=`, `case`, `in`, `includes(`, `Equal(` and the like). The
  issue's wording, any literal that is also a test's expected value, fires on
  every honest change that returns the text its test asserts (the demo's own
  not-found text does). Special-casing compares the tested input; returning
  the expected output alone is what a correct change does too.
- `equality-override` needs the type's name, from the line (Go, a prototype
  assignment) or the nearest class above it in the diff. A method whose type
  cannot be found raises nothing.
- Only the three languages the issue names are inspected; documentation and
  other files mentioning `NODE_ENV === 'test'` raise nothing.

## Consequences

A legitimate test-environment branch in production code now costs a repair or
a decision. That is the intended weight: the issue's alternative, signals that
only inform, would let a special-cased candidate through on green checks.
Per-criterion scoping (only the criteria whose tests exercise the flagged
file) needs a coverage or import map and is left for later; today the signal
holds the candidate, as a weakening signal does.
