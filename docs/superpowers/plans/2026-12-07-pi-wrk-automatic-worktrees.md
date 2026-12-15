# Automatic pi-wrk Worktrees Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `/&` and `/bg` select, create, or ask about a checkout without requiring `--cwd`.

**Architecture:** Resolve a safe source checkout at admission from the active focus and Git worktree metadata; record owned temporary workspaces on jobs and clean only those after settlement. Preserve explicit `--cwd` and the swarm dirty-checkout guard.

**Tech Stack:** Node.js ES modules, Pi extension TypeScript, node:test, Git worktrees.

**Spec:** `docs/superpowers/specs/2026-12-07-pi-wrk-automatic-worktrees-design.md`

## Global Constraints

- Work in `.agents/worktrees/`; no merge into local `main`.
- Never copy, overwrite, or silently omit uncommitted changes. Never remove an existing or dirty worktree.
- Retain branches with results; clean only owned idle worktrees. No live infrastructure operations.

## Review Focus

- Nested repository under a dirty enclosing repo: choose the focus repo, not enclosing Git root.
- Multiple focus-matching clean worktrees: ask rather than choose arbitrarily.
- Dirty source with no clean candidate: ask without creating a job or worktree.
- Cancellation or worker crash: do not lose dirty work or confuse an existing path for an owned workspace.
- Explicit dirty `--cwd` swarm: continue refusing it.

---

### Task 1: Resolve source checkout

**Files:** Create `src/checkout-selection.mjs`; modify `extensions/index.ts`; test `tests/checkout-selection.test.mjs`, `tests/extension.test.mjs`.

**Interfaces:** `selectCheckout({ sourceRoot, sourceCwd, focus, explicitCwd, runner }): { projectRoot, cwd, proposed?: { baseRoot, baseCommit } } | { question, choices }` resolves only real Git roots and linked worktrees. Command UI asks before admission on ambiguous/dirty cases. Focus metadata supplies repo and matching worktree only when uniquely identifiable.

- [ ] Write tests for clean current root, focus-matched nested worktree, ambiguous candidates, dirty fallback, and explicit override; run targeted tests red.
- [ ] Implement selection and wire the command to choose or ask before job admission; run targeted tests green.
- [ ] Commit independently testable selection.

### Task 2: Own and clean generated worktrees

**Files:** Modify `src/workspaces.mjs`, `src/worker.mjs`, `src/store.mjs` if needed; test `tests/workspaces.test.mjs`, `tests/worker.test.mjs`; update `README.md`.

**Interfaces:** `createJobWorkspace(root, baseCommit)` returns `{ projectRoot, cwd, branch, baseCommit }`; `cleanupJobWorkspace(job)` removes only its clean recognized worktree, preserving committed branch and dirty worktree. Persist ownership on job before execution so cancellation/restart can handle it safely.

- [ ] Write failing tests for owned-worktree creation, clean cleanup, committed branch retention, dirty retention, cancelled jobs; run targeted tests red.
- [ ] Implement minimal lifecycle and document operator behavior; run targeted tests green.
- [ ] Run `npm run check`, `npm test`, and a safe real launch; commit and promote via the named branch, then remove idle worktree.
