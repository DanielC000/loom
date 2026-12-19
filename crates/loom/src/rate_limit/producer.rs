//! Hands a cap from the hook consumer to the [`CapHandler`] in the order the caps arrived: TS ran each one inline on the hook's own turn, so two caps
//! never interleaved their breaker reads and writes.

use std::sync::Arc;

use tokio::runtime::Handle;
use tokio::sync::mpsc;

use super::cap::{CapDetail, CapHandler};
use super::decide::UsageLimitDetection;
use super::in_flight::{CapTicket, CapsInFlight};
use super::{now_ms, RateLimitHost};

/// Where the hook consumer reports a StopFailure that is a usage-limit cap. Both calls return at once.
pub trait CapSink: Send + Sync {
    /// Marks the session's cap as being handled. The consumer takes it BEFORE it delivers the hook that holds the session's queue, so no watcher pass
    /// can see the hold without the mark; the mark ends when the ticket is dropped.
    fn begin(&self, session_id: &str) -> CapTicket;

    fn on_rate_limited(&self, session_id: &str, detection: &UsageLimitDetection, ticket: CapTicket);
}

/// The instant of a cap is read when it arrives, not when it is handled: the record's hit and the session's cap instant come from that one reading.
struct Cap {
    session_id: String,
    detail: CapDetail,
    now_ms: i64,
    ticket: CapTicket,
}

pub struct CapProducer {
    caps: mpsc::UnboundedSender<Cap>,
    flight: CapsInFlight,
}

impl CapProducer {
    /// Starts the one task that handles caps in arrival order. It ends once the producer is dropped and the queue is empty; each cap runs on a task of
    /// its own, so a panic in one is logged and the next still runs, and its mark ends either way (the ticket drops with the task).
    pub fn start<H: RateLimitHost + 'static>(handler: CapHandler<H>, runtime: &Handle, flight: CapsInFlight) -> Self {
        let (caps, mut arrivals) = mpsc::unbounded_channel::<Cap>();
        let handler = Arc::new(handler);
        runtime.spawn(async move {
            while let Some(cap) = arrivals.recv().await {
                let handler = Arc::clone(&handler);
                let session = cap.session_id.clone();
                let handled = tokio::spawn(async move {
                    let _mark = cap.ticket;
                    handler.handle(&cap.session_id, &cap.detail, cap.now_ms).await
                });
                match handled.await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => tracing::error!(%session, %error, "[rate-limit] a usage-limit cap was not fully recorded"),
                    Err(error) => tracing::error!(%session, %error, "[rate-limit] handling a usage-limit cap panicked"),
                }
            }
        });
        Self { caps, flight }
    }
}

impl CapSink for CapProducer {
    fn begin(&self, session_id: &str) -> CapTicket {
        self.flight.begin(session_id)
    }

    fn on_rate_limited(&self, session_id: &str, detection: &UsageLimitDetection, ticket: CapTicket) {
        let detail = CapDetail { resets_at_seconds: detection.resets_at_seconds, kind: detection.kind.clone(), detector: "stop_failure" };
        let cap = Cap { session_id: session_id.to_owned(), detail, now_ms: now_ms() as i64, ticket };
        if self.caps.send(cap).is_err() {
            tracing::warn!(session = session_id, "[rate-limit] a usage-limit cap arrived after the producer ended");
        }
    }
}
