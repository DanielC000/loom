//! A child process holding a copy of the lock's open file description keeps the home claimed. This binary holds only this test: it spawns a child,
//! so it must not share a binary with a test that asserts an immediate re-claim (see `docs/cutover-notes.md`, "The home lock and the fork window").

#![cfg(unix)]
#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::path::Path;
use std::process::{Command, Stdio};

use loom_store::{HomeLock, StoreError};

/// `home_lock::LOCK_FILE`, which is private.
const LOCK_FILE: &str = "daemon.lock";

struct TempHome(std::path::PathBuf);

impl Drop for TempHome {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

/// Proves a forked child holds the flock until it exits or execs: the lock belongs to the open file description, so a copy of it in another process
/// keeps the home claimed after the owner's guard is gone. It does not reproduce the observed `boot_order` red, which needs a sibling test's fork to land
/// inside `prepare`'s window.
#[tokio::test]
async fn a_child_holding_the_description_keeps_the_home_claimed_after_the_guard_drops() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome(Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("lock-fork-{}", std::process::id())));
    std::fs::create_dir_all(&home.0)?;
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(home.0.join(LOCK_FILE))?;
    assert!(lock.try_lock().is_ok());
    let mut child = Command::new("cat").stdin(Stdio::piped()).stdout(lock.try_clone()?).spawn()?;
    drop(lock);
    assert!(matches!(HomeLock::acquire(&home.0).await, Err(StoreError::HomeLocked(_))), "the child's copy did not hold the claim");
    drop(child.stdin.take());
    assert!(child.wait()?.success());
    assert!(HomeLock::acquire(&home.0).await.is_ok(), "the claim outlived the child");
    Ok(())
}
