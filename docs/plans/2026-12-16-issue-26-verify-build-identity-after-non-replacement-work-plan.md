# Verify build identity after non-replacement startup — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` for inline execution, task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refuse readiness for a responsive different-build worker that claims a lock after non-replacement startup begins.

**Architecture:** Keep the check in `ensureWorker()`'s existing startup loop. Compare the caller's build before the non-replacement return and before retrying after a failed launch, without changing the pending-successor handoff path. Test through `ensureWorker()` with a disposable lock and socket fixture.

**Tech Stack:** Node.js ESM, `node:test`, YAML, Unix sockets.

**Spec:** `docs/specs/2026-12-16-issue-26-verify-build-identity-after-non-replacement-work-design.md`

**Inputs:** The spec and its inline visual; `docs/specs/2026-12-15-issue-12-report-expected-and-observed-worker-identities-o-design.md`; `docs/specs/2026-12-15-issue-18-reject-malformed-worker-identity-pings-and-proto-design.md`; `docs/specs/2026-12-16-issue-22-fail-closed-on-unreadable-or-incompatible-pendin-design.md`.

## Global constraints

- Do not touch live worker state. Create and clean up only disposable stores, processes, locks, and sockets.
- Preserve the immediate pending-successor handoff ordering from #12/#18.
- Do not signal, stop, remove, or retry against a responsive incompatible owner.

## Review focus

- A current-protocol, mismatched-build owner that appears during startup must not become ready.
- A responsive incompatible owner found after asynchronous spawn failure must block retry and preserve the owner.
- A missing or malformed observed build must not count as compatible.
- A same-build non-replacement worker must still become ready.
- A protocol mismatch must keep its current failure behavior.
- An immediate pending-successor handoff must retain its stale-caller ordering.

## File responsibilities

- `src/worker.mjs`: startup build comparison and a bounded diagnostic for the observed build.
- `tests/worker.test.mjs`: disposable competing-owner and healthy-startup regression tests.

### Task 1: Require build proof in the non-replacement startup loop

**Files:** Modify `src/worker.mjs`; test `tests/worker.test.mjs`.

**Interfaces:** Keep `ensureWorker(storeDir, { spawnWorker, timeoutMs, retries } = {})` unchanged. Both startup polling and failed-launch recovery reject a responsive non-replacement owner unless protocol and build match. Format the observed build as a 64-character hexadecimal string or `unknown`, as `replacementIdentityError()` already does. Do not reuse a diagnostic that claims replacement ownership for a non-replacement launch.

- [ ] **Step 0: Prepare dependencies if absent.** Run `npm ci` if the clean worktree cannot resolve `yaml`; do not change dependency versions.
- [ ] **Step 1: Write failing public-interface regressions.** In a temporary store, pass `spawnWorker` a fixture child that claims `worker.lock` during the launch loop and responds on its token-scoped Unix socket. Use a valid UUID token and the current protocol; obtain the caller's build from a disposable real worker lock or the existing fixture build helper, not a new production export. Give the competing lock a different valid 64-hex build. Assert rejection with expected and observed build values, preserved lock bytes, a still-live responsive fixture child, and zero handoff requests. Repeat with a missing build and a malformed nonempty build; assert `observed build=unknown` without echoing unsafe text. Use `try/finally` to clean up the fixture even when the red test fails. Add an asynchronous spawn-error case: publish the responsive different-build lock before the error fires, enable retries, assert exactly one launch, mismatch rejection, no handoff, unchanged lock, and a responsive fixture owner.
- [ ] **Step 2: Run the focused regression.** `node --test --test-name-pattern='non-replacement startup build' tests/worker.test.mjs`; expect the new mismatch case to fail because `ensureWorker()` currently returns success.
- [ ] **Step 3: Add the minimum startup guard in `ensureWorker()`.** After the existing protocol guard and before the replacement branch or unconditional return, check `current.buildId` on the non-replacement branch. Also check a responsive non-replacement candidate in failed-launch recovery before retry. Throw a startup-specific error that uses the existing fixed-format validation pattern for untrusted lock values. Leave the current owner and the immediate replacement handoff path untouched.
- [ ] **Step 4: Rerun the focused regression.** Expect PASS for different and missing build cases.
- [ ] **Step 5: Add or identify a healthy non-replacement startup control.** Use a fresh temporary store and a real disposable worker; assert `ensureWorker()` resolves and the resulting `worker.lock` has the caller build. Terminate only this fixture worker after the assertion. Run `node --test --test-name-pattern='non-replacement startup build|detached worker waits' tests/worker.test.mjs`; expect PASS. Do not duplicate an existing equivalent control.
- [ ] **Step 6: Commit.** `git add src/worker.mjs tests/worker.test.mjs && git commit -m "fix(worker): verify build on non-replacement startup"`.

### Task 2: Validate the branch

**Files:** No new tests for static documentation or configuration. Use direct inspection and existing suites instead.

- [ ] **Step 1: Run `node --test tests/worker.test.mjs tests/rolling-replacement.test.mjs`.** Expect PASS; check #12/#18 ordering through the existing regression tests.
- [ ] **Step 2: Run `npm run check` and `npm test`. Expect both to pass; use only disposable fixture state.
- [ ] **Step 3: Inspect `git diff $(git merge-base origin/main HEAD)...HEAD` and `git status --short`.** Confirm only intended startup and fixture changes. Record any unrelated failure separately.

## Visual explanation

```text
Task 1: polling + failed-launch fixtures fail -> both guards -> pass
        healthy fixture passes -> commit
            |
            v
Task 2: worker and rolling tests -> npm run check -> npm test -> diff review
```

## Companion artifacts

None. The inline tree shows task order and ownership.

## Planning review

- Scope: this plan and `docs/specs/2026-12-16-issue-26-verify-build-identity-after-non-replacement-work-design.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `a9cc090500e0d80172e0b9c8475d9805b7172719`.
- Reviewed body SHA-256 (final): plan `fbde4f0a91f2f25aae7beb2908fd45b49169e8c9e718157922967a06d96b5e06`; spec `51992d2762744e3bd602730fb723ad7a30437a2092bd4d92b40b08b7b7ff67a6`.
- Survey: `ensureWorker()` owns readiness, retries, and handoff. Tests exercise the public interface with disposable worker fixtures.
- B1 accepted: add failed-launch recovery guard and asynchronous-error regression with retries. S1 accepted: prepare dependencies before red tests. S2 accepted: malformed build and `finally` cleanup.
- Limits: reviewer independently inspected source, callers, tests, instructions, and inline visuals. No tests run. No HTML companion.
- Confirmation: fresh scoped review found no remaining blockers. Final body SHA-256 `fbde4f0a91f2f25aae7beb2908fd45b49169e8c9e718157922967a06d96b5e06`. Specification body SHA-256 `51992d2762744e3bd602730fb723ad7a30437a2092bd4d92b40b08b7b7ff67a6`. Outcome: **ready**.
