//! How the gateway is asked to stop, and how it hears that the drain should begin.

use std::sync::Arc;

use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// A stop request carries its reason. With a channel (the daemon's), the requests go to whoever owns the receiving end, which decides when the drain
/// begins by calling `drain`. Without one, a request begins the drain itself.
#[derive(Clone)]
pub struct Stop {
    drain: Arc<Notify>,
    /// Cancelled by the first `drain`: what a task that must end when the daemon starts stopping watches.
    draining: CancellationToken,
    requests: Option<UnboundedSender<String>>,
}

impl Default for Stop {
    fn default() -> Self {
        Self { drain: Arc::new(Notify::new()), draining: CancellationToken::new(), requests: None }
    }
}

impl Stop {
    pub fn channel() -> (Self, UnboundedReceiver<String>) {
        let (requests, receiver) = unbounded_channel();
        (Self { drain: Arc::new(Notify::new()), draining: CancellationToken::new(), requests: Some(requests) }, receiver)
    }

    pub fn request(&self, reason: &str) {
        match &self.requests {
            Some(requests) => {
                let _ = requests.send(reason.to_owned());
            }
            None => self.drain(),
        }
    }

    /// Lets the listener stop accepting. One call is held until the listener waits, so it cannot be missed.
    pub fn drain(&self) {
        self.draining.cancel();
        self.drain.notify_one();
    }

    /// A token that is cancelled once the drain has begun.
    pub fn draining(&self) -> CancellationToken {
        self.draining.clone()
    }

    /// Resolves when `drain` has been called.
    pub async fn drained(&self) {
        self.drain.notified().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn with_a_channel_a_request_is_handed_over_and_the_drain_waits_for_its_owner() {
        let (stop, mut requests) = Stop::channel();
        stop.request("SIGTERM");
        stop.request("POST /internal/shutdown");
        assert_eq!(requests.recv().await.as_deref(), Some("SIGTERM"));
        assert_eq!(requests.recv().await.as_deref(), Some("POST /internal/shutdown"));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), stop.drained()).await.is_err(),
            "a request alone began the drain"
        );
        assert!(!stop.draining().is_cancelled(), "a request alone is not the drain");
        stop.drain();
        stop.drained().await;
        assert!(stop.draining().is_cancelled(), "the drain cancels the token every clone watches");
    }

    #[tokio::test]
    async fn without_a_channel_a_request_begins_the_drain_itself() {
        let stop = Stop::default();
        stop.request("anything");
        tokio::time::timeout(std::time::Duration::from_secs(30), stop.drained()).await.unwrap();
    }
}
