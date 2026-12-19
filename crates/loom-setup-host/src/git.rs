//! The setup layer over the one bounded git runner ([`run`]): the `Git` seam, the real child with its repository-selector scrub, `git init` and the
//! commit-identity advisory.

mod run;

use std::ffi::OsString;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

pub use run::{run_bounded, GitOutput, RunError};

/// The bound on one `git` call (`GIT_READER_TIMEOUT_MS`, `GIT_INIT_TIMEOUT_MS`).
pub const GIT_TIMEOUT: Duration = Duration::from_secs(15);

/// The variables that would point git at another repository than the directory asked about.
pub const SCRUBBED_GIT_ENV: [&str; 6] =
    ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY"];

/// One git call in `dir`. `Err` is a call that could not finish (no binary, a timeout); a non-zero exit is an `Ok` the caller reads.
pub trait Git: Send + Sync {
    fn run(&self, dir: &Path, args: &[&str]) -> Result<GitOutput, String>;
}

/// The bounded runner every setup call uses: the bare `git` on `PATH` with the `GIT_*` repository selectors scrubbed and prompts off. No canonical
/// hardening. DECLARED DEVIATION: the TS setup calls (`git/reader.ts`, a plain bounded simple-git) get no environment of their own, so this scrub is
/// Rust's own, and `GIT_TERMINAL_PROMPT=0` is inert (stdin is null and no setup call reaches a remote).
pub struct RealGit {
    program: OsString,
    timeout: Duration,
}

impl RealGit {
    pub fn new() -> Self {
        Self { program: "git".into(), timeout: GIT_TIMEOUT }
    }

    /// Another program under another bound: the seam a test uses to drive the timeout path with a process that does not exit.
    pub fn with(program: impl Into<OsString>, timeout: Duration) -> Self {
        Self { program: program.into(), timeout }
    }

    fn command(&self, dir: &Path, args: &[&str]) -> Command {
        let mut command = Command::new(&self.program);
        command.args(args).current_dir(dir).env("GIT_TERMINAL_PROMPT", "0");
        for name in SCRUBBED_GIT_ENV {
            command.env_remove(name);
        }
        command
    }
}

impl Default for RealGit {
    fn default() -> Self {
        Self::new()
    }
}

impl Git for RealGit {
    fn run(&self, dir: &Path, args: &[&str]) -> Result<GitOutput, String> {
        run_bounded(self.command(dir, args), self.timeout).map_err(|e| match e {
            RunError::Spawn(text) | RunError::Wait(text) => text,
            RunError::OutputTooLarge => format!("git {} wrote more than the output cap", args.first().copied().unwrap_or("")),
            RunError::DrainFailed => format!("git {} output could not be read", args.first().copied().unwrap_or("")),
            RunError::Timeout => {
                format!("git {} exceeded {}ms (hung git child?)", args.first().copied().unwrap_or(""), self.timeout.as_millis())
            }
        })
    }
}

/// `git init` in `dir`. The error is what simple-git reports: stdout then stderr, untrimmed, when git exits non-zero with something on stderr. A
/// non-zero exit with an empty stderr is a success to simple-git; here it fails closed.
pub fn git_init(git: &dyn Git, dir: &Path) -> Result<(), String> {
    let out = git.run(dir, &["init"])?;
    if out.code == Some(0) {
        return Ok(());
    }
    if out.stderr.is_empty() {
        return Err(format!("git init exited with {:?}", out.code));
    }
    Err(format!("{}{}", out.stdout, out.stderr))
}

const IDENTITY_MISSING: &str =
    "no commit identity is configured for this repository (git user.name / user.email) — commits here will fail until one is set.";
const IDENTITY_UNRESOLVED: &str = "could not resolve a commit identity for this repository (not a git repo, or git is unavailable).";

/// One `git config <key>` value, trimmed; `None` when unset (git exits 1) or blank. Any other failure is an `Err`.
fn config_value(git: &dyn Git, dir: &Path, key: &str) -> Result<Option<String>, String> {
    let out = git.run(dir, &["config", key])?;
    match out.code {
        Some(0) => Ok(Some(out.stdout.trim().to_owned()).filter(|v| !v.is_empty())),
        Some(1) => Ok(None),
        other => Err(format!("git config {key} exited with {other:?}")),
    }
}

/// `[^@/]+@` at the start of `s`: the user part of a URL or scp-like address, and what follows it. `None` when there is no such part.
fn strip_user(s: &str) -> Option<&str> {
    let at = s.find('@').filter(|&at| at > 0)?;
    (!s[..at].contains('/')).then(|| &s[at + 1..])
}

/// `[^:/]+` at the start of `s`: a host, up to the next `:` or `/`. `needs_colon` is the scp-like form, where a `:` must follow.
fn host_prefix(s: &str, needs_colon: bool) -> Option<&str> {
    let end = s.find([':', '/']).unwrap_or(s.len());
    let followed = !needs_colon || s[end..].starts_with(':');
    (end > 0 && followed).then(|| &s[..end])
}

fn has_scheme(url: &str) -> bool {
    let Some((scheme, _)) = url.split_once("://") else { return false };
    let mut chars = scheme.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

/// `originHost` (git/writer.ts 296): the lower-cased host of an `origin` URL in a scheme form (`https://h/o/r`, `ssh://git@h:22/o/r`) or the scp-like
/// shorthand (`git@h:o/r`), or `None` when none parses.
pub fn origin_host(url: &str) -> Option<String> {
    let url = url.trim();
    let host = if has_scheme(url) {
        let rest = url.split_once("://").map_or("", |(_, rest)| rest);
        strip_user(rest).and_then(|after| host_prefix(after, false)).or_else(|| host_prefix(rest, false))
    } else {
        strip_user(url).and_then(|after| host_prefix(after, true)).or_else(|| host_prefix(url, true))
    };
    host.map(str::to_lowercase)
}

const GITHUB_NOREPLY_SUFFIX: &str = "@users.noreply.github.com";

/// `commitIdentityHostWarning` (git/writer.ts 321): the advisory when a commit identity is wrong for its origin host: a GitHub noreply address on a
/// self-hosted origin (unroutable there) or a real address on GitHub (a leakable email being published).
pub fn commit_identity_host_warning(host: Option<&str>, email: Option<&str>) -> Option<String> {
    let (host, email) = (host.filter(|h| !h.is_empty())?, email?.trim().to_lowercase());
    if email.is_empty() {
        return None;
    }
    let github = host == "github.com" || host.ends_with(".github.com");
    let noreply = email.ends_with(GITHUB_NOREPLY_SUFFIX);
    match (github, noreply) {
        (false, true) => Some(format!(
            "Commit identity {email} is a GitHub noreply address, but origin ({host}) is self-hosted — this email is unroutable there. Consider a real identity for this remote."
        )),
        (true, false) => Some(format!(
            "Commit identity {email} is a real address being published to GitHub ({host}) — consider a @users.noreply.github.com identity to avoid leaking it."
        )),
        _ => None,
    }
}

/// The host of `origin`, or `None` when the repository has none or git cannot say.
fn origin_host_of(git: &dyn Git, dir: &Path) -> Option<String> {
    let out = git.run(dir, &["remote", "get-url", "origin"]).ok()?;
    if out.code == Some(0) {
        origin_host(&out.stdout)
    } else {
        None
    }
}

/// `checkCommitIdentity` (git/reader.ts 91): the advisory when `user.name` or `user.email` does not resolve, or, when both do, when the identity is
/// wrong for the `origin` host; `None` otherwise. Never fails the caller.
pub fn check_commit_identity(git: &dyn Git, dir: &Path) -> Option<String> {
    let (name, email) = match (config_value(git, dir, "user.name"), config_value(git, dir, "user.email")) {
        (Ok(name), Ok(email)) => (name, email),
        _ => return Some(IDENTITY_UNRESOLVED.to_owned()),
    };
    let (Some(_), Some(email)) = (name, email) else { return Some(IDENTITY_MISSING.to_owned()) };
    commit_identity_host_warning(origin_host_of(git, dir).as_deref(), Some(&email))
}

#[cfg(test)]
mod tests;
