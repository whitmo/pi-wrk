# Automatic checkout selection for pi-wrk

## Intent

A user should not need to find a worktree path before using `/&` or `/bg`. The launcher should select a safe checkout, make one when needed, or ask when it cannot choose without risking work. The existing `--cwd` override remains available but is not the normal path.

## Approaches

- **Always make a new worktree:** simple isolation, but loses relevant in-progress context and leaves unnecessary branches. Not chosen.
- **Always ask:** safe but retains the friction the user reported. Not chosen.
- **Select, create, or ask:** prefer a uniquely identifiable relevant clean worktree; otherwise create a temporary one when its base is unambiguous; ask before guessing or omitting dirty changes. Chosen by the user as a starting policy.

## Proposed behavior

1. Determine the repository from the submitting checkout or a single clear repository named by the active focus. For example, `.agents/focus/foci/feature-box-ng/focus.md` points work into `tii-infra/.agents/worktrees/`. Do not infer repository ownership from arbitrary prompt words or choose across ambiguous repositories.
2. Prefer the current clean checkout when it is the intended repository. Otherwise choose an existing clean linked worktree only if a focus/branch relationship identifies exactly one. Never use a dirty or unrelated worktree as a convenient substitute. If no candidate is clear and the repository and base commit are clear, create an isolated worktree at that commit under `.agents/worktrees/`. If the source is dirty and no unique clean candidate is identifiable, or several candidates are equally plausible, ask the user before admission; do not silently discard uncommitted changes.
3. For background agents that can modify files, do not share an unrelated dirty checkout. Swarm retains its existing clean-source guard and creates separate child and integration worktrees. Keep explicit `--cwd` as an override, subject to the same safety checks.
4. Track worktrees created by this job. Remove clean job-owned source worktrees after verified settlement, including queued cancellation; retain committed branches. Remove clean child and integration worktrees after successful swarm synthesis; retain failed or uncertain swarm worktrees for diagnosis, and any dirty (including ignored outputs), conflicted, or uncommitted worktree with a clear path and reason in job status. Swarm child worktrees must never be nested inside a disposable source worktree. Never remove a pre-existing worktree. A failed selection creates no job or worktree.

## Boundaries and verification

No automatic merging into a user's branch, no copying uncommitted files, and no live infrastructure operations. Verify: a focused request from the dirty top-level checkout selects the unique clean `feature-box-ng` worktree; an unambiguous fallback creates and later removes only its own clean worktree; ambiguous or dirty-dependent requests ask without changing checkouts; explicit dirty checkout still fails for swarm. Run parser, extension, workspace, and worker tests plus a real safe launch. Existing paths: `pi-wrk/extensions/index.ts`, `pi-wrk/src/workspaces.mjs`, `pi-wrk/src/worker.mjs`, `pi-wrk/src/focus.mjs`.
