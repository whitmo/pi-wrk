# Fail closed on uncertain pending worker ownership — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` for inline execution, task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refuse startup or success when pending ownership is unreadable or when a responsive pending owner has not become a verified compatible incumbent.

**Architecture:** Keep the safety decision in `ensureWorker()` in `src/worker.mjs`. Distinguish pending lock absence from unreadable state without changing `nextIdentity()` for the other worker lifecycle callers. Use fixture stores and sockets through the existing public interface.

**Tech Stack:** Node.js ESM, `node:test`, YAML, local Unix sockets.

**Spec:** `docs/specs/2026-12-16-issue-22-fail-closed-on-unreadable-or-incompatible-pendin-design.md`

**Inputs:** The specification and its inline visual explanation; `docs/specs/2026-12-15-issue-18-reject-malformed-worker-identity-pings-and-proto-design.md`; `docs/specs/2026-12-16-issue-10-allow-a-promoted-worker-to-hand-off-to-its-succe-design.md`.

## Global constraints

- Do not signal or remove live workers or locks. Only fixture stores, sockets, and processes are available for tests.
- Keep #18 token and delayed-handoff behavior and #10 promotion behavior unchanged.
- Do not add a test-only production seam or include the separate file-in fixture correction.

## Review focus

- A missing `worker.next.lock` still permits normal startup when no other lock owns the store.
- A present pending lock that cannot be parsed, including a dangling symbolic link, is not proof of absence.
- An incumbent that serves with a compatible build remains usable even when pending state is unreadable.
- A responsive legacy pending owner with a matching build does not prove compatible service.
- A responsive current-protocol standby without an incumbent does not prove promotion.

## File responsibilities

- `src/worker.mjs`: private pending-lock presence check and `ensureWorker()` startup/readiness decisions.
- `tests/worker.test.mjs`: disposable public-interface regression fixtures.

### Task 1: Guard unreadable pending state without disrupting a serving incumbent

**Files:** Modify `src/worker.mjs`; test `tests/worker.test.mjs`.

**Interfaces:** `ensureWorker(storeDir, { spawnWorker, timeoutMs } = {})` retains its public interface and errors on unprovable pending ownership. `nextIdentity(storeDir)` stays private and keeps its existing semantics for unrelated lifecycle callers. Use the existing `lstatSync()` import to check the directory entry: only `ENOENT` for the entry means absence. Other errors remain ambiguous.

- [ ] **Step 1: Write failing public-interface tests.** In disposable fixture directories, put invalid YAML in `worker.next.lock` with no incumbent and with a readable definitely dead incumbent. Assert rejection for ambiguous pending ownership, zero calls to `spawnWorker`, and byte-for-byte preservation of the pending lock. Add a control with a real responsive compatible incumbent and the same invalid pending record: `ensureWorker()` resolves, launches no replacement, and preserves both lock files. Obtain the caller's actual build ID from a fixture worker lock, not a new production export. Use a fixture PID confirmed dead for the dead-incumbent case; never signal a live process. Add a dangling `worker.next.lock` link and assert rejection, no launch, and link preservation. Add a fixture incumbent socket with an older build: on its final prelaunch ping, write invalid pending YAML before responding; assert rejection, no launch, and unchanged lock files.
- [ ] **Step 2: Run focused tests.** `node --test --test-name-pattern='unreadable pending' tests/worker.test.mjs`; expect the no-incumbent case to fail before the production change.
- [ ] **Step 3: Implement minimal guard in `ensureWorker()`.** If pending identity is null and a pending directory entry exists, reject unless a compatible responsive incumbent already proved service. Apply the guard before startup and make a fresh read and presence check immediately before `launch()` to close the interval after the first read. Preserve old `worker.lock` ambiguity checks and existing verified-incumbent return behavior. Do not delete pending records.
- [ ] **Step 4: Rerun the focused command.** Expect all new cases to pass.
- [ ] **Step 5: Commit the coherent change.** `git add src/worker.mjs tests/worker.test.mjs && git commit -m "fix(worker): refuse unreadable pending ownership"`.

### Task 2: Require verified serving ownership for responsive pending workers

**Files:** Modify `src/worker.mjs`; test `tests/worker.test.mjs`.

**Interfaces:** `ensureWorker(storeDir, options)` still returns only after a compatible serving worker is verified or a safe handoff completes. `replacementIdentityError(null, pending)` remains the existing sanitized mismatch diagnostic.

- [ ] **Step 1: Write failing public-interface tests.** With no incumbent, create a disposable responsive protocol-2 socket and matching-build `worker.next.lock`; assert a protocol mismatch, zero launches, and unchanged lock. Add a protocol-3 responsive pending fixture with matching build but no incumbent; assert unknown serving ownership, no launch, and unchanged pending lock. Use fixture-local sockets with deterministic cleanup. The protocol-2 test fails on the current early return.
- [ ] **Step 2: Run focused tests.** `node --test --test-name-pattern='pending.*without incumbent|malformed pending token' tests/worker.test.mjs`; expect the legacy case to fail before the code change.
- [ ] **Step 3: Correct the early return in `ensureWorker()`.** Check both protocol and build before the no-incumbent decision. A responsive pending record alone is not service; reject compatible-but-unpromoted ownership until a later call sees a responsive compatible `worker.lock`. Preserve the incumbent handoff order, mismatch formatting, and unresponsive-owner death proof.
- [ ] **Step 4: Run the focused command again.** Expect the new cases and existing pending-owner cases to pass.
- [ ] **Step 5: Commit.** `git add src/worker.mjs tests/worker.test.mjs && git commit -m "fix(worker): verify serving owner before pending readiness"`.

### Task 3: Validate the branch

**Files:** No new tests for static configuration or documentation. Existing suites and direct inspection prove those changes.

- [ ] **Step 1: If dependencies are missing, run `npm ci` from the lockfile.** Do not modify dependency versions.
- [ ] **Step 2: Run `node --test tests/worker.test.mjs tests/rolling-replacement.test.mjs`.** Expect PASS; examine failures before expanding scope.
- [ ] **Step 3: Run `npm run check` and `npm test`.** Expect both to pass; do not interact with a live store.
- [ ] **Step 4: Inspect `git diff 32b529d32aa4188f95115510b3b1f4bcd9631fe9...HEAD` and `git status --short` for fixture-only tests and scoped production changes.** Record any unrelated failure separately.

## Visual explanation

```text
Task 1: unreadable pending fixtures -> fail -> presence guard -> pass
            |
            v
Task 2: legacy + unpromoted pending fixtures -> fail -> readiness guard -> pass
            |
            v
Task 3: worker/rolling tests -> npm run check -> npm test -> diff review
```

## Companion artifacts

None. The inline tree shows task order and the shared owner, `ensureWorker()`.

## Planning review

- Scope: plan and `docs/specs/2026-12-16-issue-22-fail-closed-on-unreadable-or-incompatible-pendin-design.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `32b529d32aa4188f95115510b3b1f4bcd9631fe9`.
- Reviewed body SHA-256 (final): plan `8c2be5379ddf99b53418bf4f743f3180a3b2239efc8b5b0dccc9b8adf0d5417d`; specification `da703960f15ec68bf9b69787f575d8fea7933925c0a3d73c017f3d374bcff05d`.
- Survey: `ensureWorker()` owns readiness and startup, while `ownWorker()` owns promotion and reclamation. Tests use existing public worker interfaces and disposable sockets.
- B1 accepted: require `lstatSync()` and a dangling-link fixture. B2 accepted: recheck immediately before launch and test the final-ping race. S1 (test-name selection) and S2 (dependency prerequisite) remain optional implementation details. S3 accepted: diff against committed base. S4 accepted in spec: clarify incumbent fast path.
- Limits: reviewer independently inspected relevant source, callers, and fixtures. No tests run. Inline visual inspected; no HTML companion.
- Confirmation: fresh scoped review found no blockers. Final body SHA-256 `8c2be5379ddf99b53418bf4f743f3180a3b2239efc8b5b0dccc9b8adf0d5417d`. Specification body SHA-256 `da703960f15ec68bf9b69787f575d8fea7933925c0a3d73c017f3d374bcff05d`. Outcome: **ready**.
