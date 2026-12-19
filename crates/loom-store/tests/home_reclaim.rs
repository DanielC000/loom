//! The home is free again the moment its holder lets go, with no wait. The release is the contract, so every assertion here is immediate.
//!
//! This binary spawns no child process: a sibling test's fork would copy the lock's open file description until its exec and refuse the immediate
//! re-claim these assert (see `docs/cutover-notes.md`, "The home lock and the fork window"). Keep every test that forks elsewhere.

#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::path::{Path, PathBuf};
use std::time::Duration;

use loom_store::{HomeLock, Store, StoreError, DB_FILE};
use tokio::sync::oneshot;

struct TempHome(PathBuf);

impl TempHome {
    fn new(tag: &str) -> std::io::Result<Self> {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("reclaim-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).unwrap_or_default();
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

#[tokio::test]
async fn the_lock_is_released_when_its_holder_drops() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("drop")?;
    drop(HomeLock::acquire(&home.0).await?);
    assert!(HomeLock::acquire(&home.0).await.is_ok(), "dropping the holder left the home claimed");
    Ok(())
}

#[tokio::test]
async fn the_lock_is_free_the_moment_close_returns() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("close")?;
    let store = Store::boot(&home.0).await?;
    let (running_tx, running) = oneshot::channel();
    let busy = store.clone();
    let job = tokio::spawn(async move {
        busy.call(move |_| {
            let _ = running_tx.send(());
            std::thread::sleep(Duration::from_millis(200));
            Ok(())
        })
        .await
    });
    running.await?;
    store.close().await;
    assert!(HomeLock::acquire(&home.0).await.is_ok(), "close returned while the thread still held the lock");
    job.await??;
    Ok(())
}

#[tokio::test]
async fn a_store_booted_under_a_held_lock_keeps_that_lock_until_close() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("boot-locked")?;
    let store = Store::boot_locked(HomeLock::acquire(&home.0).await?).await?;
    assert!(matches!(HomeLock::acquire(&home.0).await, Err(StoreError::HomeLocked(_))), "the store did not keep the lock it was given");
    store.close().await;
    assert!(HomeLock::acquire(&home.0).await.is_ok(), "close left the given lock held");
    Ok(())
}

#[tokio::test]
async fn a_failed_boot_under_a_held_lock_releases_it() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("boot-locked-fails")?;
    std::fs::create_dir_all(home.0.join(DB_FILE))?;
    let lock = HomeLock::acquire(&home.0).await?;
    assert!(Store::boot_locked(lock).await.is_err());
    assert!(HomeLock::acquire(&home.0).await.is_ok(), "a failed boot kept the lock");
    Ok(())
}
