//! The production git reader: each read is one call of the isolated canonical git (`crate::canonical_git`) on the blocking pool, so a read of the
//! checkout the daemon runs from gets the same hardening as every other daemon git call: nothing inherited (no `GIT_DIR` and friends), replace refs,
//! the commit graph and grafts neutralised, no optional lock, a bounded discovery walk, and a child that is killed and reaped past its bound. The one
//! exception is the shallow file: the checkout's own is honoured (`CanonicalGit::honouring_shallow`), because hiding it makes `log` and `merge-base`
//! fail on every shallow checkout. TS: `runGitAsync` (`deploy-staleness.ts:881`), which runs a bare `git -C` with the daemon's own environment;
//! running it through the canonical layer is an improvement over TS, not parity.
//! @decision eae46e99 — never call `git` any other way on this path.

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::compute::{GitReadError, GitReader, ReadFuture};
use crate::canonical_git::{CanonicalGit, EnvVars};

/// A wedged git must not hold a manager's start forever; it does not block anything else while it waits.
const READ_BOUND: Duration = Duration::from_secs(10);

pub struct CanonicalReader {
    base_env: EnvVars,
    sentinel_dir: PathBuf,
    bound: Duration,
}

impl CanonicalReader {
    /// `base_env` is the daemon's environment as `loom::env` read it; `sentinel_dir` is the Loom-controlled folder the graft and shallow sentinels are
    /// named under.
    pub fn new(base_env: EnvVars, sentinel_dir: PathBuf) -> Self {
        Self { base_env, sentinel_dir, bound: READ_BOUND }
    }

    #[cfg(test)]
    pub(crate) fn with_bound(mut self, bound: Duration) -> Self {
        self.bound = bound;
        self
    }
}

fn failed(message: String) -> GitReadError {
    GitReadError { exit_status: None, message }
}

impl GitReader for CanonicalReader {
    fn read<'a>(&'a self, repo: &'a Path, args: Vec<String>) -> ReadFuture<'a> {
        let git = CanonicalGit::new(repo, self.bound, self.base_env.clone(), self.sentinel_dir.clone(), None).honouring_shallow();
        Box::pin(async move {
            let ran = tokio::task::spawn_blocking(move || {
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                git.run(&args)
            })
            .await
            .map_err(|error| failed(format!("the git read did not finish: {error}")))?
            .map_err(|error| failed(error.to_string()))?;
            match ran.code {
                Some(0) => Ok(ran.stdout),
                code => Err(GitReadError {
                    exit_status: code,
                    message: ran.stderr.lines().next().unwrap_or("git exited with an error").chars().take(400).collect(),
                }),
            }
        })
    }
}
