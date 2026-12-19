//! A boot that fails after the claim has released the home by the time `prepare` returns Err, with no wait.
//!
//! This binary holds nothing that spawns a child: a sibling test's fork would copy the lock's open file description until its exec and refuse the
//! immediate re-claim this asserts (see `docs/cutover-notes.md`, "The home lock and the fork window").

#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::path::{Path, PathBuf};

use loom::env::Env;
use loom::stopping::BootProgress;
use loom_store::HomeLock;

const BOOTS: usize = 25;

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

/// The home's `.gitignore` is a directory, so `EnsureDirs` fails after the claim.
#[tokio::test]
async fn every_boot_that_fails_after_the_claim_has_freed_the_home_when_prepare_returns() -> Result<(), Box<dyn std::error::Error>> {
    let parent = TempParent(Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("failed-boot-{}", std::process::id())));
    let home = parent.0.join("home");
    std::fs::remove_dir_all(&parent.0).unwrap_or_default();
    std::fs::create_dir_all(home.join(".gitignore"))?;
    for round in 0..BOOTS {
        let progress = BootProgress::default();
        assert!(loom::boot::prepare(&env(&home)?, &progress).await.is_err(), "round {round}: the boot succeeded");
        assert!(progress.home_locked(), "round {round}: the boot failed before the claim, so this proves nothing about release");
        let freed = HomeLock::acquire(&home).await;
        assert!(freed.is_ok(), "round {round}: a failed boot kept the home");
    }
    Ok(())
}
