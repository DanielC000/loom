//! The one owner of the pause latch and the usage read, and of the two tickers that take them: the schedule runner (boot-order row 20) and the wake
//! ticker (row 15a). `main` builds one [`Orchestration`], takes the latch from it for every other consumer, and starts and stops the tickers through it,
//! so the wiring is a function a test can call.
//!
//! The wake ticker starts only once the crash recovery has ended (row 15a): it would otherwise resume a session the recovery is about to resume. The
//! reference starts it before the recovery; this is an intentional deviation, for that reason. `PauseLatch::new` is disallowed everywhere else
//! (`clippy.toml`), so a private latch for one consumer does not compile.
//! The stop order is the reference's (`index.ts:2144`): the schedule runner first, then the wake ticker.
//! @decision 0cce76a6 — see `docs/decisions/0cce76a6-orchestration-wiring.md`.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use loom_engine::HomeCheck;
use loom_gateway::{OrchestrationContext, PauseLatch};
use loom_store::Store;
use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::crash_watch::ResumeRecoverer;
use crate::env::Env;
use crate::home_guard::HomeGuard;
use crate::nudge::Nudges;
use crate::recycle::Lifecycle;
use crate::resume::ResumeService;
use crate::scheduler::{self, Booted, Gates, NextFire, ScheduleHost, Settings, StopEnd, TICK_INTERVAL};
use crate::spawn::claim::{ClaimBuilder, MergeTracker};
use crate::usage::{ClaudeUsage, PlatformWindow};
use crate::wake::{ParkWakeHost, PauseControl, PlanBlocks, UsageGate, WakeHost, WakeScheduler};

pub struct Orchestration {
    pause: Arc<PauseLatch>,
    usage: Arc<dyn UsageGate>,
}

/// What the two tickers need beyond the shared gates.
pub struct Plan<S, W> {
    pub scheduler: Settings,
    pub wake_ms: f64,
    pub store: Store,
    pub schedule_host: S,
    pub next_fire: Arc<dyn NextFire>,
    pub wake_host: W,
    /// Fires once the crash recovery has ended; the wake ticker waits for it. `None` when there is no recovery to wait for.
    pub recovered: Option<CancellationToken>,
    /// The daemon's drain: a child of it ends each ticker.
    pub draining: CancellationToken,
}

impl Orchestration {
    /// The usage gate asks the daemon's own `HomeGuard::gate_check`; no caller picks the check. @decision d2651e9e — mutant-pinned, not type-pinned (`usage_check`
    /// has the same type).
    pub fn new(env: &Env, store: Store, runtime: Handle, home: &HomeGuard) -> Self {
        Self::assemble(env, store, runtime, home.gate_check())
    }

    #[cfg(test)]
    pub(crate) fn with_check(env: &Env, store: Store, runtime: Handle, home: Arc<HomeCheck>) -> Self {
        Self::assemble(env, store, runtime, home)
    }

    #[expect(clippy::disallowed_methods, reason = "the one place the daemon's pause latch is made; every consumer takes it from here")]
    fn assemble(env: &Env, store: Store, runtime: Handle, home: Arc<HomeCheck>) -> Self {
        let window = Arc::new(PlatformWindow::new(store, env.layer.clone(), runtime));
        Self { pause: Arc::new(PauseLatch::new()), usage: Arc::new(ClaudeUsage::guarded(&env.home, window, home)) }
    }

    /// The gate `start` hands both tickers, for a test that reads it as they do.
    #[cfg(test)]
    pub(crate) fn usage_gate(&self) -> Arc<dyn UsageGate> {
        Arc::clone(&self.usage)
    }

    pub fn pause(&self) -> Arc<PauseLatch> {
        Arc::clone(&self.pause)
    }

    pub fn pause_control(&self) -> Arc<dyn PauseControl> {
        self.pause()
    }

    /// The claim builder of every start: its pause check and the kill epoch it stamps are this latch's.
    pub fn claims(&self, store: Store, runtime: Handle, merges: Arc<dyn MergeTracker>) -> ClaimBuilder {
        ClaimBuilder::new(store, runtime, merges, self.pause_control())
    }

    /// What the recycler needs to know about the daemon's life, with this latch as the human pause.
    pub fn lifecycle(&self, draining: CancellationToken, boot_seq: i64) -> Lifecycle {
        Lifecycle { draining, boot_seq, pause: self.pause_control() }
    }

    /// The crash watcher's resumer: its pause check is this latch's, its kill epoch the resume service's own.
    pub fn recoverer(&self, resume: &ResumeService) -> ResumeRecoverer {
        ResumeRecoverer::new(resume.clone(), self.pause_control())
    }

    /// The wake host. It decides at this latch's kill epoch, the same one the resume service's claims read: a host over any other latch would decide at
    /// epoch 0 and be refused as killed after the first kill-all.
    pub fn wake_host(&self, store: Store, resume: &ResumeService, nudges: Arc<dyn Nudges>, plans: Arc<dyn PlanBlocks>) -> ParkWakeHost {
        ParkWakeHost::new(store, resume.clone(), self.pause_control(), nudges, plans)
    }

    /// What the gateway serves: the same latch, and whether a schedule runner actually started (never the knobs alone).
    pub fn context(&self, tickers: &Tickers) -> OrchestrationContext {
        OrchestrationContext { pause: self.pause(), scheduler_enabled: tickers.scheduler_running() }
    }

    /// Starts both tickers with the shared gates. The schedule runner starts only when it is enabled; the wake ticker always does.
    pub fn start<S: ScheduleHost + 'static, W: WakeHost + 'static>(&self, plan: Plan<S, W>) -> Tickers {
        let Plan { scheduler: settings, wake_ms, store, schedule_host, next_fire, wake_host, recovered, draining } = plan;
        let gates = Gates { pause: self.pause_control(), usage: Arc::clone(&self.usage) };
        let scheduler_cancel = draining.child_token();
        let scheduler = scheduler::boot(settings, store.clone(), schedule_host, next_fire, Some(gates), scheduler_cancel.clone());
        let wake = WakeTicker::start(
            store,
            wake_host,
            Arc::clone(&self.usage),
            crate::runtime::every(wake_ms, TICK_INTERVAL),
            recovered,
            draining.child_token(),
        );
        tracing::info!("[boot] wake-up ticker on (tick {}ms)", loom_contract::number::js_number_text(wake_ms));
        Tickers { scheduler, scheduler_cancel, wake }
    }
}

pub struct Tickers {
    scheduler: Booted,
    scheduler_cancel: CancellationToken,
    wake: WakeTicker,
}

/// How long each stop waits before it gives up on a pass that is still running.
#[derive(Clone, Copy, Debug)]
pub struct Bounds {
    pub scheduler: Duration,
    pub wake: Duration,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Stopped {
    /// `None` when no runner was running.
    pub scheduler: Option<StopEnd>,
    pub wake: WakeEnd,
}

#[derive(Debug, PartialEq, Eq)]
pub enum WakeEnd {
    Joined,
    /// A wake already claimed was still running at the bound; it is left to finish (the registry's close refuses any later start).
    Left,
}

impl Tickers {
    /// Whether the schedule runner is running: the status route's `schedulerEnabled`.
    pub fn scheduler_running(&self) -> bool {
        matches!(self.scheduler, Booted::Running(_))
    }

    /// Fires once the schedule runner has been told to end, which is the first step of [`Self::stop`]: whatever the wake ticker does after this was done
    /// while the runner's stop was still in progress.
    pub fn scheduler_stopping(&self) -> CancellationToken {
        self.scheduler_cancel.clone()
    }

    /// The schedule runner ends first, then the wake ticker. `forced` is the schedule runner's escape from a window still open (a further stop signal).
    pub async fn stop(self, bounds: Bounds, forced: impl Future<Output = ()>) -> Stopped {
        let scheduler = match self.scheduler {
            Booted::Running(runner) => Some(runner.stop(bounds.scheduler, forced).await),
            Booted::Disabled | Booted::GatesMissing => None,
        };
        Stopped { scheduler, wake: self.wake.stop(bounds.wake).await }
    }
}

struct WakeTicker {
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl WakeTicker {
    fn start<W: WakeHost + 'static>(
        store: Store,
        host: W,
        usage: Arc<dyn UsageGate>,
        every: Duration,
        recovered: Option<CancellationToken>,
        cancel: CancellationToken,
    ) -> Self {
        let wakes = Arc::new(WakeScheduler::new(store, host, usage, cancel.clone()));
        let stopping = cancel.clone();
        let task = tokio::spawn(async move {
            if let Some(recovered) = recovered {
                tokio::select! {
                    () = recovered.cancelled() => {}
                    () = stopping.cancelled() => return,
                }
            }
            wakes.run(every).await;
        });
        Self { cancel, task }
    }

    /// Cancels the ticker and waits for it up to `bound`. A pass is never aborted: a wake it has claimed runs to its outcome.
    async fn stop(mut self, bound: Duration) -> WakeEnd {
        self.cancel.cancel();
        match tokio::time::timeout(bound, &mut self.task).await {
            Ok(_) => WakeEnd::Joined,
            Err(_) => {
                tracing::warn!("[wake] the ticker did not end within its bound; a claimed wake is left to finish");
                WakeEnd::Left
            }
        }
    }
}

#[cfg(test)]
mod tests;
