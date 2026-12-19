//! The one seam every Loom-authored nudge goes through. TS: `SessionService.enqueueDurableNudge` (service.ts:8887) with its `onOutcome` signal.
//! The recovery passes, the late recycle reconciles, the wake scheduler and the crash-recovery watcher all send a [`Nudge`] and read its [`Dispatch`]
//! from the returned [`NudgeReceipt`]; [`DurableNudges`] is the production sink, [`RecordOnly`] the test double.
//! @decision 8d661ee4 — one trait for the role (what delivery waits for) and the message kind (how the queue treats it): the two enums that used to
//! sit beside each other (the wake scheduler's and the recovery's) described the same TS call. See `docs/decisions/8d661ee4-durable-nudge-seam.md`.

mod durable;
#[cfg(test)]
mod record_only;

use tokio::sync::oneshot;

#[cfg(test)]
pub(crate) use durable::Pause;
pub use durable::{DurableNudges, MCP_SEEN_BOUND};
#[cfg(test)]
pub use record_only::RecordOnly;

pub use loom_mcp::MCP_ROUTER;

/// How the queue treats the message (TS `QueuedMessageKind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NudgeKind {
    /// Its own turn: a scheduled wake carries the agent's own note-to-self and is never mashed with anything queued behind it.
    Agent,
    /// A Loom operational message, which may coalesce with others.
    Warning,
}

impl NudgeKind {
    /// The word the durable record carries.
    pub fn wire(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Warning => "warning",
        }
    }
}

/// A durable nudge to a session. `role` decides when delivery may start (see [`uses_orchestration_mcp`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Nudge {
    pub session_id: String,
    pub role: Option<String>,
    pub text: String,
    pub task_id: Option<String>,
    pub kind: NudgeKind,
}

/// What a sink did with a nudge. TS `enqueueDurableNudge` answers `dispatched: true` once the nudge is either queued live or recorded durably
/// (service.ts:8905-8906); here the two are told apart, because a caller that must know whether anything is waiting on a live queue can ask.
/// - `Dispatched`: the nudge sits on its recipient's live queue (or was handed to it at once). It is not yet delivered.
/// - `Recorded`: the recipient has no live queue, but the nudge is written durably, so it is taken over: a replay on the recipient's next resume (card
///   920f5f0c) owns its delivery. A caller treats it as done, and never writes a second copy.
/// - `NotDispatched`: neither. The nudge is lost unless the caller keeps it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dispatch {
    Dispatched,
    Recorded,
    NotDispatched,
}

impl Dispatch {
    /// The nudge is on a live queue or in the durable record: something other than the caller now owns it.
    pub fn taken_over(self) -> bool {
        self != Self::NotDispatched
    }
}

/// The outcome of one [`Nudges::send`], which may not be known yet: a recipient whose MCP has not been seen is waited for first. A caller that does
/// not care drops it; the delivery goes on.
#[derive(Debug)]
pub struct NudgeReceipt(Outcome);

#[derive(Debug)]
enum Outcome {
    Known(Dispatch),
    Pending(oneshot::Receiver<Dispatch>),
}

impl NudgeReceipt {
    pub fn known(dispatch: Dispatch) -> Self {
        Self(Outcome::Known(dispatch))
    }

    pub fn pending(outcome: oneshot::Receiver<Dispatch>) -> Self {
        Self(Outcome::Pending(outcome))
    }

    /// A delivery that ended without answering (its task was cancelled at shutdown) recorded nothing.
    pub async fn dispatched(self) -> Dispatch {
        match self.0 {
            Outcome::Known(dispatch) => dispatch,
            Outcome::Pending(outcome) => outcome.await.unwrap_or(Dispatch::NotDispatched),
        }
    }
}

/// Where the daemon's nudges go.
pub trait Nudges: Send + Sync {
    fn send(&self, nudge: Nudge) -> NudgeReceipt;
}

/// The roles that mount the loom-orchestration MCP (TS `usesOrchestrationMcp`, shared/types.ts:551): a nudge to one waits for its first request to
/// the router, because a fresh MCP handshake can lose the race to an immediate enqueue. Every other role, and a session with none, is nudged at once.
/// @decision 95f40ee0 — not the only copy: `spawn::mcp_servers::build_mcp_servers` mounts the orchestration server for the same three roles.
pub fn uses_orchestration_mcp(role: Option<&str>) -> bool {
    matches!(role, Some("manager" | "worker" | "assistant"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TS `usesOrchestrationMcp` is exactly these three: a platform lead mounts its own router, so waiting for the orchestration one would only ever time out.
    #[test]
    fn only_the_roles_that_mount_the_orchestration_mcp_wait_for_it() {
        for role in ["manager", "worker", "assistant"] {
            assert!(uses_orchestration_mcp(Some(role)), "{role}");
        }
        for role in ["platform", "auditor", "setup", "workspace-auditor", "run", ""] {
            assert!(!uses_orchestration_mcp(Some(role)), "{role}");
        }
        assert!(!uses_orchestration_mcp(None));
    }

    #[test]
    fn the_kind_is_written_in_its_wire_word() {
        assert_eq!((NudgeKind::Agent.wire(), NudgeKind::Warning.wire()), ("agent", "warning"));
    }
}
