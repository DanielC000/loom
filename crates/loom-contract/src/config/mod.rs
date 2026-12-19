//! Config resolution: platform default, then the `LOOM_*` env layer, then the daemon-global override, then the project override.
//! `resolve_config` is the one place those layers meet. The write side lives beside it: the validators, the merge/unset helpers and
//! the guard that keeps the elevated Lead off the human-only keys.

pub mod board_rekey;
pub mod bounds;
pub mod card_policy_ids;
mod env;
pub mod gate_warnings;
pub mod host;
mod kanban;
pub mod lead_guard;
pub mod merge_gate;
pub mod merge_gate_state;
mod overrides;
pub mod patch;
pub mod platform_schema;
pub mod policies;
pub mod project_schema;
mod resolve;
pub mod schema;
mod types;

pub use env::EnvLayer;
pub use kanban::{column_key_for_role, default_kanban_columns, resolve_kanban_columns};
pub use overrides::{PlatformConfigOverride, ProjectConfigOverride};
pub use resolve::{harness_default_for_role, obsidian_auto_start, resolve_config, resolve_harness_config, HARNESS_FLEET_ROLES};
pub use types::*;
