//! What the two human usage-limit clear routes ask of the daemon: clearing the account's usage record and the sessions parked on it.

use crate::session_control::ControlFuture;

/// How a global clear went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HoldCleared {
    /// How many live sessions had their held turn re-submitted.
    pub resumed: usize,
}

pub trait UsageControl: Send + Sync {
    /// `POST /api/usage/clear-hold`: drops the account's usage record, then clears every parked or bailed session and resumes the live ones. `Err` is
    /// a record that could not be cleared: nothing else is changed, since a session resumed into a gate that is still held would spend into the cap.
    fn clear_hold(&self) -> ControlFuture<Result<HoldCleared, String>>;

    /// `POST /api/sessions/:id/rate-limit/clear` for a session that exists: the same for one session. `Err` is a record that could not be cleared:
    /// the session's own park is then left as it was.
    fn clear_session(&self, session_id: String) -> ControlFuture<Result<(), String>>;
}

/// The control of a gateway with no session layer: every call is refused.
pub struct NoUsageControl;

impl UsageControl for NoUsageControl {
    fn clear_hold(&self) -> ControlFuture<Result<HoldCleared, String>> {
        Box::pin(async { Err("the session layer is not available".to_owned()) })
    }

    fn clear_session(&self, _: String) -> ControlFuture<Result<(), String>> {
        Box::pin(async { Err("the session layer is not available".to_owned()) })
    }
}
