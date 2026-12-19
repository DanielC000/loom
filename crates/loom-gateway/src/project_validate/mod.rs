//! The validators behind `POST /api/projects` and `PATCH /api/projects/{id}`, as pure functions over the RESULTS of filesystem and
//! git walks. A validator never touches the filesystem: it asks a `PathProbe`, and the gateway runs the whole validation on the blocking
//! pool with the real probe before the store write, never inside the store call. A fact the probe cannot give is a failed walk
//! (`false` / `None`), which every validator treats as a refusal or as "not a repository", never as a pass.
//!
//! TS: `projects/{repos,vault-path,rebind,create-input,reference-repos,deny-globs,foreign-repos,prompt-lint}.ts`, `vault/shared-roots.ts`.

pub mod create;
pub mod lists;
pub mod prompt_lint;
pub mod rebind;
pub mod repos;

/// The path, probe, vault-path and foreign-repo validators live in `loom-setup-host`, shared with the `loom-setup` tools: one implementation.
pub use loom_setup_host::project_validate::{foreign, paths, probe, vault_path, Host, PathProbe, WINDOWS};
