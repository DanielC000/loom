//! The staleness computation over a git-read seam, so the production reader and a test's fake answer the same questions. It never fails: a read that
//! fails is an `Unavailable { CouldNotMeasure }` answer, never a stale or clean claim.

use std::future::Future;
use std::path::Path;
use std::pin::Pin;

use super::{DeployStaleness, Measured, ReasonKind};

/// Paths whose commits need a rebuild and restart of the daemon.
pub const RESTART_RELEVANT_PATHSPECS: [&str; 3] = ["crates", "Cargo.toml", "Cargo.lock"];
const UNIT_SEP: char = '\u{1f}';

/// A failed git read: the exit status when git ran and exited non-zero, and what it said.
#[derive(Debug, Clone)]
pub struct GitReadError {
    pub exit_status: Option<i32>,
    pub message: String,
}

pub type ReadFuture<'a> = Pin<Box<dyn Future<Output = Result<String, GitReadError>> + Send + 'a>>;

/// One read-only `git -C <repo> <args>`: its stdout.
pub trait GitReader: Send + Sync {
    fn read<'a>(&'a self, repo: &'a Path, args: Vec<String>) -> ReadFuture<'a>;
}

/// What the running process knows about itself, resolved by the caller.
pub struct BuiltFacts {
    /// The commit compiled into the running binary; `None` for a build outside a checkout.
    pub built_sha: Option<String>,
    /// The executable on disk was replaced after this process started (a restart would pick it up).
    pub exe_replaced_after_start: bool,
}

fn args(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| (*part).to_owned()).collect()
}

fn unavailable(reason: impl Into<String>) -> DeployStaleness {
    DeployStaleness::Unavailable { reason: reason.into(), kind: ReasonKind::CouldNotMeasure }
}

fn with_paths(mut head: Vec<String>) -> Vec<String> {
    head.push("--".to_owned());
    head.extend(RESTART_RELEVANT_PATHSPECS.iter().map(|path| (*path).to_owned()));
    head
}

/// A full hex object name: the only shape that is ever put on a git command line as a revision.
fn is_full_sha(text: &str) -> bool {
    (40..=64).contains(&text.len()) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Counts the daemon-relevant commits HEAD carries that the running build was not made from. HEAD is read once, and every later read names that
/// sha, so a commit landing mid-read cannot make the answers disagree (TS `deploy-staleness.ts:773-776` names the sha too). The ancestry and history
/// reads run together; a failure is reported in this order: HEAD, ancestry, history.
pub async fn compute(git: &dyn GitReader, repo: &Path, facts: &BuiltFacts) -> DeployStaleness {
    let Some(built) = facts.built_sha.as_deref().filter(|sha| is_full_sha(sha)) else {
        return unavailable(
            "no usable commit sha is compiled into this binary (git was absent, or the tree was no checkout, when it was built), so it cannot be compared with mainline",
        );
    };
    let head = match git.read(repo, args(&["log", "-1", "--no-show-signature", &format!("--pretty=%H{UNIT_SEP}%cI")])).await {
        Ok(out) => out,
        Err(error) => return unavailable(format!("could not read mainline HEAD: {}", error.message)),
    };
    let (mainline_head_sha, mainline_head_date) = match head.trim().split_once(UNIT_SEP) {
        Some((sha, date)) if is_full_sha(sha) => (sha.to_owned(), date.to_owned()),
        Some((sha, _)) if !sha.is_empty() => return unavailable("git log returned a mainline HEAD that is not a commit sha"),
        _ => return unavailable("git log returned no HEAD commit (a commitless repo?)"),
    };
    let range = format!("{built}..{mainline_head_sha}");
    let (ancestry, history) = tokio::join!(
        git.read(repo, args(&["merge-base", "--is-ancestor", built, &mainline_head_sha])),
        git.read(repo, with_paths(args(&["rev-list", "--count", &range]))),
    );
    let is_ancestor = match ancestry {
        Ok(_) => true,
        Err(GitReadError { exit_status: Some(1), .. }) => false,
        Err(error) => {
            return unavailable(format!("could not tell whether the running build is an ancestor of mainline HEAD: {}", error.message))
        }
    };
    let commits_behind = match history.as_ref().map(|out| out.trim().parse::<u64>()) {
        Ok(Ok(count)) => count,
        Ok(Err(_)) => return unavailable("git rev-list returned no commit count"),
        Err(error) => return unavailable(format!("could not read the daemon source commit history: {}", error.message)),
    };
    let shipped_tree_identical = !is_ancestor && commits_behind > 0 && shipped_paths_identical(git, repo, built, &mainline_head_sha).await;
    DeployStaleness::Measured(Measured {
        stale: commits_behind > 0 && !shipped_tree_identical,
        commits_behind,
        mainline_head_sha,
        mainline_head_date,
        dist_ahead_of_process: facts.exe_replaced_after_start,
        built_sha: built.to_owned(),
    })
}

/// A build from a commit that is not an ancestor of HEAD (a worktree's own merge commit, later squashed onto mainline) is not stale when the shipped
/// paths do not differ. An unreadable diff proves nothing, so the commit count stands.
async fn shipped_paths_identical(git: &dyn GitReader, repo: &Path, built: &str, head: &str) -> bool {
    let diff = git.read(repo, with_paths(args(&["diff", "--name-only", built, head]))).await;
    matches!(diff, Ok(out) if out.trim().is_empty())
}
