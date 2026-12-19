//! The path, vault-path and foreign-repo validators behind the project routes and the `loom-setup` project tools, as pure functions over the RESULTS
//! of filesystem and git walks. A validator never touches the filesystem: it asks a `PathProbe`, and callers run the whole validation on the
//! blocking pool with the real probe before the store write, never inside the store call. A fact the probe cannot give is a failed walk
//! (`false` / `None`), which every validator treats as a refusal or as "not a repository", never as a pass.
//!
//! TS: `projects/{repos,vault-path,foreign-repos}.ts`, `vault/shared-roots.ts`.

pub mod foreign;
pub mod paths;
pub mod probe;
pub mod vault_path;

pub use probe::PathProbe;

/// What a validator needs from the host besides walks: the user's home, for `~`.
#[derive(Debug, Clone, Copy)]
pub struct Host<'a> {
    pub home: &'a str,
}

pub const WINDOWS: bool = cfg!(windows);
