//! The isolated `git` the daemon runs against a repository whose `.git` a worker can write (the shared canonical checkout). TS: `canonicalGit`
//! (git/bounded.ts:2286, with `prepareCanonicalEnv`, `canonicalRaw`, `checkCommondirTrust`). Only what a read-only call such as `check-ignore` or
//! `rev-parse` relies on is ported; decision `eae46e99`, `docs/decisions/eae46e99-current-plan-kickoff.md`, lists every hardening as applied or
//! not applicable. Shaped so a future shared git crate can lift it: it reads no environment of its own (the caller passes the base environment).
//! @decision eae46e99 — a canonical call never runs through a bare `git`: replace refs, the commit graph, grafts and the shallow file are neutralised,
//! the discovery walk is bounded, and a `.git` that is not the plain directory git made is refused. Do not call `git` any other way on this path.
//! The one exception is `honouring_shallow`, opted into only by the deploy-staleness reader (`deploy_staleness/git.rs`): its advisory notice feeds no trust
//! or merge decision.

#![expect(
    clippy::disallowed_methods,
    reason = "runs a bounded child and reads its repository's `.git` shape; every caller is on the blocking pool"
)]

mod env;
mod merge_driver;
mod shape;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use loom_setup_host::{run_bounded, GitOutput, RunError};

pub use env::{canonical_env, canonical_env_honouring_shallow, EnvVars};

/// The `-c` pairs on every canonical command: replace refs and the commit graph are worker-writable, so neither is read; a porcelain `diff` never
/// rewrites the index to refresh its stat cache.
/// @decision d391f809 — never run a working-tree `diff --name-only/--name-status/--raw` through this: with `autoRefreshIndex=false` it lists every
/// stat-stale file as modified. Do not drop the pair, and do not set it or `GIT_OPTIONAL_LOCKS` at a call site.
const CANONICAL_CONFIG: [&str; 3] = ["core.useReplaceRefs=false", "core.commitGraph=false", "diff.autoRefreshIndex=false"];

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum GitError {
    /// Refused before any git process ran: nothing was changed and nothing was read.
    #[error("{0}")]
    Refusal(String),
    /// The call ran and failed, or could not run (no binary, a timeout).
    #[error("{0}")]
    Failed(String),
}

fn stdout_of(out: GitOutput) -> Result<String, GitError> {
    out.into_stdout().map_err(GitError::Failed)
}

fn failed(error: RunError, timeout: Duration) -> GitError {
    GitError::Failed(match error {
        RunError::Spawn(text) => format!("git could not start: {text}"),
        RunError::Wait(text) => format!("git could not be waited on: {text}"),
        RunError::Timeout => format!("git did not finish within {} ms", timeout.as_millis()),
        RunError::OutputTooLarge => "git wrote more than the output cap".to_owned(),
        RunError::DrainFailed => "git output could not be read".to_owned(),
    })
}

/// The canonical layer over the shared runner: exactly `env` (nothing inherited), the `CANONICAL_CONFIG` pairs first, then `prefix` and `tail`.
fn canonical_command(repo: &Path, env: &EnvVars, prefix: &[String], tail: &[&str]) -> Command {
    let mut command = Command::new("git");
    for pair in CANONICAL_CONFIG {
        command.args(["-c", pair]);
    }
    command.args(prefix).args(tail);
    isolate(&mut command, repo);
    command.envs(env.iter().map(|(k, v)| (k, v)));
    command
}

/// The child starts in `repo` with NOTHING inherited from the daemon: only the environment the caller then adds reaches it.
fn isolate(command: &mut Command, repo: &Path) {
    command.current_dir(repo).env_clear();
}

/// One repository's canonical git: every call is bounded by `timeout` and runs in the isolated environment.
pub struct CanonicalGit {
    repo: PathBuf,
    timeout: Duration,
    base_env: EnvVars,
    sentinel_dir: PathBuf,
    pin_toplevel: Option<String>,
    windows: bool,
    honour_shallow: bool,
}

impl CanonicalGit {
    /// `base_env` is the daemon's environment as `loom::env` read it; `sentinel_dir` is a Loom-controlled directory under which the fresh, never
    /// created graft and shallow sentinel paths are named.
    /// `pin_toplevel` is the repository's durable commondir-trust pin (the toplevel recorded when it was bound), if it has one: the shape check then
    /// consults it before anything else, as the reference does.
    pub fn new(repo: &Path, timeout: Duration, base_env: EnvVars, sentinel_dir: PathBuf, pin_toplevel: Option<String>) -> Self {
        Self { repo: repo.to_path_buf(), timeout, base_env, sentinel_dir, pin_toplevel, windows: cfg!(windows), honour_shallow: false }
    }

    /// Reads the checkout's OWN shallow file instead of neutralising it. Off by default and for every caller but the deploy-staleness reads: with the
    /// file hidden, `log` and `merge-base --is-ancestor` die on a shallow checkout ("Failed to traverse parents"). Replace refs, the commit graph and
    /// grafts stay neutralised. A planted shallow file can only truncate history, which turns an advisory notice into could-not-measure or an
    /// under-count; no trust or merge decision reads it, so a caller must never use this for one.
    pub fn honouring_shallow(mut self) -> Self {
        self.honour_shallow = true;
        self
    }

    fn env_for(&self, anchor: &Path) -> EnvVars {
        let build = if self.honour_shallow { canonical_env_honouring_shallow } else { canonical_env };
        build(&self.base_env, anchor, &self.sentinel_dir, self.windows)
    }

    /// `git <args>` in the repository, returning stdout. Like the reference's simple-git, a non-zero exit with nothing on stderr is a success
    /// with whatever stdout holds (`check-ignore` answers "not ignored" with exit 1 and no output).
    pub fn raw(&self, args: &[&str]) -> Result<String, GitError> {
        stdout_of(self.run(args)?)
    }

    /// `git <args>` in the repository with its exit code and both streams, for a caller that interprets the exit status itself.
    pub fn run(&self, args: &[&str]) -> Result<GitOutput, GitError> {
        shape::check(&self.repo, self.pin_toplevel.as_deref())?;
        let own_git = std::fs::symlink_metadata(self.repo.join(".git")).is_ok();
        let anchor = match &self.pin_toplevel {
            Some(pinned) if !own_git => Path::new(pinned),
            _ => self.repo.as_path(),
        };
        let env = self.env_for(anchor);
        let call = |prefix: &[String], tail: &[&str]| {
            run_bounded(canonical_command(&self.repo, &env, prefix, tail), self.timeout).map_err(|e| failed(e, self.timeout))
        };
        let mut prefix: Vec<String> = Vec::new();
        if merge_driver::can_run_merge_driver(args) {
            let names = merge_driver::configured_names(&stdout_of(call(&[], &["config", "-z", "--list"])?)?);
            prefix = merge_driver::blanking_prefix(&names, args)?;
            merge_driver::assert_none_live(&stdout_of(call(&prefix, &["config", "-z", "--list"])?)?, args)?;
        }
        call(&prefix, args)
    }

    /// `git status --porcelain -z --untracked-files=all` of a linked WORKTREE (the repository here is the worktree's own directory). The shape check
    /// of [`CanonicalGit::run`] is skipped on purpose: a linked worktree's `.git` is a pointer file, which that check refuses. What it still requires
    /// is a `.git` that exists, is not a link, and, when it is a directory, carries no `commondir` redirect. The call is the canonical layer (isolated environment, `GIT_OPTIONAL_LOCKS=0`, no replace refs) plus
    /// `core.fsmonitor=false`, because a worker can write the worktree's config and `status` would run a configured fsmonitor command. Only exit 0
    /// is an answer: git's own failure is an error, never an empty listing. TS: `scanWorktreeForNulFilledFiles`'s status call (git/worktrees.ts:1193).
    pub fn worktree_status_z(&self) -> Result<String, GitError> {
        let dot_git = self.repo.join(".git");
        match std::fs::symlink_metadata(&dot_git) {
            Ok(meta) if !meta.file_type().is_symlink() && !(meta.is_dir() && dot_git.join("commondir").exists()) => {}
            _ => return Err(GitError::Refusal(format!("worktree status: \"{}\" has no plain .git entry", self.repo.display()))),
        }
        let env = self.env_for(&self.repo);
        let prefix: Vec<String> = ["-c", "core.quotePath=false", "-c", "core.fsmonitor=false"].map(str::to_owned).to_vec();
        let command = canonical_command(&self.repo, &env, &prefix, &["status", "--porcelain", "-z", "--untracked-files=all"]);
        let out = run_bounded(command, self.timeout).map_err(|e| failed(e, self.timeout))?;
        match out.code {
            Some(0) => Ok(out.stdout),
            code => Err(GitError::Failed(format!("git status ended with {code:?}: {}", out.stderr.lines().next().unwrap_or("")))),
        }
    }
}

#[cfg(test)]
mod index_lock_tests;
#[cfg(test)]
pub(crate) mod tests;
