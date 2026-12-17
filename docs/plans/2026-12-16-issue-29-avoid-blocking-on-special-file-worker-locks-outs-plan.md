# Nonblocking worker lifecycle locks implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` for inline execution. Track each step with `- [ ]`.

**Goal:** Refuse unsafe worker lifecycle locks promptly without disrupting a serving incumbent.

**Architecture:** Keep lock reads private to `src/worker.mjs`. Guard both lifecycle readers with nonblocking descriptor reads. Hold active jobs during unsafe drain, promote from an owned regular staging file, and clean up independently verified entries. Preserve public worker interfaces and #25's pending-startup guard.

**Tech Stack:** Node.js >=22, ESM, `node:fs`, `node:test`, YAML.

**Spec:** `docs/specs/2026-12-16-issue-29-avoid-blocking-on-special-file-worker-locks-outs-design.md` (including its inline visual).

## Global constraints

- Test only disposable fixture stores. Never remove unsafe locks or signal owners.
- Preserve the serving worker on an unsafe pending handoff request.
- Keep `ensureWorker()` pending-startup behavior from #25 unchanged.
- Do not add a public interface, dependency, or test-only production seam.

## Review focus

- A FIFO incumbent with no writer must not block `ensureWorker()`: Task 1 child test.
- A FIFO incumbent must not enter `ownWorker()` reclamation: Task 1 child test.
- A FIFO pending lock must not block replacement ownership or kill the serving incumbent: Task 2 child test.
- A swapped entry between `lstatSync()` and `openSync()` must not block: Task 1 nonblocking descriptor guard.
- A malformed regular lock must retain existing refusal/absence handling: Task 2 regular-file control.
- An unsafe pending lock during drain must not abort active runners: Task 2 bounded child control.
- An unsafe pending entry during promotion must not become the incumbent lock: Task 2 bounded child control.
- An unsafe pending entry during shutdown must not strand the owned incumbent lock or socket: Task 2 bounded child control.

## File map and inputs

- `src/worker.mjs`: private `identity()` and `nextIdentity()` safety, drain, promotion, and independent cleanup.
- `tests/worker.test.mjs`: bounded child probes through public worker interfaces, fake incumbent socket/lock with parent-controlled release, and fixture-only cleanup. Follow the existing handoff admission pattern in `tests/rolling-replacement.test.mjs` without changing that file.
- Input: spec and inline visual above; #25 spec and plan for the pending-startup boundary. No mockup or HTML companion applies.

### Task 1: Guard incumbent lifecycle identity

**Files:** Modify `src/worker.mjs`; modify `tests/worker.test.mjs`.

**Interfaces:** `identity(storeDir)` stays private and returns parsed regular YAML or null for absence/malformed regular YAML. Present unsafe entries throw `worker owner unknown; cannot inspect lock` (with cause). Public `ensureWorker(storeDir, options)` and `runWorker({ storeDir, ... })` remain unchanged.

- [ ] **Step 1: Write failing bounded incumbent FIFO tests.** Name the tests `special incumbent FIFO rejects ensureWorker` and `special incumbent FIFO rejects runWorker`. Create temporary stores and FIFO locks with `spawnSync('mkfifo', [path])`. In one `spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { timeout: 2000, encoding: 'utf8' })` child, call `ensureWorker(dir, { spawnWorker: () => { writeFileSync(marker, 'launched'); throw Error('unsafe launch'); } })` and print `rejected: ` with the error message. In another bounded child, call `runWorker({ storeDir: dir })` against a FIFO incumbent and print the rejection. Assert neither child times out, both exit 0 with `/worker owner unknown/i`, both FIFOs remain FIFOs, and no launch marker exists. Clean up in `finally`.
- [ ] **Step 2: Prove RED.** If dependencies are missing, run `npm ci` first. Run `node --test --test-name-pattern='special incumbent FIFO' tests/worker.test.mjs`. Expect a bounded child timeout before the change.
- [ ] **Step 3: Implement private guarded incumbent read.** In `src/worker.mjs`, add a private reader for a lock name and call it from `identity()`; leave `nextIdentity()` unchanged until Task 2. `lstatSync(path)` requires a regular entry. `openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)` then `fstatSync(fd).isFile()` must precede `readFileSync(fd, 'utf8')`; always `closeSync(fd)` in `finally`. Only `ENOENT` on initial missing entry counts as absent. Treat later open/read errors as uncertain unless a missing path is confirmed. YAML failures on regular files continue returning null. Never interpret a FIFO as null. Do not change #25's `pendingIdentity()`.
- [ ] **Step 4: Prove GREEN.** Run the same focused command. Expect both tests to pass.
- [ ] **Step 5: Check existing incumbent ownership tests.** Run `node --test --test-name-pattern='worker lock|owner|incumbent' tests/worker.test.mjs`; expect PASS. Do not change shutdown cleanup before Task 2's shutdown regression proves RED. Commit this independent incumbent safety slice.

### Task 2: Guard pending lifecycle and preserve service

**Files:** Modify `src/worker.mjs` and `tests/worker.test.mjs`. Do not modify `tests/rolling-replacement.test.mjs`; reuse its handoff pattern as a reference.

**Interfaces:** `nextIdentity(storeDir)` will use Task 1's guarded reader and retain null for absent/malformed regular records. `runWorker({ storeDir, replaces, signal, pollMs })` retains its public behavior. Unsafe pending locks cause actionable uncertainty before reclaim; incumbent handoff refuses without draining.

- [ ] **Step 1: Write failing `lifecycle pending FIFO refuses replacement acquisition` test.** Start a disposable `runWorker({ storeDir: dir, signal, pollMs: 5 })` fixture in the parent and await its incumbent lock. Create `worker.next.lock` as a FIFO. Spawn a replacement child with `runWorker({ storeDir: dir, replaces: incumbent.token, pollMs: 5 })`; catch and print rejection. Use `spawn(..., { stdio: ['ignore','pipe','pipe'], timeout: 2000, killSignal: 'SIGKILL' })`; await `close`. Assert exit 0 without timeout, `/pending worker owner unknown/i`, FIFO preserved, lock unchanged, incumbent responsive through a bounded asynchronous `ensureWorker()` probe, and no extra scheduler. Clean up only the fixture in `finally`.
- [ ] **Step 2: Prove RED.** Run `node --test --test-name-pattern='lifecycle pending FIFO' tests/worker.test.mjs`; expect the child timeout before `nextIdentity()` changes.
- [ ] **Step 3: Guard the pending lifecycle read.** Change `nextIdentity()` to call Task 1's private guarded reader for `worker.next.lock`; throw `pending worker owner unknown; cannot inspect lock` on unsafe entries. Confirm the handoff handler sends `handoff-refused` without setting `draining`. Keep #25's startup reads untouched. Defer release cleanup changes until the shutdown regression is RED.
- [ ] **Step 4: Prove GREEN.** Run `node --test --test-name-pattern='lifecycle pending FIFO' tests/worker.test.mjs`; expect PASS. Add a malformed regular lifecycle lock control; assert prompt refusal without a special-file error or unintended unlink.
- [ ] **Step 5: Write RED drain, promotion, and shutdown regressions before implementing those fixes.** Name tests `lifecycle drain FIFO preserves active runner`, `lifecycle promotion regular control succeeds`, `lifecycle promotion FIFO refuses untrusted source`, and `lifecycle shutdown FIFO releases independently`. Keep all stores disposable and all child processes bounded with hard kill timeouts. For drain, start a real incumbent with a held active runner, complete a legitimate handoff and then substitute a FIFO pending lock. Assert the incumbent's runner remains active and its socket responsive; no new incumbent root starts. A healthy successor may already admit eligible independent roots before promotion, and a draining incumbent may admit children of active parents. Once the pending FIFO is observed, neither may admit additional unsafe work; already active runners may finish. For the two separate promotion cases, use a disposable responsive fake incumbent socket and fixture-owned regular `worker.lock`; launch a real replacement `runWorker()` child with `pollMs` long enough for the parent to act, wait for its `worker.next.lock` and a fixture-issued `worker.handoff` marker, and verify it has entered the handoff phase. In the control, remove only the fake incumbent's owned lock and await actual publication of the successor token at `worker.lock`; in the FIFO case, replace pending with a FIFO *before* removing the fake incumbent lock, then await the successor's promotion attempt. The fake incumbent has no drain loop to block. Assert bounded refusal, FIFO preservation, no FIFO publication, and no post-observation new admissions. If a fixture cannot reach the actual promotion decision, it is not a passing test. For shutdown, start a worker owning an incumbent regular lock and socket, insert a pending FIFO, then abort the worker in a bounded child. Assert verified owned incumbent lock and socket are released while the FIFO is preserved. Clean up only fixture-created resources; never signal another owner.
- [ ] **Step 6: Prove RED with named matches.** Run `node --test --test-name-pattern='lifecycle drain FIFO|lifecycle promotion regular control|lifecycle promotion FIFO|lifecycle shutdown FIFO' tests/worker.test.mjs`; verify all four named tests ran (not just a zero-exit unmatched filter), and that the FIFO safety assertions fail before the matching fixes. Do not implement release cleanup before observing the shutdown test's RED result.
- [ ] **Step 7: Protect drain, promotion, and cleanup.** In `runWorker()` catch unsafe `nextIdentity()` at both draining reads: keep active jobs, hold draining state, and retry after `pollMs`, without resuming admissions or terminating for unknown successor ownership. Before successor admission, refuse new work if pending ownership becomes uncertain; keep already active runners intact. In `ownWorker().promote()`, first verify the pending identity equals the worker token. Link an exclusive private regular staging file with this worker's serialized identity to `worker.lock` instead of linking the mutable pending path. Check the pending and published incumbent identities again before scheduling; stop successor scheduling if either becomes uncertain. Remove the staging file on release. Now that shutdown RED was observed, inspect each candidate lock independently in listen-error and release cleanup: preserve unverified entries but unlink a separately verified owned incumbent lock and close the socket; preserve the original failure if cleanup also fails. Never unlink unknown ownership.
- [ ] **Step 8: Verify behavior.** Run `node --test --test-name-pattern='special incumbent FIFO|lifecycle pending FIFO|lifecycle drain FIFO|lifecycle promotion regular control|lifecycle promotion FIFO|lifecycle shutdown FIFO|handoff|replacement' tests/worker.test.mjs`; verify all seven newly named tests ran and passed, then run `node --test tests/worker.test.mjs tests/rolling-replacement.test.mjs`.
- [ ] **Step 9: Verify and commit.** Run `node --test tests/worker.test.mjs`, `npm run check`, and `npm test`; expect PASS. Run `git diff --check` and inspect the branch diff. Commit remaining production/test changes. Do not push `main` or touch live stores.

## Visual explanation

```text
Task 1  incumbent FIFO child RED -> guard incumbent reader -> GREEN -> commit
           |
           v
Task 2  pending FIFO child RED -> guard pending reader -> GREEN
           |
           v
        drain, real promotion control, promotion FIFO, shutdown child RED
           |
           v
        hold work + stage link + cleanup after RED
           |
           v
        focused worker tests -> check -> full tests -> commit
```

## Companion artifacts

None. The inline tree shows task order and responsibility.

## Planning review (initial blocked draft)

- Scope: plan and `docs/specs/2026-12-16-issue-29-avoid-blocking-on-special-file-worker-locks-outs-design.md`. Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `a852fb241cefbe47739fe03046a385cb1be209c2`.
- Reviewed and final body SHA-256: plan `5b0b6b3fdbc79b57ff125c19295c1f15fd0f06e1b3a372ffc1fe287c47916e11`; compared spec `c8dc05f8ee9b6618443fd1ff83e11e14eaf202d3f743669aac095b045f637690`.
- Survey: private lifecycle reader, public worker tests, and local socket fixtures keep ownership decisions within `src/worker.mjs`.
- Initial findings: B1 accepted, hold active jobs during unsafe drain. B2 accepted, use verified regular staging source for promotion. B3 accepted, clean lock entries independently and preserve primary error. S1 accepted, add malformed regular lifecycle control. S2 partly accepted, move dependency prerequisite and correct visual order.
- Confirmation: B1 resolved. B2 still blocks: promotion fixture does not actually reach promotion and pre-promotion admissions remain unspecified. B3 still blocks: shutdown cleanup occurs before the promised RED test. S1 resolved; S2 partly resolved (file declaration conditional and test filters unnamed). No further confirmation pass is authorized in this review.
- Limits: static inspection of source, tests, issue, #25 documents, and inline visuals; no tests run. Final body SHA-256 `5b0b6b3fdbc79b57ff125c19295c1f15fd0f06e1b3a372ffc1fe287c47916e11`. Compared spec body SHA-256 `c8dc05f8ee9b6618443fd1ff83e11e14eaf202d3f743669aac095b045f637690`. Outcome: **blocked**.

## Recovery review (corrected draft)

- A fresh independent read-only Plan agent inspected the corrected spec and plan against `ownWorker()`, `runWorker()`, and the existing rolling-replacement fixture. Outcome: **PASS**, no new critical safety or feasibility blocker; implementation has not started.
- B2: Separate bounded promotion control and FIFO cases release only a disposable fake incumbent lock after a real successor has a pending lock and handoff marker; the regular control proves promotion actually occurs. Healthy pre-promotion admissions and unsafe-entry admission limits are explicit.
- B3: RED shutdown regression now precedes cleanup changes. S2: files and new test names are explicit; filtered runs must confirm matched tests. The initial blocked-review record above remains historical.
- This was a planning review, not an implementation or test result.
