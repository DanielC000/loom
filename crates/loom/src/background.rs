//! The order the daemon's background tasks end in once the gateway has stopped serving, as a function a test can run over recorded stages. `main` owns
//! the parts and hands them to [`Background`]; the order lives here and nowhere else.
//! @decision 0cce76a6 — see `docs/decisions/0cce76a6-orchestration-wiring.md`.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use crate::crash_watch::{WatcherHandle, WATCHER_STOP_BOUND};
use crate::nudge::DurableNudges;
use crate::orchestration::{Bounds, Tickers};
use crate::rate_limit::{RateLimitRun, STOP_BOUND as RATE_LIMIT_STOP_BOUND};
use crate::recover::{RecoveryTask, RECOVERY_STOP_BOUND};
use crate::recycle::Recycler;

/// How long the stop waits for the schedule runner before it aborts a pass that is outside a window; a pass inside one is waited for past it.
const SCHEDULER_STOP_BOUND: Duration = Duration::from_secs(8);
/// How long the stop waits for a wake pass; a wake already claimed is left to finish past it.
const WAKE_STOP_BOUND: Duration = Duration::from_secs(8);
/// How long the stop waits for nudge deliveries in flight (a parked wait is cancelled, so this only covers a store write already started).
const NUDGES_STOP_BOUND: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Tickers,
    Recovery,
    Watcher,
    RateLimit,
    Nudges,
    Recycler,
}

/// The tickers end first, the schedule runner before the wake ticker: a start either raced with must not outlive the session sweep, and both hold the
/// resume service the later steps end. The recovery pass holds it too, and the start context the session sweep ends. The watcher sends nudges, so it
/// ends before the nudge sink cancels its parked waits and ends its deliveries. The usage-limit watcher resumes sessions through the registry and writes
/// the store, and its bail notes its parent's input queue, so it ends beside the crash watcher, before the sink; the recycler sends through the sink, so it
/// ends last of the six. All of them hold the store, which the close that follows waits for.
pub const ORDER: [Stage; 6] = [Stage::Tickers, Stage::Recovery, Stage::Watcher, Stage::RateLimit, Stage::Nudges, Stage::Recycler];

pub trait Stopper {
    fn stop(&mut self, stage: Stage) -> impl Future<Output = ()>;
}

pub async fn stop_in_order(stopper: &mut impl Stopper) {
    for stage in ORDER {
        stopper.stop(stage).await;
    }
}

/// The real parts. The tickers travel with `forced`, the further stop signal that abandons a claimed schedule start (a repeated route request must
/// not); each part is `Option` only so its stage can take it.
pub struct Background<F> {
    pub tickers: Option<(Tickers, F)>,
    pub recovery: Option<RecoveryTask>,
    pub watching: Option<WatcherHandle>,
    pub rate_limit: Option<RateLimitRun>,
    pub nudges: Option<Arc<DurableNudges>>,
    pub recycler: Arc<Recycler>,
}

impl<F: Future<Output = ()>> Stopper for Background<F> {
    async fn stop(&mut self, stage: Stage) {
        match stage {
            Stage::Tickers => {
                if let Some((tickers, forced)) = self.tickers.take() {
                    tickers.stop(Bounds { scheduler: SCHEDULER_STOP_BOUND, wake: WAKE_STOP_BOUND }, forced).await;
                }
            }
            Stage::Recovery => {
                if let Some(recovery) = self.recovery.take() {
                    recovery.stop(RECOVERY_STOP_BOUND).await;
                }
            }
            Stage::Watcher => {
                if let Some(watching) = self.watching.take() {
                    if !watching.stop(WATCHER_STOP_BOUND).await {
                        tracing::warn!("the crash-recovery watcher did not end within its bound");
                    }
                }
            }
            Stage::RateLimit => {
                if let Some(running) = self.rate_limit.take() {
                    if !running.stop(RATE_LIMIT_STOP_BOUND).await {
                        tracing::warn!("the usage-limit watcher did not end within its bound");
                    }
                }
            }
            Stage::Nudges => {
                if let Some(nudges) = self.nudges.take() {
                    if !nudges.stop(NUDGES_STOP_BOUND).await {
                        tracing::warn!("nudge deliveries were still in flight when the wait for them ran out");
                    }
                }
            }
            Stage::Recycler => {
                // The settles still watching decide nothing and keep their markers: the next boot reconciles those lineages.
                self.recycler.stop().await;
            }
        }
    }
}

#[cfg(test)]
mod tests;
