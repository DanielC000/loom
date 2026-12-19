//! The opt-in per-project "current plan" block (`orchestration.kickoffPlanFile`): a file in the PRIMARY repo's canonical working tree, read at send time
//! and injected at session-start boundaries. TS: `sessions/current-plan.ts` (`resolveCurrentPlanBlock`, `readPlanBlock`); the text rules are
//! `loom_contract::current_plan`. This module is the read-time half of the trust model: the path is read INTO an agent prompt, so it is confined here.
//! It never fails a spawn: every refusal is a one-line `unavailable` note, and an unset key is `None`, so the caller's text stays byte-identical.
//! @decision eae46e99 — confinement is by realpath of the root AND of the file, then regular file, link count 1, not git-ignored, and an identity
//! check through the open handle. A hardlink or a swapped path is refused, never read. Delivery wiring belongs to the cards named in the cutover notes.

#![expect(clippy::disallowed_methods, reason = "synchronous reads of one file; the whole read runs on the blocking pool")]

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use loom_contract::current_plan::{assemble_block, path_problem, unavailable_note, PlanRead, Unavailable, READ_CAP_BYTES};
use loom_contract::project::Project;
use loom_engine::real_path;
use loom_pty::{file_stat, handle_stat, FileStat};
use loom_store::Store;

use crate::canonical_git::{CanonicalGit, EnvVars, GitError};

const GIT_BOUND: Duration = Duration::from_secs(10);
/// The whole resolve, past which the plan is `unreadable`. The git calls are up to four processes (two driver enumerations, the check, the HEAD read)
/// of `GIT_BOUND` each, so 40 s in the worst case: this outer bound is the shorter one, and the plan then fails closed.
const RESOLVE_BOUND: Duration = Duration::from_secs(25);

/// What the plan read needs from git; the real one is the isolated canonical git.
pub trait PlanGit {
    fn is_ignored(&self, rel_forward: &str) -> Result<bool, GitError>;
    fn head(&self) -> Option<String>;
}

impl PlanGit for CanonicalGit {
    /// `git check-ignore -- <path>`: exit 0 is ignored; exit 1 with NOTHING on stderr is not ignored. Any other exit, or an exit 1 that said something
    /// (git warns and exits 1 for an unreadable `.gitignore`, and exits 128 for an unreadable `.git/info/exclude`), is unknown and so an error: the reference's
    /// simple-git throws on a non-zero exit with any stderr. No exit code at all (a signal) is an error too, stricter than simple-git, which succeeds.
    fn is_ignored(&self, rel_forward: &str) -> Result<bool, GitError> {
        let ran = self.run(&["check-ignore", "--", rel_forward])?;
        match (ran.code, ran.stderr.is_empty()) {
            (Some(0), _) => Ok(true),
            (Some(1), true) => Ok(false),
            (code, _) => {
                Err(GitError::Failed(format!("git check-ignore ended with {code:?}: {}", ran.stderr.lines().next().unwrap_or(""))))
            }
        }
    }

    fn head(&self) -> Option<String> {
        let out = self.raw(&["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]).ok()?;
        let lines: Vec<&str> = out.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
        let [sha, reference] = lines.as_slice() else { return None };
        let hex = (40..=64).contains(&sha.len()) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let known_ref = *reference == "HEAD" || reference.strip_prefix("refs/heads/").is_some_and(|b| !b.is_empty());
        (hex && known_ref).then(|| sha.chars().take(8).collect())
    }
}

/// The daemon-side inputs of a plan read, built once from the environment `loom::env` read.
pub struct PlanEnv {
    /// The daemon's full inherited environment as `loom::env` read it.
    pub base_env: EnvVars,
    /// The absolute `<LOOM_HOME>/tmp/git-sentinel`, under which the fresh graft and shallow sentinel paths are named.
    pub sentinel_dir: PathBuf,
    /// Where the repository's commondir-trust pin is read from.
    pub store: Store,
}

/// The configured path, or `None` when the key is unset, empty or not a string.
fn configured_path(project: &Project) -> Option<String> {
    project.config.pointer("/orchestration/kickoffPlanFile")?.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// The framed block for `project`, or `None` when `orchestration.kickoffPlanFile` is unset. ALWAYS the primary repo, never a session's worktree.
/// Async only so a caller awaits it before its synchronous spawn window; the read itself runs on the blocking pool.
pub async fn resolve_current_plan_block(project: &Project, env: &PlanEnv) -> Option<String> {
    let rel = configured_path(project)?;
    let unreadable = || unavailable_note(&rel, Unavailable::Unreadable);
    let resolve = async {
        let pin = env.store.commondir_pin(project.repo_path.clone()).await.ok()?.map(|pin| pin.toplevel);
        let (repo, base_env, sentinel_dir, job_rel) =
            (PathBuf::from(&project.repo_path), env.base_env.clone(), env.sentinel_dir.clone(), rel.clone());
        tokio::task::spawn_blocking(move || {
            let root = real_path(&repo).ok()?;
            let git = CanonicalGit::new(&root, GIT_BOUND, base_env, sentinel_dir, pin);
            Some(read_plan_block(&root, &job_rel, &git))
        })
        .await
        .ok()?
    };
    Some(tokio::time::timeout(RESOLVE_BOUND, resolve).await.ok().flatten().unwrap_or_else(unreadable))
}

fn is_inside(root: &Path, target: &Path) -> bool {
    let fold = |p: &Path| {
        let text = p.to_string_lossy().into_owned();
        if cfg!(windows) {
            text.to_lowercase()
        } else {
            text
        }
    };
    let (root, target) = (fold(root), fold(target));
    target == root || target.starts_with(&format!("{}{}", root.trim_end_matches(std::path::MAIN_SEPARATOR), std::path::MAIN_SEPARATOR))
}

fn has_dot_git(rel: &Path) -> bool {
    rel.components().any(|c| c.as_os_str().to_string_lossy().to_lowercase() == ".git")
}

/// `path.resolve(root, rel)` for a relative `rel` with no `..`: the normal components appended to the root.
fn lexical_join(root: &Path, rel: &str) -> PathBuf {
    let mut out = root.to_path_buf();
    out.extend(Path::new(rel).components().filter(|c| matches!(c, std::path::Component::Normal(_))));
    out
}

/// Blocking. The whole confinement and read; the returned text is always a framed block or an `unavailable` note.
pub fn read_plan_block(repo: &Path, rel: &str, git: &dyn PlanGit) -> String {
    match read_plan(repo, rel, git) {
        Ok(block) => block,
        Err(class) => unavailable_note(rel, class),
    }
}

fn read_plan(repo: &Path, rel: &str, git: &dyn PlanGit) -> Result<String, Unavailable> {
    use Unavailable::{Hardlinked, Ignored, Missing, NotAFile, OutsideRepo, Unreadable};
    if path_problem(rel).is_some() {
        return Err(OutsideRepo);
    }
    let root = real_path(repo).map_err(|_| Unreadable)?;
    let joined = lexical_join(&root, rel);
    if !is_inside(&root, &joined) {
        return Err(OutsideRepo);
    }
    let file_real = real_path(&joined).map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { Missing } else { Unreadable })?;
    if !is_inside(&root, &file_real) {
        return Err(OutsideRepo);
    }
    let rel_real = file_real.strip_prefix(&root).map_err(|_| OutsideRepo)?;
    if has_dot_git(rel_real) {
        return Err(OutsideRepo);
    }
    if !std::fs::metadata(&file_real).map_err(|_| Unreadable)?.is_file() {
        return Err(NotAFile);
    }
    let before = file_stat(&file_real).map_err(|_| Unreadable)?;
    if before.nlink > 1 {
        return Err(Hardlinked);
    }
    if !is_comparable(&before) {
        return Err(Unreadable);
    }
    let rel_forward = rel_real.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
    if git.is_ignored(&rel_forward).map_err(|_| Unreadable)? {
        return Err(Ignored);
    }
    let (text, oversize) = open_and_read(&file_real, &before, &root)?;
    let head = git.head().unwrap_or_else(|| "unknown".to_owned());
    let mtime_iso = loom_session::text::iso_8601(before.mtime_ms);
    Ok(assemble_block(&PlanRead { rel, mtime_iso: &mtime_iso, head: &head, text: &text, oversize }))
}

/// A (0,0) identity (a volume that reports no serial or file index: SMB, FAT, some ReFS) would make every file equal to every other.
fn is_comparable(stat: &FileStat) -> bool {
    stat.identity.dev != 0 || stat.identity.ino != 0
}

/// Opens `path` without ever waiting on it: a FIFO swapped in after the regular-file check would otherwise block the open for ever. The flag is
/// left set; a read of a regular file is never non-blocking.
fn open_nonblocking(path: &Path) -> std::io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    options.open(path)
}

/// Open `path` and read at most the byte cap, refusing a file that is not the one `before` described: a path swapped between the stat and the
/// open, or a file that gained a link, is never read. After the open the path is resolved AGAIN: it must still be inside `root`, with no `.git`
/// segment, and name the file this handle is, so a directory swapped for a link in between is caught too.
fn open_and_read(path: &Path, before: &FileStat, root: &Path) -> Result<(String, bool), Unavailable> {
    let mut file = open_nonblocking(path).map_err(|_| Unavailable::Unreadable)?;
    let at_open = handle_stat(&file).map_err(|_| Unavailable::Unreadable)?;
    let meta = file.metadata().map_err(|_| Unavailable::Unreadable)?;
    if !meta.is_file() || at_open.identity != before.identity || at_open.nlink > 1 {
        return Err(Unavailable::Hardlinked);
    }
    if !is_comparable(&at_open) {
        return Err(Unavailable::Unreadable);
    }
    let again = real_path(path).map_err(|_| Unavailable::Unreadable)?;
    let still_inside = again.strip_prefix(root).is_ok_and(|rel| is_inside(root, &again) && !has_dot_git(rel));
    if !still_inside {
        return Err(Unavailable::OutsideRepo);
    }
    if file_stat(&again).map_err(|_| Unavailable::Unreadable)?.identity != at_open.identity {
        return Err(Unavailable::Hardlinked);
    }
    let total = meta.len();
    let mut bytes = Vec::new();
    file.by_ref().take(total.min(READ_CAP_BYTES)).read_to_end(&mut bytes).map_err(|_| Unavailable::Unreadable)?;
    let oversize = total > READ_CAP_BYTES;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if oversize && text.ends_with('\u{fffd}') {
        text.pop();
    }
    Ok((text, oversize))
}

#[cfg(test)]
mod tests;
