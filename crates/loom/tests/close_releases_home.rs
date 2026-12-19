//! `Store::close` frees the home claim before it returns: the very next claim of the home succeeds on its FIRST attempt, with no retry and no wait.
//!
//! This is the product property `boot_order.rs`'s `reclaim` helper must never be mistaken for hiding. It holds nothing that spawns a child: a
//! sibling test's fork would copy the lock's open file description until its exec and refuse the immediate re-claim this asserts (see
//! `docs/cutover-notes.md`, "The home lock and the fork window"). A new test that needs an immediate re-claim belongs here, not behind that helper.

#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::path::{Path, PathBuf};

use loom::env::Env;
use loom::stopping::BootProgress;
use loom_store::HomeLock;

const ROUNDS: usize = 10;

/// A parent directory holding the home and the sibling directories a boot creates beside it.
struct TempParent(PathBuf);

impl Drop for TempParent {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

fn env(home: &Path) -> Result<Env, loom::env::EnvError> {
    let home = home.to_string_lossy().into_owned();
    Env::from_lookup(&|name| match name {
        "LOOM_HOME" => Some(home.clone()),
        "LOOM_PORT" => Some("0".to_owned()),
        _ => None,
    })
}

#[tokio::test]
async fn the_home_is_free_the_moment_a_booted_stores_close_returns() -> Result<(), Box<dyn std::error::Error>> {
    let parent = TempParent(Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("close-releases-{}", std::process::id())));
    let home = parent.0.join("home");
    std::fs::remove_dir_all(&parent.0).unwrap_or_default();
    for round in 0..ROUNDS {
        let booted = loom::boot::prepare(&env(&home)?, &BootProgress::default()).await?;
        booted.store.close().await;
        let freed = HomeLock::acquire(&home).await;
        assert!(freed.is_ok(), "round {round}: the home was still claimed when close returned");
    }
    Ok(())
}
