# Refresh worker build metadata on Pi reload — design

## Intent and scope

A Pi session must submit jobs after `/reload` using the runtime code in its
selected pi-wrk checkout. The caller must compare the new worker's identity
with the current checkout, not an earlier in-memory `buildId`. A job already
admitted to the shared store must not be admitted twice or lost.

The rolling-worker baseline is present in `main` at `484c9fd` (including
`55d9597` and `0f58039`). This issue fixes reload-time module freshness,
not the separate promoted-incumbent handoff bug in issue #10.

## Current behavior

`extensions/index.ts` loads `workspaces.mjs` with `loadWorkspaceModule()` and
`src/workspace-loader.mjs:loadFreshWorkspace()`, which uses a unique ESM URL.
The extension imports `request.mjs`, `store.mjs`, and `worker.mjs` by stable
URLs. A second extension load can retain their old exports in the same Pi
process. `src/worker.mjs` computes `buildId` once on module evaluation from
all `src/*.mjs`, `bin/pi-wrk.mjs`, and `docs/sorted_short_words.csv`. The
spawned worker loads current disk bytes. Stale caller identity can therefore
reject a valid standby at `ensureWorker()`'s replacement identity check.

## Approach

Use the existing fresh ESM loader for all four dynamic runtime imports in
`extensions/index.ts` on each extension load. Keep the public
`loadWorkspaceModule()` interface for its existing callers. Do not change
`buildId` computation to run on every submission: that would make an
unreloaded session silently switch build expectations while its other loaded
code remains old. Do not clear the global ESM cache or skip identity checks.

The extension module owns runtime dependency selection. `worker.mjs` owns the
build fingerprint and rolling replacement. `store.mjs` owns durable jobs.
The fresh import query is private to the extension's load seam; callers still
use `createExtension(pi, deps)` and `ensureWorker(dir)`. This keeps freshness
in one place and preserves the small interface, its depth, and locality.

Each import uses a unique URL for its own module. Native ESM resolves relative
imports inside a queried module by their unchanged URLs; this fix does not
claim to reload every transitive dependency. A new worker process reads its
own transitive modules from disk. The extension's direct change-sensitive
runtime modules (`request`, `store`, `worker`, `workspaces`) get fresh exports.
Do not add a public injection seam or a pass-through loader only for tests.
The existing production adapter is native ESM; an isolated fixture supplies
real files through the same interface for regression proof.

## Invariants and errors

On reload, the caller's `ensureWorker` has a current fingerprint. It still
rejects a successor with the wrong `buildId`, `protocolVersion`, or
`replaces` token. For a newly launched standby, a bad identity prevents handoff and the
incumbent stays serving. If an older compatible standby is already live,
`ensureWorker()` can hand off to let it promote before retrying the current
build. Active jobs drain without replay. A failed import must prevent
extension registration rather than silently use a stale module. Startup and
file-in behavior remain unchanged. Repeated reloads can allocate new ESM
module records; this is limited to reloads, not each job submission.

No production worker signals, lock edits, or changes to unrelated dirty files
are part of implementation or proof. The test must own all fixture worker
processes and clean them up even when an assertion fails.

## Proof

Add a behavioral test that loads the extension in a disposable checkout,
starts its worker, changes a worker build input, reloads the extension in the
same Node/Pi harness process, and submits another job. Check that the new
worker's `replaces` token names the original incumbent, and that its build
matches the fixture's current build inputs. Verify each job executes once,
reaches a terminal state, and stays distinct in the store. Check a third
submission does not start an extra replacement. Also remove a cached request
module and a cached store module in the fixture, one at a time. A reload must
reject each missing module rather than silently reuse its exports. Restore
the modules after each check. Existing worker tests cover active-job draining
and the older-standby promotion path; inspect the unchanged identity guards
for the remaining mismatches. Run the focused reload tests first.
No live worker is used. This regression has value because it fails when the
extension reuses a cached worker module after a build-input change.

Frontend design does not apply: this changes no browser-visible interface.
The domain model is unchanged: worker identity, successor, and job retain
their established meanings. No new glossary or ADR is needed. The change
adjusts the extension's module-loading seam, not the worker protocol.

## Visual explanation

```text
Pi loads extension from selected checkout
  before: fresh workspaces; cached request / store / worker -> old buildId
  after:  fresh workspaces / request / store / worker -> current buildId
           ensureWorker -> check incumbent and successor identities
             new standby: verify token + protocol + build before handoff
             older live standby: hand off, then retry after promotion
```

## Companion artifacts

None. The inline sketch is the conceptual explanation.

## Planning review

- Scope: specification and `docs/plans/2026-12-15-issue-11-refresh-worker-build-metadata-when-pi-reloads-th-plan.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `484c9fd936c655549b46d4436e07d94bffd389d5`.
- Final reviewed body SHA-256: spec `1111098725e27aa020a28a0845dde06660676f8a321c50015baa953dd53b6b4e`; plan `addb3240bc5da9d1bb5a360552f971cfda6d9d29e9c80989194fb2897cacb189`.
- Survey: extension owns runtime imports; worker owns fingerprints, handoff, and guards; store owns durable jobs. Inline visuals agree with the revised documents.
- B2 accepted: distinguish newly launched standby checks from older live standby promotion. Updated invariants and visual.
- B3 accepted: require direct request/store module freshness proof. Updated proof.
- B1 and B4 apply to the combined plan; their dispositions appear in its record. S1/S2 accepted in the plan.
- Limits: dependency resolution blocked existing tests in this worktree; no implementation or live worker was inspected. The initial pre-correction body hash was not captured; the scoped confirmation reviewed the final hashes above.
- Confirmation: B1–B4 resolved in a fresh scoped pass. Final body SHA-256: `1111098725e27aa020a28a0845dde06660676f8a321c50015baa953dd53b6b4e`. Outcome: **ready**.
