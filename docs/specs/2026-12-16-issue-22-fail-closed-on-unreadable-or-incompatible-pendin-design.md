# Fail closed on uncertain pending worker ownership — design

## Intent

Issue #22 closes two paths where `ensureWorker()` can report readiness or launch a scheduler without proof. An unreadable `worker.next.lock` is not an absent pending worker. A responsive legacy pending worker is not proof that a compatible worker serves jobs. Only disposable fixture stores and sockets can be used for proof. Do not signal or delete live workers or locks.

## Current behavior and approach

`src/worker.mjs:nextIdentity()` returns `null` for missing and unreadable pending locks. In `ensureWorker()`, a missing incumbent then permits a new launch. A responsive pending owner with a matching build also returns success without checking protocol or confirming service from `worker.lock`. The incumbent path already allows a responsive, compatible incumbent to return without relying on pending state.

Keep the current `ensureWorker(storeDir, options)` interface. When no compatible incumbent has been proven to serve, distinguish a missing pending lock (`ENOENT`) from a present lock that cannot be read or parsed. Refuse startup for the latter with a clear ownership-uncertainty error. Do not remove it. Recheck immediately before any launch because the pending lock can appear after the first read. Use a directory-entry check so a dangling symbolic link is not mistaken for absence. A responsive pending owner without an incumbent must not return success: reject a protocol or build mismatch with the existing sanitized replacement identity error, and otherwise report that serving ownership is unverified. A later call can succeed after promotion creates a responsive, compatible `worker.lock`. An unresponsive pending owner with an unprovable death continues to block launch. A definitively dead, readable pending owner follows existing reclaim behavior; no new reclamation rule is part of this issue.

Alternative: make `nextIdentity()` throw for all callers. Reject this because `ownWorker()` and `runWorker()` also use it and need their own lock-lifecycle semantics. Alternative: accept a ping from `worker.next.lock` as service. Reject this because a pending worker can still be waiting to promote. Do not change the parsed-token ping and delayed-handoff guards from #18 or the separate file-in fixture correction. Coordinate with #10 if changes to handoff overlap.

## Worker interface and proof

`src/worker.mjs` owns the worker/store context: `ensureWorker()` controls startup, protocol and build compatibility, and handoff. `ownWorker()` owns private lock creation, promotion, and reclamation. `ask()` and `ping()` probe local Unix sockets. The public `ensureWorker()` interface includes a fail-closed error when an owner cannot be verified. It does not promise success from a pending record alone. No configuration, new external seam, adapter, or module is needed. The existing `spawnWorker` injection and disposable stores provide test adapters without exposing a private seam. Keep the lock check inside the module for locality and preserve its depth. Tests call `ensureWorker()` and observe errors, launch counts, and unchanged fixture locks. There is no domain language change: root `GLOSSARY.md` covers messages, not worker handoff. No ADR or context map applies. Frontend design does not apply because no browser behavior changes.

Fixture tests cover unreadable YAML and a dangling pending link with no incumbent, and unreadable YAML with a dead incumbent. A fixture socket creates an unreadable pending record after the initial check but before launch. Each case must refuse launch and preserve pending state. A compatible active incumbent must still return successfully despite an unreadable pending record. A responsive legacy pending owner with no incumbent and a matching build must fail without launch, lock removal, or success. A compatible pending owner before promotion must also not count as verified service. Use scoped fixture sockets and processes only. Run the focused tests, `npm run check`, and `npm test`. Do not change production worker state.

## Visual explanation

```text
ensureWorker
  compatible responsive incumbent? -> success; leave pending record alone
  no proven compatible incumbent:
    pending lock present but unreadable? -> ownership unknown; no launch
    pending owner responsive but no incumbent?
      incompatible protocol/build -> mismatch; no launch
      compatible -> serving owner unverified; no launch
    pending owner unresponsive and not provably dead? -> refuse
    pending absent or provably dead? -> existing startup rules
  before launch: recheck pending presence and refuse unreadable state
```

## Companion artifacts

None. The inline flow shows where readiness and startup require proof.

## Planning review

- Scope: specification and `docs/plans/2026-12-16-issue-22-fail-closed-on-unreadable-or-incompatible-pendin-plan.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `32b529d32aa4188f95115510b3b1f4bcd9631fe9`.
- Reviewed body SHA-256 (final): spec `da703960f15ec68bf9b69787f575d8fea7933925c0a3d73c017f3d374bcff05d`; plan `8c2be5379ddf99b53418bf4f743f3180a3b2239efc8b5b0dccc9b8adf0d5417d`.
- Survey: `ensureWorker()` owns readiness and startup; `ownWorker()` owns reclamation and promotion. Disposable socket and store fixtures cover the public interface. No new module or domain document is justified.
- B1 accepted: specify a directory-entry check and dangling-link regression. B2 accepted: specify fresh prelaunch check and timed fixture regression. S1 (test-name selection) and S2 (dependency prerequisite) remain optional implementation details. S3 accepted in plan: compare committed changes against base. S4 accepted in spec: distinguish inspection from reliance.
- Limits: reviewer inspected source, callers, tests, instructions, and both inline visuals. No tests or browser run.
- Confirmation: fresh scoped review found no blockers. Final body SHA-256 `da703960f15ec68bf9b69787f575d8fea7933925c0a3d73c017f3d374bcff05d`. Outcome: **ready**.
