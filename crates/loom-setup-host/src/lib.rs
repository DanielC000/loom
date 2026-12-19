//! The host writes behind "create a brand-new project directory": the leaf rules, the exclusive `mkdir` under the workspace base, `git init`, the
//! decision-record seed and the rollback. TS: `setup/bootstrap.ts` and `git/reader.ts` `checkCommitIdentity`. Std only, blocking: every caller runs it
//! on the blocking pool. The REST route and the `loom-setup` tool both build on it, so there is one confinement rule.

#![allow(
    clippy::disallowed_methods,
    reason = "this crate IS the blocking host layer; callers run it on the blocking pool, never on the async runtime"
)]

mod bootstrap;
mod git;
pub mod project_validate;
mod target;

pub use bootstrap::{bootstrap_project_dir, ensure_vault_root, remove_created, DECISION_RECORD_README};
pub use git::{
    check_commit_identity, commit_identity_host_warning, git_init, origin_host, run_bounded, Git, GitOutput, RealGit, RunError,
    GIT_TIMEOUT, SCRUBBED_GIT_ENV,
};
pub use target::{project_init_leaf, resolve_project_init_target, slugify_project_dir};
