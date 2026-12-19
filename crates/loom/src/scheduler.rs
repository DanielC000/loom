//! The schedule runner: one tick starts a manager for every enabled, due schedule. TS: `Scheduler` (orchestration/scheduler.ts:101-338).
//!
//! The slot is CLAIMED FIRST (a conditional `claim_fire` before the start), so a start or an event write that fails can never re-fire the same slot, and a
//! schedule disabled, deleted or fired by another pass since it was read is never started. Two passes never overlap: TS ticks CAN overlap (the interval
//! fires while an earlier tick is awaiting, `scheduler.ts:252`, `index.ts:1550`) and relies on re-reading the due list after its one await; a Rust pass is
//! a task behind a lock, so a late pass is a no-op instead, a beneficial deviation. Stopping is checked before EACH claim, never mid-start.
//! What starts a session, where `next_fire_at` comes from, and the pause and usage gates are seams ([`ScheduleHost`], [`NextFire`], the wake scheduler's
//! [`PauseControl`] and [`UsageGate`]): the cron matcher is card 8e8e92ce's, the pause latch and the usage read are card 582f6763's (`orchestration::Orchestration` passes them to [`boot`]), and the
//! auditor starts are card 8e15babc's. [`boot`] starts it, and does not while the pause and usage gates are missing; see `docs/boot-order.md` row 20.
//! @decision 53edd8d5 — the manager cap counts only the scheduler's own managers, and a deferral is recorded on a TRANSITION only, never once per tick.
//! @decision 0ad1ca68 — a manager schedule whose board is gated on an owner Request is deferred, never started.
//! @decision f9802e9f — a missed slot is skipped and recorded, never replayed. @decision 9edfc663 — a pass that dies must not end the runner.

mod boot;
mod control;
mod host;
mod os_cron;
mod owner_gate;

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use loom_contract::maybe::Maybe;
use loom_contract::number::js_number_text;
use loom_store::{iso_from_millis, millis_from_iso, EventInput, SchedulePatch, ScheduleRow, Store, StoreError};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::deploy_staleness::DEPLOY_STALENESS_NOT_MEASURED_NOTICE;
use crate::wake::{PauseControl, UsageGate};

use control::{Control, Window};

pub use boot::{boot, Booted, Gates, RunningScheduler, Settings, StopEnd};
pub use control::{Claimed, Step};
pub use host::{ResumeHost, AUDITOR_START_NOT_WIRED};
pub use os_cron::OsCron;

/// The tick cadence of the reference (`intervalMs ?? 60_000`).
pub const TICK_INTERVAL: Duration = Duration::from_secs(60);

/// The next instant a cron expression fires, strictly after `from_ms`, as the ISO string the schedule stores. Card 8e8e92ce owns the production matcher
/// (cron-parser 5.5 parity); an `Err` is the parser's throw, and its text is what a failed fire records.
pub trait NextFire: Send + Sync {
    fn next_fire_at(&self, cron: &str, from_ms: i64) -> Result<String, String>;
}

/// What a schedule starts: its `kind` column, where anything but the two auditor kinds is a manager (a legacy row reads `manager`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpawnKind {
    Manager,
    Auditor,
    WorkspaceAuditor,
}

impl SpawnKind {
    fn of(kind: &str) -> Self {
        match kind {
            "auditor" => Self::Auditor,
            "workspace-auditor" => Self::WorkspaceAuditor,
            _ => Self::Manager,
        }
    }

    fn is_auditor(self) -> bool {
        self != Self::Manager
    }
}

/// What the runner asks a start for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpawnRequest {
    pub agent_id: String,
    /// The schedule's own prompt, appended to the agent's startup prompt.
    pub prompt: Option<String>,
    /// The schedule this start belongs to. The start reads the schedule afresh to learn whether a human created it (`scheduleCreatedByIsHuman`, decision
    /// acd3c688): a flag read when the schedule fell due could be stale by the time the agent and its profile are read.
    pub schedule_id: String,
    /// The deploy-staleness notice read once for the tick; a manager start only, never an auditor's.
    pub deploy_note: Option<String>,
}

/// What a due schedule does to the world.
pub trait ScheduleHost: Send + Sync {
    /// The notice a manager start carries. An `Err` degrades to the not-measured notice and never fails a fire.
    fn read_deploy_note(&self) -> impl Future<Output = Result<String, String>> + Send;

    /// Starts the session of `kind` and returns its id. The error text is what a failed fire records.
    fn start(&self, kind: SpawnKind, request: SpawnRequest) -> impl Future<Output = Result<String, String>> + Send;
}

/// The two budgets, read once at boot from the daemon-global config: live scheduler-spawned managers, and live auditors of either kind (their own, small
/// budget, so neither kind ever starves the other).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Caps {
    pub managers: f64,
    pub auditors: f64,
}

impl Default for Caps {
    fn default() -> Self {
        Self { managers: 3.0, auditors: 2.0 }
    }
}

/// What one tick did, by schedule id, for the log and for tests.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TickReport {
    pub fired: Vec<String>,
    pub deferred: Vec<String>,
    pub failed: Vec<String>,
    /// Schedules whose agent no longer exists, now disabled.
    pub disabled: Vec<String>,
}

enum Fire {
    Started,
    Lost,
}

pub struct Scheduler<H: ScheduleHost> {
    store: Store,
    host: H,
    next_fire: Arc<dyn NextFire>,
    pause: Arc<dyn PauseControl>,
    usage: Arc<dyn UsageGate>,
    caps: Caps,
    pass: tokio::sync::Mutex<()>,
    cancel: CancellationToken,
    control: Arc<Control>,
}

fn system_now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

fn deferral_is_new(schedule: &ScheduleRow, reason: &str) -> bool {
    schedule.last_deferred_reason.as_deref() != Some(reason) || schedule.last_deferred_at.as_deref().is_none_or(str::is_empty)
}

impl<H: ScheduleHost> Scheduler<H> {
    pub fn new(
        store: Store,
        host: H,
        next_fire: Arc<dyn NextFire>,
        pause: Arc<dyn PauseControl>,
        usage: Arc<dyn UsageGate>,
        caps: Caps,
        cancel: CancellationToken,
    ) -> Self {
        Self { store, host, next_fire, pause, usage, caps, pass: tokio::sync::Mutex::new(()), cancel, control: Arc::default() }
    }

    /// Opens a window on `schedule`, which a stop does not end the pass in, or `None` once the runner has been stopped (its token is cancelled) or closed.
    /// Every window goes through here, so a stop that lands during any read opens no claim, deferral, failure or missed-slot window afterwards.
    fn open(&self, schedule: &ScheduleRow, step: Step) -> Option<Window<'_>> {
        if self.cancel.is_cancelled() {
            return None;
        }
        self.control.enter(Claimed { schedule_id: schedule.id.clone(), agent_id: schedule.agent_id.clone(), step })
    }

    async fn file(&self, manager_session_id: String, kind: &str, detail: Value) -> Result<(), StoreError> {
        self.store.event_append(EventInput { manager_session_id, kind: kind.to_owned(), detail, ..EventInput::default() }).await.map(drop)
    }

    /// Records a budget or owner-gate deferral, on a transition only, as one window: the deferral and its event are a pair a stop must not split. A
    /// failing write is logged and never ends the pass. `false` is a runner a stop has closed, which wrote nothing.
    async fn defer(&self, schedule: &ScheduleRow, now_iso: &str, reason: String) -> bool {
        tracing::warn!("[scheduler] {reason} — deferring schedule {} to the next tick", schedule.id);
        if !deferral_is_new(schedule, &reason) {
            return true;
        }
        let Some(_write) = self.open(schedule, Step::Write) else { return false };
        let detail = json!({ "scheduleId": schedule.id, "cron": schedule.cron, "kind": schedule.kind, "reason": reason });
        let write = async {
            self.store.schedule_mark_deferred(schedule.id.clone(), now_iso.to_owned(), reason).await?;
            self.file(String::new(), "schedule_fire_deferred", detail).await
        };
        if let Err(error) = write.await {
            tracing::error!(%error, schedule = %schedule.id, "[scheduler] the deferral could not be recorded");
        }
        true
    }

    /// The next slot after `from_ms`. The cron matcher can walk a long way for an expression that rarely fires, so it runs off the runtime; a matcher that
    /// panics is that schedule's failure like any other.
    async fn next_fire_after(&self, cron: &str, from_ms: i64) -> Result<String, String> {
        let next_fire = Arc::clone(&self.next_fire);
        let cron = cron.to_owned();
        match tokio::task::spawn_blocking(move || next_fire.next_fire_at(&cron, from_ms)).await {
            Ok(next) => next,
            Err(error) => Err(error.to_string()),
        }
    }

    /// Whether every due slot is held: the global pause is on, or the account is near its usage limit. The usage read can touch a file, so it runs off
    /// the runtime; a read that panics holds the slots, since a start is the spend.
    async fn held(&self) -> bool {
        if self.pause.is_globally_paused() {
            return true;
        }
        let usage = Arc::clone(&self.usage);
        tokio::task::spawn_blocking(move || usage.is_limited()).await.unwrap_or(true)
    }

    /// Claims the slot `schedule` was read on, starts the session and files its event, all inside `window`. An error is the failure text of the fire; `Lost`
    /// is a claim some other path won, which starts nothing. A started session is a fired one even when its event cannot be written.
    async fn fire(
        &self,
        window: &Window<'_>,
        schedule: &ScheduleRow,
        now_iso: &str,
        next: String,
        kind: SpawnKind,
        deploy_note: Option<&str>,
    ) -> Result<Fire, String> {
        let claim = self.store.schedule_claim_fire(schedule.id.clone(), schedule.next_fire_at.clone(), now_iso.to_owned(), next);
        if !claim.await.map_err(|e| e.to_string())? {
            return Ok(Fire::Lost);
        }
        window.advance(Step::Start);
        let request = SpawnRequest {
            agent_id: schedule.agent_id.clone(),
            schedule_id: schedule.id.clone(),
            prompt: schedule.prompt.clone(),
            deploy_note: deploy_note.filter(|_| !kind.is_auditor()).map(str::to_owned),
        };
        let session_id = self.host.start(kind, request).await?;
        let detail = json!({ "scheduleId": schedule.id, "cron": schedule.cron, "kind": schedule.kind });
        if let Err(error) = self.file(session_id, "schedule_fired", detail).await {
            tracing::error!(%error, schedule = %schedule.id, "[scheduler] the fired event could not be recorded");
        }
        Ok(Fire::Started)
    }

    async fn record_failure(&self, schedule: &ScheduleRow, error: &str) {
        tracing::error!("[scheduler] schedule {} ({}) failed to fire: {error}", schedule.id, schedule.cron);
        let detail = json!({ "scheduleId": schedule.id, "cron": schedule.cron, "kind": schedule.kind, "error": error });
        if let Err(error) = self.file(String::new(), "schedule_fire_failed", detail).await {
            tracing::error!(%error, schedule = %schedule.id, "[scheduler] the failure could not be recorded");
        }
    }

    /// A schedule whose next slot cannot be computed keeps its slot, so it is due on every tick: its failure is recorded on a transition only, in the same
    /// deferral columns a budget hold uses. The reference files one `schedule_fire_failed` per tick, a named divergence. The deferral and its event are
    /// one window, as in [`Self::defer`], and `false` is a closed runner.
    async fn fail_unfirable(&self, schedule: &ScheduleRow, now_iso: &str, error: &str) -> bool {
        let reason = format!("next fire could not be computed: {error}");
        if !deferral_is_new(schedule, &reason) {
            tracing::warn!("[scheduler] schedule {} ({}) still cannot compute its next fire: {error}", schedule.id, schedule.cron);
            return true;
        }
        let Some(_write) = self.open(schedule, Step::Write) else { return false };
        if let Err(write) = self.store.schedule_mark_deferred(schedule.id.clone(), now_iso.to_owned(), reason).await {
            tracing::error!(%write, schedule = %schedule.id, "[scheduler] the failure could not be recorded");
            return true;
        }
        self.record_failure(schedule, error).await;
        true
    }

    /// One scheduling pass at `now_ms`. A due schedule is skipped, its slot untouched, while orchestration is paused or the account is near its usage
    /// limit; a per-schedule failure is recorded and never ends the pass.
    pub async fn tick(&self, now_ms: i64) -> Result<TickReport, StoreError> {
        let mut report = TickReport::default();
        let Ok(_pass) = self.pass.try_lock() else {
            tracing::debug!("[scheduler] a tick is still running; this one is skipped");
            return Ok(report);
        };
        let now_iso = iso_from_millis(now_ms);
        let due = self.store.schedule_list_due(now_iso.clone()).await?;
        if due.is_empty() {
            return Ok(report);
        }
        let mut deploy_note = None;
        if due.iter().any(|s| !SpawnKind::of(&s.kind).is_auditor()) {
            let note = self.host.read_deploy_note().await.unwrap_or_else(|error| {
                tracing::warn!("[scheduler] the deploy-staleness read failed ({error}); managers start with the not-measured notice");
                DEPLOY_STALENESS_NOT_MEASURED_NOTICE.to_owned()
            });
            deploy_note = Some(note);
        }
        if self.held().await {
            return Ok(report);
        }
        let mut live_managers = self.store.count_live_scheduled_managers().await?;
        let mut live_auditors = self.store.count_live_auditors().await?;
        for schedule in due {
            // A stopped runner reads nothing more: a stop waits for a window, and the pass must not go on to the next schedule's reads once it has closed.
            if self.cancel.is_cancelled() {
                break;
            }
            let kind = SpawnKind::of(&schedule.kind);
            let (live, cap, label) = if kind.is_auditor() {
                (live_auditors, self.caps.auditors, "auditor budget")
            } else {
                (live_managers, self.caps.managers, "manager cap")
            };
            if live as f64 >= cap {
                if !self.defer(&schedule, &now_iso, format!("{label} ({}) reached", js_number_text(cap))).await {
                    break;
                }
                report.deferred.push(schedule.id);
                continue;
            }
            let Some(agent) = self.store.agent_get(schedule.agent_id.clone()).await? else {
                self.store.schedule_update(schedule.id.clone(), SchedulePatch { enabled: Some(false), ..SchedulePatch::default() }).await?;
                tracing::error!(
                    "[scheduler] schedule {} ({}) disabled — agent {} no longer exists",
                    schedule.id,
                    schedule.cron,
                    schedule.agent_id
                );
                report.disabled.push(schedule.id);
                continue;
            };
            if !kind.is_auditor() && owner_gate::gated_on_pending_owner_request(&self.store, &agent.project_id).await {
                let reason = format!(
                    "board fully gated on a pending owner request (project {})",
                    agent.project_id.chars().take(8).collect::<String>()
                );
                if !self.defer(&schedule, &now_iso, reason).await {
                    break;
                }
                report.deferred.push(schedule.id);
                continue;
            }
            let next = match self.next_fire_after(&schedule.cron, now_ms).await {
                Ok(next) => next,
                Err(error) => {
                    if !self.fail_unfirable(&schedule, &now_iso, &error).await {
                        break;
                    }
                    report.failed.push(schedule.id);
                    continue;
                }
            };
            if self.cancel.is_cancelled() || self.held().await {
                break;
            }
            // A stop that began during the usage read is refused by `open`, the one place that reads the token for every window; nothing is awaited
            // between it and the window opening, so a stop that comes after finds the window open.
            let Some(window) = self.open(&schedule, Step::Claim) else { break };
            match self.fire(&window, &schedule, &now_iso, next, kind, deploy_note.as_deref()).await {
                Ok(Fire::Started) => {
                    if kind.is_auditor() {
                        live_auditors += 1;
                    } else {
                        live_managers += 1;
                    }
                    report.fired.push(schedule.id);
                }
                Ok(Fire::Lost) => tracing::debug!("[scheduler] schedule {} changed since it was read; not started", schedule.id),
                Err(error) => {
                    self.record_failure(&schedule, &error).await;
                    report.failed.push(schedule.id);
                }
            }
        }
        Ok(report)
    }

    /// The boot reconcile: a schedule whose slot passed while the daemon was down moves to its next future slot and is never caught up. An enabled one
    /// records the miss (its deferral columns and a `schedule_fire_missed` event); a disabled one was never going to fire, so its stale deferral is cleared.
    pub async fn reconcile_missed(&self, now_ms: i64) -> Result<(), StoreError> {
        let now_iso = iso_from_millis(now_ms);
        for schedule in self.store.schedule_list().await? {
            if self.cancel.is_cancelled() {
                return Ok(());
            }
            if millis_from_iso(&schedule.next_fire_at).is_none_or(|due| due > now_ms) {
                continue;
            }
            let next = match self.next_fire_after(&schedule.cron, now_ms).await {
                Ok(next) => next,
                Err(error) => {
                    tracing::error!("[scheduler] could not recompute schedule {} ({}): {error}", schedule.id, schedule.cron);
                    continue;
                }
            };
            let patch = if schedule.enabled {
                let reason = format!("missed — daemon down (was due {})", schedule.next_fire_at);
                SchedulePatch {
                    next_fire_at: Some(next),
                    last_deferred_at: Maybe::Value(now_iso.clone()),
                    last_deferred_reason: Maybe::Value(reason),
                    ..SchedulePatch::default()
                }
            } else {
                SchedulePatch {
                    next_fire_at: Some(next),
                    last_deferred_at: Maybe::Null,
                    last_deferred_reason: Maybe::Null,
                    ..SchedulePatch::default()
                }
            };
            let Some(_write) = self.open(&schedule, Step::Write) else { return Ok(()) };
            if let Err(error) = self.store.schedule_update(schedule.id.clone(), patch).await {
                tracing::error!(%error, "[scheduler] could not recompute schedule {} ({})", schedule.id, schedule.cron);
                continue;
            }
            if schedule.enabled {
                let detail = json!({
                    "scheduleId": schedule.id, "cron": schedule.cron, "kind": schedule.kind, "dueAt": schedule.next_fire_at, "reason": "daemon down",
                });
                if let Err(error) = self.file(String::new(), "schedule_fire_missed", detail).await {
                    tracing::error!(%error, schedule = %schedule.id, "[scheduler] the missed fire could not be recorded");
                }
            }
        }
        Ok(())
    }
}

impl<H: ScheduleHost + 'static> Scheduler<H> {
    /// Reconciles, then ticks every `interval` until stopped; the first tick is one interval after the start, as in the reference. Every pass runs on a
    /// task of its own, so a failure or a panic in one is logged and the next pass still runs.
    pub async fn run(self: Arc<Self>, interval: Duration) {
        if let Err(error) = self.reconcile_missed(system_now_ms()).await {
            tracing::error!(%error, "[scheduler] the boot reconcile failed; the runner is not armed");
            return;
        }
        loop {
            tokio::select! {
                biased;
                () = self.cancel.cancelled() => return,
                () = tokio::time::sleep(interval) => {}
            }
            let pass = Arc::clone(&self);
            let Some(pass) = self.control.spawn_pass(async move { pass.tick(system_now_ms()).await }) else { return };
            match pass.await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::error!(%error, "[scheduler] a tick failed"),
                Err(error) if error.is_cancelled() => return,
                Err(error) => tracing::error!(%error, "[scheduler] a tick panicked"),
            }
        }
    }

    /// Starts [`Self::run`] on a task of its own and returns what a stop needs: the token that ends it, the pass control and the task.
    pub fn start(self: Arc<Self>, interval: Duration) -> RunningScheduler {
        let (cancel, control) = (self.cancel.clone(), Arc::clone(&self.control));
        RunningScheduler::new(cancel, control, tokio::spawn(self.run(interval)))
    }
}

#[cfg(test)]
mod boot_tests;
#[cfg(test)]
mod stop_tests;
#[cfg(test)]
mod testing;
#[cfg(test)]
mod tests;
