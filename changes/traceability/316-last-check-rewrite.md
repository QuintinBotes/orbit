section: 11
| #316 | The final serial check now blocks verification if it rewrites a tracked file. Ignored and untracked build output remains usable across checks. | `evidence/runner.ts:runCheckSet` | I/evidence/runner.test.ts, U/evidence/coverage-runner.test.ts | done |
