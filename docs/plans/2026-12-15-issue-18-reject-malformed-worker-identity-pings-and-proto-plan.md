# Reject malformed worker identity pings and protocol-mismatched handoffs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan inline, task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refuse malformed identity pings and incompatible delayed successors without disturbing a live incumbent.

**Architecture:** Keep both guards private to `src/worker.mjs`. Exercise the public worker interface with disposable lock and socket fixtures, using the existing `spawnWorker` injection to detect unsafe launches.

**Tech Stack:** Node ESM, YAML, `node:test`, Unix sockets.

**Spec:** `docs/specs/2026-12-15-issue-18-reject-malformed-worker-identity-pings-and-proto-design.md`

## Inputs

- [Issue #18 specification](../specs/2026-12-15-issue-18-reject-malformed-worker-identity-pings-and-proto-design.md), including its inline visual.
- `docs/specs/2026-12-15-issue-12-report-expected-and-observed-worker-identities-o-design.md`: retain its intentional immediate pending-build handoff ordering and diagnostic behavior.
- `docs/plans/2026-11-18-rolling-worker-reload-design.md`: rolling handoff baseline.

## Global Constraints

- Do not signal or remove serving workers, pending standbys, or their locks. Fixture-owned resources only.
- Keep the public worker interfaces, lock schema, and issue #12 diagnosis unchanged.
- A failed ping is not proof of death. Do not launch a competing scheduler when a lock owner is unverified.
- Use `npm ci` to prepare a clean worktree when dependencies are missing. Make optional Pi SDK and TypeBox peers available for integration; record environmental failures separately.

## Review Focus

- Null incumbent token with a matching build and live PID must not skip startup as success. Task 1.
- Null token in the legacy compatibility probe must not be mistaken for a reply. Task 1.
- Empty, non-string, or unsafe tokens must not prove ownership or construct unsafe socket paths. Task 1.
- Malformed pending lock with a live PID and no incumbent must not return success or spawn. Task 1.
- Delayed protocol-mismatched pending successor must not receive handoff even if ownership and build match. Task 2.
- Compatible successor must still receive handoff after delayed response. Task 2.

## File Responsibilities

- `src/worker.mjs`: private ping guard and pending-successor identity gate.
- `tests/worker.test.mjs`: disposable lock and socket regression tests through `ensureWorker()` and `ensureFileInWorker()`.
- `docs/devops/prototype.md`: brief operator note on fail-closed malformed identities, if the existing worker guidance needs it.

### Task 1: Reject malformed tokens as ownership evidence

**Files:**
- Modify: `src/worker.mjs:ask,ping,ensureWorker` (legacy compatibility probe).
- Modify: `tests/worker.test.mjs`.
- Modify: `docs/devops/prototype.md` only if needed to keep operator guidance accurate.

**Interfaces:**
- Consumes: `ensureWorker(storeDir, { spawnWorker, timeoutMs, retries })` and `ensureFileInWorker(storeDir, options)`.
- Produces: unchanged interfaces; `ping()` returns true only for a usable token and a matching non-null reply.

- [ ] **Step 1: Write failing interface tests.** Use `mkdtempSync`, YAML locks with `pid: process.pid`, and the caller build copied from a disposable `runWorker()` lock. With `token: null` and matching build, assert `ensureWorker()` rejects instead of returning success. Test absent, empty, non-string, and unsafe path-like tokens for fail-closed refusal and unchanged locks. For a harmless non-UUID current-protocol token, run a fixture socket that echoes that token; assert zero connections, zero launches, unchanged lock contents, and rejection. Assert `ensureFileInWorker()` rejects for a null token. Give a live-PID `worker.next.lock` a null token and the matching caller build, with no incumbent; assert rejection and zero launches. For a legacy protocol null token and live PID, assert the unverified-owner error instead of a confirmed protocol mismatch. Revise `present incumbent with null token still reports ownership mismatch` in `tests/worker.test.mjs` to expect unverified-owner refusal, no spawn or handoff, and unchanged locks: the incumbent cannot now reach the diagnostic branch. Use `try/finally` for fixture resources. Name new tests `malformed incumbent tokens cannot prove ownership` and `malformed pending token cannot stand in for a live successor`.
- [ ] **Step 2: Run red tests.** Run `node --test --test-name-pattern='malformed incumbent tokens|malformed pending token|present incumbent with null token' tests/worker.test.mjs`. Expect assertions against false success or unsafe handling to fail.
- [ ] **Step 3: Add the private token guard.** In `src/worker.mjs`, require a nonempty safe string before `ask()` opens a socket; use the existing UUID shape for protocol 3 and a safe scalar for legacy probes. Make `ping()` reject any null response explicitly, even when the owner token is null. Route the legacy compatibility probe in `ensureWorker()` through guarded `ping()` on the protocol-2 socket. Keep protocol-2 probing of real non-UUID legacy tokens working. Do not export a new predicate or treat failed ping as death.
- [ ] **Step 4: Run focused tests.** Run `node --test --test-name-pattern='malformed incumbent tokens|malformed pending token|present incumbent with null token|unresponsive live worker lock|incompatible worker appearing' tests/worker.test.mjs`. Expect PASS.
- [ ] **Step 5: Commit.** Run `git diff --check`, then commit this task's source, tests, and any operator note with `fix(worker): reject malformed owner tokens`.

### Task 2: Gate delayed pending handoff on protocol

**Files:**
- Modify: `src/worker.mjs:ensureWorker` (delayed `while` branch).
- Modify: `tests/worker.test.mjs`.

**Interfaces:**
- Consumes: Task 1's ping guard and existing `replacementIdentityError(old, next)`.
- Produces: unchanged `ensureWorker()` interface; delayed responsive pending successor passes protocol, ownership, and build before handoff.

- [ ] **Step 1: Write failing delayed-response test.** Discover the caller build from a disposable `runWorker()` lock, then stop that fixture worker. Write a fixture incumbent lock with valid UUID token, protocol 3, `pid: process.pid`, and an older build. Listen on its token-specific socket: reply to ping with its token and count JSON `handoff` requests (respond `handoff-ok` to expose the pre-fix path). Write a pending lock with the caller build, `replaces` equal to incumbent token, protocol 2, and `pid: process.pid`. Listen on the fixture store's untokened legacy socket selected by `ask()` for protocol 2. Delay its first ping beyond 400 ms; reply to subsequent 100 ms pings promptly. Call `ensureWorker()` with a fail-on-spawn adapter and bounded `timeoutMs` (for example 2500). Assert a protocol identity mismatch, zero incumbent handoff requests, no marker, unchanged locks, and responsive incumbent. Close both fixture servers in `finally`. Name the test `delayed incompatible pending successor cannot receive handoff`.
- [ ] **Step 2: Add a compatible control.** Use the same instrumented incumbent and delayed-response pattern with a protocol-3 UUID successor token and token-specific socket; assert exactly one incumbent handoff request and no extra launch. The fixture incumbent can write `worker.handoff` on request to prove the marker path; verify its old token. Keep all resources fixture-owned. The existing immediate pending-build test must remain green.
- [ ] **Step 3: Run red tests.** Run `node --test --test-name-pattern='delayed incompatible pending successor|delayed compatible pending successor' tests/worker.test.mjs`. Expect the incompatible test to observe a handoff request before the fix; the compatible control passes. The handoff goes to the incumbent socket, never the successor socket.
- [ ] **Step 4: Add protocol to the delayed gate.** Before `ask(storeDir, old, 'handoff')`, reject when `next.protocolVersion !== protocolVersion || next.buildId !== buildId || next.replaces !== old.token` using `replacementIdentityError(old, next)`. Preserve the immediate branch and its existing build-after-handoff behavior.
- [ ] **Step 5: Run green tests.** Run `node --test tests/worker.test.mjs tests/rolling-replacement.test.mjs`. Expect PASS.
- [ ] **Step 6: Commit.** Run `git diff --check`, then commit the task with `fix(worker): reject delayed protocol mismatch before handoff`.

## Integration

Run `npm run check`, `npm test`, and `git diff --check`. These tests prove regression behavior, not static config. Update `docs/devops/prototype.md` to distinguish immediate handoff-before-build diagnosis from delayed all-checks-before-handoff, and note fail-closed malformed identities. Inspect it for alignment instead of adding a doc-text test. Do not inspect or manipulate production worker locks.

## Visual explanation

```text
Task 1: malformed lock -> ping refuses -> existing death proof -> fail closed
Task 2: pending first ping times out -> later ping responds
                        -> protocol + ownership + build gate
                        -> mismatch: no handoff request
                        -> match: handoff as before
Integration: focused tests -> npm run check + npm test
```

## Companion artifacts

None. The inline sketch shows task order and the handoff boundary.

## Planning review

- Scope: plan and `docs/specs/2026-12-15-issue-18-reject-malformed-worker-identity-pings-and-proto-design.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `5acc87bb55efdc0d9c5d8d2138a267c77a6ddf21`.
- Reviewed body SHA-256 (final after corrections): plan `45418a85b793b54db8461db9b437262b19d18cf4a39a3a6afa9834b2bc92a5e3`, compared spec `33fdf1f4e45f229a7d7b27a245c5169541248b76cf52156b0ddf3034b57ec6a7`.
- Survey: `worker.mjs` owns identity and handoff decisions. Public worker interfaces and injected spawn seam suffice for disposable tests. Visual sketches agree with the task order.
- B1 accepted: revise obsolete null-incumbent diagnostic test. B2 accepted: guard legacy compatibility probe. B3 accepted: count handoffs on incumbent socket. B4 accepted: use a responsive malformed token to prove rejection. S1–S4 accepted: integration peers, operator wording, green-test filter, and lock/launch assertions.
- Limits: source and tests inspected read-only; tests and fixture processes not run. No HTML companions or ADR.
- Confirmation: fresh scoped review found no blockers. Final body SHA-256: `45418a85b793b54db8461db9b437262b19d18cf4a39a3a6afa9834b2bc92a5e3`. Outcome: **ready**.
