//! The real [`RateLimitHost`]: the live sessions of the registry, and the manager cap-queue drain behind a seam.

use std::sync::Arc;

use loom_session::{Kind, Queued, SessionHandle, SessionRegistry, WeakRegistry};

use super::RateLimitHost;

/// Drains a manager's cap-queue once the usage limit that requeued its entries has cleared (TS `maybeDrainCapQueue`). Fire-and-forget and idempotent.
pub trait CapQueueDrain: Send + Sync {
    fn drain(&self, manager_session_id: &str);
}

/// The drain of a daemon that has no cap-queue producer yet: nothing is ever queued, so nothing is drained.
pub struct NoCapQueue;

impl CapQueueDrain for NoCapQueue {
    fn drain(&self, _: &str) {}
}

/// Holds the registry weakly: the host belongs to tasks that must not keep the sessions' registry alive past the daemon's stop.
pub struct RegistryHost {
    registry: WeakRegistry,
    drains: Arc<dyn CapQueueDrain>,
}

impl RegistryHost {
    pub fn new(registry: &SessionRegistry, drains: Arc<dyn CapQueueDrain>) -> Self {
        Self { registry: registry.downgrade(), drains }
    }

    fn session(&self, session_id: &str) -> Option<SessionHandle> {
        self.registry.upgrade()?.get(session_id)
    }
}

impl RateLimitHost for RegistryHost {
    fn is_alive(&self, session_id: &str) -> bool {
        self.session(session_id).is_some_and(|handle| handle.snapshot().alive)
    }

    fn is_busy(&self, session_id: &str) -> bool {
        self.session(session_id).is_some_and(|handle| handle.snapshot().busy)
    }

    fn is_held(&self, session_id: &str) -> bool {
        self.session(session_id).is_some_and(|handle| handle.snapshot().rate_limited)
    }

    /// One command to the actor, which finishes the whole step itself: dropping this future at any await changes nothing or leaves the actor to
    /// complete the step (see `SessionHandle::resume_after_rate_limit`), so an aborted pass never leaves a half-written turn, a lock or a registry entry.
    async fn resume_after_rate_limit(&self, session_id: &str) -> bool {
        let Some(handle) = self.session(session_id) else { return false };
        handle.resume_after_rate_limit().await.unwrap_or_else(|error| {
            tracing::warn!(session = session_id, %error, "[rate-limit] the resume was not applied");
            false
        })
    }

    fn enqueue_stdin(&self, session_id: &str, text: &str) {
        let Some(handle) = self.session(session_id) else { return };
        let message = Queued::new(text, Kind::Warning);
        tokio::spawn(async move {
            if let Err(error) = handle.enqueue(message, false).await {
                tracing::warn!(%error, "[rate-limit] a note to a session's input queue was refused");
            }
        });
    }

    fn drain_cap_queue(&self, manager_session_id: &str) {
        self.drains.drain(manager_session_id);
    }
}
