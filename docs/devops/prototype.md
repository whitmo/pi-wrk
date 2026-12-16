# Prototype operator notes

## What works in local tests

The extension admits durable jobs without a foreground model turn. The
worker runs explicit shell commands and dispatches Pi agents, routers,
councils and swarms. Named queues persist independently of job records and
run FIFO, one at a time. Agent notices use the real `wrk_message` tool;
owner-session delivery is a UI notification, not a foreground request.
Notices remain inspectable if their session disappears. There is no
interactive reply channel.

Swarms require a clean Git checkout. Two child worktrees and one integration
worktree live under `.agents/worktrees/wrk-*`. Local Git exclusions keep
these generated paths out of the submitting checkout's status without
changing tracked `.gitignore`. Child branches must retain their expected
identity, have no uncommitted changes and descend from the starting commit.
One integration worktree cherry-picks their commits. Nothing merges into
main or the submitting branch. Conflicts retain the unresolved worktree;
inspect the job error and its retained paths. Worktrees are not removed
automatically.

## Reload and worker ownership

Pi `/reload` refreshes the extension's direct `workspaces`, `request`,
`store`, and `worker` runtime imports from the selected checkout. The worker
build fingerprint changes with the checkout's build inputs. Static and
transitive imports are not all refreshed; restart Pi when those change.
A newly launched replacement must match the incumbent token, protocol, and
caller build before handoff. For an immediately responsive pending
successor, ownership and protocol are checked before handoff; its build
is compared with the caller afterward. A successor that responds only
after a delayed ping must match ownership, protocol, and caller build
before handoff. A replacement identity refusal lists the caller's
expected build and the successor lock's observed build separately. If the incumbent
token matches the successor's `replaces` token and only `build` differs,
refresh the Pi caller before retrying; this does not mean the two workers
disagree. A pending successor may receive handoff before the stale caller
refuses. An ownership or protocol mismatch, or an unresponsive owner,
still requires investigation. Missing, malformed, or unsafe lock tokens
cannot establish a live owner; if the recorded PID cannot be proved dead,
the caller refuses to launch or report readiness. Do not kill a live
worker or remove its lock solely because of this error. A failed standby leaves the incumbent serving;
a live standby may first promote and require another submission to start the
current build. This behavior was verified with disposable workers only; no
production worker was touched.

## Focus awareness

Context-only inheritance is on by default when the submitting branch has
an active pi-focus v1 binding. Each job retains an immutable snapshot;
clearing or switching the parent's focus does not retarget queued work.
Children inherit their parent's snapshot, not a focus inferred from the
worker process or another checkout. `--focus none` opts out per job.

Full activation requires explicit `--focus active` and a trusted absolute
`PI_WRK_FOCUS_EXTENSION` path in the submitting process. Use the pi-focus
main entry with its adjacent v1 `focus-session.mjs`. The worker checks
compatibility before invoking Pi. The dedicated child adapter seeds a new
local binding with the child's session identity, then lets pi-focus resume
that snapshot. Its focus event handlers use the source cwd; built-in tools
still operate in the child's cwd. Initialization failures terminate the
child rather than allowing a model to run without the requested binding.

Focus source paths refer to the submitting filesystem. This is local
execution, not a portable export to another machine. Context-only mode
never loads activation declarations. Active mode may enforce the chosen
focus's tool guard, but does not load unrelated extensions or invoke
presets/runbooks. Keep the configured extension and its dependencies
installed while jobs are queued. Workers do not hot-reload: use one launched
from this revision, not an older worker that ignores the new focus field.

An offline probe with the installed Pi CLI and pi-focus extension restored
a synthetic captured binding, received a successful resume acknowledgement
and registered `focus_create`. No prompt or model request was sent. This
proves startup integration, not authenticated agent execution or live TUI
behavior; those limits below still apply.

## Cancellation and recovery are incomplete

Cancellation requests signal the original process group. A descendant can
escape that group. Even if the original process exits, its descendants
are not proven stopped. All real running cancellations become `uncertain`,
not `cancelled`. Escaped processes retaining output pipes cannot make the
runner wait indefinitely after cancellation.

After a worker restarts, records that were running or routing also become
`uncertain`. The worker never adopts or signals a process using a stored
PID. Unknown jobs are not replayed. Any uncertain job blocks every new
launch in the same store. Existing active jobs may still finish.

There is no automated resolution command. An operator must first identify
and stop any surviving work, inspect its changes and confirm the outcome.
Only then may its job record be resolved to an appropriate final status.
Do not delete the record or change its status just to unblock scheduling.
If survivors cannot be identified confidently, leave the barrier in place.
The original descendant-confirmation requirement remains unfinished.

Readiness uses a token/socket handshake, not PID liveness. A stale
worker lock is reclaimed only after the recorded PID is proven dead and
the startup grace period has passed; concurrent reclaimers serialize on
`worker.reclaim.lock`. If ownership cannot be proved, stop and inspect
`worker.log` rather than deleting the lock. A corrupt job record stops
the scheduler instead of hiding possibly running work; active runners
are aborted and awaited before worker ownership is released. Inspect the
record and possible survivors before recovery. Lock data and job records
are YAML under `.agents/wrk`. The transient Unix socket uses an
ownership-checked private `/tmp/pi-wrk-<uid>/` directory with a hash of
the absolute store path: macOS socket paths are too short for arbitrary
checkout paths. Do not remove the socket while a worker owns it.

## Conditional jobs

`/&&` runs after the preceding root job in this Pi session succeeds;
`/||` runs after it fails. `/~&&` and `/~||` require a durable semantic
verdict explicitly reported by a worker-owned agent through
`wrk_message`. No verdict means neither semantic edge runs. These are
one-step dependencies, not automatic loops. For repeated check/fix work,
set an attempt limit, rerun the predicate after each fix, and attach any
deploy job to the *latest passing predicate*, not to the fix. Uncertain
work blocks all new starts until an operator has inspected survivors.

## Session-bound Zellij watch

`/watch:zellij <tab name>` watches terminal panes in the exact named tab
of the invoking Pi agent's Zellij session. It needs
`ZELLIJ_SESSION_NAME` and `ZELLIJ_PANE_ID`; it rejects the agent's own
tab and never changes tab or pane focus. A later viewport change wakes
that agent once, including one before the first poll. Output hidden
between polls may not wake it; user-typed changes can.
Starting another watch replaces it; switching or closing the Pi session
stops it. It is not a durable pi-wrk job. Process, PR, periodic command
and interactive-session sources remain deferred. A read-only live CLI
snapshot succeeded; live Pi follow-up delivery still needs proof.

## What still needs proof or a decision

- Authenticated Pi agent/model execution. The installed CLI was reached,
  but the live smoke run failed with HTTP 401. An operator must refresh
  credentials without putting them in this repository.
- Actual Pi UI lifecycle and foreground handoff behavior. Tests use the
  host SDK types, fake contexts and real YAML storage; they are not live
  TUI evidence.
- A genuine shared todo-provider adapter. `/& todo` fails explicitly;
  no tasks are read or completed by that runner today.
- Reliable descendant containment, restart reattachment and an operator
  resolution flow for uncertain work.

No global Pi settings are changed, and no running session is reloaded.
Use the explicit package/extension loading described in the README.
