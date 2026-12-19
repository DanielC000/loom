//! The session crate: the message-drain planner, and the actor and registry that apply it.
//!
//! The planner is pure: no I/O, no await, no clock; time is an input in epoch milliseconds (a give-up hold deadline is restored across a daemon
//! restart, so it must be a wall-clock value and not an `Instant`). The actor owns one session's queue, phase and pty and applies the planner's
//! decisions; the registry holds the actors and contains a panic to the session it happened in.

mod actor;
mod api;
mod claim;
mod clock;
mod entry;
mod handle;
mod hook;
mod message;
mod phase;
pub mod plan_drain;
pub mod plan_insert;
mod registry;
mod spawn_failure;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_busy_edge;
#[cfg(test)]
mod tests_exit_write;
#[cfg(test)]
mod tests_intended;
pub mod text;
mod written;

pub use actor::{HoldChange, COMMAND_QUEUE, RATE_LIMIT_LIFTED_WAKE_NOTE, RATE_LIMIT_NO_REPLAY_NOTE};
pub use api::{
    DropReason, EnqueueOutcome, ExitReason, ExitRecord, ExitRow, RecordError, RecordFuture, SessionConfig, SessionError, SessionRecorder,
    Snapshot, DEFAULT_RECONCILE_EVERY, DEFAULT_RECORD_TIMEOUT,
};
pub use claim::{
    boot_skip_line, crash_recovery_skip_line, is_resume_refusal, is_task_claim_skip, short, Cap, ClaimFacts, ClaimKey, ClaimMode,
    ClaimRefusal, ClaimRefused, Held, TASK_CLAIM_RESUME_REFUSAL_PREFIX,
};
pub use clock::{Clock, SystemClock, TokioClock};
pub use entry::{
    exhaustion_hold_applies_to, route_key_of, sender_identity, utf16_len, Entry, Kind, DRAIN_SEPARATOR, DRAIN_SEPARATOR_LEN,
    HUMAN_COMPOSER_SENDER_ID,
};
pub use handle::{HookBarrier, SessionHandle};
pub use hook::{HookDelivery, HookKind, HookQueued, HookRefusal, HookTicket, HOOK_LAG_HARD_CAP, HOOK_LAG_SOFT_CAP, STARTING_HOOK_BUFFER};
pub use message::Queued;
pub use phase::{drain_block, idle_eligible, DrainBlock, Holds, Phase, Turn};
pub use plan_drain::{plan_drain, plan_drain_with, DrainConfig, DrainPlan, Gates, HoldReason};
pub use plan_insert::{apply_insert, plan_insert, InsertPlan};
pub use registry::{McpSeen, SessionRegistry, StartError, StartWithError, Started, StopTarget, WeakRegistry};
pub use spawn_failure::{SpawnFailureInfo, CONPTY_TIMEOUT_HINT_MAX_MS, CONPTY_TIMEOUT_HINT_MIN_MS, NO_PID};
pub use written::{remove_file_quietly, Written};
