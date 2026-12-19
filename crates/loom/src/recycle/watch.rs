//! The halted recycle's successor watch. TS: `watchHaltedRecycleSuccessor` (sessions/service.ts:18634), armed from the halt branch of `recycleManager`.
//! @decision f1969787 — reclaims onto the never-stopped predecessor whatever DID transfer if the successor dies first. It has NO "ready -> stop the
//! predecessor" branch: a halted predecessor is never stopped.
//! @decision 91ac2b79 — a down successor that completed a turn and will be resumed is waited for, never reclaimed (that would discard delivered context).
//! @decision b59d11f6 — once a manual reattempt resolved THIS lineage the watch stands down for good, on every tick, whatever the successor's state.
//! @decision db4b778c — a ready successor closes an open alert and cancels NO question: the halted predecessor is entitled to its own pending ones.
//! @decision bd882a5e — no marker is held: a daemon stop ends the watch and the next boot's halted reconcile owns the lineage.

use std::future::Future;

use loom_session::short;
use loom_store::{resolved_for, StoreError};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::lineage::Lineages;
use super::recovery::Recovery;
use super::settle::{sleep_or_cancel, Fleet, Settler, Timings};
use crate::recover::late::shared::event;

/// A down successor, as the watch must treat it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Down {
    /// No context worth keeping, or nothing will revive it: the fleet goes back.
    Reclaim,
    /// It completed a turn and a real resume is expected: keep watching.
    Waiting,
    /// The read failed: decide nothing this tick.
    Unknown,
}

/// What the watch reads of the world and does to it.
pub trait Halted: Send + Sync {
    /// A manual reattempt resolved exactly this lineage.
    fn resolved(&self, old: &str, fresh: &str) -> impl Future<Output = bool> + Send;
    fn alive(&self, id: &str) -> bool;
    fn ready(&self, fresh: &str) -> impl Future<Output = bool> + Send;
    fn down(&self, fresh: &str) -> impl Future<Output = Down> + Send;
    /// Hands the fleet back. False: the successor is alive again, or a store step failed midway; the next tick decides again (the retirement is already
    /// filed, the steps are idempotent).
    fn reclaim(&self, old: &str, fresh: &str) -> impl Future<Output = bool> + Send;
    /// Files the alert's resolved counterpart when one is open.
    fn close_alert(&self, old: &str, fresh: &str) -> impl Future<Output = ()> + Send;
    /// Past the bound: one alert, `waiting` when the successor is down but expected back.
    fn raise_alert(&self, old: &str, fresh: &str, waiting: bool) -> impl Future<Output = ()> + Send;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Watched {
    /// A reattempt settled the lineage, or another reclaim already had.
    Standdown,
    Reclaimed,
    /// The successor reached ready: the lineage is the successor's and the predecessor stays live.
    SuccessorReady,
    /// The daemon is stopping.
    Cancelled,
}

/// The loop. The slow poll after the alert is a bounded sleep, never a spin.
pub async fn watch<H: Halted>(world: &H, timings: &Timings, old: &str, fresh: &str, cancel: &CancellationToken) -> Watched {
    let deadline = tokio::time::Instant::now() + timings.timeout;
    let mut alerted = false;
    loop {
        if cancel.is_cancelled() {
            return Watched::Cancelled;
        }
        if world.resolved(old, fresh).await {
            return Watched::Standdown;
        }
        let mut waiting = false;
        if !world.alive(fresh) {
            match world.down(fresh).await {
                Down::Reclaim => {
                    if world.reclaim(old, fresh).await {
                        return Watched::Reclaimed;
                    }
                }
                Down::Waiting => waiting = true,
                Down::Unknown => {}
            }
        } else if world.ready(fresh).await {
            world.close_alert(old, fresh).await;
            return Watched::SuccessorReady;
        }
        if !alerted && tokio::time::Instant::now() >= deadline {
            alerted = true;
            world.raise_alert(old, fresh, waiting).await;
        }
        if !sleep_or_cancel(if alerted { timings.slow_poll } else { timings.poll }, cancel).await {
            return Watched::Cancelled;
        }
    }
}

/// The real world of the watch.
pub struct HaltedWorld<'a> {
    pub settler: &'a Settler<'a>,
    pub recovery: &'a Recovery,
    pub lineages: &'a Lineages,
}

impl Halted for HaltedWorld<'_> {
    /// A resolved marker naming exactly this successor: a marker of another lineage never ends this watch (decision b59d11f6).
    async fn resolved(&self, old: &str, fresh: &str) -> bool {
        match self.settler.store.events_for_worker(old.to_owned()).await {
            Ok(events) => resolved_for(&events, fresh),
            Err(error) => {
                tracing::warn!(%error, session = %short(old), "[recycle] the halted watch could not read the resolution log");
                false
            }
        }
    }

    fn alive(&self, id: &str) -> bool {
        self.settler.alive_now(id)
    }

    async fn ready(&self, fresh: &str) -> bool {
        self.settler.ready(fresh).await
    }

    /// The row is read fresh every tick, never the in-memory ready latch (a successor that was ready and died within one poll gap must not be reclaimed).
    async fn down(&self, fresh: &str) -> Down {
        let row = match self.settler.store.session_get(fresh.to_owned()).await {
            Ok(row) => row,
            Err(error) => return unknown(&error, fresh),
        };
        let Some(row) = row else { return Down::Reclaim };
        match self.recovery.waiting_for_recovery(&row).await {
            Ok(true) => Down::Waiting,
            Ok(false) => Down::Reclaim,
            Err(error) => unknown(&error, fresh),
        }
    }

    async fn reclaim(&self, old: &str, fresh: &str) -> bool {
        let _lineage = self.lineages.hold(old).await;
        // The down read came before the lock: an actor that held it meanwhile may have brought the successor back, and a live successor is never reclaimed.
        if self.settler.alive_now(fresh) {
            return false;
        }
        match self.settler.reclaim(old, fresh).await {
            Ok(done) => {
                tracing::info!(session = %short(old), ?done, "[recycle] the halted watch reclaimed {}", short(fresh));
                true
            }
            Err(error) => {
                tracing::error!(%error, "[recycle] reclaiming {} onto {} failed; the watch tries again", short(fresh), short(old));
                false
            }
        }
    }

    async fn close_alert(&self, old: &str, fresh: &str) {
        let resolved = event(old, "recycle_fleet_resolved", json!({ "successorId": fresh }));
        if let Err(error) = self.settler.store.recycle_file_if_alert_open(old.to_owned(), fresh.to_owned(), resolved).await {
            tracing::error!(%error, "[recycle] closing the halted alert of {} failed", short(old));
        }
    }

    async fn raise_alert(&self, old: &str, fresh: &str, waiting: bool) {
        let reason = if waiting { "halted-waiting-crash-recovery" } else { "timeout" };
        let detail = json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reason": reason, "halted": true });
        self.settler.file(old, "recycle_fleet_unresolved", detail).await;
        let id = short(fresh);
        let text = if waiting {
            format!("[loom:recycle-failed] your halted recycle's successor {id} is down but completed a turn before dying and is durably resumable — Loom's crash-recovery watchdog is expected to resume it automatically; you remain the live owner of whatever did not transfer, and recycle_reattempt remains available once it's back (or if nothing resumes it). Loom recorded this and is still watching.")
        } else {
            format!("[loom:recycle-failed] your halted recycle's successor {id} never confirmed reaching SessionStart or dying — its fate is unknown; you remain the live owner of whatever did not transfer. Loom recorded this and is still watching.")
        };
        self.settler.nudge(old, text);
    }
}

fn unknown(error: &StoreError, fresh: &str) -> Down {
    tracing::warn!(%error, session = %short(fresh), "[recycle] the halted watch could not read the successor; nothing is decided this tick");
    Down::Unknown
}

#[cfg(test)]
mod tests;
