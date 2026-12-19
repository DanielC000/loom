# bd882a5e — a halted Rust manager recycle: the watch, the guard and `recycle_reattempt`

Extends `1a3ce834-manager-recycle.md` (the halt state itself: both managers live, the predecessor never stopped, the settle marker cleared,
`recycle_ownership_transfer_failed` with `workerSessionId` = the predecessor). Code: `crates/loom/src/recycle/{watch,guard,reattempt,recovery,text}.rs`,
`crates/loom-store/src/recycle_guard.rs`, the `recycle_reattempt` tool in `crates/loom-mcp/src/recycle_reattempt.rs`. Evidence index: `judge/runs/bd882a5e/README.md`.
Line cites are the reference copy `packages/daemon/src` of this branch (checked against it; the cited regions are byte-identical to the frozen v0.32.0
tag apart from line offsets; the one behavioural difference found is `RECOVERABLE_ROLES`, below).

## What a halted lineage does

1. The halt arms `watch` (TS `watchHaltedRecycleSuccessor`, sessions/service.ts:18634, armed at :19854) and files two durable nudge ROWS (:19857-19890): the
   predecessor's "handoff partially failed" and the successor's "CORRECTION to your kickoff". Delivery of a row is card 8d661ee4's.
2. The watch settles the lineage one of three ways: the successor dies (reclaim the fleet onto the predecessor), the successor reaches ready (close an open
   alert, nothing else), or a manual reattempt resolved this lineage (stand down for good).
3. `recycle_reattempt` (mcp/orchestration.ts:6261; `reattemptManagerOwnershipTransfer` service.ts:19992): refusals, then reclaim / still-split / resolved.
4. A halted successor's own `recycle_me` is refused (service.ts:19556-19624): live predecessor: refuse and nudge it; dead predecessor: settle the handoff
   forward from the successor's side, refuse with a banner on the predecessor while it stays split.

## The halted pending marker's writer (stated, as the card asks)

`halted_recycle_pending_for` has ONE writer: the boot reconcile's `recycle_reparent_halted_lineage` (TS `reparentHaltedRecycleLineage`, db.ts:9217, called
only from sessions/halted-recycle-reconcile.ts:66/:123/:126; Rust `crates/loom-store/src/recycle.rs`, `crates/loom/src/recover/halted.rs`). The live halt
does NOT write it, and no live path reads it: `recycle_list_halted_pending` is read once at boot. A test pins that a live halt leaves it null.

## One-job guards (the Rust store is not synchronous)

TS runs every guard and its write in one synchronous turn. A store job queue interleaves other jobs between awaits, so each guard is ONE job with its write
(`recycle_guard.rs`): `recycle_file_resolved_if_halted` (resolve only while the successor is still the halted one), `recycle_claim_reclaim` (cut the link and
retire the successor only if no resolved marker names it and it is not already retired), `recycle_file_if_alert_open` (the alert read and its resolution),
`recycle_note_blocked` (the per-channel dedupe read and its event and effect). A lineage is therefore settled one way only: a resolve needs the link, a reclaim
cuts it. A test releases the two together over a barrier and asserts exactly one wins; its control runs the same two paths with the guard split from the write
and shows both win. The barrier test is a simultaneous release of two store jobs (8 rounds), not a held interleave of the multi-job moves.

## One lock per lineage

The one-job guards decide WHO wins; they cannot keep the loser from running while the winner is still moving things (a reattempt's forward transfer is
several store jobs, a reclaim's hand-back is eight). `recycle/lineage.rs` holds one async lock per predecessor id. The three actors that settle a halted
lineage take it for their whole move: `Recycler::reattempt` (forward and down), the halted watch's reclaim (`HaltedWorld::reclaim`) and the halted
successor's forward settle (`Recycler::settle_forward`). TS needs none (every actor is one synchronous turn). The lock is in-process only: after a daemon
restart no actor of the old process is still running, and the boot reconcile runs before any of these starts. The live settle's own recovery is the only
claimant of its lineage and takes no lock. `Lineages` keeps one small entry per predecessor session id that ever took the lock and never removes it. A halt is rare, but `recycle_reattempt` takes the lock BEFORE it
validates the caller, so the bound is the number of distinct manager sessions that ever call that tool or halt in the process lifetime (a few bytes each), not the number of halts; no cleanup is built.
The halted watch, once it holds the lock, re-reads the successor's liveness: the down read came before the lock, and an actor that held it meanwhile may have brought the successor back, which is never reclaimed
(the watch answers `false` and decides again on its next tick). A test per actor holds the first actor inside its move, starts the second, waits until it is queued
(`Lineages::actors`), asserts it has not moved, releases the first and asserts the fleet ends wholly on one side.

## A hand-back that fails midway

`recycle_claim_reclaim` commits the retirement (link cut, archived, dead, marker) before the hand-back's eight fallible steps, so a failure at step N
leaves the fleet half moved. Every step is idempotent, and the hand-back's last FALLIBLE step files `recycle_fleet_recovered` naming the dead successor; that append is propagated, never
logged and swallowed (a swallowed failure would answer "done" with no marker, stop the watch's retry and let a later actor run the hand-back again, filing the died nudge twice), and the died nudge,
the only step after it, is best effort. A claim that
finds the successor `AlreadyRetired` therefore reads the predecessor's log: a recovered event for this successor means the hand-back finished and the answer is
`Settled` with no event and no nudge (TS returns at service.ts:18658, so a second actor, such as the live watch after a reattempt reclaimed, files nothing twice);
without it the whole hand-back runs again (TS `recoverFleetAfterFailedRecycleSuccessor` has no claim at all and always runs it). A `Resolved` lineage is left
alone. The halted watch tries again
on its next tick when a reclaim fails midway (`Halted::reclaim` answers false); a `recycle_reattempt` cannot be that next actor, because the cut link
leaves it no halted successor to find. With a DEAD predecessor the already-retired answer is `Settled` only when the hand-back finished; a half-done one files the `successor-died` alert, since
nothing will finish it (a DEVIATION: TS returns silently for any retired successor, service.ts:18658, so it never files that alert for one). A claim for a successor whose session row is missing answers `Claimed` without a `recycle_successor_retired` marker (nothing to retire); `hand_back_finished` then decides as usual.

**A claimed-but-unrecovered hand-back is finished (card b9cb561b, `b9cb561b-hand-back-finish.md`).** Two paths stranded it: (1) a daemon stop or crash between the claim and the marker (the boot's halted reconcile
skips a lineage whose link is cut, `recover/halted.rs:98`); (2) the LIVE path (CR 2b6e348f): the halted watch ends on `SuccessorReady`, the successor then dies, a `recycle_reattempt` claims it and a store fault follows after the
claim committed. The reattempt and recycle_me tasks are tracked in `settles`, so a graceful `Recycler::stop` waits for them, and the watch retries a failed reclaim. A retired successor with no completion event is owed a finish,
which the boot (after the crash-recovery pass), `recycle_reattempt` and a background finisher all run through one `Recycler::finish_hand_back` under the lineage lock.

A store fault inside `recycle_manager` (the guard's reads, the start) answers the crate's `STORE_FAULT` text at the tool boundary (`RecycleError::into_refusal`, recycle.rs:258) and logs the cause; every other refusal keeps its own words.
A trait-level test (`a_store_fault_inside_a_recycle_answers_the_store_fault_through_the_tool`) and m7315 pin it.

## Liveness

`Settler::alive_now` is the one liveness read (the watch, the reattempt's down branch, the guard, the settle): a registry `Starting` slot counts as alive.
TS `pty.isAlive` (pty/host.ts:16702 over `findAnyLive`, :7074) is true from the instant `spawn` runs, because it creates the `Live` entry (`alive: true`,
:7386) and sets it in the map (:7497) synchronously; the Rust registry's start is asynchronous, so the same instant is a `Starting` slot, which `get`
answers `None` for. Reading `get` alone would reclaim, and so destroy, a successor that is mid-resume.

`Settler::reclaim` reads the settled state before the predecessor's liveness, as the TS watch checks `recycle_successor_retired` first (service.ts:18658):
a resolved lineage is never touched, and an already-retired successor of a dead predecessor files no `successor-died` alert.

## Verdicts

KEEP: f1969787 (the halt never retires the predecessor; the watch has no ready-then-stop branch), 91ac2b79 (a down successor that completed a turn, is
durably resumable and will be resumed is waited for, never reclaimed; `ignore_pause`), b59d11f6 (the watch stands down on a marker naming THIS successor,
every tick), db4b778c (a ready halted successor closes the alert and cancels NO question; the general `open_unresolved_fleet_alert` is the one match),
92c20eb9 (the late-ready cancel is bounded below by the alert), 09b14f15 (wait-or-escalate comes from `will_recover`, which needs a recorded trigger),
dfc3b014 (the marker is filed before anything irreversible; the settle is never awaited), 1e5dd7c4 (a stopping successor is refused for the FORWARD transfer;
the reclaim does not gate on it, fcf8a0f8), 8d8a3647 rounds 1-3 (dead predecessor settled forward; the per-channel dedupe; the forward failure is filed on
every attempt), 5a56bb0a (the retirement marker is filed with the archive), e07b1b1a (never resurrect a dead predecessor's fleet owner), 54434e27 (see the marker
section), 386e4eb5. Also KEEP (parity): the halt watch has no flush delay, as the TS watch has none (service.ts:18634-18700), and its slow poll after the alert is the
same bounded sleep (`RECYCLE_SUCCESSOR_SETTLE_SLOW_POLL_MS`); a `Starting` successor is alive (above).

UPDATE: b3635c3b. TS relays the reattempt's `handoffNote` raw (service.ts:20066). The note is agent-written text under Loom's own notice, so it goes through
`neutralise_relayed` and only the notice's `[loom:recycle-reattempt-resolved]` prefix stays live, as the continuation prompt does.
UPDATE: `RECOVERABLE_ROLES` (orchestration/crash-recovery-watcher.ts:43): the reference copy has no `operator` (the frozen tag does). This build recovers manager,
worker, platform and assistant, as the reference copy does.
UPDATE: a reclaim that finds the lineage already resolved by a reattempt moves nothing; a reattempt then answers
`recycle_reattempt: this recycle was already settled by another path — read worker_list before retrying`. TS cannot reach it (synchronous); it is the
race the one-job guards close.
UPDATE: a store failure inside a `recycle_reattempt` answers the crate's `STORE_FAULT` text and logs the cause (the rule of `loom-mcp`'s `output.rs`); TS hands the
agent the raw `e.message`. The two refusals TS words around the error (`... recording the resolution failed (<error>) — you were NOT stopped; retry`, here and in
the forward settle) keep TS's wording and carry `STORE_FAULT` in the parentheses; the cause is logged.
UPDATE: the same holds for `recycle_me`: TS answers the raw `e.message` (mcp/orchestration.ts:6236-6252); Rust answers `STORE_FAULT` through `RecycleError::into_refusal` (recycle.rs:258).
UPDATE: TS's halted watch returns silently once `recycle_successor_retired` exists (service.ts:18658), so TS never files `successor-died` for a retired successor of a dead predecessor; Rust files it when that
successor's hand-back is unfinished (no `recycle_fleet_recovered`), because nothing will finish it.
UPDATE: the halted watch retries a reclaim that failed midway on its next tick; in TS an exception in the reclaim ends the watch. After repeated reclaim failures
the watch therefore keeps running and, once its bound passes, raises the degraded `timeout` alert (never the waiting one): TS would have ended the watch silently.

OBSOLETE: none.

## Named gaps (not here)

- `will_recover_automatically` answers false in production until the Rust crash-recovery watcher exists (card 8d661ee4): nothing files `session_died` or
  `worker_report_undelivered`. Both branches are unit-pinned and the end-to-end waiting path is pinned with a planted trigger. The pause registry behind it is
  the `Paused` trait with a never-paused default. **Production consequence:** until 8d661ee4 files `session_died`, no successor ever has a trigger on record,
  so the halted watch RECLAIMS a successor that crashed after completing turns and is durably resumable (it would wait for a recovery that never comes), and
  the reclaim retires it dead: irreversible loss of that successor's context. That is the recovery-disabled world TS also has, but it is reachable on every
  crash of a halted successor until 8d661ee4 lands.
- Every nudge here (halt FAILED/CORRECTION, blocked-self-recycle, the reattempt handoff) is a durable ROW only; delivery is 8d661ee4's.
  `recycle_reattempt_handoff_undelivered` is filed only when the row write itself fails (TS files it on a failed delivery).
- r11-1's `nudged(FAILED)` and r11-2's control `nudged(BLOCKED)` need that delivery and stay red until it lands.
- r13-1 and r13-2 each have one red setup check: they expect a hard-stopped manager to be archived by its exit (TS `archiveOnExit`), which the Rust daemon
  does not do yet. Everything else in both passes.

## Do not

- Do not split a guard from the write it guards across two store calls.
- Do not let a reattempt, a halted watch's reclaim and a forward settle of one lineage run together: each takes the lineage lock for its whole move.
- Do not answer `Settled` for an already-retired successor unless its `recycle_fleet_recovered` is filed: the retirement commits before the hand-back's steps. Do not run a finished hand-back again either: it files the recovery and the died nudge twice.
- Do not swallow the `recycle_fleet_recovered` append: it is the marker that says the hand-back finished.
- Do not reclaim a successor whose liveness was read before the lineage lock was held: read it again under the lock.
- Do not run a reattempt or a recycle on an untracked task: a stop must wait for a move in flight.
- Do not read liveness from `registry.get` alone: a `Starting` slot is alive.
- Do not cancel questions in the halted watch: the halted predecessor is entitled to its own pending ones (db4b778c).
- Do not reclaim a successor that completed a turn and is expected back; do not read eligibility as "will recover" (09b14f15).
