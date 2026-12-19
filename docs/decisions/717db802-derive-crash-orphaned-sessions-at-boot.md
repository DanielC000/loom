# 717db802 — the Rust boot derives the crash-orphaned sessions, and runs the early recycle reconciles first

Card 717db802 (P8-5 3c-4b-3, P2a). The checkpoint split the original card in three: this one DERIVES (no session is resumed), card 579bb935 is the executor (`recoverCrashOrphanedWorkers`, the NUL scan, the nudge texts and sink, the post-`Serve` task), and card e004f55a is the late phases of the two recycle reconciles. Reference cites are the reference copy `packages/daemon/src`.

## What is built

- `boot::prepare` runs, in this order after `ResolveConfig`: `BackfillSessions` (the archived_at and held backfills, index.ts:461-483), `ReconcileRecycleEarly` (`recover::reconcile_recycle_settles_early`, `recover::reconcile_halted_recycle_early`), `ReconcileSessions` (card 0a9c4778), `DeriveCrashOrphans` (`recover::derive_crash_orphaned_workers`, `derive_crash_orphaned_managers`), `ArchiveRecovered` (`recover::archive_recovered`). The results are on `Prepared`.
- `resume::is_durably_resumable` / `durably_resumable` (sessions/recycle-settle-reconcile.ts:79): the row refusal `resume` itself makes, then an engine id, its transcript and the working directory, answered through the same `Probes` the resume service uses.
- `Store::session_halted_successor` / `session_superseded_by_recycle` (crash-orphaned-workers.ts:124, :224) are the ONE implementation; `resume::Checks` now delegates to them. No behaviour change to `resume`: the same two reads, now in one store job.
- `Store::session_is_worker_parked` (db.ts:9840): the same epoch rule `parked_session_for_task` already had, for one id and without its process-state or task filter.
- `recover::derive_awaiting_review` (orchestration/report-resolution.ts:96) as a pure function with a table test.
- `start::claude_dirs(env)` is the one answer to "where are the engine's files", read by the spawn context and by the boot's transcript probes.

## Verdicts on the TS decisions in scope

| Record | Verdict |
|---|---|
| 08c81809 the early recycle-settle reconcile runs BEFORE `recoverStaleSessions` and the derivations | KEEP. Pinned through the real builder: the worker below a dead successor is attributed to its predecessor only if the reconcile ran first |
| 08c81809 NEVER RESURRECT: nothing is touched before `isDurablyResumable(predecessor)` | KEEP. A stranded lineage is left exactly as found (tested) |
| 08c81809 / 54434e27 the markers stay set until the late phase finishes the lineage | KEEP, with the reference's own exceptions: a hard-deleted predecessor's marker and (halted) a STALE marker are cleared, and a halted reparent stamps `halted_recycle_pending_for`. The late phases are card e004f55a; until then a restart re-reads the same marker and gets the same answer (tested: every settle bucket's marker, including the stranded codex and no-transcript ones, survives the boot) |
| 08c81809 `deferred` needs the successor still LINKED, not `reachedReadyAt` alone | KEEP (tested: an unlinked ready successor is `stranded`, not `deferred`) |
| 08c81809 / a4c5f234 `isDurablyResumable` shares `resume()`'s forced-role-fresh-start check | UPDATE. This daemon runs no codex row, and `resume` refuses one (`row_refusal`), so a codex or assistant row is never durably resumable; the answer is `row_refusal(..).is_ok()` plus the engine id, transcript and cwd, so it cannot drift from `resume`. No `isForcedRoleFreshStart` port |
| f1969787 ROUND 3 "never reparent back before `isDurablyResumable(predecessor)`" | OBSOLETE as written: a4c5f234 superseded it. Both branches reparent, and the predecessor's resumability only picks `recovered` or `consolidated`, as the reference does |
| 54434e27 a stale marker is cleared without acting and is not skipped by the event pass | KEEP (tested both shapes: a current successor, with the event pass still acting on that predecessor's real lineage; and a latest halt naming another successor with no current successor) |
| 54434e27 `reparentedWorkers` is 0 on a continuation boot | KEEP: the count is the children moved by this boot's idempotent reparent |
| d9512de7 a resumable halted successor is never resolved from this DB-only check | KEEP: it lands in `pending_resolution` only while an unresolved alert is open (decision db4b778c's latest-event rule; tested: no alert, an alert naming another successor, and an alert followed by a newer resolved event all stay out) |
| 386e4eb5 / f1969787 a halted successor is matched by id AND generation, never by the bare (permanent) halt event | KEEP (store tests: another session, another generation, a missing or non-numeric `gen`, a later resolved event) |
| 9fc41af5 `recovered` is read before the archive backstop | KEEP. `derive_*` take the rows `session_recover_stale` returned; `archive_recovered` runs after them |
| e6277d9c a parked worker is never derived and never archived | KEEP (tested; a parked worker caught mid-park stays on the rail) |
| sha:19db49ed a cached `dead` stamp is re-verified, never trusted | KEEP. A present transcript heals the stamp (`resumable`); a missing one excludes the worker with the reference's log line |
| 959a5fb7 / db05e657 `awaitingReview` gates the nudge; `blocked` counts like `done`; `merge_rejected` never resolves | KEEP, as `derive_awaiting_review`; the consumers (nudges) are card 579bb935 |
| b37750a4 / sha:b9c5512a archive what the crash left, excluding `run` | KEEP |
| 3d72900f `busy` is read before the UPDATE zeroes it | KEEP (card 0a9c4778): `Prepared::recovered` carries it for the executor |
| 5643ce01 NUL scan, 4775165f consolidated skip, 08c81809 retired skip, 936dd348 task-claim skip | NOT HERE: the executor, card 579bb935 |

## Intentional deviations from the TS

- **A codex or assistant predecessor is never durably resumable** (see the 08c81809 / a4c5f234 row). TS would call a forced-role codex predecessor resumable and fresh-start it.
- **The transcript snapshot is claude-only.** `recover::snapshot` copies `<projects_root>/*/<engine id>.jsonl` (located by `TranscriptResolver`, computed path first) to `archives/<project>/<session>.jsonl`, atomically and mtime-guarded, for every recovered non-`run` session including a parked worker, and a failed copy is silent and never aborts the boot (as TS); the destination comes from the archive reader's own confined path (`loom_gateway::archive_snapshots::confined_path`: one segment per id, nothing resolving outside the archives root, so a project directory linked out is never written through). TS dispatches a codex row to the codex copier, which this daemon does not have: `snapshot_transcript` skips a codex row explicitly.
- **A failing `is_worker_parked` read in the backstop leaves the row unarchived** (the reference would throw out of the boot). Logged; the side that hides nothing.
- **A `dead` worker that `resume` refuses is not re-verified.** A codex worker row the reference would re-verify through the codex path keeps its stamp here and stays derived (tested), so the executor (579bb935) refuses it by name (`CodexNotSupported`) instead of a false "transcript missing" log.
- **One park-epoch SQL fragment, two readers.** `parked_session_for_task` and `is_worker_parked` share `parked_clause(alias)`; the reference states the rule twice. A first try, filtering the task query's candidates through `is_worker_parked`, was refused: `claim_builder::a_store_that_cannot_answer_refuses_the_start_instead_of_passing_it` drops `orchestration_events` and needs the read to FAIL, which a loop over zero candidate rows does not. Sharing the fragment keeps every statement naming the table. `is_worker_parked` now answers false for an id with no session row (the reference answers from events alone).
- **A malformed `kanbanColumns` falls back to the default columns** when deciding whether a worker's task landed; the reference's resolver would throw out of the derivation.
- **`ReconcileRecycleEarly` and the derivations propagate a failed read of the shared lists** (the marker lists, the event list), as the reference's uncaught throw does: the boot fails with the reason. A failing ROW is logged and skipped.
- **`open_unresolved_alert` is private to `recover::halted`.** TS exports it from crash-orphaned-workers.ts for more callers; card e004f55a promotes it when it has a second one.

## Do not

- Do not run `reconcile_*_early` after `session_recover_stale`, or the derivations before the early reconciles: a reparent made afterwards is invisible to the derivation.
- Do not run the backfills after `session_recover_stale`: the archived_at backfill would stamp the sessions about to be recovered, a parked worker included.
- Do not clear a recycle marker from the early phase. Only the late phase (e004f55a), after it has archived the dead successor and resumed or stamped the predecessor, clears it.
- Do not resume anything from `recover::*`. This card derives; a resume goes through `resume_fleet` in card 579bb935.
- Do not keep a second copy of `halted_successor` or the parked-epoch rule outside the store: `resume::Checks`, `recover::*` and the spawn claim read the store's.

## Named gaps

- The executor, the nudges and the NUL scan (579bb935); the late phases and the retired/consolidated sets the executor consults (e004f55a); the dead-session sweep and the transcript watchers (TS index.ts:496-502).
- The halted lineages' judge scenarios that need the late phase stay red or skipped until e004f55a; see `judge/runs/717db802/README.md`.
