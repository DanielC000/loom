//! What the project routes touch outside the database: the archives and work directories of a project, the pre-purge snapshot
//! directory, and the gate registry the delete refusals read.
//!
//! TS: `deleteProjectArchives` (sessions/transcript.ts 533), `deleteProjectWorkDir` (projects/work-dir.ts 54),
//! `removeDirWithCleanRetry` (git/worktrees.ts 1969), `measureDirBytesBoundedAsync` and `isSingleProjectSegmentUnderRoot` (paths.ts).
//! All walks and removals run on the blocking pool (never the runtime) and are bounded.

#![allow(clippy::disallowed_methods, reason = "every filesystem call here runs on the blocking pool, never on the async runtime")]

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use loom_contract::config::host::sibling_of;
use loom_engine::{project_work_dir, ProjectIdRefused};

use crate::project_validate::probe::RealProbe;
use crate::project_validate::PathProbe;

/// Where a project's directories live. Built once from the daemon's home and work root.
#[derive(Clone, Debug)]
pub struct ProjectDirs {
    pub home: PathBuf,
    /// `<dirname(home)>/<basename(home)>-worktrees`, where every task's worktree is cut.
    pub worktrees: PathBuf,
    pub db: PathBuf,
    pub archives: PathBuf,
    /// `<home>/workspaces`, the one base a new project directory may be made under (`WORKSPACE_ROOT`).
    pub workspaces: PathBuf,
    pub work: PathBuf,
    pub pre_purge: PathBuf,
}

impl ProjectDirs {
    pub fn under(home: &Path, work_root: &Path) -> Self {
        Self {
            home: home.to_path_buf(),
            worktrees: sibling_of(home, "-worktrees"),
            db: home.join(loom_store::DB_FILE),
            archives: home.join("archives"),
            workspaces: home.join("workspaces"),
            work: work_root.to_path_buf(),
            pre_purge: home.join("backups").join("pre-purge"),
        }
    }

    /// One project's work directory, spelled as the session env and the manager prompt spell it (`loom_engine::project_work_dir`), so a
    /// measure or a delete reaches the directory the daemon made, not the one a `..` in the root would walk the OS to.
    pub fn work_dir(&self, project_id: &str) -> Result<PathBuf, ProjectIdRefused> {
        project_work_dir(&self.work, project_id)
    }
}

/// Whether a gate is running or queued for a project. No gate exists in this build before the gate admission step, so the
/// default answers no; that step wires the real registry here (see `docs/cutover-notes.md`).
pub trait GateProbe: Send + Sync {
    fn busy(&self, project_id: &str) -> bool;
}

pub struct NoGates;

impl GateProbe for NoGates {
    fn busy(&self, _: &str) -> bool {
        false
    }
}

/// Tells a live session that its project's repo registry changed. Best effort: the write has already succeeded, so a failure is
/// logged and never reaches the caller. The session layer (P8-5) supplies the real one, which queues the note on the session's stdin.
pub trait RegistryNotifier: Send + Sync {
    fn nudge(&self, session_id: &str, note: &str) -> Result<(), String>;
}

pub struct NoNotifier;

impl RegistryNotifier for NoNotifier {
    fn nudge(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Clone)]
pub struct ProjectContext {
    pub dirs: ProjectDirs,
    pub gates: Arc<dyn GateProbe>,
    pub probe: Arc<dyn PathProbe>,
    pub notifier: Arc<dyn RegistryNotifier>,
}

impl ProjectContext {
    /// The real filesystem and git probe, and no session to nudge until the session layer is built.
    pub fn new(dirs: ProjectDirs, gates: Arc<dyn GateProbe>) -> Self {
        Self { dirs, gates, probe: Arc::new(RealProbe), notifier: Arc::new(NoNotifier) }
    }
}

const REMOVE_TIMEOUT: Duration = Duration::from_secs(600);
const REMOVE_ATTEMPTS: u32 = 3;
const REMOVE_RETRY_DELAY: Duration = Duration::from_millis(500);

/// `UUID_SHAPE_RE`: 8-4-4-4-12 hex digits, either case. Also what makes a project id a single path segment.
pub(crate) fn is_uuid_shape(id: &str) -> bool {
    let groups: Vec<&str> = id.split('-').collect();
    groups.len() == 5 && groups.iter().zip([8, 4, 4, 4, 12]).all(|(g, n)| g.len() == n && g.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Removal {
    Removed,
    /// The id is not UUID-shaped: nothing was touched.
    Refused,
    /// A removal that did not finish in time; it is never retried.
    Wedged,
    Failed(String),
}

/// Removes `<root>/<project_id>` (spelled by `project_work_dir`, so the work root's `..` folds as the TS `path.join` does; the archives root is
/// already folded), the whole directory, best effort: a clean failure is retried with a pause, a removal that
/// does not return within `timeout` is abandoned and never retried. A link at that name is removed, never followed.
pub(crate) async fn remove_project_dir(root: &Path, project_id: &str) -> Removal {
    remove_with(root, project_id, remove_directory, REMOVE_TIMEOUT, REMOVE_ATTEMPTS, REMOVE_RETRY_DELAY).await
}

/// The one production remover: `remove_dir_all` on the name as given, so a link at that name is unlinked, never followed.
pub(crate) fn remove_directory(dir: &Path) -> io::Result<()> {
    std::fs::remove_dir_all(dir)
}

async fn remove_with(
    root: &Path,
    project_id: &str,
    remove: impl Fn(&Path) -> io::Result<()> + Clone + Send + 'static,
    timeout: Duration,
    attempts: u32,
    delay: Duration,
) -> Removal {
    if !is_uuid_shape(project_id) {
        tracing::warn!(project_id, "project directory removal refused: the id is not UUID-shaped");
        return Removal::Refused;
    }
    let Ok(dir) = project_work_dir(root, project_id) else { return Removal::Refused };
    let mut last = String::new();
    for attempt in 1..=attempts {
        let (job_dir, job) = (dir.clone(), remove.clone());
        let task = tokio::task::spawn_blocking(move || match job(&job_dir) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        });
        match tokio::time::timeout(timeout, task).await {
            Err(_) => return Removal::Wedged,
            Ok(Err(joined)) => return Removal::Failed(joined.to_string()),
            Ok(Ok(Ok(()))) => return Removal::Removed,
            Ok(Ok(Err(e))) => last = e.to_string(),
        }
        if attempt < attempts {
            tokio::time::sleep(delay).await;
        }
    }
    Removal::Failed(last)
}

#[derive(Debug, PartialEq, Eq)]
pub struct DirUsage {
    pub bytes: u64,
    pub truncated: bool,
}

pub(crate) const MEASURE_MAX_ENTRIES: usize = 200_000;
pub(crate) const MEASURE_MAX_TIME: Duration = Duration::from_secs(3);

/// The bytes in one project's work directory, measured with the bounds the archive routes use. An id that names no directory measures nothing.
pub(crate) async fn measure_work_dir(dirs: &ProjectDirs, project_id: &str) -> DirUsage {
    match dirs.work_dir(project_id) {
        Ok(dir) => measure_dir(dir, MEASURE_MAX_ENTRIES, MEASURE_MAX_TIME).await,
        Err(_) => DirUsage { bytes: 0, truncated: false },
    }
}

/// Total file bytes under `dir`, stopping at `max_entries` entries or `max_time` and then reporting `truncated`. A link is
/// never followed; an unreadable entry counts for nothing.
pub(crate) async fn measure_dir(dir: PathBuf, max_entries: usize, max_time: Duration) -> DirUsage {
    tokio::task::spawn_blocking(move || measure_blocking(&dir, max_entries, max_time))
        .await
        .unwrap_or(DirUsage { bytes: 0, truncated: true })
}

fn measure_blocking(dir: &Path, max_entries: usize, max_time: Duration) -> DirUsage {
    let deadline = Instant::now() + max_time;
    let (mut bytes, mut seen) = (0u64, 0usize);
    let mut pending = vec![dir.to_path_buf()];
    while let Some(next) = pending.pop() {
        let Ok(list) = std::fs::read_dir(&next) else { continue };
        for entry in list.flatten() {
            if seen >= max_entries || Instant::now() > deadline {
                return DirUsage { bytes, truncated: true };
            }
            seen += 1;
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                pending.push(entry.path());
            } else if kind.is_file() {
                bytes += entry.metadata().map_or(0, |m| m.len());
            }
        }
    }
    DirUsage { bytes, truncated: false }
}

#[cfg(test)]
mod tests;
