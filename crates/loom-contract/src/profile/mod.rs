//! The profile rules: the write validator, what an agent-facing tool may do to a profile, the codex endpoint and compatibility rules, and the
//! reach of a widening write. Pure functions over facts the caller read, so the REST routes and the setup tools share one implementation.

pub mod agent_guard;
pub mod bundled;
pub mod codex_compat;
pub mod codex_provider;
pub mod customization;
pub mod grant_reach;
pub mod rebind_guard;
pub mod resolve;
pub mod session_grants;
pub mod validate;
