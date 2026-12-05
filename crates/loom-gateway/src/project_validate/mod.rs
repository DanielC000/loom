//! The validators behind `POST /api/projects` and `PATCH /api/projects/{id}`, as pure functions over the RESULTS of filesystem and
//! git walks. A validator never touches the filesystem: it asks a `PathProbe`, and the gateway runs the whole validation on the blocking
//! pool with the real probe before the store write, never inside the store call. A fact the probe cannot give is a failed walk
//! (`false` / `None`), which every validator treats as a refusal or as "not a repository", never as a pass.
//!
//! TS: `projects/{repos,vault-path,rebind,create-input,reference-repos,deny-globs,foreign-repos,prompt-lint}.ts`, `vault/shared-roots.ts`.

pub mod create;
pub mod foreign;
pub mod lists;
pub mod paths;
pub mod probe;
pub mod prompt_lint;
pub mod rebind;
pub mod repos;
pub mod vault_path;

pub use probe::PathProbe;

/// What a validator needs from the host besides walks: the user's home, for `~`.
#[derive(Debug, Clone, Copy)]
pub struct Host<'a> {
    pub home: &'a str,
}

pub(crate) const WINDOWS: bool = cfg!(windows);
