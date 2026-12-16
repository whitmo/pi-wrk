# Promoted worker handoff implementation plan

> **For agentic workers:** Use the installed `executing-plans` skill for inline execution. Complete the task, then run its checks and commit.

**Goal:** Prove two successive safe rolling replacements with single-start job drains and standby refusal.

**Architecture:** The current `src/worker.mjs:ownWorker()` already gates handoff on `worker.lock` ownership. Extend the existing disposable-store integration test through `ensureWorker()` and `runWorker()`; change production code only if that test exposes a real fault.

**Tech stack:** Node.js 22+, `node:test`, YAML store, local Unix sockets, fixture-owned processes.

**Spec:** `docs/specs/2026-12-16-issue-10-allow-a-promoted-worker-to-hand-off-to-its-succe-design.md`

## Inputs and constraints

- Read the spec and its inline visual. No mockup or linked HTML applies.
- `src/worker.mjs`, `src/runners.mjs`, `src/store.mjs`, `tests/rolling-replacement.test.mjs`, and relevant handoff cases in `tests/worker.test.mjs` are the code inputs.
- Never touch production workers, stores, or locks. Use only the test's temporary store and its child processes.
- Preserve incumbent lock ownership, successor readiness, `replaces`, protocol, build checks, and existing branch-specific diagnostic order.
- The original fix and two-promotion test entered `main` in `0f58039`; do not make a no-op production edit.

## Review focus

- An unpromoted standby must not accept a handoff request even though it responds to ping.
- The first old job must not be replayed by the first or second replacement.
- The promoted worker's active job must finish before the second promotion and must not be replayed.
- Queued new roots must be admitted by the successor after handoff, possibly before its promotion. The draining incumbent must not admit them.
- Fixture cleanup must not leave a child or an active shell command after a failed assertion.

## File responsibilities

- Modify `tests/rolling-replacement.test.mjs`: extend its existing real-worker test and local helpers to observe job outcomes and socket refusal.
- Modify `src/worker.mjs` only if a new behavioral test fails on current `main` for a valid reason. No new public interface or test-only seam.

### Task 1: Finish the two-drain regression proof

**Interfaces:** Use `admitJob(dir, { ownerId, projectRoot, cwd, request })`, `getJob(dir, id)` from `src/store.mjs`; `ensureWorker(dir, options)` and `runWorker({ storeDir, pollMs, signal })` from `src/worker.mjs`. The existing test's `spawnWorker` tracks children. Socket request shape is `{ token, action: 'handoff' }` with a newline; response is `handoff-refused\n`.

- [ ] **Step 1: Extend the existing test, not a second copy.** Admit independent `shell` jobs with `request.options.command` into the fixture store. Each command appends its unique job label to a fixture-local start log, waits for its unique fixture-local gate file, and exits zero. Admit job A before starting the original worker. Observe A's `running` status and start entry before first `ensureWorker()` call. Keep A blocked while B is a standby.

- [ ] **Step 2: Observe standby refusal.** While A is held and `worker.next.lock` names B, connect to B's fixture socket. Follow the `socketPath()` scheme in `src/worker.mjs` (hash of resolved store path under `/tmp/pi-wrk-<uid>`, suffixed with B's token). Send B's token and the handoff action. Assert `handoff-refused`, unchanged `worker.handoff` marker, and no change to `worker.lock` ownership. Use a bounded socket timeout; do not export socket helpers from production code. Assert B is responsive before making the refusal claim.

- [ ] **Step 3: Complete both drains.** Release A, await original worker completion and B's promotion. Admit job B after B promotes, wait for its recorded start, force the second build mismatch in the fixture lock as the existing test does, and call `ensureWorker()` again. Keep job B held until C is ready and the second handoff marker identifies B and C. Admit job C during B's drain; C can start on the successor before promotion, but B must not start new roots. Release job B and await C's promotion and C's successful completion. Record each job's worker generation with its start entry (the fixture shell can record its process ancestry). Assert C's start came from C's worker, not B's. Assert A, B, and C have `succeeded` stored results and exactly one start entry each; ensure A and B never became `uncertain` or `cancelled`. Use bounded waits for all transitions.

- [ ] **Step 4: Check regression sensitivity.** The current branch already contains the fix, so a test added here cannot fail before this task's production edit. In an isolated temporary checkout or reversible local change, restore only the historical `!replaces` handoff guard from `0f58039^` and run the focused test. Expected: it fails at the second handoff with `old worker refused safe handoff; it remains serving`. Restore the current guard, run `node --test tests/rolling-replacement.test.mjs`, and expect PASS. Do not publish or commit the temporary regression mutation. If isolated setup is impractical, record that historical RED proof was unavailable rather than claim it happened.

- [ ] **Step 5: Validate and commit.** Run `npm run check`, then `npm test`; expect both to exit zero. Keep fixture cleanup in `finally`: release gates, abort the original fixture worker, and terminate/wait only tracked fixture children. Stop any active fixture shell process before removing its store. Commit the focused test change (and any demonstrated production correction) with a conventional message such as `test(worker): prove consecutive handoff drains`.

## Visual explanation

The single task extends the existing test before it validates and commits:

```text
existing two-promotion fixture
  -> add gated jobs A and B and queued job C
  -> assert standby B refuses premature handoff
  -> release A -> promote B -> queue C during B drain
  -> C may start -> release B -> promote C
  -> assert all jobs succeed once -> historical guard RED (if feasible)
  -> focused test + typecheck + suite GREEN -> commit
```

## Companion artifacts

None. The inline tree shows task order and ownership.

## Planning review

- Scope: plan and `docs/specs/2026-12-16-issue-10-allow-a-promoted-worker-to-hand-off-to-its-succe-design.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6-sol`, high thinking. Base: `a3b2a65842becf7bdc1e4c6a0cf8391a839456d2`.
- Reviewed body SHA-256: initial plan before corrections not recorded; final plan `578737881df9c6424322df32f6ada3b40b6cf6dba6efcf17e2118d0e05603d06`, final spec `71bc6c7d307d435fa96d7a98f08cfc05b6862cc05c41893b7520c9314cfaf081`.
- Survey: the existing public worker interface supports disposable store fixtures. The production fix and basic two-promotion test already exist; this task adds job drain and standby refusal proof.
- R1 accepted: permit successor admission before promotion and assert draining-incumbent refusal of new roots. R2 accepted in spec: describe actual build-check ownership and ordering; the plan preserves it.
- Limits: read-only source and document review; no tests run. Inline visual inspected. No HTML companion.
- Confirmation: fresh scoped review found no remaining blockers. Final body SHA-256 `578737881df9c6424322df32f6ada3b40b6cf6dba6efcf17e2118d0e05603d06`. Compared spec body SHA-256 `71bc6c7d307d435fa96d7a98f08cfc05b6862cc05c41893b7520c9314cfaf081`. Outcome: **ready**.
