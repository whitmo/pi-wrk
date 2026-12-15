# Diagnose replacement identity refusal — design

## Intent and scope

When a replacement refuses to hand off, the error must tell an operator which identity differs. A stale Pi caller must not make two responsive workers appear to disagree with each other. This change reports evidence; it never relaxes the refusal or terminates a worker. The rolling-worker baseline and issue #11's reload fix are in `main` at `538f5c2`.

## Current behavior

`src/worker.mjs:ensureWorker()` calculates the caller's `buildId` at module load. It reads `worker.lock` and `worker.next.lock`, pings their owners, and compares the successor's `replaces` token and build against the caller's expectations. After launching a replacement, it checks protocol, ownership, then build before requesting handoff. The combined error at line 134 hides both values and the failed comparison. For an already-responsive pending successor, it requests handoff before rejecting a differing caller build. Other paths reject an incompatible successor or older build with less detail. A successful ping proves a response by token, not that the caller's build is current.

## Approach

Keep the identity decision inside `ensureWorker()`. For a responsive successor that fails replacement identity checks, report the expected incumbent token and observed successor `replaces`, expected caller protocol and observed successor protocol, and expected caller build ID and observed successor build ID. Name each mismatch separately (`ownership`, `protocol`, `build`); state explicitly when only the caller's expected build differs from a successor whose `replaces` matches the incumbent. Label build values as caller expected and successor observed, not as two worker build IDs. Show full valid tokens (UUIDs), build IDs (64 hexadecimal characters), and decimal protocol versions. For missing, malformed, path-like, or non-scalar fields, show `unknown`. Compare original values, not display values. Keep output on one line and bounded; do not include job data, store paths, or environment variables. Do not infer the actual running code beyond the lock and ping observations.

Apply the same diagnosis to a newly launched responsive successor, including protocol mismatch, and a responsive pending successor rejected for ownership or protocol. For a pending successor whose token and protocol match, preserve handoff before build diagnosis. Report the build difference after handoff without calling the successor older than the caller. If no incumbent exists, mark its token `unknown` rather than inventing an ownership mismatch. No diagnostic changes the result of a comparison or permits another launch. Retain the incompatible incumbent and unresponsive-owner refusals. Do not modify protocol, lock schema, or signal behavior.

An alternative is to add generic lock dumps to every error; this can leak unrelated fields and mislabel the caller as a worker. Another is to accept any live successor; this removes ownership and build protection. A focused error at the existing checks gives the operator enough evidence without either risk.

## Ownership and interface

The worker module owns worker identity, handoff, and refusal text. Its external interface remains `ensureWorker(storeDir, options)` with the same success behavior and rejection semantics; only the error message for a responsive identity mismatch changes. The caller must still use current module code to compare its expected build. Lock parsing, socket paths, retry order, and the local spawn seam remain hidden. `spawnWorker` is an existing injected dependency used in production with Node `spawn` and in tests with a fixture-owned launch adapter; do not add a public diagnostic seam. Keep format logic private to `worker.mjs` for locality and preserve the interface's depth. A single-context worker/store system is affected; no new domain relationship or canonical glossary term is needed. No ADR applies. Frontend design does not apply because this is a worker error, not a browser view.

## Proof and limits

Use a disposable checkout and store, not the production worker. In one Node process, retain caller module build A, while a responsive incumbent from build O owns an active held job. Change the fixture's build inputs to B before the stale caller starts a replacement. A fixture-owned launch makes a responsive successor B, and caller A first refuses before handoff. Call A again while both workers respond and the held job blocks promotion. This second refusal must report a `build` mismatch showing expected A and observed B, with matching incumbent/replaces tokens. Assert zero launches on the second call, unchanged locks, no kills, and the original job owner. Confirm the handoff marker records the incumbent. Load a fresh caller module for B and retry without launching a worker. It can complete handoff to B without restarting or deleting the active job. Release the job, then verify it reaches a terminal state and the successor promotes safely.

Exercise distinct ownership and protocol mismatches through the same public `ensureWorker()` interface with responsive fixture owners. Confirm each still refuses before unsafe handoff. Existing tests continue to cover unresponsive owners and other handoff cases. The regression tests behavior worth maintaining: a misleading diagnosis risks killing live jobs. Verify lock and process preservation with fixture-owned resources. No production process or unrelated dirty checkout is an input to the test.

## Visual explanation

```text
incumbent token O (build O, responsive, active job)
caller A expects: incumbent token O, protocol 3, build A
successor B:      responsive, replaces O, protocol 3, build B
first refusal:   launched B, no handoff; build A != B
second refusal:  B already pending; zero launches; handoff; build A != B
refresh caller -> expects B -> zero launches -> drain job -> promote B
```

## Companion artifacts

None. The inline sketch explains the comparison and safe sequence.

## Planning review

- Scope: specification and `docs/plans/2026-12-15-issue-12-report-expected-and-observed-worker-identities-o-plan.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `538f5c2d44be90fdf92783b559063f2cccf84b33`.
- Reviewed body SHA-256: specification `c17554e6af987f535e993a963a60793b3a7ff5b3b2c2e3c3590921c7a5d7a944`; plan `fbb65c9e346c65e1ecbf6debb9074cc5aab0571053b901a999ab3c9e42b67293` (final after corrections).
- Survey: `worker.mjs` owns identity, fingerprint, and handoff. `ensureWorker()` is the behavior-test interface. The existing spawn seam supports disposable fixture workers. Inline visuals agree with the revised sequence.
- B1 accepted: require a second refusal with a pending successor and zero launches; clarify handoff before pending-build rejection.
- B2 accepted: include the newly launched responsive successor's protocol refusal.
- B3 and B4 accepted in the plan: use a responsive legacy socket and prepare dependencies before tests.
- B5 accepted: validate output fields and compare original lock values. S1/S2 accepted: independent fingerprint oracle and distinct token/build labels.
- Limits: read-only source review; tests and fixture processes were not run. No HTML companions or applicable ADRs.
- Confirmation: fresh scoped review found B1–B5 resolved. Final body SHA-256: `c17554e6af987f535e993a963a60793b3a7ff5b3b2c2e3c3590921c7a5d7a944`. Outcome: **ready**.
