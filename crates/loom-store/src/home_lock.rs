//! The `LOOM_HOME` lock: one Rust daemon per home. The OS drops the lock when the process dies, so a crash never
//! leaves a stale lock behind.
//!
//! A TS daemon does not take this lock, so it is not excluded by it: stop the TS daemon before starting this one.

use std::fs::{File, TryLockError};
use std::path::Path;

use crate::StoreError;

const LOCK_FILE: &str = "daemon.lock";

#[derive(Debug)]
pub struct HomeLock {
    _file: File,
}

impl HomeLock {
    /// Takes the exclusive lock on `<home>/daemon.lock`, creating the file if needed. A holder elsewhere is a
    /// `StoreError::HomeLocked`.
    pub(crate) async fn acquire(home: &Path) -> Result<Self, StoreError> {
        let path = home.join(LOCK_FILE);
        let file = tokio::fs::OpenOptions::new().create(true).write(true).truncate(false).open(&path).await?.into_std().await;
        match file.try_lock() {
            Ok(()) => Ok(Self { _file: file }),
            Err(TryLockError::WouldBlock) => Err(StoreError::HomeLocked(path)),
            Err(TryLockError::Error(e)) => Err(StoreError::Io(e)),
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
    async fn the_lock_is_released_when_its_holder_drops() {
        let home = TempHome::new("release");
        drop(HomeLock::acquire(&home.0).await);
        assert!(HomeLock::acquire(&home.0).await.is_ok());
    }

    #[tokio::test]
    async fn different_homes_do_not_contend() {
        let (home_a, home_b) = (TempHome::new("a"), TempHome::new("b"));
        let a = HomeLock::acquire(&home_a.0).await;
        let b = HomeLock::acquire(&home_b.0).await;
        assert!(a.is_ok() && b.is_ok());
    }
}
