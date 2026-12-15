# Diagnose replacement identity refusal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan inline, task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Report safe expected and observed identity values on a refused replacement without changing worker ownership or handoff decisions.

**Architecture:** Keep comparison and message construction in `src/worker.mjs:ensureWorker()`. Use the existing injected spawn seam and disposable worker fixture for public-interface regression proof. Do not modify lock schemas or the extension loader.

**Tech Stack:** Node ESM, YAML, `node:test`, fixture-owned child processes.

**Spec:** `docs/specs/2026-12-15-issue-12-report-expected-and-observed-worker-identities-o-design.md`

## Inputs

- [Specification](../specs/2026-12-15-issue-12-report-expected-and-observed-worker-identities-o-design.md), including its inline visual.
- `docs/specs/2026-12-15-issue-11-refresh-worker-build-metadata-when-pi-reloads-th-design.md` for caller freshness.
- `docs/plans/2026-11-18-rolling-worker-reload-design.md` for handoff behavior.
- Base `538f5c2d44be90fdf92783b559063f2cccf84b33` contains rolling workers and issue #11.

## Global constraints

- Do not signal the serving production worker or touch the production store.
- Do not change the outcome or ordering of ownership, protocol, build, or handoff guards.
- Never trust lock text as safe log text. Bound and escape fields in the error.
- Do not write tests for documentation text or static configuration.
- Keep fixture processes and locks isolated and clean them up even on failed assertions.

## Review focus

- Caller A versus successor B with matching worker tokens: name only the build mismatch. Task 1.
- Mismatched `replaces` with matching builds: refuse with ownership values. Task 1.
- Mismatched successor protocol: refuse and include expected and observed protocol values. Task 1.
- Malformed, path-like, or long lock fields: display `unknown`, never raw unsafe text. Task 1.
- A live unresponsive lock: never launch a second worker. Task 1 reruns the existing worker safety tests.

## File responsibilities

- `src/worker.mjs`: private diagnosis formatter and existing replacement checks.
- `tests/worker.test.mjs`: behavioral regression through `ensureWorker()` and fixture worker ownership.
- `docs/devops/prototype.md`: operator guidance for build mismatch and safe refresh, without recommending worker termination.

### Task 1: Report identity evidence while retaining live workers

**Files:**
- Modify: `src/worker.mjs:70-145`.
- Modify: `tests/worker.test.mjs`.
- Modify: `docs/devops/prototype.md`.

**Interfaces:**
- Consumes: current `ensureWorker(storeDir, { spawnWorker, timeoutMs, retries })` and fixture helpers in `tests/worker.test.mjs`.
- Produces: the same `ensureWorker()` interface and refusal behavior; diagnostic text names `ownership`, `protocol`, and `build` mismatches.

- [ ] **Step 1: Prepare dependencies and write failing public-interface regression.** Run `npm ci` first and make required optional TypeBox/Pi SDK peers available on the host when absent. Copy `src/`, `bin/`, and `docs/sorted_short_words.csv` into a disposable fixture checkout, then link the installed `node_modules` there as `tests/workspace-reload.test.mjs:100-111` does. Give the fixture its own store. Start incumbent O from fixture build O with a held active job. Change a build input to A, calculate A independently with the fixture fingerprint algorithm in `tests/workspace-reload.test.mjs:29-34`, and load caller A from the fixture through a unique ESM URL. Change a build input again to B and independently calculate B. Require O, A, B to differ. Call caller A's `ensureWorker()` with a fixture-owned `spawnWorker` that records exactly one launched successor B and never signals it. Assert this first refusal reports build A versus B before handoff. While O holds the job and both locks exist, snapshot them and call A again with a fail-on-spawn adapter. Assert a second refusal labels only `build`, shows full A and B, shows expected incumbent O and observed `replaces` O, and leaves both lock owners and the active job unchanged. Assert zero additional launches, responsive owners, no kills, and a handoff marker for O. Reload `worker.mjs` from the fixture with another unique URL for caller B and call `ensureWorker()` with a fail-on-spawn adapter. Release the held job; assert exactly-once terminal job, zero additional launches, and safe promotion of B. Use bounded waits and `try/finally` cleanup for only fixture-owned processes.
- [ ] **Step 2: Add mismatch cases.** Via `ensureWorker()` and responsive fixture owners, give a pending successor a different `replaces` token. Assert refusal includes expected/observed ownership, with no handoff or launch. For protocol rejection, editing a live lock is insufficient: `ask()` chooses the untokened legacy socket for protocol 2. Start a fixture-owned listener on that socket which answers ping with the exact successor token, following `tests/worker.test.mjs:716-739`. Test a pending successor and a newly launched replacement with responsive legacy listeners and mismatched protocol values. Close listeners in cleanup. Assert refusal before handoff and no extra launches. Add missing, control-character, path-like, and long scalar lock fields; assert bounded one-line output and `unknown` for invalid displays. Restore fixture locks after each case.
- [ ] **Step 3: Run red tests.** Run `node --test --test-name-pattern='replacement identity|stale caller' tests/worker.test.mjs`. Expect diagnostic assertion failures, not missing imports. Confirm no live store was accessed.
- [ ] **Step 4: Implement private formatting.** In `src/worker.mjs`, add a private formatter taking expected incumbent token, expected protocol and caller build, and the observed successor lock. Compare original fields separately; list only differing categories and show all six labeled values. Display only valid UUID tokens, 64-character hexadecimal build IDs, and decimal protocol versions; display malformed or missing values as `unknown`. Bound output. Apply the formatter at responsive replacement checks in lines 98, 100, 107 and 134. At line 132, diagnose a protocol mismatch only when launching a replacement; retain the existing generic error for initial startup. At line 88, when there is no incumbent, display `unknown` for expected ownership. Preserve handoff before pending-build rejection and keep incompatible-incumbent and unresponsive-owner guards. Do not export the formatter or add a new adapter.
- [ ] **Step 5: Run green tests.** Run `node --test tests/worker.test.mjs tests/rolling-replacement.test.mjs tests/workspace-reload.test.mjs`. Expect all to pass. Inspect `ensureWorker()` for unchanged decisions before `ask(old, 'handoff')` and unchanged protection when owner ping fails.
- [ ] **Step 6: Update operator guidance.** In `docs/devops/prototype.md`, explain that expected build belongs to the caller; a matching `replaces` value does not indicate worker disagreement. Recommend refreshing the Pi caller before retrying. State that a real ownership or protocol mismatch, or unresponsive owner, still requires investigation and no live worker should be killed solely from this error. Inspect the paragraph and run `git diff --check` instead of a doc-text test.
- [ ] **Step 7: Commit.** Commit the source, tests, and operator note with `fix(worker): report replacement identity mismatches`.

## Integration

Run `npm ci` in this clean worktree if dependencies are absent, then `npm test`, `npm run check`, and `git diff --check`. No live replacement is part of proof. Record any environmental test failures separately.

## Visual explanation

```text
Task 1: fixture O -> caller A -> disk B -> first refusal (B launched)
                                     -> second refusal (B pending, zero launches)
                                     -> caller B (zero launches) -> drain -> promote
        wrong replaces / legacy protocol / unsafe lock text -> safe refusal
Integration: focused worker tests -> full suite + type check
```

## Companion artifacts

None. The inline sketch shows fixture ownership and task order.

## Planning review

- Scope: plan and `docs/specs/2026-12-15-issue-12-report-expected-and-observed-worker-identities-o-design.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `538f5c2d44be90fdf92783b559063f2cccf84b33`.
- Reviewed body SHA-256: plan `fbb65c9e346c65e1ecbf6debb9074cc5aab0571053b901a999ab3c9e42b67293`; compared specification `c17554e6af987f535e993a963a60793b3a7ff5b3b2c2e3c3590921c7a5d7a944` (final after corrections).
- Survey: `worker.mjs` owns fingerprint, identity, handoff, and messages; the existing spawn seam supports real and fixture workers. Tests use `ensureWorker()` without a new public formatter.
- B1 accepted: test a second stale call with an already-pending responsive successor and zero launches.
- B2 accepted: diagnose the launched replacement's protocol mismatch without changing initial startup errors.
- B3 accepted: use the legacy socket to simulate a responsive protocol-mismatched successor.
- B4 accepted: prepare dependencies and optional peers before red tests.
- B5 accepted: validate display fields, reject path-like input, and compare original values. S1/S2 accepted: independent fingerprint oracle and distinct token/build labels.
- Limits: read-only source inspection; dependencies and tests were not run. No HTML companions.
- Confirmation: fresh scoped review found B1–B5 resolved. Final body SHA-256: `fbb65c9e346c65e1ecbf6debb9074cc5aab0571053b901a999ab3c9e42b67293`. Outcome: **ready**.
