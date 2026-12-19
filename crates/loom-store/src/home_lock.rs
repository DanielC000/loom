//! The `LOOM_HOME` lock: one Rust daemon per home. The OS drops the lock when the process dies, so a crash never
//! leaves a stale lock behind.
//!
//! A TS daemon does not take this lock, so it is not excluded by it: stop the TS daemon before starting this one.

use std::fs::{File, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::StoreError;

const LOCK_FILE: &str = "daemon.lock";

/// A claim on one home. A clone is another share of the same claim: the OS lock is released when the last share drops, so a blocking job that
/// writes under the home holds a clone until it returns, even after the future that started it is gone.
#[derive(Debug, Clone)]
pub struct HomeLock {
    _file: Arc<File>,
    home: PathBuf,
}

impl HomeLock {
    /// Takes the exclusive lock on `<home>/daemon.lock`, creating the home directory and the file if needed; it writes nothing else. A holder
    /// elsewhere is a `StoreError::HomeLocked`. The lock is released when the last share drops.
    ///
    /// The file is opened WITHOUT following a link at its own name, so a `daemon.lock` that is a link to another home's lock is refused
    /// (`StoreError::HomeLockLinked`) instead of locking that home. @decision 9b812231 — never open the lock by a followed path.
    pub async fn acquire(home: &Path) -> Result<Self, StoreError> {
        tokio::fs::create_dir_all(home).await?;
        let path = Self::lock_path(home);
        let opened = tokio::fs::OpenOptions::new().create(true).write(true).truncate(false).custom_flags(NO_FOLLOW_FLAG).open(&path).await;
        let file = match opened {
            Ok(file) => file.into_std().await,
            Err(error) if is_link(&path).await => {
                tracing::debug!("[home-lock] opening the lock file failed ({error}) and its name is a link");
                return Err(StoreError::HomeLockLinked(path));
            }
            Err(error) => return Err(error.into()),
        };
        if opened_a_link(&file) {
            return Err(StoreError::HomeLockLinked(path));
        }
        match file.try_lock() {
            Ok(()) => Ok(Self { _file: Arc::new(file), home: home.to_path_buf() }),
            Err(TryLockError::WouldBlock) => Err(StoreError::HomeLocked(path)),
            Err(TryLockError::Error(e)) => Err(StoreError::Io(e)),
        }
    }

    /// The home this claim is on.
    pub fn home(&self) -> &Path {
        &self.home
    }

    /// The file `acquire` locks for `home`.
    pub fn lock_path(home: &Path) -> PathBuf {
        home.join(LOCK_FILE)
    }

    /// What `stat` reads from the file the OS lock is on, whatever its path names now. The caller passes the read (`stat` is a function
    /// pointer, so it captures nothing) and gets only its result back: no crate can unlock or write through the claim by holding the file.
    pub fn held_stat<T>(&self, stat: fn(&File) -> std::io::Result<T>) -> std::io::Result<T> {
        stat(&self._file)
    }
}

/// `O_NOFOLLOW` on Unix, `FILE_FLAG_OPEN_REPARSE_POINT` on Windows: the open lands on the link itself, not on what it points at.
#[cfg(unix)]
pub const NO_FOLLOW_FLAG: i32 = libc::O_NOFOLLOW;
#[cfg(windows)]
pub const NO_FOLLOW_FLAG: u32 = 0x0020_0000;

#[allow(clippy::disallowed_methods, reason = "the std call is the type's own `FileType::is_symlink`, not a blocking fs call")]
async fn is_link(path: &Path) -> bool {
    tokio::fs::symlink_metadata(path).await.is_ok_and(|meta| meta.file_type().is_symlink())
}

/// Windows opens a link itself under `FILE_FLAG_OPEN_REPARSE_POINT` and succeeds, so the handle is asked; a Unix open that reached a link failed.
#[cfg(windows)]
pub fn opened_a_link(file: &File) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    file.metadata().map_or(true, |meta| meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

#[cfg(unix)]
pub fn opened_a_link(_file: &File) -> bool {
    false
}

#[cfg(any(test, feature = "test-hooks"))]
impl HomeLock {
    /// The bound tests give `acquire_once_released`: far above a fork-to-exec window, short enough to fail a leaked lock promptly.
    pub const RELEASE_BOUND: std::time::Duration = std::time::Duration::from_secs(10);

    /// `acquire` for a home whose previous holder was already dropped, in a test process where other threads fork children.
    ///
    /// A flock belongs to the open file description, so a child forked by a sibling test thread keeps a copy of it until its `exec`, even
    /// though the fd is close-on-exec: a claim released in-process is refused (`HomeLocked`) for that instant. With four threads spawning
    /// `true`, 74% of drop-then-reclaim rounds were refused, against 0 in 1.4M with none (`judge/runs/4efe2dc4/box-probe.txt`).
    ///
    /// Only `HomeLocked` is retried, with a yield between attempts, until `bound` has passed: a lock that is never released still fails
    /// the test, naming the attempts. Any other error is returned at once. Production code never calls this.
    pub async fn acquire_once_released(home: &Path, bound: std::time::Duration) -> Result<Self, String> {
        let end = std::time::Instant::now() + bound;
        let mut attempts = 0_u64;
        loop {
            attempts += 1;
            match Self::acquire(home).await {
                Ok(lock) => return Ok(lock),
                Err(StoreError::HomeLocked(_)) if std::time::Instant::now() < end => std::thread::yield_now(),
                Err(error) => return Err(format!("{error} after {attempts} attempt(s) over {bound:?}")),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    struct TempHome(PathBuf);

    impl TempHome {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("loom-lock-{tag}-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap_or_default();
            Self(dir)
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap_or_default();
        }
    }

    #[tokio::test]
    async fn a_second_holder_on_the_same_home_is_refused() {
        let home = TempHome::new("second");
        let first = HomeLock::acquire(&home.0).await;
        assert!(first.is_ok());
        let second = HomeLock::acquire(&home.0).await;
        assert!(matches!(second, Err(StoreError::HomeLocked(_))));
    }

    #[tokio::test]
    async fn a_claim_that_is_never_released_fails_at_the_bound_naming_the_attempts() {
        let home = TempHome::new("never");
        let _held = HomeLock::acquire(&home.0).await;
        let error = HomeLock::acquire_once_released(&home.0, std::time::Duration::from_millis(50)).await.err();
        assert!(
            error.is_some_and(|e| e.contains("attempt(s)") && e.contains("already holds this home")),
            "a held home must fail at the bound"
        );
    }

    #[tokio::test]
    async fn a_claim_released_meanwhile_is_taken() {
        let home = TempHome::new("meanwhile");
        let held = HomeLock::acquire(&home.0).await;
        let release = std::thread::spawn(move || drop(held));
        let taken = HomeLock::acquire_once_released(&home.0, std::time::Duration::from_secs(30)).await;
        assert!(release.join().is_ok() && taken.is_ok());
    }

    #[tokio::test]
    async fn different_homes_do_not_contend() {
        let (home_a, home_b) = (TempHome::new("a"), TempHome::new("b"));
        let a = HomeLock::acquire(&home_a.0).await;
        let b = HomeLock::acquire(&home_b.0).await;
        assert!(a.is_ok() && b.is_ok());
    }
}
