//! Boot and stop of the schedule runner. TS: the gate and construction at `index.ts:1243-1244` and `:1538-1558`, and `Scheduler.stop` (`scheduler.ts:335`).
//!
//! The runner starts only when it is enabled AND the pause and usage gates are given: no stand-in exists, because one would start managers (a spend) into a
//! paused or limited account. Card 582f6763 built the real gates and `orchestration::Orchestration::start` passes them; a caller with none is told so in the log.
//! A stop cancels the runner, which checks the token before each claim, then joins it. A pass is aborted only outside a window, never between a claim
//! and its event; inside a window the wait has no time bound and only a further stop SIGNAL ends it.
//! @decision 5a6b882f — see `docs/decisions/5a6b882f-schedule-runner-stop-never-loses-a-claimed-slot.md`.

use std::future::Future;
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use loom_contract::config::ResolvedConfig;
use loom_contract::number::js_number_text;
use loom_store::Store;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::control::{Claimed, Control};
use super::{Caps, NextFire, ScheduleHost, Scheduler, TICK_INTERVAL};
use crate::env::Env;
use crate::wake::{PauseControl, UsageGate};

/// What the daemon reads once at boot to decide whether, how often and how widely the runner ticks.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Settings {
    pub enabled: bool,
    pub tick_ms: f64,
    pub caps: Caps,
}

impl Settings {
    /// `LOOM_SCHEDULER_ENABLED=1` OR the resolved `orchestration.schedulerEnabled`; the cadence is `watchers.schedulerMs`; the caps are the daemon-global
    /// ones, which `resolve_config` already takes from the platform override before the default (`platformOverride?.X ?? resolved.X`).
    pub fn from_config(env: &Env, config: &ResolvedConfig) -> Self {
        Self {
            enabled: env.scheduler_enabled || config.orchestration.scheduler_enabled,
            tick_ms: config.platform.watchers.scheduler_ms.0,
            caps: Caps {
                managers: config.orchestration.max_concurrent_managers.0,
                auditors: config.orchestration.max_concurrent_auditors.0,
            },
        }
    }

    pub(super) fn interval(&self) -> Duration {
        crate::runtime::every(self.tick_ms, TICK_INTERVAL)
    }
}

/// The pause latch and the usage read. Both or neither: a runner with one of them could still start managers into a held account.
pub struct Gates {
    pub pause: Arc<dyn PauseControl>,
    pub usage: Arc<dyn UsageGate>,
}

pub enum Booted {
    Disabled,
    /// Enabled, but the gates were not given, so nothing was started.
    GatesMissing,
    Running(RunningScheduler),
}

pub fn boot<H: ScheduleHost + 'static>(
    settings: Settings,
    store: Store,
    host: H,
    next_fire: Arc<dyn NextFire>,
    gates: Option<Gates>,
    cancel: CancellationToken,
) -> Booted {
    if !settings.enabled {
        tracing::info!("[boot] scheduler disabled (enable it under Settings → Global / Daemon, or set LOOM_SCHEDULER_ENABLED=1)");
        return Booted::Disabled;
    }
    let Some(Gates { pause, usage }) = gates else {
        tracing::warn!("[boot] scheduler NOT started: pause/usage gates not wired");
        return Booted::GatesMissing;
    };
    tracing::info!("[boot] scheduler enabled (tick {}ms)", js_number_text(settings.tick_ms));
    let scheduler = Arc::new(Scheduler::new(store, host, next_fire, pause, usage, settings.caps, cancel));
    Booted::Running(scheduler.start(settings.interval()))
}

/// How a stop of the runner ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StopEnd {
    /// The runner ended, with its last pass.
    Joined,
    /// The runner was closed with no window open; the pass, if one ran, was aborted and released (a pass that had already ended counts: there was
    /// nothing left to abort), and the runner ended.
    Aborted,
    /// A further stop signal ended the wait for a window still open; the pass was left running. Only a `Start` has a claimed slot.
    Detached(Claimed),
}

pub struct RunningScheduler {
    cancel: CancellationToken,
    control: Arc<Control>,
    runner: JoinHandle<()>,
}

impl RunningScheduler {
    pub(super) fn new(cancel: CancellationToken, control: Arc<Control>, runner: JoinHandle<()>) -> Self {
        Self { cancel, control, runner }
    }

    /// Cancels the runner and waits for it. After `bound` the runner is closed to new windows and a pass outside a window is aborted and released before
    /// this returns; a pass inside one is waited for with no time bound, and is aborted the moment its window closes if it has not ended by then. Only
    /// `forced` ends that wait, leaving the pass running (it can open no further window); the caller makes it a further stop SIGNAL, never a repeated
    /// route request, which must not abandon a claimed start.
    pub async fn stop(self, bound: Duration, forced: impl Future<Output = ()>) -> StopEnd {
        self.cancel.cancel();
        let mut runner = self.runner;
        let mut forced = pin!(forced);
        let mut forced_already = tokio::select! {
            biased;
            _ = &mut runner => return StopEnd::Joined,
            () = tokio::time::sleep(bound) => false,
            () = &mut forced => true,
        };
        let mut announced = false;
        loop {
            let claimed = match self.control.close() {
                Ok(pass_tracked) => {
                    if !pass_tracked {
                        runner.abort();
                    }
                    let _ = runner.await;
                    return StopEnd::Aborted;
                }
                Err(claimed) => claimed,
            };
            if forced_already {
                tracing::warn!(
                    "[scheduler] a further stop signal abandoned {}: it was left running and its event may never be filed",
                    claimed.doing()
                );
                return StopEnd::Detached(claimed);
            }
            if !announced {
                tracing::warn!("[scheduler] the stop is waiting for {}; a further stop signal abandons it", claimed.doing());
                announced = true;
            }
            tokio::select! {
                biased;
                _ = &mut runner => return StopEnd::Joined,
                () = &mut forced => forced_already = true,
                () = self.control.window_closed() => {}
            }
        }
    }
}
