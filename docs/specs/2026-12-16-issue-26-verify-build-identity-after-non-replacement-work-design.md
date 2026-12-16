# Verify build identity after non-replacement startup — design

## Intent

Issue #26 prevents `ensureWorker()` from reporting a different-build worker as ready during startup. A worker that claims `worker.lock` after a non-replacement launch must prove both the caller's protocol and build. Leave a competing owner, its socket, and its lock alone on mismatch. Use disposable stores only. This does not change immediate pending-successor handoff for a stale caller (#12/#18).

## Current behavior and approach

`src/worker.mjs:ensureWorker()` checks protocol after a responsive `worker.lock` appears in the non-replacement startup loop. It checks build only for a replacement candidate. A different-build owner can claim the lock between the initial identity read and the startup loop. The initial fast path already checks both protocol and build, but cannot protect that later return.

Compare the build in the non-replacement startup loop and in failed-launch recovery. An asynchronous spawn error or early child exit can lead to a second read of `worker.lock` before retry. If that read finds a responsive incompatible owner, reject before another launch. Use a clear, sanitized identity error. Do not ask for handoff, kill a child, remove a lock, or retry a launch after a mismatch. Keep protocol mismatch behavior and replacement ordering unchanged. The existing `replacementIdentityError()` formats protocol/build diagnostics for a successor, but describes a replacement and `replaces` token. Prefer a startup-specific error that reports the caller's expected and observed fixed-format build values without claiming a replacement took place. A missing or malformed build is a mismatch, with an `unknown` observed value. Alternative: recheck only the fast path before launch. Reject it because the owner appears after launch. Alternative: treat any responsive protocol match as ready. Reject it because protocol compatibility does not prove a matching build.

## Ownership and interface

`src/worker.mjs` owns the worker/store context. `ensureWorker(storeDir, options)` owns readiness, failed-launch recovery, and the launch loop. Its external interface continues to return only after compatible service or the existing safe replacement handoff. A responsive incompatible owner causes an error without changing that owner. `identity()` and `ping()` remain private; the socket and build calculation remain hidden. The existing `spawnWorker` option is the local seam: production uses `spawn`, tests inject a disposable child process. No new module, public seam, or adapter is needed. This preserves locality and leverage: all callers use the same readiness decision. Tests observe the public interface and unchanged fixture ownership, not a private predicate.

The root `GLOSSARY.md` names message concepts, not worker ownership. This fix does not change domain language or module architecture. No ADR or context map applies. Frontend design does not apply because no browser behavior changes.

## Proof and limits

Start with an empty disposable store. Supply a fixture child that claims `worker.lock` with a valid current-protocol token and a different build and responds to pings. Test normal startup polling and an asynchronous launch failure with retries enabled. In both cases `ensureWorker()` must reject the mismatch, leave the competing child responsive, preserve its lock bytes and socket, and make no handoff request or second launch. Clean up fixtures in `finally`, including after a failing assertion. A normal disposable same-build worker started without `--replace` must still become ready. Existing protocol-mismatch and replacement tests must remain green. Run focused worker tests, `npm run check`, and `npm test`. No live worker state is touched.

## Visual explanation

```text
empty store -> launch without --replace -> responsive worker.lock
                                         | protocol differs -> reject (existing)
                                         | protocol matches, build differs -> reject; leave owner intact
                                         | protocol and build match -> ready
spawn error / early exit -> read responsive worker.lock
                          | incompatible -> reject; no retry or owner changes
pending successor + stale caller -> existing handoff order (unchanged)
```

## Companion artifacts

None. The inline flow shows the readiness decision.

## Planning review

- Scope: this spec and `docs/plans/2026-12-16-issue-26-verify-build-identity-after-non-replacement-work-plan.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `a9cc090500e0d80172e0b9c8475d9805b7172719`.
- Reviewed body SHA-256 (final): spec `51992d2762744e3bd602730fb723ad7a30437a2092bd4d92b40b08b7b7ff67a6`; plan `fbde4f0a91f2f25aae7beb2908fd45b49169e8c9e718157922967a06d96b5e06`.
- Survey: `ensureWorker()` owns readiness, retries, and handoff. The existing `spawnWorker` seam and disposable fixture state provide public-interface proof. No new domain or module boundary applies.
- B1 accepted: cover a responsive mismatched owner observed in failed-launch recovery before retry. S1 accepted: prepare dependencies before the red test. S2 accepted: malformed build and fixture cleanup.
- Limits: reviewer inspected source, callers, tests, prior specs, and both inline visuals. No tests or browser run.
- Confirmation: fresh scoped review found no remaining blockers. Final body SHA-256 `51992d2762744e3bd602730fb723ad7a30437a2092bd4d92b40b08b7b7ff67a6`. Outcome: **ready**.
