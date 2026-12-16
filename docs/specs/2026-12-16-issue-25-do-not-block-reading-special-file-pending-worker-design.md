# Do not block on a special pending worker lock — design

## Intent

Issue #25 prevents `ensureWorker()` from blocking on a FIFO at `worker.next.lock`. A present non-regular pending lock means ownership is uncertain. Refuse without launching another scheduler or changing the path. Do not signal a live owner. A compatible responsive incumbent remains usable. This work does not change #22's YAML, dangling-link, or late-arriving pending rules.

## Current behavior and approach

`src/worker.mjs:checkedPendingIdentity()` calls `nextIdentity()` before it checks the directory entry. `nextIdentity()` calls synchronous `readFileSync()` on the path. A FIFO without a writer can block the caller before the ownership error. Other `ensureWorker()` branches also call `nextIdentity()` directly after the first check.

Keep `ensureWorker(storeDir, options)` unchanged. In its pending-lock inspection, reject a present non-regular entry before reading. Use a nonblocking open and inspect the opened descriptor before reading. This prevents a FIFO substituted between the path check and open from blocking. Read from that descriptor rather than reopening the path. Preserve the existing distinction between call sites: initial and prelaunch checks reject present unreadable or empty regular records, while later handoff and polling reads tolerate incomplete regular records. All call sites reject non-regular entries. Only a missing entry (`ENOENT`) counts as absence in strict checks. A matching responsive incumbent returns before pending inspection, as it does today. Keep the lock and owner untouched on rejection.

Do not change the shared `nextIdentity()` helper for `ownWorker()` and `runWorker()`: their lock lifecycle is outside this issue. A path-only `lstatSync()` guard followed by `readFileSync(path)` is insufficient because the entry can change between calls. A blocking file read with a promise timeout is also insufficient: it blocks the event loop before the timer fires. No new external dependency is needed.

## Worker interface and proof

`src/worker.mjs` owns startup and handoff in the worker/store context. `ensureWorker()` hides pending inspection, PID checks, sockets, and spawning behind the existing public interface. The `spawnWorker` option supports a fixture adapter without a new seam. The behavior stays in the same module, close to the ownership decision. There is no new module, interface, adapter, domain term, or ADR. The root `GLOSSARY.md` describes messages, not pending locks. Frontend design does not apply because no browser behavior changes.

Use a disposable child process with a hard timeout to call `ensureWorker()` on a FIFO with no writer. Require a prompt ownership error, no launch, and the FIFO still present. A compatible responsive fixture incumbent must still allow `ensureWorker()` to return without reading that FIFO. Existing #22 tests cover YAML and dangling links; do not duplicate them. Run the focused regression, `npm run check`, and `npm test`. Do not manipulate a production store.

## Visual explanation

```text
ensureWorker
  compatible responsive incumbent? -> return (do not inspect pending)
  otherwise inspect pending entry
    non-regular? -> ownership unknown; preserve path; no launch
    regular? -> open without blocking; inspect descriptor; read descriptor
    absent? -> existing startup rules
  later pending reads -> same special-file guard, existing lenient YAML behavior
```

## Companion artifacts

None. The inline flow shows the safety boundary.

## Planning review

- Scope: specification and `docs/plans/2026-12-16-issue-25-do-not-block-reading-special-file-pending-worker-plan.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `ed6e1487d8a2d1500e3efc7f5b00884bedccaf67`.
- Reviewed corrected body SHA-256: spec `3bfbc624b2af62e0842c31d9610940101fe52cecdf64ccf754e7de0a430bb4cf`; plan `e84b72a66fa87d19db3cd6d99846705a110a188b49d56e437c32a619095cb77d`.
- Survey: `ensureWorker()` owns readiness and startup. Strict and lenient pending reads need one nonblocking special-file guard. Existing fixtures exercise the public interface.
- B1 accepted: preserve strict and lenient regular-file semantics at their call sites. B2 accepted: bound the incumbent control without blocking its socket. S1 accepted: name the regression and assert the child result. S2 accepted: document the dependency prerequisite. S3 accepted: correct the overstated polling-test coverage claim.
- Limits: reviewer inspected source, callers, tests, instructions, and inline visuals. No test or browser run. Initial unrecorded body hashes were not captured before revision.
- Confirmation: fresh scoped review found no remaining blocker. The later S3 correction only qualifies the coverage claim. Final body SHA-256 `3bfbc624b2af62e0842c31d9610940101fe52cecdf64ccf754e7de0a430bb4cf`. Outcome: **ready**.
