//! Usage-limit survival: the producer that opens an episode (a StopFailure that is a cap), the resume watcher that ends it, and the bail both share.
//! @decision 4deac1f1 — see `docs/decisions/4deac1f1-rate-limit-producer-resume-and-clear.md`.

mod bail;
mod cap;
mod clear;
mod decide;
mod host;
mod in_flight;
mod producer;
mod watcher;

use std::future::Future;
use std::time::{SystemTime, UNIX_EPOCH};

use loom_contract::config::{resolve_config, EnvLayer, RateLimitConfig};
use loom_store::{Store, StoreError};

pub use bail::bail_episode;
pub use cap::{CapDetail, CapHandler};
pub use clear::UsageClear;
pub use decide::{
    decide_rate_limit_park, detect_usage_limit, NoStatus, ParkDecision, ResetSource, StatusWindow, UsageLimitDetection, UsageStatus,
    UsageStatusSource,
};
pub use host::{CapQueueDrain, NoCapQueue, RegistryHost};
pub use in_flight::{CapTicket, CapsInFlight};
pub use producer::{CapProducer, CapSink};
pub use watcher::{RateLimitRun, RateLimitWatcher, TickReport, STOP_BOUND};

/// What the resume watcher and the bail need from the session host (TS: `RateLimitPty` and `RateLimitCapQueue`).
pub trait RateLimitHost: Send + Sync {
    /// The live process check: the store's `live` flag can lag a just-dead process by a tick.
    fn is_alive(&self, session_id: &str) -> bool;

    /// Whether the session's turn is in flight right now, read from the live session: the store's `busy` column is never written by this daemon, so it
    /// says nothing about a turn.
    fn is_busy(&self, session_id: &str) -> bool;

    /// Whether a usage-limit cap is holding the session's queue: set by the cap's StopFailure, lifted only by the resume step.
    fn is_held(&self, session_id: &str) -> bool;

    /// Re-submits the turn the cap killed. False when the session is not live: it is not resumed. Must return promptly and MUST BE CANCEL-SAFE: one pass
    /// awaits it for every session in turn, so a call that never returns stalls every other session's resume until the watcher is stopped, and a stop
    /// that waits its short grace for the pass and then aborts it drops this future at whatever await it is on. A drop must leave no half-done step: the
    /// real host sends one command whose whole effect the session's actor applies in one step, so a drop before the send changes nothing and a drop
    /// after it changes nothing the actor does not finish.
    fn resume_after_rate_limit(&self, session_id: &str) -> impl Future<Output = bool> + Send;

    /// A best-effort note to a session's input queue.
    fn enqueue_stdin(&self, session_id: &str, text: &str);

    /// Fire-and-forget and idempotent: drains a manager's cap-queue once the limit that requeued its entry has cleared.
    fn drain_cap_queue(&self, manager_session_id: &str);
}

/// `resolveConfig(undefined, db.getPlatformConfig()).platform.rateLimit`, read from the store each time: a human can change it between two ticks.
pub(crate) async fn rate_limit_config(store: &Store, layer: &EnvLayer) -> Result<RateLimitConfig, StoreError> {
    let (_, typed) = store.platform_config_view().await?;
    Ok(resolve_config(None, Some(&typed), layer).platform.rate_limit)
}

pub(crate) fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

#[cfg(test)]
mod tests;
