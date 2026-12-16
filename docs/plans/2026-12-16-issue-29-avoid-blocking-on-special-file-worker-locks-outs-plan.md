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
- `tests/worker.test.mjs`: bounded child probes through public worker interfaces and fixture-only incumbent control.
- Input: spec and inline visual above; #25 spec and plan for the pending-startup boundary. No mockup or HTML companion applies.

### Task 1: Guard incumbent lifecycle identity

**Files:** Modify `src/worker.mjs`; modify `tests/worker.test.mjs`.

**Interfaces:** `identity(storeDir)` stays private and returns parsed regular YAML or null for absence/malformed regular YAML. Present unsafe entries throw `worker owner unknown; cannot inspect lock` (with cause). Public `ensureWorker(storeDir, options)` and `runWorker({ storeDir, ... })` remain unchanged.

- [ ] **Step 1: Write failing bounded incumbent FIFO tests.** Create temporary stores and FIFO locks with `spawnSync('mkfifo', [path])`. In one `spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { timeout: 2000, encoding: 'utf8' })` child, call `ensureWorker(dir, { spawnWorker: () => { writeFileSync(marker, 'launched'); throw Error('unsafe launch'); } })` and print `rejected: ` with the error message. In another bounded child, call `runWorker({ storeDir: dir })` against a FIFO incumbent and print the rejection. Assert neither child times out, both exit 0 with `/worker owner unknown/i`, both FIFOs remain FIFOs, and no launch marker exists. Clean up in `finally`.
- [ ] **Step 2: Prove RED.** If dependencies are missing, run `npm ci` first. Run `node --test --test-name-pattern='special incumbent FIFO' tests/worker.test.mjs`. Expect a bounded child timeout before the change.
- [ ] **Step 3: Implement private guarded incumbent read.** In `src/worker.mjs`, add a private reader for a lock name and call it from `identity()`; leave `nextIdentity()` unchanged until Task 2. `lstatSync(path)` requires a regular entry. `openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)` then `fstatSync(fd).isFile()` must precede `readFileSync(fd, 'utf8')`; always `closeSync(fd)` in `finally`. Only `ENOENT` on initial missing entry counts as absent. Treat later open/read errors as uncertain unless a missing path is confirmed. YAML failures on regular files continue returning null. Never interpret a FIFO as null. Do not change #25's `pendingIdentity()`.
- [ ] **Step 4: Prove GREEN.** Run the same focused command. Expect both tests to pass.
- [ ] **Step 5: Check existing incumbent ownership tests.** Run `node --test --test-name-pattern='worker lock|owner|incumbent' tests/worker.test.mjs`; expect PASS. Fix cleanup only where an unsafe lock can prevent socket release; never unlink an unverified lock. Commit this independent incumbent safety slice.

### Task 2: Guard pending lifecycle and preserve service

**Files:** Modify `src/worker.mjs` only if cleanup or handoff needs adjustment; modify `tests/worker.test.mjs`.

**Interfaces:** `nextIdentity(storeDir)` will use Task 1's guarded reader and retain null for absent/malformed regular records. `runWorker({ storeDir, replaces, signal, pollMs })` retains its public behavior. Unsafe pending locks cause actionable uncertainty before reclaim; incumbent handoff refuses without draining.

- [ ] **Step 1: Write failing `lifecycle pending FIFO` test.** Start a disposable `runWorker({ storeDir: dir, signal, pollMs: 5 })` fixture in the parent and await its incumbent lock. Create `worker.next.lock` as a FIFO. Spawn a replacement child with `runWorker({ storeDir: dir, replaces: incumbent.token, pollMs: 5 })`; catch and print rejection. Use `spawn(..., { stdio: ['ignore','pipe','pipe'], timeout: 2000, killSignal: 'SIGKILL' })`; await `close`. Assert exit 0 without timeout, `/pending worker owner unknown/i`, FIFO preserved, lock unchanged, incumbent responsive through a bounded asynchronous `ensureWorker()` probe, and no extra scheduler. Clean up only the fixture in `finally`.
- [ ] **Step 2: Prove RED.** Run `node --test --test-name-pattern='lifecycle pending FIFO' tests/worker.test.mjs`; expect the child timeout before `nextIdentity()` changes.
- [ ] **Step 3: Guard the pending lifecycle read.** Change `nextIdentity()` to call Task 1's private guarded reader for `worker.next.lock`; throw `pending worker owner unknown; cannot inspect lock` on unsafe entries. Confirm the handoff handler sends `handoff-refused` without setting `draining`. Make each `ownWorker().release()` check independent: preserve unverified entries but unlink a separately verified owned incumbent lock and close the socket. Do not replace an earlier error with a cleanup error. Keep #25's startup reads untouched.
- [ ] **Step 4: Prove GREEN.** Run `node --test --test-name-pattern='lifecycle pending FIFO' tests/worker.test.mjs`; expect PASS. Add a malformed regular lifecycle lock control; assert prompt refusal without a special-file error or unintended unlink.
- [ ] **Step 5: Write drain and promotion regressions.** Use fixture-only workers and bounded disposable child processes with hard kill timeouts. After an incumbent enters drain with a held active job, substitute a FIFO for its pending lock; assert its job remains active, no admission resumes, and its server stays responsive. Before successor promotion, substitute a FIFO pending lock; assert no FIFO appears at `worker.lock`, no new job starts, and incumbent service remains available. On a promoted successor's shutdown with unsafe pending, assert it removes only its verified owned incumbent lock, retains the FIFO, and closes its socket. Use existing rolling-replacement fixture patterns in `tests/worker.test.mjs` and `tests/rolling-replacement.test.mjs`; no live stores or signals to external owners.
- [ ] **Step 6: Prove RED.** Run `node --test --test-name-pattern='lifecycle drain FIFO|lifecycle promotion FIFO|lifecycle shutdown FIFO' tests/worker.test.mjs`; expect the new observable assertions to fail before the lifecycle changes (child timeouts are bounded).
- [ ] **Step 7: Protect drain, promotion, and cleanup.** In `runWorker()` catch unsafe `nextIdentity()` at both draining reads: keep active jobs, hold draining state, and retry after `pollMs`, without resuming admissions or terminating for unknown successor ownership. In `ownWorker().promote()`, first verify the pending identity equals the worker token. Link an exclusive private regular staging file with this worker's serialized identity to `worker.lock` instead of linking the mutable pending path. Check the pending and published incumbent identities again before scheduling; stop successor scheduling if either becomes uncertain. Remove the staging file on release. In listen-error and release cleanup, inspect each candidate lock separately and preserve the original error; never unlink unknown ownership.
- [ ] **Step 8: Verify behavior.** Run `node --test --test-name-pattern='special incumbent FIFO|lifecycle pending FIFO|lifecycle drain FIFO|lifecycle promotion FIFO|lifecycle shutdown FIFO|handoff|replacement' tests/worker.test.mjs`; expect PASS.
- [ ] **Step 9: Verify and commit.** Run `node --test tests/worker.test.mjs`, `npm run check`, and `npm test`; expect PASS. Run `git diff --check` and inspect the branch diff. Commit remaining production/test changes. Do not push `main` or touch live stores.

## Visual explanation

```text
Task 1  incumbent FIFO child RED -> guard incumbent reader -> GREEN -> commit
           |
           v
Task 2  pending FIFO child RED -> guard pending reader -> GREEN
           |
           v
        drain/promotion/shutdown child RED -> hold work + stage link + cleanup
           |
           v
        focused worker tests -> check -> full tests -> commit
```

## Companion artifacts

None. The inline tree shows task order and responsibility.

## Planning review

- Scope: plan and `docs/specs/2026-12-16-issue-29-avoid-blocking-on-special-file-worker-locks-outs-design.md`. Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `a852fb241cefbe47739fe03046a385cb1be209c2`.
- Reviewed and final body SHA-256: plan `5b0b6b3fdbc79b57ff125c19295c1f15fd0f06e1b3a372ffc1fe287c47916e11`; compared spec `c8dc05f8ee9b6618443fd1ff83e11e14eaf202d3f743669aac095b045f637690`.
- Survey: private lifecycle reader, public worker tests, and local socket fixtures keep ownership decisions within `src/worker.mjs`.
- Initial findings: B1 accepted, hold active jobs during unsafe drain. B2 accepted, use verified regular staging source for promotion. B3 accepted, clean lock entries independently and preserve primary error. S1 accepted, add malformed regular lifecycle control. S2 partly accepted, move dependency prerequisite and correct visual order.
- Confirmation: B1 resolved. B2 still blocks: promotion fixture does not actually reach promotion and pre-promotion admissions remain unspecified. B3 still blocks: shutdown cleanup occurs before the promised RED test. S1 resolved; S2 partly resolved (file declaration conditional and test filters unnamed). No further confirmation pass is authorized in this review.
- Limits: static inspection of source, tests, issue, #25 documents, and inline visuals; no tests run. Final body SHA-256 `5b0b6b3fdbc79b57ff125c19295c1f15fd0f06e1b3a372ffc1fe287c47916e11`. Compared spec body SHA-256 `c8dc05f8ee9b6618443fd1ff83e11e14eaf202d3f743669aac095b045f637690`. Outcome: **blocked**.
