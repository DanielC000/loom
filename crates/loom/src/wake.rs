//! The wake scheduler: one tick delivers every due one-shot wake. TS: `WakeService.tick` (orchestration/wake.ts:195-262).
//!
//! A wake is claimed FIRST, by deleting its row, so a failing delivery can never fire it twice; the row is put back only when the host says the
//! wake must wait (a usage hold, a full worker cap, a pause), never when it failed. What a wake does to its session (resume it, nudge it) is the
//! [`WakeHost`]'s; the scheduler decides only the order and what each outcome means for the row and the audit trail.
//!
//! Not ported here, each with its owner: the `wake_me` schedule, cancel and list tools and the park tools (P8-7, card 60b192b7), and the
//! companion route-aware fire (the companion is not ported: a wake that carries a route is left exactly as it is, never claimed). The daemon starts
//! the ticker through `orchestration::Orchestration::start` with the real latch and usage read, once the crash recovery has ended; its nudges have
//! a production sink (`nudge::DurableNudges`). A session whose exit row is still being written waits (`Presence::Exiting`), which the reference does
//! not do. See `docs/boot-order.md` row 15a.
//! @decision e6277d9c — a deferred wake is re-inserted, never dropped; @decision 61a012ce — the nudge is durable, never a bare enqueue.

mod park;

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use loom_contract::current_plan::neutralise_relayed;
use loom_gateway::PauseLatch;
use loom_store::{EventInput, Store, StoreError, WakeRow};
use serde_json::json;
use tokio_util::sync::CancellationToken;

pub use park::{ParkWakeHost, PlanBlocks};

use crate::nudge::{Nudge, NudgeKind, NudgeReceipt};

/// The default tick cadence of the reference (`intervalMs ?? 60_000`).
pub const TICK_INTERVAL: Duration = Duration::from_secs(60);

/// Why a wake's host could not bring its session back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WakeFailure {
    /// The wake must wait: it is put back and tried again on the next tick (decision e6277d9c).
    Deferred(String),
    /// The wake cannot be delivered, now or later: it stays gone and is recorded as `wake_dropped`.
    Dropped(String),
}

/// What a host's resume did for a wake.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WakeResume {
    /// The session is back and the wake's note goes to it.
    Resumed,
    /// Another path brought the session back between the wake's claim and its resume. For a park's own wake that path owns the session's notices,
    /// so the wake is spent and sends nothing; any other wake (a `wake_me`) still delivers its note to the live session.
    Superseded,
}

/// Whether orchestration is paused for a session or manager (the global pause or that id's own latch): the one seam every pause check reads.
/// The daemon's implementation is [`PauseLatch`], which `/api/orchestration/pause` and `/resume` set.
pub trait PauseControl: Send + Sync {
    fn is_paused(&self, manager_id: &str) -> bool;

    /// Whether the global pause itself is on, whatever any manager's own latch says: the schedule runner holds every due slot while it is.
    fn is_globally_paused(&self) -> bool;

    /// How many kill-alls have fired. No default: a wrapper that does not forward it would read epoch 0 forever and refuse every start after a kill.
    fn kill_epoch(&self) -> KillEpoch;
}

/// The count of kill-alls a start read when it decided to go ahead. Its claim refuses when a kill-all has fired since (@decision 2f667dc3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct KillEpoch(pub u64);

impl PauseControl for PauseLatch {
    fn is_paused(&self, manager_id: &str) -> bool {
        PauseLatch::is_paused(self, manager_id)
    }

    fn is_globally_paused(&self) -> bool {
        PauseLatch::is_globally_paused(self)
    }

    fn kill_epoch(&self) -> KillEpoch {
        KillEpoch(PauseLatch::kill_epoch(self))
    }
}

/// Whether the account is near its Claude usage limit: a wake that needs a resume waits while it is. The real gate (`usage::ClaudeUsage`) reads a
/// file and the store, so a caller on the async runtime calls this from `spawn_blocking`.
pub trait UsageGate: Send + Sync {
    /// Holds (true) whenever the answer cannot be had, since a resume is the spend.
    fn is_limited(&self) -> bool;

    /// [`Self::is_limited`], but an answer that could not be had (the recency window unreadable) is an error naming why, for the caller that skips
    /// its whole pass on it instead of holding.
    fn try_is_limited(&self) -> Result<bool, String> {
        Ok(self.is_limited())
    }
}

/// What the host holds for a session at one instant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Presence {
    /// Nothing: a wake needs a resume.
    Absent,
    /// A process, or a start in progress: a wake needs no resume.
    Running,
    /// A run that has ended while its exit row is still being written. A resume is a no-op and a nudge goes to a dead session, so the wake waits.
    Exiting,
}

/// What a wake does to its session.
pub trait WakeHost: Send + Sync {
    fn presence(&self, session_id: &str) -> Presence;

    /// Brings a session that has no process back, with every check and side effect its kind needs.
    fn resume(&self, session_id: &str) -> impl Future<Output = Result<WakeResume, WakeFailure>> + Send;

    fn nudge(&self, nudge: Nudge) -> NudgeReceipt;
}

/// What one tick did, for the log and for tests.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TickReport {
    pub fired: Vec<String>,
    pub deferred: Vec<String>,
    pub dropped: Vec<String>,
    /// Wakes that carry a companion route: left untouched.
    pub routed: Vec<String>,
    /// Wakes another path (an unpark) removed between the read and the claim, or whose parked session another path resumed after it.
    pub lost: Vec<String>,
}

enum Outcome {
    Fired,
    Superseded,
    Deferred,
    Dropped(String),
}

pub struct WakeScheduler<H: WakeHost> {
    store: Store,
    host: H,
    usage: Arc<dyn UsageGate>,
    cancel: CancellationToken,
}

fn framed_note(wake: &WakeRow) -> String {
    format!(
        "[loom:wake] Your scheduled wake-up (set {}) fired. Your note: \"{}\". If you were waiting on a process or condition, check it now.",
        wake.created_at,
        neutralise_relayed(&wake.note)
    )
}

impl<H: WakeHost> WakeScheduler<H> {
    pub fn new(store: Store, host: H, usage: Arc<dyn UsageGate>, cancel: CancellationToken) -> Self {
        Self { store, host, usage, cancel }
    }

    /// One trigger pass over every wake due at `now_iso`. A stop between wakes ends the pass; a wake already claimed always runs to its outcome, so
    /// a stop never leaves one deleted and undecided.
    pub async fn tick(&self, now_iso: &str) -> Result<TickReport, StoreError> {
        let due = self.store.wake_list_due(now_iso.to_owned()).await?;
        let mut report = TickReport::default();
        if due.is_empty() {
            return Ok(report);
        }
        let usage = Arc::clone(&self.usage);
        // A usage read that panics holds the wakes (a resume is the spend); one that cannot resolve its window skips the whole pass, as the reference
        // resolves its config before its claim loop, so nothing is claimed and nothing is put back.
        let limited = match tokio::task::spawn_blocking(move || usage.try_is_limited()).await {
            Ok(Ok(limited)) => limited,
            Ok(Err(error)) => {
                tracing::error!(%error, "[wake] the usage window is unknown; this pass is skipped");
                return Ok(report);
            }
            Err(_) => true,
        };
        for wake in due {
            if self.cancel.is_cancelled() {
                break;
            }
            if wake.route.is_some() {
                tracing::warn!(
                    "[wake] wake {} carries a companion route, which this daemon cannot deliver yet; it is left in place",
                    wake.id
                );
                report.routed.push(wake.id);
                continue;
            }
            match self.store.wake_delete(wake.id.clone()).await {
                Ok(true) => {}
                Ok(false) => {
                    report.lost.push(wake.id);
                    continue;
                }
                Err(error) => {
                    tracing::error!(%error, wake = %wake.id, "[wake] a due wake could not be claimed; it is retried on the next tick");
                    continue;
                }
            }
            match self.deliver(&wake, limited).await {
                Outcome::Fired => {
                    self.file("wake_fired", &wake, json!({ "wakeId": wake.id, "wakeAt": wake.wake_at })).await;
                    report.fired.push(wake.id);
                }
                Outcome::Superseded => report.lost.push(wake.id),
                Outcome::Deferred => {
                    self.put_back(&wake).await;
                    report.deferred.push(wake.id);
                }
                Outcome::Dropped(reason) => {
                    self.file("wake_dropped", &wake, json!({ "wakeId": wake.id, "wakeAt": wake.wake_at, "reason": reason })).await;
                    report.dropped.push(wake.id);
                }
            }
        }
        Ok(report)
    }

    async fn deliver(&self, wake: &WakeRow, limited: bool) -> Outcome {
        match self.host.presence(&wake.session_id) {
            Presence::Running => {}
            Presence::Exiting => return Outcome::Deferred,
            Presence::Absent => {
                if limited {
                    return Outcome::Deferred;
                }
                if self.cancel.is_cancelled() {
                    return Outcome::Deferred;
                }
                match self.host.resume(&wake.session_id).await {
                    Ok(WakeResume::Resumed) => {}
                    Ok(WakeResume::Superseded) => {
                        if self.store.wake_is_park_own(wake.clone()).await.unwrap_or(false) {
                            tracing::info!(wake = %wake.id, session = %wake.session_id, "[wake] a park wake is spent: another path resumed its session first");
                            return Outcome::Superseded;
                        }
                    }
                    Err(WakeFailure::Deferred(_)) => return Outcome::Deferred,
                    Err(WakeFailure::Dropped(reason)) => return Outcome::Dropped(reason),
                }
            }
        }
        let role = match self.store.session_get(wake.session_id.clone()).await {
            Ok(session) => session.and_then(|session| session.role),
            Err(error) => return Outcome::Dropped(error.to_string()),
        };
        let nudge = Nudge { session_id: wake.session_id.clone(), role, text: framed_note(wake), task_id: None, kind: NudgeKind::Agent };
        drop(self.host.nudge(nudge));
        Outcome::Fired
    }

    /// Puts a deferred wake back as it was, unless it is a park's own wake and a resume ended the park since the claim (the store decides, in one
    /// transaction). If the put-back fails the wake is gone, which is said in the log and in the audit trail rather than hidden.
    async fn put_back(&self, wake: &WakeRow) {
        match self.store.wake_put_back(wake.clone()).await {
            Ok(true) => {}
            Ok(false) => tracing::info!(wake = %wake.id, "[wake] a deferred wake was not put back: its park has ended"),
            Err(error) => {
                tracing::error!(%error, wake = %wake.id, "[wake] a deferred wake could not be put back");
                let reason = "a deferred wake could not be put back";
                self.file("wake_dropped", wake, json!({ "wakeId": wake.id, "wakeAt": wake.wake_at, "reason": reason })).await;
            }
        }
    }

    async fn file(&self, kind: &str, wake: &WakeRow, detail: serde_json::Value) {
        let event = EventInput { manager_session_id: wake.session_id.clone(), kind: kind.to_owned(), detail, ..EventInput::default() };
        if let Err(error) = self.store.event_append(event).await {
            tracing::error!(%error, wake = %wake.id, "[wake] the {kind} event could not be filed");
        }
    }
}

impl<H: WakeHost + 'static> WakeScheduler<H> {
    /// Ticks now and then every `interval` until stopped. Every pass runs on a task of its own, so a failure or a panic in one is logged and the
    /// next pass still runs (decision 9edfc663: a tick that dies must not end the scheduler).
    pub async fn run(self: Arc<Self>, interval: Duration) {
        loop {
            let pass = Arc::clone(&self);
            match tokio::spawn(async move { pass.tick(&loom_store::iso_now()).await }).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::error!(%error, "[wake] a tick failed"),
                Err(error) => tracing::error!(%error, "[wake] a tick panicked or was cancelled"),
            }
            tokio::select! {
                () = self.cancel.cancelled() => return,
                () = tokio::time::sleep(interval) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests;
