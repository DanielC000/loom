# 81321f54 — a session's grants are read after the last await, never copied from a snapshot

Found by the 86102d1e checkpoint and its review. That card clamped `mailAccess` only.

## The gap

A grant read before an await and written after it loses a change made in between, so a revoke comes back:

- `spawnWorker` resolved every grant before the worktree cut (minutes with a dependency install).
- `recycleWorker` copied the successor's columns from the predecessor row as read before its teardown awaits.
- `recycleCompanion` re-pinned from the `agent` object read before its stop. That is an UPDATE, so the insert-time mail clamp (`86102d1e`) never saw it.
- `startRun` resolved `skills` and `harness` before its snapshot await.

`connections` and `capabilities` are agent-row grants (`afe1bc90`), so a stale `agent` object is as dangerous as a stale profile.

## Decision

Each path reads after its last await, synchronously before the write. Which source wins depends on the path:

- **Fresh worker spawn: the current agent and profile.** The agent and project are re-read, the rig's role gate and `resolveAgentSpawn` run again, and only that result feeds the row, the permission, model, skills, harness and prompt. The early resolve decides the build phase and the mail pin (below) only. A refusal here creates no row and returns an error naming the reason. A tasked spawn keeps its worktree, which a re-spawn on the same task reuses. A taskless spawn's worktree is keyed on a one-off id that nothing reuses, so the refusal removes the worktree and branch it just cut, only while the branch still sits at its cut sha and the tree is clean; otherwise it keeps them and names them. A grant ADDED during the window applies: that equals what a spawn made at that moment would get (accepted; no early/late intersection).
- **Worker recycle: the predecessor's current ROW.** The row is the source of truth for a lineage (`298b826e`, `6745e4bc`). Every copied column comes from it and the pty options are read off the successor literal, so row and argv cannot differ. A missing row refuses the recycle and sends the manager the predecessor's flushed queue. Permission and model are still re-resolved from the profile.
- **Companion recycle: the current agent**, because this path re-pins by design.
- **Run start: the current agent** for skills and harness; every other grant is hardcoded off. The `endpoint` flag is checked again there, so an endpoint switched off during the snapshot is refused and the snapshot removed.

Fork, manager recycle and Lead recycle have no await between their read and their insert.

## The one exception: mail never widens while a session is being created

`mailAccess` on a fresh worker spawn and a companion recycle is the value resolved BEFORE the awaits, intersected with the current profile: `(pre-await) ∩ (current)`. `spawnWorker` passes the preflight value and `insertSession` clamps it (`86102d1e`); `recycleCompanion` clamps with the same function and writes it in the same UPDATE as the re-pin, since an UPDATE never reaches the insert clamp and a separate narrowing write could fail and leave the wider value. A worker recycle carries the predecessor's current row, which already follows this. Run sessions have no mail grant.

Why mail alone: its rules already say a change never widens an existing grant (`dd0f334b`: a folder added to a profile reaches only sessions spawned afterwards), a send grant lets text the agent read decide where mail goes, and `86102d1e`'s test pins that widening a profile during the cut does not widen the new row.

Consequence: a profile that GAINS mail during the window reaches that session only through a human re-pin or a new session.

## Rejected: one insert-time clamp for all grants

Clamping every column to the current profile in `Db.insertSession` would silently change `298b826e` (a profile edit would move a carried grant), inverts for restrictions (`restrictedTools`, `noCommit`) and for `skills` (null means all), cannot restore a row narrower than its profile, and leaves the pty options stale. The `mailAccess` clamp stays as it is.

## Do not

- Do not add an `await` between these re-reads and the row write.
- Do not feed a spawn's row, pty options or prompt from the preflight resolve in `spawnWorker`.
- Do not default a missing predecessor row: a `false` restriction widens.
- Do not re-resolve a worker recycle's grants from the profile (`298b826e`).
- Do not copy a recycled worker's column from the `old` snapshot, including in the pty options.
- Do not re-pin a companion from an `agent` object read before an await.
- Do not "simplify" the mail pin to the late resolve's `mailAccess`, in `spawnWorker` or the companion recycle: that lets a widening land during creation.

Test: `packages/daemon/test/pinned-grants-across-awaits.mjs`.
