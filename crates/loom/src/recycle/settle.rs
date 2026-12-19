//! The live settle of a manager recycle: it waits for the successor to be ready, then retires the predecessor; a successor that dies first hands the
//! fleet back instead. TS: `settleRecycleHandoff`, `recoverFleetAfterFailedRecycleSuccessor`, `recordUnresolvedRecycleOutcome` (sessions/service.ts:18500,
//! :18763, :18819).
//! @decision 08c81809 — the settle-in-flight marker `insert_recycle_successor` stamped is cleared on every terminal outcome, after the predecessor was
//! stopped or the fleet recovered, never before; a daemon stop is not a terminal outcome (the marker stays so the next boot reconciles the lineage).
//! UPDATE (b9cb561b): a hand-back that failed is not a terminal outcome either: the claim clears the marker in the transaction that retires the successor.
//! @decision 1e5dd7c4 — never gated on the successor's stop latch: gating would route a ready-then-stopped successor into the dead branch and destroy
//! its context instead of leaving it resumable.
//! @decision e07b1b1a — the timeout only raises the alert, once; the loop keeps observing at a slower pace.

use std::future::Future;
use std::sync::Mutex;
use std::time::Duration;

use loom_pty::KillMode;
use loom_session::{short, SessionRegistry, StopTarget};
use loom_store::{open_unresolved_fleet_alert, recovered_for, replacement_of, Claim, Store, StoreError, RECOVERED_KIND};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::carry::carry_back;
use super::lineage::Lineages;
use crate::cap_queue::CapQueue;
use crate::env::Env;
use crate::nudge::{Nudge, NudgeKind, Nudges};
use crate::recover::late::shared::{cancel_stale_escalation_questions, event, retirement_reason};

/// The settle's pace: the flush floor, the two poll periods and the bound the alert is raised at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timings {
    pub flush_delay: Duration,
    pub poll: Duration,
    pub slow_poll: Duration,
    pub timeout: Duration,
}

impl Timings {
    pub fn from_env(env: &Env) -> Self {
        let ms = |value: f64| Duration::from_millis(value.max(0.0) as u64);
        Self {
            flush_delay: ms(env.knobs.recycle_successor_settle_flush_delay_ms),
            poll: ms(env.knobs.recycle_successor_settle_poll_ms),
            slow_poll: ms(env.knobs.recycle_successor_settle_slow_poll_ms),
            timeout: ms(env.recycle_successor_settle_timeout_ms),
        }
    }
}

/// What the loop reads of the world and does to it.
pub trait Fleet: Send + Sync {
    /// The successor reached ready (a latch: it stays true if the successor died afterwards).
    fn ready(&self, fresh: &str) -> impl Future<Output = bool> + Send;
    fn alive(&self, id: &str) -> bool;
    fn stop_predecessor(&self, old: &str) -> impl Future<Output = ()> + Send;
    /// The successor became the owner: closes an alert raised while it was still unknown.
    fn close_alert(&self, old: &str, fresh: &str) -> impl Future<Output = ()> + Send;
    /// The successor died before it was ready: the fleet goes back to the predecessor. False: the hand-back failed and is not finished (the marker
    /// stays, or the retirement committed and a finisher owns the pair).
    fn recover(&self, old: &str, fresh: &str) -> impl Future<Output = bool> + Send;
    /// Neither signal arrived within the bound.
    fn raise_alert(&self, old: &str, fresh: &str) -> impl Future<Output = ()> + Send;
    fn clear_marker(&self, old: &str) -> impl Future<Output = ()> + Send;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Settled {
    SuccessorReady,
    SuccessorDied,
    /// The successor died and moving the fleet back failed: the marker was not cleared by the loop, and the caller starts the hand-back finisher.
    HandBackFailed,
    /// The daemon is stopping: nothing was decided and the marker stays for the next boot.
    Cancelled,
}

/// False when `cancel` fired first.
pub(super) async fn sleep_or_cancel(period: Duration, cancel: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        () = cancel.cancelled() => false,
        () = tokio::time::sleep(period) => true,
    }
}

/// The loop. Ready is checked before alive on every tick: a successor that was ready and died within one poll gap still counts as ready.
/// @decision b9cb561b — a failed hand-back does not clear the marker here: the claim clears it in the transaction that retires the successor, so a marker
/// still set means the retirement did not commit and the boot's settle reconcile owns the lineage.
pub async fn settle<F: Fleet>(fleet: &F, timings: &Timings, old: &str, fresh: &str, cancel: &CancellationToken) -> Settled {
    let outcome = observe(fleet, timings, old, fresh, cancel).await;
    if !matches!(outcome, Settled::Cancelled | Settled::HandBackFailed) {
        fleet.clear_marker(old).await;
    }
    outcome
}

async fn observe<F: Fleet>(fleet: &F, timings: &Timings, old: &str, fresh: &str, cancel: &CancellationToken) -> Settled {
    if !sleep_or_cancel(timings.flush_delay, cancel).await {
        return Settled::Cancelled;
    }
    let deadline = tokio::time::Instant::now() + timings.timeout;
    let mut alerted = false;
    loop {
        if fleet.ready(fresh).await {
            fleet.stop_predecessor(old).await;
            fleet.close_alert(old, fresh).await;
            return Settled::SuccessorReady;
        }
        if !fleet.alive(fresh) {
            return if fleet.recover(old, fresh).await { Settled::SuccessorDied } else { Settled::HandBackFailed };
        }
        if !alerted && tokio::time::Instant::now() >= deadline {
            fleet.raise_alert(old, fresh).await;
            alerted = true;
        }
        if !sleep_or_cancel(if alerted { timings.slow_poll } else { timings.poll }, cancel).await {
            return Settled::Cancelled;
        }
    }
}

/// The real world: the registry, the store and the cap queue.
pub struct Settler<'a> {
    pub store: &'a Store,
    pub registry: &'a SessionRegistry,
    pub cap_queue: &'a Mutex<CapQueue>,
    pub timings: Timings,
    /// Taken by the live settle's own hand-back, so it never runs beside a finisher or a reattempt of the same lineage.
    pub lineages: &'a Lineages,
    /// The log's highest `seq` when this process booted, captured once before the gateway serves: a retirement at or below it belongs to the boot's worker scope.
    pub boot_seq: i64,
    /// Where the settle's nudges go.
    pub nudges: &'a dyn Nudges,
}

impl Settler<'_> {
    /// TS `pty.isAlive` (pty/host.ts:16702): the entry `spawn` creates synchronously (`alive: true`, :7386, set at :7497) counts from the first instant, so a
    /// successor whose start is still in progress (a registry `Starting` slot) is alive, never dead.
    pub(super) fn alive_now(&self, id: &str) -> bool {
        match self.registry.get(id) {
            Some(handle) => handle.snapshot().alive,
            None => self.registry.is_live_or_starting(id),
        }
    }

    /// `enqueueDurableNudge` for a manager (TS fires and forgets it): the nudge sink queues it live and records it, and its answer never fails the settle.
    pub(super) fn nudge(&self, recipient: &str, text: String) {
        drop(self.nudges.send(Nudge {
            session_id: recipient.to_owned(),
            role: Some("manager".to_owned()),
            text,
            task_id: None,
            kind: NudgeKind::Warning,
        }));
    }

    pub(super) async fn file(&self, old: &str, kind: &str, detail: serde_json::Value) {
        if let Err(error) = self.store.event_append(event(old, kind, detail)).await {
            tracing::error!(%error, session = %short(old), "[recycle] the {kind} event could not be filed");
        }
    }

    /// `restoreLiveAfterConfirmedAlive` is the platform lead's; a manager recycle never changes the predecessor's process state.
    /// Moves the fleet back. The successor is retired through the one-job claim, which refuses a lineage a reattempt already resolved (false: nothing was
    /// moved) and, for a successor a reclaim already retired, answers false when that hand-back finished (its `recycle_fleet_recovered` is filed, as TS
    /// returns at service.ts:18658) and otherwise runs every idempotent step again so a hand-back that failed midway is finished. The live settle takes the
    /// same claim (it used to retire unguarded): the claim also clears that settle's marker in the retiring transaction (decision b9cb561b).
    async fn hand_fleet_back(&self, old: &str, fresh: &str) -> Result<bool, StoreError> {
        let stopping = self.registry.get(old).is_some_and(|handle| handle.snapshot().stopping);
        let claim = self.store.recycle_claim_reclaim(old.to_owned(), fresh.to_owned(), retirement_reason(old)).await?;
        // TS returns once the successor is retired (service.ts:18658); only a hand-back whose last step was never filed is run again.
        let (scope, replacement) = match claim {
            Claim::Resolved => return Ok(false),
            Claim::Claimed => (Workers::Live, None),
            Claim::AlreadyRetired => {
                let events = self.store.events_for_session(old.to_owned()).await?;
                if recovered_for(&events, fresh) {
                    return Ok(false);
                }
                (self.scope_of(old, fresh).await?, replacement_of(&events, old, fresh).map(str::to_owned))
            }
        };
        let store = self.store;
        let (from, to) = (fresh.to_owned(), old.to_owned());
        let moved = self.move_workers(&from, &to, scope).await?;
        store.recycle_reparent_wakes(from.clone(), to.clone()).await?;
        store.recycle_reparent_questions(from.clone(), to.clone()).await?;
        store.recycle_reparent_event_trigger_targets(from.clone(), to.clone()).await?;
        store.recycle_reparent_poll_job_targets(from.clone(), to.clone()).await?;
        store.recycle_reparent_webhook_targets(from.clone(), to.clone()).await?;
        store.session_reparent_pending_owner_message(from, to).await?;
        self.cap_queue.lock().unwrap_or_else(std::sync::PoisonError::into_inner).reparent(fresh, old);
        let (dead_box, old_box) = (self.registry.get(fresh), self.registry.get(old));
        let left_behind = carry_back(store, &dead_box, &old_box, fresh, old).await?;
        if !left_behind.is_empty() {
            tracing::error!(
                "[recycle] carrying the dead successor's queue back to {} left {} message(s) behind",
                short(old),
                left_behind.len()
            );
        }
        let mut detail =
            json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reparentedWorkers": moved.total(), "predecessorStopping": stopping });
        if scope == Workers::Boot {
            detail["exitedWorkers"] = json!(moved.exited);
            detail["parkedWorkers"] = json!(moved.parked);
        }
        // The completion marker is the last fallible step and is never swallowed: a hand-back that did not file it is unfinished and is tried again.
        self.store.event_append(event(old, RECOVERED_KIND, detail)).await?;
        self.nudge(old, hand_back_text(fresh, scope, &moved, replacement.as_deref()));
        Ok(true)
    }

    /// The workers step. `Live` is the live settle's: the fleet that is still running or parked. `Boot` is the boot's, which reads every child: the crash
    /// pass of that boot may already have counted the successor's workers as failed (decision 08c81809), and the same shared store call moves them.
    async fn move_workers(&self, from: &str, to: &str, scope: Workers) -> Result<MovedWorkers, StoreError> {
        let (from, to) = (from.to_owned(), to.to_owned());
        match scope {
            Workers::Live => {
                Ok(MovedWorkers { live: self.store.session_reparent_live_workers(from, to).await?.len(), ..MovedWorkers::default() })
            }
            Workers::Boot => {
                let mut moved = MovedWorkers::default();
                for id in self.store.session_reparent_all_children(from, to).await? {
                    // A parked worker is on its predecessor's rail by design (the crash pass leaves it there): it is neither live nor in need of re-dispatch.
                    if self.store.session_is_worker_parked(id.clone()).await? {
                        moved.parked += 1;
                    } else if self.store.session_get(id).await?.is_some_and(|row| row.process_state == "live") {
                        moved.live += 1;
                    } else {
                        moved.exited += 1;
                    }
                }
                Ok(moved)
            }
        }
    }

    async fn hand_back_finished(&self, old: &str, fresh: &str) -> Result<bool, StoreError> {
        Ok(recovered_for(&self.store.events_for_session(old.to_owned()).await?, fresh))
    }

    /// The worker scope belongs to the PAIR, whichever path finishes it: a retirement filed before this process booted was followed by the crash pass,
    /// which may already have counted the successor's workers as failed (decision 08c81809), so it moves every child; one filed in this process moves
    /// the workers still running or parked.
    pub(super) async fn scope_of(&self, old: &str, fresh: &str) -> Result<Workers, StoreError> {
        let before_boot = self.store.recycle_retired_by(old.to_owned(), fresh.to_owned(), self.boot_seq).await?;
        Ok(if before_boot { Workers::Boot } else { Workers::Live })
    }

    /// TS `recoverFleetAfterFailedRecycleSuccessor` for a HALTED lineage (the watch and a manual reattempt): the predecessor never stopped, so the
    /// fleet comes back to it through the guarded claim. The settled state is read before the predecessor's liveness (TS checks the retirement first,
    /// service.ts:18658): a resolved lineage is never touched, and an already-retired successor whose hand-back finished files no alert.
    /// DEVIATION from TS: TS returns silently for ANY retired successor, so it never files `successor-died` for one; here a retired successor of a dead
    /// predecessor whose hand-back is unfinished IS reported, because nothing will finish it.
    pub async fn reclaim(&self, old: &str, fresh: &str) -> Result<Reclaimed, StoreError> {
        let settled = self.store.recycle_lineage_settled(old.to_owned(), fresh.to_owned()).await?;
        if settled == Some(Claim::Resolved) {
            return Ok(Reclaimed::Settled);
        }
        if !self.alive_now(old) {
            if settled.is_some() && self.hand_back_finished(old, fresh).await? {
                return Ok(Reclaimed::Settled);
            }
            self.file_successor_died(old, fresh).await;
            return Ok(Reclaimed::PredecessorGone);
        }
        Ok(if self.hand_fleet_back(old, fresh).await? { Reclaimed::Done } else { Reclaimed::Settled })
    }

    /// NEVER RESURRECT: the predecessor is gone too, so the dead successor's row is left exactly as it is. One alert stands for the pair however many paths
    /// find it: the check and the filing are one store job (decision b9cb561b).
    pub(crate) async fn file_successor_died(&self, old: &str, fresh: &str) {
        let detail = json!({ "deadSuccessorId": fresh, "oldStillLive": false, "reason": "successor-died" });
        if let Err(error) =
            self.store.recycle_file_died_once(old.to_owned(), fresh.to_owned(), event(old, "recycle_fleet_unresolved", detail)).await
        {
            tracing::error!(%error, session = %short(old), "[recycle] the successor-died alert could not be filed");
        }
    }
}

/// Which workers a hand-back moves back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Workers {
    /// The live settle's and every other live path's: the workers still running or parked.
    Live,
    /// The boot finish's: every child, whatever its state.
    Boot,
}

/// The workers one hand-back run moved.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct MovedWorkers {
    live: usize,
    parked: usize,
    exited: usize,
}

impl MovedWorkers {
    fn total(self) -> usize {
        self.live + self.parked + self.exited
    }
}

/// The predecessor's completion nudge. The live text is the reference's; the boot's says how many workers came back live and how many only came back to
/// its rail exited (they need re-dispatching), and never claims workers that did not move.
/// `replacement` is the later successor whose loss reopened the pair: its fleet is back on the predecessor because that one was lost, so the text never
/// presents the earlier successor's death as fresh news.
fn hand_back_text(fresh: &str, scope: Workers, moved: &MovedWorkers, replacement: Option<&str>) -> String {
    let head = match replacement {
        None => format!("[loom:recycle-failed] your successor {} died before becoming ready — your recycle did not take effect; ", short(fresh)),
        Some(later) => format!(
            "[loom:recycle-failed] your earlier successor {} (it died before becoming ready) is back on you because its replacement {} was lost too — your recycle did not take effect; ",
            short(fresh),
            short(later)
        ),
    };
    let tail = "wakes/questions/cap-queue/pending are back on you — re-read worker_list to continue.";
    match scope {
        Workers::Live => format!("{head}your workers/{tail}"),
        Workers::Boot => {
            let MovedWorkers { live, parked, exited } = *moved;
            let parked_part = if parked == 0 { String::new() } else { format!(", {parked} parked") };
            let workers = match (moved.total(), exited) {
                (0, _) => "no workers were moved by this run; your ".to_owned(),
                (_, 0) => format!("workers moved back to you: {live} live{parked_part}, 0 exited; your "),
                _ => format!(
                    "workers moved back to you: {live} live{parked_part}, {exited} exited (the exited ones need re-dispatch); your "
                ),
            };
            format!("{head}{workers}{tail}")
        }
    }
}

/// What a halted lineage's reclaim did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reclaimed {
    /// The fleet is back on the predecessor and the successor is retired.
    Done,
    /// The predecessor is not alive: only the unresolved alert was filed.
    PredecessorGone,
    /// Another path settled the lineage first; nothing was moved.
    Settled,
}

impl Fleet for Settler<'_> {
    async fn ready(&self, fresh: &str) -> bool {
        if self.registry.get(fresh).is_some_and(|handle| handle.snapshot().ready) {
            return true;
        }
        match self.store.session_get(fresh.to_owned()).await {
            Ok(row) => row.is_some_and(|row| row.reached_ready_at.as_deref().is_some_and(|at| !at.is_empty())),
            Err(error) => {
                tracing::warn!(%error, session = %short(fresh), "[recycle] the successor's readiness could not be read");
                false
            }
        }
    }

    fn alive(&self, id: &str) -> bool {
        self.alive_now(id)
    }

    async fn stop_predecessor(&self, old: &str) {
        if let StopTarget::Live(handle) = self.registry.stop_target(old, KillMode::Hard) {
            handle.stop_and_log(KillMode::Hard).await;
        }
    }

    async fn close_alert(&self, old: &str, fresh: &str) {
        // @decision db4b778c — the durable log decides, never this loop's own memory of having alerted.
        let events = match self.store.events_for_session(old.to_owned()).await {
            Ok(events) => events,
            Err(error) => return tracing::error!(%error, "[recycle] the alert log of {} could not be read", short(old)),
        };
        let Some(alert) = open_unresolved_fleet_alert(&events, fresh) else { return };
        let alerted_at = alert.ts.clone();
        self.file(old, "recycle_fleet_resolved", json!({ "successorId": fresh })).await;
        // @decision 92c20eb9 — a question filed while the alert stood told a human to stop the successor that is now the owner.
        cancel_stale_escalation_questions(self.store, old, fresh, &alerted_at).await;
    }

    async fn recover(&self, old: &str, fresh: &str) -> bool {
        // A reattempt or the finisher may be moving this lineage meanwhile: its lock is held for the whole hand-back.
        let _lineage = self.lineages.hold(old).await;
        if !self.alive_now(old) {
            self.file_successor_died(old, fresh).await;
            return true;
        }
        match self.hand_fleet_back(old, fresh).await {
            Ok(_) => true,
            Err(error) => {
                tracing::error!(%error, "[recycle] handing the fleet back from {} to {} failed", short(fresh), short(old));
                false
            }
        }
    }

    async fn raise_alert(&self, old: &str, fresh: &str) {
        let old_live = self.alive_now(old);
        let detail = json!({ "deadSuccessorId": fresh, "oldStillLive": old_live, "reason": "timeout" });
        self.file(old, "recycle_fleet_unresolved", detail).await;
        if old_live {
            let seconds = ((self.timings.timeout + self.timings.flush_delay).as_secs_f64()).round() as u64;
            let text = format!(
                "[loom:recycle-failed] your successor {} never confirmed reaching SessionStart within {seconds}s of spawning — its fate is unknown and your fleet is still parented to it; Loom recorded this and is still watching. A human is alerted only if attention-push or an alertWebhook is configured for this event — check worker_list/its status yourself before assuming it is running normally.",
                short(fresh)
            );
            self.nudge(old, text);
        }
    }

    async fn clear_marker(&self, old: &str) {
        if let Err(error) = self.store.recycle_clear_settle_pending(old.to_owned()).await {
            tracing::error!(%error, "[recycle] the settle marker of {} could not be cleared", short(old));
        }
    }
}

#[cfg(test)]
mod tests;
