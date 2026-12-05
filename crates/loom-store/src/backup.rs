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
//! Scheduling (boot, periodic, pre-restart) and `resolveBackupConfig` are card fd51f411 (the periodic db-backup watcher);
//! this module takes the retention count the caller resolved from `backup.keep`. The pre-purge variant (`keep = 0`,
//! its own directory, never rotated) is `take_pre_purge_backup`.

#![allow(clippy::disallowed_methods, reason = "every function here runs on a blocking thread, never on the async runtime")]

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags};

use crate::time::iso_now;
use crate::StoreError;

/// Wall-clock bound on one snapshot plus its rotation.
const BACKUP_TIMEOUT: Duration = Duration::from_secs(600);
const BUSY_RETRIES: u32 = 50;
const BUSY_PAUSE: Duration = Duration::from_millis(100);
const SNAPSHOT_PREFIX: &str = "loom-";
const SNAPSHOT_SUFFIX: &str = ".db";

/// Windows-safe name from an ISO timestamp (`:` is illegal in a Windows file name).
pub fn snapshot_filename(iso: &str) -> String {
    format!("{SNAPSHOT_PREFIX}{}{SNAPSHOT_SUFFIX}", iso.replace(':', "-"))
}

/// Where a snapshot is written until it is complete: a name no `loom-*.db` match sees, so a partial file (a failed or
/// abandoned job) never counts toward `keep` and is never mistaken for a snapshot. Only a finished copy is renamed.
fn partial_filename(iso: &str) -> String {
    format!(".partial-{}.tmp", iso.replace(':', "-"))
}

/// One snapshot of `src` into `dest_dir`, then rotation down to the newest `keep`. `None` on a fresh install (no
/// database yet) and on any failure.
pub async fn take_backup(src: PathBuf, dest_dir: PathBuf, keep: i64, reason: &'static str) -> Option<PathBuf> {
    let iso = iso_now();
    bounded(reason, BACKUP_TIMEOUT, move || snapshot(&src, &dest_dir, keep, reason, &iso)).await
}

/// The mandatory snapshot taken right before an irreversible project delete (`takePrePurgeBackup`): no rotation at all, so it is never pruned.
/// `None` on any failure; the caller then refuses the delete.
pub async fn take_pre_purge_backup(src: PathBuf, dest_dir: PathBuf) -> Option<PathBuf> {
    take_backup(src, dest_dir, 0, "pre-purge").await
}

async fn bounded(reason: &str, limit: Duration, job: impl FnOnce() -> Option<PathBuf> + Send + 'static) -> Option<PathBuf> {
    match tokio::time::timeout(limit, tokio::task::spawn_blocking(job)).await {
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

pub(crate) fn snapshot(src: &Path, dest_dir: &Path, keep: i64, reason: &str, iso: &str) -> Option<PathBuf> {
    if !src.exists() {
        return None;
    }
    let dest = dest_dir.join(snapshot_filename(iso));
    let partial = dest_dir.join(partial_filename(iso));
    let copied = std::fs::create_dir_all(dest_dir)
        .map_err(StoreError::from)
        .and_then(|()| copy_online(src, &partial))
        .and_then(|()| std::fs::rename(&partial, &dest).map_err(StoreError::from));
    if let Err(err) = copied {
        tracing::warn!(reason, error = %err, "database backup failed; continuing");
        std::fs::remove_file(&partial).unwrap_or_default();
        return None;
    }
    tracing::info!(reason, dest = %dest.display(), "database snapshot taken");
    rotate(dest_dir, keep);
    Some(dest)
}

fn copy_online(src: &Path, dest: &Path) -> Result<(), StoreError> {
    let source = Connection::open_with_flags(src, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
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

/// Keeps the newest `keep` `loom-*.db` files by modified time and removes the rest. Touches no other file and no
/// directory. `keep <= 0` keeps everything.
pub(crate) fn rotate(dir: &Path, keep: i64) {
    let Ok(keep) = usize::try_from(keep) else { return };
    if keep == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        tracing::warn!(dir = %dir.display(), "backup rotation could not list the directory; continuing");
        return;
    };
    let mut snapshots: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            name.starts_with(SNAPSHOT_PREFIX) && name.ends_with(SNAPSHOT_SUFFIX)
        })
        .map(|e| (e.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH), e.path()))
        .collect();
    snapshots.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
    for (_, stale) in snapshots.into_iter().skip(keep) {
        std::fs::remove_file(stale).unwrap_or_default();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;
    use crate::testing::TempDir;

    const ISO: &str = "2026-12-04T10:20:30.123Z";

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
        let abandoned = bounded("test", Duration::from_millis(50), move || {
            held.recv().ok();
            Some(PathBuf::from("late"))
        })
        .await;
        assert_eq!(abandoned, None);
        release.send(()).unwrap();
        assert_eq!(bounded("test", Duration::from_secs(20), || Some(PathBuf::from("done"))).await, Some(PathBuf::from("done")));
    }

    #[tokio::test]
    async fn the_async_entry_takes_a_snapshot_and_rotates() {
        let dir = TempDir::new("backup-async");
        let path = dir.0.join("loom.db");
        drop(db_with_rows(&path, 4));
        let first = take_backup(path.clone(), dir.0.join("backups"), 1, "boot").await.unwrap();
        assert_eq!(count(&first), 4);
        let second = take_backup(path, dir.0.join("backups"), 1, "periodic").await;
        assert!(second.is_some());
    }

    #[tokio::test]
    async fn the_pre_purge_snapshot_prunes_nothing_and_a_missing_database_is_none() {
        let dir = TempDir::new("backup-pre-purge");
        let path = dir.0.join("loom.db");
        let into = dir.0.join("pre-purge");
        assert_eq!(take_pre_purge_backup(path.clone(), into.clone()).await, None, "no database: the caller must refuse the delete");
        drop(db_with_rows(&path, 3));
        std::fs::create_dir_all(&into).unwrap();
        let now = SystemTime::now();
        for (i, name) in ["loom-a.db", "loom-b.db", "loom-c.db"].iter().enumerate() {
            std::fs::File::create(into.join(name)).unwrap().set_modified(now - Duration::from_secs(60 * (i as u64 + 1))).unwrap();
        }
        let taken = take_pre_purge_backup(path, into.clone()).await.unwrap();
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

    #[test]
    fn a_failed_copy_leaves_no_partial_and_no_snapshot() {
        let dir = TempDir::new("backup-failed");
        let path = dir.0.join("loom.db");
        std::fs::write(&path, b"this is not a database, it is long enough to fail the header check .........").unwrap();
        assert_eq!(snapshot(&path, &dir.0.join("backups"), 5, "boot", ISO), None);
        assert_eq!(std::fs::read_dir(dir.0.join("backups")).unwrap().count(), 0);
    }
}
