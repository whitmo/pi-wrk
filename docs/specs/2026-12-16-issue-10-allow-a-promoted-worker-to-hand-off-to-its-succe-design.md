# Promoted worker handoff — design

## Intent and scope

Issue #10 asks that a promoted replacement act as the incumbent during the next rolling upgrade. Its first launch as a replacement must not permanently bar handoff. A standby that has not promoted must refuse handoff. Old jobs must drain once, without loss or replay. Only disposable fixture stores can be used for proof. Production workers and locks are out of scope. Checkout cleanliness is separate.

The behavior fix is already on `main`: commit `0f58039` changed `ownWorker()` to require current `worker.lock` ownership, not absence of the launch-time `replaces` value. `tests/rolling-replacement.test.mjs` already proves two successive promotions, but does not observe active jobs or a standby's refusal. This issue completes the missing behavioral proof; it does not require another production edit unless the new tests find a defect.

## Approach

Extend the existing isolated two-replacement test. Hold an active job on each outgoing generation, request the next replacement, and release each held job only after handoff. Record each job's start in a fixture-local file. Assert that every job succeeds and each start occurs exactly once. No old job becomes `uncertain` or restarts after handoff. During the first drain, address the unpromoted standby's socket with its own token and request handoff. It must refuse and must not alter the first handoff marker. Check the second promotion and final drain before fixture cleanup.

Alternative: add an isolated unit test of a private ownership predicate. Reject it because the public worker interface already supports real fixture workers and stores. Alternative: run a live reload. Reject it because that risks active jobs and violates the issue boundary. Keep the existing compatibility and readiness tests in `tests/worker.test.mjs`; do not duplicate their full matrix.

## Worker interface and safety

`src/worker.mjs` owns scheduling and handoff within one worker/store context. Callers use `ensureWorker(storeDir, options)` to request a compatible replacement. `runWorker({ storeDir, ... })` owns a lock and drains its own active jobs. `ownWorker()` keeps the lock protocol and socket handling private. A replacement writes `worker.next.lock` with `replaces` and becomes the incumbent only after the prior worker releases `worker.lock` and it promotes. The old worker writes `worker.handoff` only if it owns `worker.lock` and finds a responsive successor with matching `replaces` and protocol values and a present build ID. `ensureWorker()` compares the successor build with the caller's build. Its existing branches check build before or after the handoff request; a stale caller can report a mismatch after handoff. It refuses an unsafe handoff and leaves the serving worker alive.

The public interface already has a `spawnWorker` injection for fixture-owned child processes. The fixture uses that existing seam and a disposable local store. No new external seam, adapter, configuration, or interface is needed. Locality stays in `src/worker.mjs`; tests exercise the public interface and observe stored job outcomes and worker responses. No new module or ADR is justified. The root `GLOSSARY.md` describes message terms, not worker generations; this correction does not change its domain vocabulary. Frontend design does not apply.

## Proof

Extend `tests/rolling-replacement.test.mjs` rather than add a parallel scenario. Use fixture-owned workers and independent shell jobs so that spawned replacements can execute them. Wait for a persisted `running` status before each handoff. Assert that the outgoing job remains active until its fixture gate opens. Confirm that a queued root job starts on the successor, not the draining incumbent. The successor can admit roots after the handoff marker, before it promotes. During the first drain, request handoff from the unpromoted standby and assert refusal without marker mutation. After both drains, assert successful stored outcomes and exactly one recorded start per job. Use bounded waits and clean up only fixture processes and files.

Run the focused test, `npm run check`, and `npm test`. Do not touch a live store, delete a production lock, or stop a production worker. Existing `tests/worker.test.mjs` cases cover wrong successor ownership, protocol, build, readiness, and recovery. The additional test protects the missing consecutive-drain contract rather than repeating these checks.

## Visual explanation

The same worker changes roles only after it owns the incumbent lock:

```text
A owns worker.lock; job A runs
  -> B ready in worker.next.lock -> A marks handoff and drains
  -> B (still standby) refuses handoff requests
  -> job A completes -> A releases lock -> B promotes
  -> job B runs -> C ready -> B marks handoff and drains
  -> C can start queued roots while B drains
  -> job B completes -> B releases lock -> C promotes
  -> each job has one start and a successful stored result
```

## Companion artifacts

None. The inline timeline shows ownership and drain order.

## Planning review

- Scope: specification and `docs/plans/2026-12-16-issue-10-allow-a-promoted-worker-to-hand-off-to-its-succe-plan.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6-sol`, high thinking. Base: `a3b2a65842becf7bdc1e4c6a0cf8391a839456d2`.
- Reviewed body SHA-256: initial spec before corrections not recorded; final spec `71bc6c7d307d435fa96d7a98f08cfc05b6862cc05c41893b7520c9314cfaf081`, final plan `578737881df9c6424322df32f6ada3b40b6cf6dba6efcf17e2118d0e05603d06`.
- Survey: `ownWorker()` owns private incumbent socket and lock checks. `ensureWorker()` owns caller build comparison. `runWorker()` schedules a successor's new roots during the outgoing worker's drain. Existing fixture tests cover promotions but not job outcomes or standby refusal.
- R1 accepted: clarify that a successor can start queued roots before promotion; the draining incumbent cannot. R2 accepted: distinguish the incumbent's present-build check from the caller's build comparison and preserve branch-specific ordering.
- Limits: read-only source and document review; no tests run. Inline visual inspected. No HTML companion.
- Confirmation: fresh scoped review found no remaining blockers. Final body SHA-256 `71bc6c7d307d435fa96d7a98f08cfc05b6862cc05c41893b7520c9314cfaf081`. Outcome: **ready**.
