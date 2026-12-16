# Reject malformed worker identity pings and protocol-mismatched handoffs — design

## Intent

Prevent a missing worker token from looking like a live owner. Prevent a delayed, responsive successor with an incompatible protocol from receiving handoff. This is a safety fix, not evidence of malformed production locks. Do not touch serving workers, pending standbys, or their locks.

## Current behavior

`src/worker.mjs:ask()` returns `null` when a token is absent. `ping()` compares this result with `owner?.token`, so a YAML lock with `token: null` passes. `ensureWorker()` can then return on a matching build without finding a live owner. The same ping is used by `ensureFileInWorker()` and `ownWorker()`. An invalid token also must not become evidence of ownership.

In `ensureWorker()`, the immediate pending-successor branch checks protocol and `replaces` before `ask(old, 'handoff')`. The delayed-ping branch checks build and `replaces`, but not protocol, before handoff. The incumbent's handoff handler independently checks the pending lock's protocol; the caller must still refuse incompatible successors before asking for handoff. The immediate branch intentionally requests handoff before reporting a stale caller's build mismatch, as documented in issue #12. Do not change that ordering in this fix.

## Approach and boundary

Require a usable token and an actual, equal response for `ping()` success. For current-protocol locks, require the UUID token format that `ownWorker()` writes. For legacy protocol probes, accept only a nonempty, safe scalar token to retain the existing compatibility check. Missing, null, empty, non-string, and unsafe token values must fail the ping. A failed ping does not prove death: existing PID and lock checks decide whether startup or reclamation is safe. The incompatible-protocol probe must also require a real response, not compare two nulls. Preserve fail-closed errors if death cannot be proved. Do not treat a malformed lock as permission to spawn or return success.

In the delayed pending-successor path, check protocol along with ownership and build before calling `ask(old, 'handoff')`. Use the existing `replacementIdentityError()` so protocol mismatch names the observed identity. A valid but mismatched build still follows the existing branch-specific ordering. Do not change the immediate branch, the incumbent's handoff handler, or the diagnostics from #12.

A narrower `ask() !== null` comparison would fix null equality but still allow unsafe token types into socket path construction. A broad lock-schema rewrite would enlarge the safety surface. Keep the guard private in the worker module.

## Ownership and proof

`src/worker.mjs` owns identity, ping, and handoff decisions. Its public `ensureWorker(storeDir, options)` and `ensureFileInWorker(storeDir, options)` interfaces remain unchanged. The `spawnWorker` injection already admits fixture-owned adapters; do not add a test-only seam. The socket protocol, build calculation, and retry behavior stay hidden. This is a guard correction within one existing worker/store context, not a change to domain language, module boundaries, or adapters. No ADR applies. Frontend design does not apply.

Use only disposable stores and socket fixtures. Cover null and malformed incumbent tokens with a matching build and a live PID: `ensureWorker()` must reject without spawning, and `ensureFileInWorker()` must not report readiness. A responsive non-UUID socket must not turn a malformed current-protocol token into proof. Cover a null-token legacy probe and a malformed pending token without an incumbent: neither can prove a live owner or allow a competing scheduler. Instrument a disposable incumbent socket to count handoff requests. With a delayed responsive legacy-protocol successor and valid ownership and build, assert no handoff attempt, marker, or launch. A compatible control must show that the handoff counter works. Tests prove observable safety at the public worker interface, not the private predicate. Run `npm run check` and `npm test` after focused tests. No deployment or live-worker manipulation is part of proof.

## Visual explanation

```text
lock token missing/invalid -> ping false -> PID/lock proof of death?
                                  no -> refuse, never spawn or return success

incumbent responsive -> pending successor initially silent -> later responds
  -> protocol + replaces + build checked -> mismatch: refuse before handoff
                                   all match: request handoff
```

## Companion artifacts

None. The inline flow shows the two guard boundaries.

## Planning review

- Scope: specification and `docs/plans/2026-12-15-issue-18-reject-malformed-worker-identity-pings-and-proto-plan.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `5acc87bb55efdc0d9c5d8d2138a267c77a6ddf21`.
- Reviewed body SHA-256 (final after corrections): spec `33fdf1f4e45f229a7d7b27a245c5169541248b76cf52156b0ddf3034b57ec6a7`, plan `45418a85b793b54db8461db9b437262b19d18cf4a39a3a6afa9834b2bc92a5e3`.
- Survey: `worker.mjs` owns ping, PID death proof, and handoff. Public worker interfaces and the injected spawn seam support fixture-only proof. No architecture or domain change, ADR, or HTML companion.
- B1 accepted in plan: revise the obsolete null-incumbent diagnostic test. B2 accepted: guard the legacy compatibility probe. B3 accepted in plan: count handoffs at the incumbent socket. B4 accepted in plan: a responsive malformed token must not connect. S1–S4 accepted in plan: integration peers, operator wording, green-test filter, and lock/launch assertions.
- Limits: read-only source review; tests and fixture workers were not run. The inline visual was inspected, not browser-rendered.
- Confirmation: fresh scoped review found no blockers. Final body SHA-256: `33fdf1f4e45f229a7d7b27a245c5169541248b76cf52156b0ddf3034b57ec6a7`. Outcome: **ready**.
