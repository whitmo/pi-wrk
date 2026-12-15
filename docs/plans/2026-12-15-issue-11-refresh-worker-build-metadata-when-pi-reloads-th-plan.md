# Refresh worker build metadata on Pi reload Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan inline, task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every Pi extension reload binds direct runtime modules from the selected checkout and accepts a correctly identified replacement worker.

**Architecture:** Apply the existing unique-URL native ESM loader at the four dynamic imports in `extensions/index.ts`. Keep worker identity, ownership, and handoff rules unchanged. Prove the behavior with a disposable checkout and its own workers, not the live store.

**Tech Stack:** TypeScript extension, Node ESM, `node:test`, `jiti`, YAML, local fixture worker processes.

**Spec:** `docs/specs/2026-12-15-issue-11-refresh-worker-build-metadata-when-pi-reloads-th-design.md`

## Inputs

- [Specification](../specs/2026-12-15-issue-11-refresh-worker-build-metadata-when-pi-reloads-th-design.md), including its inline visual explanation.
- `docs/plans/2026-11-18-rolling-worker-reload-design.md` for the existing handoff contract.
- Base `484c9fd` contains the prerequisite rolling-worker commits.

## Global constraints

- Never signal the serving production worker or touch the production `.agents/wrk` store.
- Preserve `ensureWorker()`'s successor token, protocol, and build checks.
- Change only the named runtime imports. Keep `createExtension()` dependency injection and `loadWorkspaceModule()` intact.
- Isolate all fixture files, store state, child processes, and cleanup from production.
- Do not change unrelated dirty checkout files.

## Review focus

- A fixture whose source changes between Pi loads must trigger a new fingerprint, not reuse the old `worker.mjs` export. Task 1 exercises this.
- A newly launched wrong successor must fail before handoff; an older live standby can promote first. Task 1 reruns `tests/worker.test.mjs` and inspects unchanged guards in `src/worker.mjs`.
- Each fixture job must execute once, including the third submission. Task 1 checks per-job execution markers, IDs, and terminal inventory; existing worker tests cover in-flight drain.
- A repeat submission after the replacement must not spawn a third worker. Task 1 checks the promoted token and absent standby lock.
- Cached request and store modules must not mask unavailable fixture files on reload. Task 1 removes each module in turn and checks rejection before restoring it.

## File responsibilities

- `extensions/index.ts`: choose the runtime modules at each extension load.
- `src/workspace-loader.mjs`: existing unique-URL loader, unchanged.
- `tests/workspace-reload.test.mjs`: isolated same-process Pi reload regression.
- `docs/devops/prototype.md`: concise operator note on reload behavior and deferred handling of incompatible workers.

### Task 1: Fresh extension imports and same-process regression

**Files:**
- Modify: `extensions/index.ts` (default export's four imports).
- Modify: `tests/workspace-reload.test.mjs` (fixture regression).
- Modify: `docs/devops/prototype.md` (operator behavior).

**Interfaces:**
- Consumes: `loadFreshWorkspace(url: URL): Promise<module namespace>` from `src/workspace-loader.mjs`.
- Produces: existing `extension(pi)` registration and `loadWorkspaceModule(url?)`; no new public interface.

- [ ] **Step 1: Write failing fixture test.** First install the repository's declared dependencies in this worktree with `npm ci`; make the optional runtime peer `@sinclair/typebox` available if the host does not supply it. Copy `src/`, `bin/`, `docs/sorted_short_words.csv`, `extensions/`, and `package.json` to a disposable directory. Link the installed dependency directory into the fixture without installing there. Load its `extensions/index.ts` through `createJiti(import.meta.url)` in the same Node process; invoke its default export twice on separate Pi registration harness objects to model Pi reload, rather than rely on a second TS module evaluation. Dispatch **all** handlers registered for each event, including file-in. Keep the session ID and transcript branch across reload; record notifications and commands. Use the fixture checkout and its own store path only. Wait for initial worker readiness, then submit shell job A through the registered command; its command appends an A marker to a fixture file. Wait for A to succeed, and record the first lock token and build. Append a harmless comment to the fixture's `src/worker.mjs`; dispatch `session_shutdown` with `reason: 'reload'`, invoke the extension again, and dispatch `session_start` with `reason: 'reload'`. Submit shell job B with its own marker. Use bounded waits for its terminal state and standby promotion. Assert distinct A/B jobs, one marker per job, new incumbent token, `replaces === firstToken`, changed current build (independently calculate the hash from the fixture build input set), and no standby lock. Submit job C with its own marker and assert one execution, terminal state, exactly three jobs in the store, and an unchanged incumbent token. Separately, after all jobs settle, remove the fixture's cached `request.mjs` and then `store.mjs`, one at a time. Invoke the extension after each removal and assert import rejection; restore each file immediately. Use `t.after` / `try/finally` to stop **only fixture-owned** incumbent and standby child PIDs, await exit, and remove the fixture even on failure. The existing `tests/worker.test.mjs` covers in-flight work during handoff; this fixture covers reload-bound identity and durable admissions.
- [ ] **Step 2: Run the fixture test before the fix.** Run `node --test tests/workspace-reload.test.mjs`. Expect the stale caller to accept build A and leave the original incumbent in place at B; the assertion requiring a new token/build fails. It need not throw an identity error. Confirm the fixture uses no production store.
- [ ] **Step 3: Implement freshness.** In `extensions/index.ts:extension`, replace each stable `import('../src/request.mjs')`, `import('../src/store.mjs')`, and `import('../src/worker.mjs')` with `loadFreshWorkspace(new URL('../src/<name>.mjs', import.meta.url))`. Leave the workspace import through `loadWorkspaceModule()` and every identity check in `src/worker.mjs` unchanged. Keep the imports concurrent with `Promise.all`.
- [ ] **Step 4: Run focused proof.** Run `node --test tests/workspace-reload.test.mjs tests/rolling-replacement.test.mjs tests/worker.test.mjs tests/extension.test.mjs`. Expect all tests to pass, including fixture counts and existing worker safety tests. Inspect `src/worker.mjs:88-150` to confirm unchanged token, build, and protocol guards for both a newly launched standby and an older live standby. If fixture dependencies or command escaping differ by platform, correct the fixture, not the ownership checks.
- [ ] **Step 5: Update operator guidance.** In `docs/devops/prototype.md`, state that `/reload` refreshes the four dynamic runtime imports and the build fingerprint, not arbitrary static/transitive modules. Explain the incompatible protocol and failed-standby behavior without promising that every older live standby stays unpromoted. Note that no production apply/test is part of this change. Inspect the changed paragraph and run `git diff --check`; no new doc-text assertion is needed.
- [ ] **Step 6: Commit.** Commit only the extension, test, and operator document with `fix(worker): refresh runtime imports on extension reload`.

## Integration

Run `npm test` and `npm run check` in the clean implementation worktree after Task 1 (with required peer dependencies available). Keep process cleanup and fixture isolation intact. Run `git diff --check` before the implementation PR. Do not run a live replacement as proof.

## Visual explanation

```text
fixture checkout + Pi harness
  load #1 -> submit A -> worker old (token A, build A); A settles
  edit fixture build input; shutdown reload; load #2
  submit B -> worker new (replaces A, build B); B settles
  submit C -> worker new (same token B); C settles
  existing worker tests -> in-flight drain and older live standby promotion

Task 1: red fixture -> fresh imports -> green focused tests -> operator note
Integration: full suite + review
```

## Companion artifacts

None. The inline sketch shows task order and ownership.

## Planning review

- Scope: plan and `docs/specs/2026-12-15-issue-11-refresh-worker-build-metadata-when-pi-reloads-th-design.md`.
- Reviewer: fresh `reviewer`, `openai-codex/gpt-6.3-astra`, high thinking. Base: `484c9fd936c655549b46d4436e07d94bffd389d5`.
- Final reviewed body SHA-256: plan `addb3240bc5da9d1bb5a360552f971cfda6d9d29e9c80989194fb2897cacb189`; compared spec `1111098725e27aa020a28a0845dde06660676f8a321c50015baa953dd53b6b4e`.
- Survey: extension load is the only changed production seam; fixture jobs and worker safety tests cover behavior. Inline sketch reflects task order and ownership.
- B1 accepted: stale caller keeps the incumbent rather than throwing; changed the red-test oracle.
- B2 accepted: preserved older live standby promotion and corrected guard coverage claims.
- B3 accepted: added cached request/store unavailability checks after fixture submissions.
- B4 accepted: dispatch all handlers, wait for readiness, close on reload, count execution markers, and clean up fixture workers. Existing worker tests own in-flight proof.
- S1 accepted: state dependency prerequisites and add `npm run check`. S2 accepted: qualify the operator note to four dynamic imports.
- Limits: initial pre-correction body hash was not captured; no implementation could be run and the worktree lacked resolvable test dependencies. The scoped confirmation inspected the final hashes above, source, tests, and inline visuals.
- Confirmation: B1–B4 resolved in a fresh scoped pass. Final body SHA-256: `addb3240bc5da9d1bb5a360552f971cfda6d9d29e9c80989194fb2897cacb189`. Outcome: **ready**.
