//! The `loom` daemon's composition: the typed environment and the boot sequence.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files"))]

pub mod background;
pub mod backup;
pub mod boot;
pub mod canonical_git;
pub mod cap_drain;
pub mod cap_queue;
pub mod crash_watch;
pub mod current_plan;
pub mod deploy_staleness;
pub mod discover;
pub mod env;
pub mod fleet_signals;
pub mod gitignore;
pub mod home_guard;
pub mod host_memory;
mod knobs;
pub mod mcp_liveness;
pub mod mcp_tokens;
pub mod nudge;
pub mod orchestration;
pub mod project_memory;
pub mod queue_gate;
pub mod rate_limit;
pub mod real_home;
pub mod recover;
pub mod recycle;
pub mod resume;
pub mod runtime;
pub mod scheduler;
pub mod session_recorder;
pub mod session_stop;
pub mod shutdown_marker;
pub mod signals;
pub mod spawn;
pub mod spawn_env;
pub mod start;
pub mod start_prompt;
pub mod stopping;
pub mod usage;
pub mod wake;
pub mod wiring;

pub use knobs::Knobs;
