//! The skill store: bundled skills seeded into `<home>/skills`, the base snapshots that tell a pristine copy from an edited one, and who
//! wrote each skill. TS: `packages/daemon/src/skills/{store,seed,permissionWidening}.ts`. Injection into sessions is a later card.
//!
//! Synchronous and filesystem-only. The gateway runs each call on the blocking pool; every change goes through [`fs_guard`].

#![allow(
    clippy::disallowed_methods,
    reason = "every call here is synchronous filesystem work that the gateway and the boot run on the blocking pool"
)]

mod agent_guard;
pub mod diff3;
pub mod fs_guard;
pub mod inject;
pub mod merge;
mod paths;
pub mod permission_guard;
pub mod permission_widening;
mod provenance;
mod seed;
mod store;
pub mod text;
mod tracked;

pub use agent_guard::AgentWriteRefusal;
pub use paths::{SkillStore, StoreLock};
pub use provenance::Provenance;
pub use store::{AdoptOutcome, PublishOutcome, ResetOutcome, ResolveRefusal, Skill, Take};

#[cfg(test)]
mod home_root_tests;
#[cfg(test)]
mod testing;
