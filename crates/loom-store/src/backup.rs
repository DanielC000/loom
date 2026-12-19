//! Online snapshots of the live database.
//!
//! TS: `orchestration/db-backup.ts` (`takeBackup`, `rotateBackups`, `snapshotFilename`). The snapshot runs on its own
//! short-lived READ-ONLY connection through SQLite's backup API, never on the daemon's writer connection and never as
//! a file copy: a copy of an open WAL database can miss the committed data still in the log. A read-only reader never
//! blocks the writer, and a transaction the writer holds open is simply not part of the snapshot.
//!
//! Every path is best-effort: a failure is logged and answers `None`, it never fails boot or a restart. The blocking job is
//! bounded by `BACKUP_TIMEOUT` (rulebook 16): a job that has not finished is abandoned and logged, and it cannot be
//! cancelled, so it keeps its blocking-pool thread until the filesystem call returns. `FsBudget` (the budget that would
//! hold its slot) does not exist yet; when it does this job takes a slot from it.
//!
//! Scheduling is the caller's: the boot snapshot and the periodic ticker (`backup_watcher`) take the retention count from the
//! resolved `backup.keep`; the pre-restart snapshot joins with the restart step. The pre-purge variant (`keep = 0`, its own
//! directory, never rotated) is `take_pre_purge_backup`.

#![allow(clippy::disallowed_methods, reason = "every function here runs on a blocking thread, never on the async runtime")]

use std::mem::ManuallyDrop;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use loom_sqlite_handle::OpenedDb;
use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags};

use crate::error::{BootGuard, GuardRefused, HomeAssert, OpenedCheck};
use crate::home_job::{run_in_home, HomeJobError};
use crate::time::iso_now;
use crate::StoreError;

/// Wall-clock bound on one snapshot plus its rotation.
const BACKUP_TIMEOUT: Duration = Duration::from_secs(600);
/// The stage asserted before the destination directory is touched.
const FIRST_STAGE: &str = "the backup";
const BUSY_RETRIES: u32 = 50;
const BUSY_PAUSE: Duration = Duration::from_millis(100);
const SNAPSHOT_PREFIX: &str = "loom-";
const SNAPSHOT_SUFFIX: &str = ".db";
const PARTIAL_PREFIX: &str = ".partial-";
const PARTIAL_SUFFIX: &str = ".tmp";
/// What SQLite leaves beside a copy that was cut: the rollback journal of the default mode, and the write-ahead files of any other.
const PARTIAL_COMPANIONS: [&str; 4] = ["", "-journal", "-wal", "-shm"];

/// Windows-safe name from an ISO timestamp (`:` is illegal in a Windows file name).
pub fn snapshot_filename(iso: &str) -> String {
    format!("{SNAPSHOT_PREFIX}{}{SNAPSHOT_SUFFIX}", iso.replace(':', "-"))
}

/// Where a snapshot is written until it is complete: a name no `loom-*.db` match sees, so a partial file (a failed or
/// abandoned job) never counts toward `keep` and is never mistaken for a snapshot. Only a finished copy is renamed.
fn partial_filename(iso: &str) -> String {
    format!("{PARTIAL_PREFIX}{}{PARTIAL_SUFFIX}", iso.replace(':', "-"))
}

/// One snapshot of `src` into `dest_dir`, then rotation down to the newest `keep`, for a write under the running daemon's home. It runs as a
/// `run_in_home` job: `home` is asserted at "the backup" first, and again at "the backup source opened" (the opened-file check) and "the backup
/// source", so a snapshot of a swapped home neither copies nor rotates. The job holds a share of the home claim and `hold`; `BACKUP_TIMEOUT` abandons
/// the wait, never the job, so an abandoned job keeps both until it returns. `Ok(None)` on a fresh install (no database yet), on any failure and on a
/// timeout; `Err` on a refusal (logged once, here) and on a job that panicked or was cancelled (a panic is logged by `run_in_home`).
/// @decision a2a7ad2a — every backup under the home goes through this; the boot snapshot alone uses `take_backup_guarded` (clippy refuses the rest).
pub async fn take_backup_for_home(
    home: Arc<dyn HomeAssert>,
    src: PathBuf,
    dest_dir: PathBuf,
    keep: i64,
    reason: &'static str,
    hold: impl Send + 'static,
) -> Result<Option<PathBuf>, HomeJobError> {
    take_backup_for_home_within(BACKUP_TIMEOUT, home, Target { src, dest_dir, keep, reason }, hold).await
}

async fn take_backup_for_home_within(
    limit: Duration,
    home: Arc<dyn HomeAssert>,
    target: Target,
    hold: impl Send + 'static,
) -> Result<Option<PathBuf>, HomeJobError> {
    let Target { src, dest_dir, keep, reason } = target;
    let iso = iso_now();
    let job = run_in_home(home, FIRST_STAGE, move |home| {
        let _hold = hold;
        let (guard, opened) = (home.clone(), home);
        let guard_at = move |stage: &'static str| guard.assert(stage);
        let opened_at = move |stage: &'static str, db: &OpenedDb<'_>| opened.assert_opened(stage, db);
        snapshot_asserted(&src, &dest_dir, keep, reason, &iso, &guard_at, &opened_at)
    });
    let taken = match tokio::time::timeout(limit, job).await {
        Ok(Ok(taken)) => taken.map_err(HomeJobError::Refused),
        Ok(Err(failed)) => Err(failed),
        Err(_) => {
            tracing::warn!(reason, limit_s = limit.as_secs(), "database backup did not finish in time; abandoned, continuing");
            return Ok(None);
        }
    };
    if let Err(HomeJobError::Refused(refused)) = &taken {
        tracing::warn!(reason, "[backup] snapshot refused, nothing was copied or rotated: {refused}");
    }
    taken
}

/// A snapshot for the boot, with `guard` called at "the backup" (before the first write: the destination directory) and at "the backup
/// source" (right after the source is opened, before the destination file is created or a page copied). A refusal is the only `Err`: every other
/// failure is still a logged `None`. A refusal that lands after `BACKUP_TIMEOUT` fired is lost here (the job is abandoned and `None` returned); the
/// next stage's assertion refuses the same swap. @decision 86dda757 — the source handle a refusal leaves behind is never closed (`ManuallyDrop`), as in the store open.
/// @decision f7c02809 — `opened` is asked with "the backup source opened" right after the source is opened, before the "the backup source" assertion.
pub async fn take_backup_guarded(
    src: PathBuf,
    dest_dir: PathBuf,
    keep: i64,
    reason: &'static str,
    hold: impl Send + 'static,
    guard: Arc<BootGuard>,
    opened: Arc<OpenedCheck>,
) -> Result<Option<PathBuf>, GuardRefused> {
    guarded_within(BACKUP_TIMEOUT, Target { src, dest_dir, keep, reason }, hold, guard, opened).await
}

/// What one snapshot copies, where, and how many it keeps.
struct Target {
    src: PathBuf,
    dest_dir: PathBuf,
    keep: i64,
    reason: &'static str,
}

async fn guarded_within(
    limit: Duration,
    target: Target,
    hold: impl Send + 'static,
    guard: Arc<BootGuard>,
    opened: Arc<OpenedCheck>,
) -> Result<Option<PathBuf>, GuardRefused> {
    let Target { src, dest_dir, keep, reason } = target;
    let iso = iso_now();
    let refusal = Arc::new(Mutex::new(None));
    let stash = refusal.clone();
    let taken = bounded(reason, limit, hold, move || match snapshot_guarded(&src, &dest_dir, keep, reason, &iso, &*guard, &*opened) {
        Ok(path) => path,
        Err(refused) => {
            *stash.lock().unwrap_or_else(PoisonError::into_inner) = Some(refused);
            None
        }
    })
    .await;
    let refused = refusal.lock().unwrap_or_else(PoisonError::into_inner).take();
    match refused {
        Some(refused) => Err(refused),
        None => Ok(taken),
    }
}

/// The mandatory snapshot taken right before an irreversible project delete (Rust-only: the TS daemon has no pre-purge snapshot): no rotation at all, so it is never pruned.
/// `Ok(None)` on any failure and `Err` on a refusal, a panic or a cancel; the caller refuses the delete on all of them. Guarded as `take_backup_for_home`.
pub async fn take_pre_purge_backup(home: Arc<dyn HomeAssert>, src: PathBuf, dest_dir: PathBuf) -> Result<Option<PathBuf>, HomeJobError> {
    take_backup_for_home(home, src, dest_dir, 0, "pre-purge", ()).await
}

async fn bounded(
    reason: &str,
    limit: Duration,
    hold: impl Send + 'static,
    job: impl FnOnce() -> Option<PathBuf> + Send + 'static,
) -> Option<PathBuf> {
    let held = move || {
        let _hold = hold;
        job()
    };
    match tokio::time::timeout(limit, tokio::task::spawn_blocking(held)).await {
        Ok(Ok(path)) => path,
        Ok(Err(_)) => {
            tracing::warn!(reason, "database backup task panicked; continuing");
            None
        }
        Err(_) => {
            tracing::warn!(reason, limit_s = limit.as_secs(), "database backup did not finish in time; abandoned, continuing");
            None
        }
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, reason = "a test helper that snapshots one file with no home to guard")]
pub(crate) fn snapshot(src: &Path, dest_dir: &Path, keep: i64, reason: &str, iso: &str) -> Option<PathBuf> {
    snapshot_guarded(src, dest_dir, keep, reason, iso, &|_: &'static str| Ok(()), &*crate::error::no_opened_check()).unwrap_or_default()
}

fn snapshot_guarded(
    src: &Path,
    dest_dir: &Path,
    keep: i64,
    reason: &str,
    iso: &str,
    guard: &BootGuard,
    opened: &OpenedCheck,
) -> Result<Option<PathBuf>, GuardRefused> {
    guard(FIRST_STAGE)?;
    snapshot_asserted(src, dest_dir, keep, reason, iso, guard, opened)
}

/// `snapshot_guarded` after its first assertion, which the caller made (`FIRST_STAGE`).
fn snapshot_asserted(
    src: &Path,
    dest_dir: &Path,
    keep: i64,
    reason: &str,
    iso: &str,
    guard: &BootGuard,
    opened: &OpenedCheck,
) -> Result<Option<PathBuf>, GuardRefused> {
    if !src.exists() {
        return Ok(None);
    }
    let dest = dest_dir.join(snapshot_filename(iso));
    let partial = dest_dir.join(partial_filename(iso));
    let copied = std::fs::create_dir_all(dest_dir)
        .map_err(StoreError::from)
        .and_then(|()| copy_online(src, &partial, guard, opened))
        .and_then(|()| std::fs::rename(&partial, &dest).map_err(StoreError::from));
    match copied {
        Ok(()) => {}
        Err(StoreError::Refused(refused)) => return Err(refused),
        Err(err) => {
            tracing::warn!(reason, error = %err, "database backup failed; continuing");
            std::fs::remove_file(&partial).unwrap_or_default();
            return Ok(None);
        }
    }
    tracing::info!(reason, dest = %dest.display(), "database snapshot taken");
    rotate(dest_dir, keep);
    Ok(Some(dest))
}

fn copy_online(src: &Path, dest: &Path, guard: &BootGuard, opened: &OpenedCheck) -> Result<(), StoreError> {
    let source = ManuallyDrop::new(Connection::open_with_flags(src, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?);
    opened("the backup source opened", &OpenedDb::of(&source))?;
    guard("the backup source")?;
    let source = ManuallyDrop::into_inner(source);
    let mut target = Connection::open(dest)?;
    let backup = Backup::new(&source, &mut target)?;
    for _ in 0..BUSY_RETRIES {
        match backup.step(-1)? {
            StepResult::Done => return Ok(()),
            _ => std::thread::sleep(BUSY_PAUSE),
        }
    }
    Err(StoreError::Sqlite(rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY), None)))
}

fn is_partial(name: &str) -> bool {
    let companion_of_partial = |companion: &&str| name.ends_with(&format!("{PARTIAL_SUFFIX}{companion}"));
    name.starts_with(PARTIAL_PREFIX) && PARTIAL_COMPANIONS.iter().any(companion_of_partial)
}

/// Where the boot and periodic snapshots go: `<home>/backups/auto` (TS `AUTO_BACKUP_DIR`).
pub fn auto_backup_dir(home: &Path) -> PathBuf {
    home.join("backups").join("auto")
}

/// Keeps the newest `keep` `loom-*.db` files by modified time and removes the rest; equal times fall to the name, newest name
/// first, so the order never depends on the directory listing (the reference leaves ties to it). A leftover partial file, or one of its SQLite companions, older than
/// `BACKUP_TIMEOUT` (an abandoned or cut job's) is removed whatever `keep` is; a younger one may belong to a snapshot still being written.
/// Touches no other file and no directory. `keep <= 0` keeps every snapshot.
pub(crate) fn rotate(dir: &Path, keep: i64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        tracing::warn!(dir = %dir.display(), "backup rotation could not list the directory; continuing");
        return;
    };
    let now = SystemTime::now();
    let mut snapshots: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    for entry in entries.filter_map(Result::ok).filter(|e| e.file_type().is_ok_and(|t| t.is_file())) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
        if name.starts_with(SNAPSHOT_PREFIX) && name.ends_with(SNAPSHOT_SUFFIX) {
            snapshots.push((modified, name, entry.path()));
        } else if is_partial(&name) {
            let abandoned = now.duration_since(modified).is_ok_and(|age| age > BACKUP_TIMEOUT);
            if abandoned {
                std::fs::remove_file(entry.path()).unwrap_or_default();
            }
        }
    }
    let Ok(keep) = usize::try_from(keep) else { return };
    if keep == 0 {
        return;
    }
    snapshots.sort_by(|a, b| (b.0, &b.1).cmp(&(a.0, &a.1)));
    for (_, _, stale) in snapshots.into_iter().skip(keep) {
        std::fs::remove_file(stale).unwrap_or_default();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};

    use super::*;
    use crate::backup_watcher::{BackupWatcher, WatcherConfig};
    use crate::testing::{TempDir, TestHome};
    use crate::HomeLock;

    const ISO: &str = "2026-12-04T10:20:30.123Z";
    const GUARDED_STAGES: [&str; 3] = ["the backup", "the backup source opened", "the backup source"];

    fn db_with_rows(path: &Path, rows: i64) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        conn.execute_batch("CREATE TABLE t (v INTEGER)").unwrap();
        for i in 0..rows {
            conn.execute("INSERT INTO t VALUES (?)", [i]).unwrap();
        }
        conn
    }

    fn count(path: &Path) -> i64 {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        conn.query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn the_file_name_has_no_colon() {
        assert_eq!(snapshot_filename(ISO), "loom-2026-12-04T10-20-30.123Z.db");
    }

    #[test]
    fn a_fresh_install_has_nothing_to_back_up_and_makes_no_directory() {
        let dir = TempDir::new("backup-fresh");
        let backups = dir.0.join("backups");
        assert_eq!(snapshot(&dir.0.join("loom.db"), &backups, 5, "boot", ISO), None);
        assert!(!backups.exists());
    }

    /// B1 `db-backup` (a): the boot snapshot holds the data a crash left in the write-ahead log, which a copy of the
    /// main file alone would miss.
    #[test]
    fn a_crash_image_with_data_only_in_the_log_is_snapshotted_whole() {
        let live = TempDir::new("backup-live");
        let writer = db_with_rows(&live.0.join("loom.db"), 7);
        let crashed = TempDir::new("backup-crashed");
        for name in ["loom.db", "loom.db-wal"] {
            std::fs::copy(live.0.join(name), crashed.0.join(name)).unwrap();
        }
        drop(writer);
        let main_only = TempDir::new("backup-mainonly");
        std::fs::copy(crashed.0.join("loom.db"), main_only.0.join("loom.db")).unwrap();
        assert!(Connection::open(main_only.0.join("loom.db"))
            .and_then(|c| c.query_row("SELECT COUNT(*) FROM t", [], |r| r.get::<_, i64>(0)))
            .is_err());
        let snap = snapshot(&crashed.0.join("loom.db"), &crashed.0.join("backups"), 5, "boot", ISO).unwrap();
        assert_eq!(count(&snap), 7);
    }

    /// DoD: the snapshot runs on a second read-only connection while a writer is active, never blocking it. The writer
    /// holds a write transaction open across the whole snapshot; the snapshot has the committed rows and not the open
    /// transaction's, and the writer still commits afterwards.
    #[test]
    fn a_snapshot_completes_while_a_writer_holds_a_transaction_open() {
        let dir = TempDir::new("backup-writer");
        let path = dir.0.join("loom.db");
        let writer = db_with_rows(&path, 3);
        writer.execute_batch("BEGIN IMMEDIATE; INSERT INTO t VALUES (100); INSERT INTO t VALUES (101);").unwrap();
        let dest = dir.0.join("backups");
        let (done_tx, done_rx) = mpsc::channel();
        let (src, out) = (path.clone(), dest.clone());
        let snapshotter = std::thread::spawn(move || {
            let result = snapshot(&src, &out, 5, "periodic", ISO);
            done_tx.send(()).unwrap();
            result
        });
        done_rx.recv_timeout(Duration::from_secs(20)).expect("the snapshot blocked on the open write transaction");
        let snap = snapshotter.join().unwrap().expect("the snapshot failed while a writer was active");
        assert_eq!(count(&snap), 3);
        writer.execute_batch("COMMIT").unwrap();
        assert_eq!(count(&path), 5);
    }

    #[test]
    fn rotation_keeps_the_newest_by_modified_time_and_touches_nothing_else() {
        let dir = TempDir::new("backup-rotate");
        let now = SystemTime::now();
        for (name, age) in [("loom-a.db", 50), ("loom-b.db", 40), ("loom-c.db", 30), ("loom-d.db", 20), ("loom-e.db", 10)] {
            let file = std::fs::File::create(dir.0.join(name)).unwrap();
            file.set_modified(now - Duration::from_secs(age * 60)).unwrap();
        }
        for other in ["notes.txt", "loom-x.txt", "pre-purge.db"] {
            std::fs::File::create(dir.0.join(other)).unwrap().set_modified(now - Duration::from_secs(9999)).unwrap();
        }
        std::fs::create_dir(dir.0.join("loom-dir.db")).unwrap();
        rotate(&dir.0, 2);
        let mut left: Vec<String> =
            std::fs::read_dir(&dir.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["loom-d.db", "loom-dir.db", "loom-e.db", "loom-x.txt", "notes.txt", "pre-purge.db"]);
    }

    #[test]
    fn a_keep_of_zero_or_less_retains_everything() {
        let dir = TempDir::new("backup-keep0");
        for name in ["loom-a.db", "loom-b.db"] {
            std::fs::File::create(dir.0.join(name)).unwrap();
        }
        rotate(&dir.0, 0);
        rotate(&dir.0, -3);
        assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 2);
    }

    /// B1 `db-backup` (c): an unusable backup directory is a logged `None`, not an error, and leaves the source alone.
    #[test]
    fn a_destination_that_cannot_be_made_does_not_fail_and_leaves_the_source_intact() {
        let dir = TempDir::new("backup-baddest");
        let path = dir.0.join("loom.db");
        drop(db_with_rows(&path, 2));
        let blocker = dir.0.join("backups");
        std::fs::write(&blocker, b"a file where the directory should be").unwrap();
        assert_eq!(snapshot(&path, &blocker, 5, "boot", ISO), None);
        assert_eq!(count(&path), 2);
    }

    /// Rulebook 16: a job that never returns is abandoned and the caller gets `None` at the limit.
    #[tokio::test]
    async fn a_backup_job_that_does_not_return_is_abandoned_at_the_limit() {
        let (release, held) = mpsc::channel::<()>();
        let abandoned = bounded("test", Duration::from_millis(50), (), move || {
            held.recv().ok();
            Some(PathBuf::from("late"))
        })
        .await;
        assert_eq!(abandoned, None);
        release.send(()).unwrap();
        assert_eq!(bounded("test", Duration::from_secs(20), (), || Some(PathBuf::from("done"))).await, Some(PathBuf::from("done")));
    }

    /// The in-flight mark outlives an abandoned job: while the blocking job still runs, the next tick starts nothing, and it can start again once
    /// the job has returned. The job really blocks a pool thread; the wait for the release is for the tick to run, not a sleep.
    #[tokio::test]
    async fn an_abandoned_snapshot_keeps_the_ticker_busy_until_its_job_returns() {
        let watcher = BackupWatcher::new(WatcherConfig { enabled: true, interval_minutes: 1.0, interval_ms: None });
        let (release, job_held) = mpsc::channel::<()>();
        let first = watcher
            .tick(|held| {
                bounded("test", Duration::from_millis(50), held, move || {
                    job_held.recv().ok();
                    Some(PathBuf::from("late"))
                })
            })
            .await;
        assert_eq!(first, None, "the job was abandoned at its limit");
        let second_started = Arc::new(AtomicBool::new(false));
        let flag = second_started.clone();
        let second = watcher
            .tick(|held| async move {
                let _held = held;
                flag.store(true, Ordering::SeqCst);
                Some(PathBuf::from("second"))
            })
            .await;
        assert_eq!((second, second_started.load(Ordering::SeqCst)), (None, false), "a second snapshot started beside the abandoned one");
        release.send(()).unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            let next = watcher
                .tick(|held| async move {
                    let _held = held;
                    Some(PathBuf::from("next"))
                })
                .await;
            if next.is_some() {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "the ticker stayed busy after the job returned");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn the_async_entry_takes_a_snapshot_and_rotates() {
        let dir = TempDir::new("backup-async");
        let path = dir.0.join("loom.db");
        drop(db_with_rows(&path, 4));
        let home = TestHome::new(None, None);
        let first = take_backup_for_home(home.clone(), path.clone(), dir.0.join("backups"), 1, "boot", ()).await.unwrap().unwrap();
        assert_eq!(count(&first), 4);
        let second = take_backup_for_home(home, path, dir.0.join("backups"), 1, "periodic", ()).await.unwrap();
        assert!(second.is_some());
    }

    #[tokio::test]
    async fn the_pre_purge_snapshot_prunes_nothing_and_a_missing_database_is_none() {
        let dir = TempDir::new("backup-pre-purge");
        let path = dir.0.join("loom.db");
        let into = dir.0.join("pre-purge");
        let home = TestHome::new(None, None);
        let missing = take_pre_purge_backup(home.clone(), path.clone(), into.clone()).await.unwrap();
        assert_eq!(missing, None, "no database: the caller must refuse the delete");
        drop(db_with_rows(&path, 3));
        std::fs::create_dir_all(&into).unwrap();
        let now = SystemTime::now();
        for (i, name) in ["loom-a.db", "loom-b.db", "loom-c.db"].iter().enumerate() {
            std::fs::File::create(into.join(name)).unwrap().set_modified(now - Duration::from_secs(60 * (i as u64 + 1))).unwrap();
        }
        let taken = take_pre_purge_backup(home, path, into.clone()).await.unwrap().unwrap();
        assert_eq!(count(&taken), 3);
        let snapshots = std::fs::read_dir(&into)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with("loom-") && n.ends_with(".db")
            })
            .count();
        assert_eq!(snapshots, 4, "three older snapshots and the new one: keep 0 rotates nothing");
    }

    /// A refused tick neither copies nor rotates: the snapshots already there stay exactly as they were and no destination file is made.
    #[tokio::test]
    async fn a_refused_backup_copies_nothing_and_rotates_nothing() {
        let dir = TempDir::new("backup-refused");
        let path = dir.0.join("loom.db");
        drop(db_with_rows(&path, 2));
        let into = dir.0.join("backups");
        std::fs::create_dir_all(&into).unwrap();
        let now = SystemTime::now();
        for (i, name) in ["loom-a.db", "loom-b.db", "loom-c.db"].iter().enumerate() {
            std::fs::write(into.join(name), name).unwrap();
            std::fs::File::options()
                .write(true)
                .open(into.join(name))
                .unwrap()
                .set_modified(now - Duration::from_secs(60 * (i as u64 + 1)))
                .unwrap();
        }
        for stage in GUARDED_STAGES {
            let refused = take_backup_for_home(TestHome::new(None, Some(stage)), path.clone(), into.clone(), 1, "periodic", ()).await;
            assert_eq!(refused.map_err(|r| r.to_string()), Err(format!("refused at {stage}")));
            assert_eq!(names(&into), ["loom-a.db", "loom-b.db", "loom-c.db"], "a snapshot refused at {stage} rotated or wrote");
        }
    }

    #[tokio::test]
    async fn a_refused_pre_purge_backup_writes_nothing_and_is_an_error() {
        let dir = TempDir::new("backup-pre-purge-refused");
        let path = dir.0.join("loom.db");
        drop(db_with_rows(&path, 2));
        let into = dir.0.join("pre-purge");
        let refused = take_pre_purge_backup(TestHome::new(None, Some("the backup")), path, into.clone()).await;
        assert_eq!(refused.map_err(|r| r.to_string()), Err("refused at the backup".to_owned()));
        assert!(!into.exists(), "a refused pre-purge backup made its directory");
    }

    /// The claim rides in the job: with the caller's own shares gone and the job abandoned at its limit, the home stays claimed until the job returns.
    /// The job parks inside the guard's own assertion, and everything here waits on the lock's state or on a channel, never on the clock.
    #[tokio::test]
    async fn an_abandoned_backup_job_keeps_the_home_claimed_until_it_returns() {
        let dir = TempDir::new("backup-abandoned-claim");
        let path = dir.0.join("loom.db");
        drop(db_with_rows(&path, 1));
        let (parked_tx, parked_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (parked_tx, release_rx) = (Mutex::new(parked_tx), Mutex::new(release_rx));
        let mut home = TestHome::new(Some(HomeLock::acquire(&dir.0).await.unwrap()), None);
        let first = AtomicBool::new(true);
        Arc::get_mut(&mut home).unwrap().at_assert = Box::new(move || {
            if first.swap(false, Ordering::SeqCst) {
                parked_tx.lock().unwrap().send(()).unwrap();
                release_rx.lock().unwrap().recv().unwrap();
            }
        });
        let target = Target { src: path, dest_dir: dir.0.join("backups"), keep: 1, reason: "periodic" };
        let taken = take_backup_for_home_within(Duration::from_millis(50), home.clone(), target, ()).await;
        assert!(matches!(taken, Ok(None)), "the job was abandoned at its limit");
        parked_rx.recv_timeout(Duration::from_secs(60)).expect("the job never reached the guard");
        home.lock.lock().unwrap().take();
        drop(home);
        assert!(
            matches!(HomeLock::acquire(&dir.0).await, Err(crate::StoreError::HomeLocked(_))),
            "the abandoned job did not hold the claim"
        );
        release_tx.send(()).unwrap();
        HomeLock::acquire_once_released(&dir.0, Duration::from_secs(30)).await.expect("the claim stayed held after the job returned");
    }

    /// An abandoned (timed-out) job leaves its partial file behind: it does not count toward `keep`, so it never evicts a
    /// real snapshot, and it is not itself a snapshot.
    #[test]
    fn a_partial_file_never_counts_toward_keep() {
        let dir = TempDir::new("backup-partial");
        let now = SystemTime::now();
        for (name, age) in [("loom-a.db", 20), ("loom-b.db", 10)] {
            std::fs::File::create(dir.0.join(name)).unwrap().set_modified(now - Duration::from_secs(age * 60)).unwrap();
        }
        std::fs::write(dir.0.join(partial_filename(ISO)), b"half a database").unwrap();
        rotate(&dir.0, 2);
        let mut left: Vec<String> =
            std::fs::read_dir(&dir.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, [partial_filename(ISO), "loom-a.db".to_owned(), "loom-b.db".to_owned()]);
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut left: Vec<String> =
            std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        left
    }

    /// B1 `db-backup` (b): a name that sorts last but was modified long ago is the first one pruned.
    #[test]
    fn the_planted_name_that_sorts_last_but_is_oldest_is_pruned_first() {
        let dir = TempDir::new("backup-trap");
        let now = SystemTime::now();
        for (name, age) in [("loom-a.db", 30), ("loom-b.db", 20), ("loom-z.db", 900)] {
            std::fs::File::create(dir.0.join(name)).unwrap().set_modified(now - Duration::from_secs(age * 60)).unwrap();
        }
        rotate(&dir.0, 2);
        assert_eq!(names(&dir.0), ["loom-a.db", "loom-b.db"]);
    }

    /// The reference leaves equal times to the directory listing; here the larger name is the newer one on every platform.
    #[test]
    fn equal_modified_times_keep_the_larger_names() {
        let dir = TempDir::new("backup-ties");
        let at = SystemTime::now() - Duration::from_secs(600);
        for name in ["loom-b.db", "loom-d.db", "loom-a.db", "loom-c.db"] {
            std::fs::File::create(dir.0.join(name)).unwrap().set_modified(at).unwrap();
        }
        rotate(&dir.0, 2);
        assert_eq!(names(&dir.0), ["loom-c.db", "loom-d.db"]);
    }

    /// Card 1c8704e3: a partial an abandoned job left behind is swept once it is older than the job bound, whatever `keep` is;
    /// a younger one may be a snapshot still being written and stays; a name that merely resembles one stays.
    #[test]
    fn only_an_abandoned_partial_is_swept() {
        let dir = TempDir::new("backup-sweep");
        let now = SystemTime::now();
        let old = now - BACKUP_TIMEOUT - Duration::from_secs(60);
        let young = now - BACKUP_TIMEOUT + Duration::from_secs(600);
        for (name, at) in [
            (".partial-old.tmp", old),
            (".partial-old.tmp-journal", old),
            (".partial-old.tmp-wal", old),
            (".partial-old.tmp-shm", old),
            (".partial-young.tmp", young),
            (".partial-young.tmp-journal", young),
            (".partial-old.tmp-other", old),
            (".partial-old.txt", old),
            ("partial-old.tmp", old),
            ("loom-keep.db", old),
        ] {
            std::fs::File::create(dir.0.join(name)).unwrap().set_modified(at).unwrap();
        }
        let left = [
            ".partial-old.tmp-other",
            ".partial-old.txt",
            ".partial-young.tmp",
            ".partial-young.tmp-journal",
            "loom-keep.db",
            "partial-old.tmp",
        ];
        rotate(&dir.0, 5);
        assert_eq!(names(&dir.0), left, "the partial and its three SQLite companions go, nothing else");
        for companion in ["", "-journal"] {
            std::fs::File::create(dir.0.join(format!(".partial-old.tmp{companion}"))).unwrap().set_modified(old).unwrap();
        }
        rotate(&dir.0, 0);
        assert_eq!(names(&dir.0), left, "keep 0 still sweeps");
    }

    /// A process exit cuts a snapshot job mid-copy (`runtime::EXIT_BOUND`). The copy goes to a name no `loom-*.db` match sees and is renamed
    /// whole, so whatever is visible under the final name is always complete. A real 64 MB copy runs on a thread while this one watches.
    #[test]
    fn a_snapshot_is_never_visible_under_its_final_name_before_it_is_complete() {
        let dir = TempDir::new("backup-visible");
        let path = dir.0.join("loom.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE b (d BLOB);
             WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 8000) INSERT INTO b SELECT zeroblob(8192) FROM c;",
        )
        .unwrap();
        drop(conn);
        let backups = dir.0.join("backups");
        let visible = backups.join(snapshot_filename(ISO));
        let (src, out) = (path.clone(), backups.clone());
        let copier = std::thread::spawn(move || snapshot(&src, &out, 5, "boot", ISO));
        let mut looked = 0;
        while !copier.is_finished() {
            if visible.exists() {
                let rows = Connection::open_with_flags(&visible, OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .and_then(|c| c.query_row("SELECT COUNT(*) FROM b", [], |r| r.get::<_, i64>(0)));
                assert_eq!(rows.ok(), Some(8000), "a snapshot was visible under its final name before it was whole");
                looked += 1;
            }
            std::thread::yield_now();
        }
        assert_eq!(copier.join().unwrap(), Some(visible.clone()));
        assert!(visible.exists(), "looked at the finished file {looked} times while the copy ran");
    }

    #[test]
    fn the_auto_directory_sits_under_the_backups_directory_of_the_home() {
        assert_eq!(auto_backup_dir(Path::new("h")), Path::new("h").join("backups").join("auto"));
    }

    #[test]
    fn a_failed_copy_leaves_no_partial_and_no_snapshot() {
        let dir = TempDir::new("backup-failed");
        let path = dir.0.join("loom.db");
        std::fs::write(&path, b"this is not a database, it is long enough to fail the header check .........").unwrap();
        assert_eq!(snapshot(&path, &dir.0.join("backups"), 5, "boot", ISO), None);
        assert_eq!(std::fs::read_dir(dir.0.join("backups")).unwrap().count(), 0);
    }
}
