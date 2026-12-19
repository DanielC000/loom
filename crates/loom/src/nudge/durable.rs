//! The production sink: TS `enqueueDurableNudge` over `enqueueDurableMessage` (service.ts:8887, :13483).
//!
//! Every send is one task the sink owns. It first waits for the recipient's first request to the orchestration router when the role mounts it (TS
//! `waitForMcpSeen`, bounded, and a timeout still delivers), then, under the producer side of the queue gate (held from the enqueue until the record is
//! written), queues the entry on the session's live queue and, unless it was handed over at once, writes the durable record. A message queued under a
//! record resolves that record when it is delivered. The answer is `Dispatched` when the entry reached a live queue, `Recorded` when the recipient has
//! none but the record was written (its replay, card 920f5f0c, owns the delivery), and `NotDispatched` only when neither happened.
//! @decision 8d661ee4 — the entry's `logical_id` IS the record's `rootMsgId` (the id the recycle carry finds a record by), and the owned tasks are
//! cancelled and awaited before the store closes, or a parked wait would touch a closed store.

use std::sync::Arc;
use std::time::Duration;

use loom_mcp::MCP_ROUTER;
use loom_session::{short, EnqueueOutcome, Kind, Queued, SessionRegistry};
use loom_store::{HeldNudge, Resolution, Store};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use super::{uses_orchestration_mcp, Dispatch, Nudge, NudgeKind, NudgeReceipt, Nudges};
use crate::queue_gate;

/// TS `MCP_READY_TIMEOUT_MS` (pty/host.ts:2081): comfortably under the 20 s ready fallback; it only has to absorb a whole-fleet restart's contention.
/// The `LOOM_MCP_READY_TIMEOUT_MS` override is a test seam in TS and is [`DurableNudges::with_bound`] here.
pub const MCP_SEEN_BOUND: Duration = Duration::from_millis(9_000);

/// The session a nudge is written for is `system`'s own: its sender never gets a "parked" notice (decision 597903fc).
const SENDER: &str = "system";

#[derive(Clone)]
pub struct DurableNudges {
    store: Store,
    registry: SessionRegistry,
    tasks: TaskTracker,
    cancel: CancellationToken,
    bound: Duration,
    #[cfg(test)]
    between_enqueue_and_record: Option<Pause>,
}

/// A test's hold on a delivery between its enqueue and its record write.
#[cfg(test)]
pub(crate) type Pause = Arc<dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync>;

/// A backstop under whatever built the text: a control character (an ANSI escape, a carriage return, a NUL) never reaches a recipient's terminal, and
/// the text keeps its line breaks and tabs.
fn without_control_characters(text: &str) -> String {
    text.chars().filter(|c| !c.is_control() || matches!(c, '\n' | '\t')).collect()
}

impl DurableNudges {
    pub fn new(store: Store, registry: SessionRegistry) -> Self {
        Self {
            store,
            registry,
            tasks: TaskTracker::new(),
            cancel: CancellationToken::new(),
            bound: MCP_SEEN_BOUND,
            #[cfg(test)]
            between_enqueue_and_record: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn pausing_between_enqueue_and_record(mut self, pause: Pause) -> Self {
        self.between_enqueue_and_record = Some(pause);
        self
    }

    pub fn with_bound(mut self, bound: Duration) -> Self {
        self.bound = bound;
        self
    }

    /// Cancels every parked wait, refuses new sends, and waits (up to `bound`) for the deliveries in flight. Returns whether they all ended: after
    /// `true` no task of this sink touches the store.
    pub async fn stop(&self, bound: Duration) -> bool {
        self.cancel.cancel();
        self.tasks.close();
        tokio::time::timeout(bound, self.tasks.wait()).await.is_ok()
    }

    /// Returns once every delivery sent so far has ended: a test reads the store after what it sent has been recorded.
    #[cfg(test)]
    pub(crate) async fn idle(&self) {
        while !self.tasks.is_empty() {
            tokio::task::yield_now().await;
        }
    }

    async fn deliver(&self, nudge: Nudge) -> Dispatch {
        if uses_orchestration_mcp(nudge.role.as_deref()) {
            let seen = self.registry.wait_mcp_seen(&nudge.session_id, MCP_ROUTER, self.bound);
            tokio::select! {
                () = self.cancel.cancelled() => return Dispatch::NotDispatched,
                _ = seen => {}
            }
        }
        if self.cancel.is_cancelled() {
            return Dispatch::NotDispatched;
        }
        let text = without_control_characters(&nudge.text);
        let _producing = queue_gate::producer().await;
        let msg_id = uuid::Uuid::new_v4().to_string();
        let queued = self.queued(&nudge, &text, &msg_id);
        let outcome = match self.registry.get(&nudge.session_id) {
            Some(handle) => handle.enqueue(queued, false).await.unwrap_or(EnqueueOutcome::Dropped(loom_session::DropReason::SessionDead)),
            None => EnqueueOutcome::Dropped(loom_session::DropReason::SessionDead),
        };
        #[cfg(test)]
        if let Some(pause) = &self.between_enqueue_and_record {
            pause().await;
        }
        if outcome == EnqueueOutcome::HandedOff {
            return Dispatch::Dispatched;
        }
        let landed = matches!(outcome, EnqueueOutcome::Queued { .. });
        let held =
            HeldNudge { msg_id, recipient: nudge.session_id.clone(), text, kind: nudge.kind.wire().to_owned(), task_id: nudge.task_id };
        let recorded = match self.store.queued_message_record_held(held).await {
            Ok(()) => true,
            Err(error) => {
                tracing::warn!(
                    "[enqueue-durable-nudge] the durable record for {} failed (queued: {landed}): {error}",
                    short(&nudge.session_id)
                );
                false
            }
        };
        match (landed, recorded) {
            (true, _) => Dispatch::Dispatched,
            (false, true) => Dispatch::Recorded,
            (false, false) => Dispatch::NotDispatched,
        }
    }

    fn queued(&self, nudge: &Nudge, text: &str, msg_id: &str) -> Queued {
        let kind = match nudge.kind {
            NudgeKind::Agent => Kind::Agent,
            NudgeKind::Warning => Kind::Warning,
        };
        let (store, tasks) = (self.store.clone(), self.tasks.clone());
        let (id, recipient, msg) = (nudge.session_id.clone(), nudge.session_id.clone(), msg_id.to_owned());
        let mut queued = Queued::new(text.to_owned(), kind).from_sender(SENDER).on_deliver(move || {
            tasks.spawn(async move {
                let resolution = Resolution { sender: SENDER.to_owned(), recipient: Some(recipient), reason: None };
                if let Err(error) = store.queued_message_resolve(msg, resolution).await {
                    tracing::warn!("[enqueue-durable-nudge] resolving the delivered record for {} failed: {error}", short(&id));
                }
            });
        });
        queued.logical_id = msg_id.to_owned();
        queued
    }
}

impl Nudges for DurableNudges {
    fn send(&self, nudge: Nudge) -> NudgeReceipt {
        if self.cancel.is_cancelled() {
            return NudgeReceipt::known(Dispatch::NotDispatched);
        }
        let (answer, outcome) = oneshot::channel();
        let sink = Arc::new(self.clone());
        self.tasks.spawn(async move {
            let dispatch = sink.deliver(nudge).await;
            let _ = answer.send(dispatch);
        });
        NudgeReceipt::pending(outcome)
    }
}
