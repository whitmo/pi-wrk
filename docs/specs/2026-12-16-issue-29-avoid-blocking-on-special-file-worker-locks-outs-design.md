# Avoid blocking on special-file worker locks outside startup — design

## Intent

Issue #29 closes two worker-lifecycle reads left outside #25's guarded pending startup path. A FIFO without a writer at `worker.lock` or `worker.next.lock` must not freeze the caller or worker. Unknown ownership must not authorize a launch, reclaim, unlink, signal, or handoff. A worker already serving must remain available when a bad pending entry appears.

## Current behavior and approach

`src/worker.mjs:identity()` reads `worker.lock` synchronously and returns null on read errors. `nextIdentity()` does the same for `worker.next.lock`. Both can block on a FIFO. `ensureWorker()`, `ensureFileInWorker()`, `ownWorker()`, and `runWorker()` call these helpers. `ownWorker()` reads before reclaim and again before unlink. `runWorker()` reads during handoff, drain, promotion, and release. The handoff request handler already catches failures and replies `handoff-refused`.

Keep the existing public worker interfaces. Make both private lifecycle readers inspect the directory entry, open with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`, require a regular opened descriptor, and read from that descriptor. Close it on every path. A directory, FIFO, or symlink is unknown ownership, not absence. A replacement between the directory check and open remains nonblocking and fails the descriptor check. Keep the prior null result for an absent entry and for malformed regular YAML. Throw an actionable owner-unknown error for a non-regular or inaccessible entry. Never convert an unsafe read into a missing lock or catch it as an `ENOENT` reclaim opportunity. Do not expand the guarded pending reader used only by `ensureWorker()` in #25.

When a pending lock becomes non-regular while the incumbent serves, an unsolicited poll must not stop the incumbent. The incumbent's handoff handler refuses unsafe requests without changing its draining state. If the incumbent is draining, an unsafe successor suspends successor-dependent decisions, not active runners: keep draining, wait, and continue existing work. Before the pending entry becomes unsafe, a healthy successor can admit eligible independent roots prior to promotion; the draining incumbent can admit children of active parents, but not new roots. After the pending entry becomes unsafe, do not start additional work on the successor or resume incumbent root admissions; let already active runners finish without aborting them. Do not finish handoff until successor ownership is verified. Refuse promotion when the pending identity is uncertain. Promotion must not link an untrusted pending path into `worker.lock`: link a private regular staging file holding this worker's verified identity instead, after verifying pending ownership. Verify both paths again before scheduling. This keeps an unsafe pending entry out of the incumbent path even if that entry changes just before the link. A changed pending entry after publication still stops successor scheduling and preserves the incumbent's serving work.

On shutdown, leave uncertain entries untouched. Independently inspect and remove only lock entries verified to belong to this worker, including its promoted incumbent lock when pending inspection fails. Always close the socket and clean up owned staging files; do not replace a primary startup or runtime failure with a cleanup error. These behaviors concern untrusted fixture paths, not a claim that live stores are malformed.

## Worker interface and proof

The worker/store context remains one context. `src/worker.mjs` owns the lock lifecycle. The `ensureWorker()`, `ensureFileInWorker()`, and `runWorker()` interfaces hide file inspection, sockets, and PID checks. Callers need to know that uncertain ownership refuses startup or handoff promptly, leaves the path intact, and can require manual inspection. The nonblocking descriptor and YAML parsing stay private. The existing `spawnWorker` option and real disposable `runWorker()` fixture exercise the interfaces. No new public seam, adapter, dependency, domain term, or ADR is warranted. Keeping the fix in the owning module improves locality without adding a shallow wrapper. Frontend design does not apply.

Use bounded disposable child processes: probe a FIFO incumbent through `ensureWorker()` without spawning, and probe a FIFO pending lock through replacement `runWorker()` ownership acquisition while a fixture incumbent remains responsive. During drain, substitute a FIFO pending lock and assert that the incumbent keeps its active job without admitting new roots. For promotion, use a separate disposable responsive incumbent fixture with a parent-controlled lock release: await a real successor's pending lock and handoff marker, replace pending with a FIFO, then release only that fixture's incumbent lock so the successor reaches its promotion decision. A regular-pending control must demonstrably promote after the same release; a separate healthy handoff proves pre-promotion successor root admission. Assert no unsafe FIFO publication or unlink and no new admission after unsafe pending is observed. Probe shutdown with an unsafe pending entry: no stranded verified owned lock or socket, but keep the FIFO. Assert prompt refusal, preserved unsafe entries, no extra scheduler, and continued incumbent service. A malformed regular record remains a separate behavior. Run focused worker tests, `npm run check`, and `npm test`. Do not touch live worker stores.

## Visual explanation

```text
ensureWorker / runWorker / ownWorker
  lifecycle identity (worker.lock or worker.next.lock)
    absent -> existing absence rule
    regular descriptor -> existing YAML and ownership rules
    non-regular or unreadable -> owner unknown; refuse, do not reclaim
  incumbent handoff request with unsafe pending -> refuse handoff; keep serving
  incumbent already draining with unsafe pending -> keep active jobs; wait
  healthy successor before promotion -> eligible roots may start
  fixture releases incumbent lock -> successor checks pending before promotion
  successor promotion -> verify pending; link owned regular staging file
  shutdown with unknown lock -> release socket; preserve unknown lock

ensureWorker pending-startup inspection -> #25 guard (unchanged)
```

## Companion artifacts

None. The inline flow shows the ownership decision.

## Planning review (initial blocked draft)

- Scope: specification and `docs/plans/2026-12-16-issue-29-avoid-blocking-on-special-file-worker-locks-outs-plan.md`. Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `a852fb241cefbe47739fe03046a385cb1be209c2`.
- Reviewed and final body SHA-256: spec `c8dc05f8ee9b6618443fd1ff83e11e14eaf202d3f743669aac095b045f637690`; plan `5b0b6b3fdbc79b57ff125c19295c1f15fd0f06e1b3a372ffc1fe287c47916e11`.
- Survey: worker lifecycle owns both private readers and drain/promotion decisions. Existing fixtures cover public worker interfaces. No new public seam, domain term, or ADR is necessary.
- Initial findings: B1 accepted, specify preserved active jobs during unsafe drain. B2 accepted, promote from a verified private regular staging file. B3 accepted, require independent ownership-checked cleanup. S1 accepted, add malformed regular control. S2 accepted in part, move dependency prerequisite and fix visual commit order.
- Confirmation: B1 resolved. B2 remains blocked: promotion proof conflates drain and promotion, and pre-promotion admissions remain unclear. B3 remains blocked: plan introduces cleanup before its promised failing regression. S1 resolved; S2 partly resolved (conditional edit and unnamed test filters). No further confirmation pass is authorized in this review.
- Limits: static review of source, tests, instructions, #25 artifacts, and inline visuals. No dependencies or tests run. Final body SHA-256 `c8dc05f8ee9b6618443fd1ff83e11e14eaf202d3f743669aac095b045f637690`. Outcome: **blocked**.

## Recovery review (corrected draft)

- A fresh independent read-only Plan agent reviewed the revised design and plan against `ownWorker()`, `runWorker()`, and the rolling-replacement fixture: **PASS**, no critical safety or feasibility blocker. This gate did not run tests or implement code.
- Promotion must be observed after fixture-owned incumbent lock release, with a normal regular-file control; normal pre-promotion work and unsafe-pending admission limits are explicit. Shutdown regression is ordered RED before cleanup changes. The blocked review above remains the historical draft result.
