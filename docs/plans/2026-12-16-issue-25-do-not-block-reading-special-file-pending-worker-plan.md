# Non-regular pending worker lock implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` for inline execution. Track each step with `- [ ]`.

**Goal:** Refuse non-regular pending locks promptly without blocking or launching a scheduler.

**Architecture:** Guard every pending read in `ensureWorker()` inside `src/worker.mjs`. Check the directory entry, open without blocking, check the descriptor, and parse from that descriptor. Keep strict initial/prelaunch checks distinct from lenient handoff/polling reads. Preserve the compatible-incumbent fast path and other worker lifecycle callers.

**Tech Stack:** Node.js >=22, ESM, `node:fs`, `node:test`, YAML.

**Spec:** `docs/specs/2026-12-16-issue-25-do-not-block-reading-special-file-pending-worker-design.md` (including its inline visual).

## Global constraints

- Only fixture-owned stores and workers. Never remove a pending lock or signal a live owner.
- Keep #22's YAML and late-arriving pending behavior unchanged.
- No new public seam or dependency.

## Review focus

- A FIFO with no writer must not block the event loop: new child-process test.
- A special file swapped in between inspection and open must not block: descriptor check and nonblocking open.
- A compatible incumbent must remain usable despite a FIFO: new control with fixture worker.
- A dangling link must still fail closed: existing `unreadable pending dangling link` test.
- A regular pending record arriving before launch must still block duplicate startup: existing `readable pending arriving on final prelaunch ping` test.
- An empty regular pending record must remain unknown to strict checks; an incomplete regular record during polling must not cause a new rejection.

## File map and inputs

- `src/worker.mjs`: private pending inspection and `ensureWorker()` call sites.
- `tests/worker.test.mjs`: observable FIFO regression and incumbent control through the public worker interface.
- Read the spec and its inline visual before implementation. No mockup or HTML companion applies.

### Task 1: Guard pending reads in `ensureWorker()`

**Files:** Modify `src/worker.mjs`; modify `tests/worker.test.mjs`.

**Interfaces:** Keep `ensureWorker(storeDir, { spawnWorker, timeoutMs, retries } = {})` unchanged. Preserve strict `checkedPendingIdentity(storeDir)` semantics and lenient `nextIdentity(storeDir)` semantics for regular-file contents. A private guarded reader can take a strict/lenient mode; non-regular entries always throw.

- [ ] **Step 1: Write failing test `special pending FIFO refuses startup without blocking`.** Create a disposable directory and run `spawnSync('mkfifo', [pendingPath])`; require status 0. Run a probe in a child with `spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { timeout: 2000, encoding: 'utf8' })`. The child imports `ensureWorker()` by file URL, calls it with a `spawnWorker` adapter that writes a fixture-local launch marker, and prints `rejected: <error message>` on rejection. Assert `result.error` is absent, `result.status === 0`, `result.signal === null`, and stdout matches `/rejected: pending.*(unknown|unreadable)/i`. Assert no marker and `lstatSync(pendingPath).isFIFO()`. Clean up in `finally`. A synchronous FIFO read blocks only the disposable child.
- [ ] **Step 2: Prove RED.** Run `node --test --test-name-pattern='special pending FIFO' tests/worker.test.mjs`. Expect the child to time out before the fix, without hanging the test runner.
- [ ] **Step 3: Guard the opened file.** In `src/worker.mjs`, use `lstatSync()` to reject non-regular entries before an open. Open with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`, then use `fstatSync()` to require a regular descriptor before `readFileSync(fd, 'utf8')`. Close the descriptor in `finally`. If the entry changes after `lstatSync()`, the nonblocking open and descriptor check prevent a FIFO read. Keep strict behavior in `checkedPendingIdentity()` (present falsy YAML or read errors reject) and lenient behavior in the later `ensureWorker()` handoff, polling, and recovery reads (incomplete regular files return null). Only non-regular entries always reject. Leave `nextIdentity()` and its lifecycle callers unchanged; a private guarded reader shared by strict and lenient paths is sufficient. A missing entry (`ENOENT`) retains the existing absence rule.
- [ ] **Step 4: Prove GREEN.** Run the same focused command; expect PASS, a prompt error, no launch marker, and a preserved FIFO.
- [ ] **Step 5: Add bounded test `special pending FIFO leaves compatible incumbent usable`.** Start a fixture `runWorker()` in the test process and wait for its lock. Create a FIFO. Launch the `ensureWorker()` probe with asynchronous `spawn()` so the parent continues serving the incumbent socket. Bound the probe with a timer that kills and awaits the child on timeout. Assert exit 0, stdout success, zero launches, preserved FIFO, and byte-for-byte unchanged incumbent lock. Do not read the FIFO in the parent. Stop only the fixture worker and remove its store in `finally`. Also add a strict-check control for an empty regular pending record (reject with no launch). Preserve lenient behavior for incomplete regular records during polling; existing tests do not deterministically cover that race.
- [ ] **Step 6: Verify adjacent behavior.** Run `node --test --test-name-pattern='special pending FIFO|unreadable pending|readable pending arriving' tests/worker.test.mjs`. Expect PASS.
- [ ] **Step 7: Verify and commit.** If this worktree lacks `node_modules`, run `npm ci` before tests. Run `npm run check` and `npm test`; expect both to pass. Inspect `git diff --check` and the diff against `origin/main`. Commit the production and test changes on the provided branch without pushing the base branch.

## Visual explanation

```text
Test FIFO in bounded child -> fail before fix -> guard read -> pass
                                       |
                                       v
                   bounded async incumbent control
                                       |
                                       v
                   focused tests -> check + full tests -> commit
```

## Companion artifacts

None. The inline tree shows task order and ownership.

## Planning review

- Scope: plan and `docs/specs/2026-12-16-issue-25-do-not-block-reading-special-file-pending-worker-design.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `ed6e1487d8a2d1500e3efc7f5b00884bedccaf67`.
- Reviewed corrected body SHA-256: spec `3bfbc624b2af62e0842c31d9610940101fe52cecdf64ccf754e7de0a430bb4cf`; plan `e84b72a66fa87d19db3cd6d99846705a110a188b49d56e437c32a619095cb77d`.
- Survey: private `ensureWorker()` guard preserves the fast incumbent return. A timed child isolates the FIFO regression. An asynchronous control keeps the incumbent socket responsive.
- B1 accepted: preserve strict and lenient regular-file semantics. B2 accepted: use an asynchronous bounded incumbent probe. S1 accepted: name and specify child assertions. S2 accepted: add dependency prerequisite. S3 accepted: qualify the claim about incomplete-record polling coverage.
- Limits: reviewer inspected source, callers, tests, instructions, and inline visuals. No test or browser run. Initial unrecorded body hashes were not captured before revision.
- Confirmation: fresh scoped review found no remaining blocker. The later S3 correction only qualifies the coverage claim. Final body SHA-256 `e84b72a66fa87d19db3cd6d99846705a110a188b49d56e437c32a619095cb77d`. Compared spec body SHA-256 `3bfbc624b2af62e0842c31d9610940101fe52cecdf64ccf754e7de0a430bb4cf`. Outcome: **ready**.
