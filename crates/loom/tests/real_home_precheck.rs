//! A refused boot touches nothing: the precheck runs before the home is claimed, so no directory, lock, database or key appears and what was
//! already there is byte for byte as it was.

#![allow(clippy::disallowed_methods, reason = "a test inspects its own temp home synchronously")]

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use loom::boot::prepare;
use loom::env::{Env, EnvError};
use loom::real_home::RealHomeRefused;
use loom::stopping::BootProgress;

struct Temp(PathBuf);

impl Temp {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("loom-rh-it-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).unwrap_or_default();
        assert!(std::fs::create_dir_all(&dir).is_ok(), "the test directory {} must exist", dir.display());
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

fn env(home: &Path, user_home: &Path, vars: &[(&str, &str)]) -> Result<Env, EnvError> {
    let mut all: Vec<(OsString, OsString)> = vars.iter().map(|(k, v)| (OsString::from(*k), OsString::from(*v))).collect();
    all.push((OsString::from("LOOM_HOME"), home.as_os_str().to_owned()));
    all.push((OsString::from("LOOM_PORT"), OsString::from("0")));
    // The stamp makes this scratch home the protected one, so no test ever points at the account's real home.
    all.push((OsString::from("LOOM_DAEMON_HOME"), home.as_os_str().to_owned()));
    all.push((OsString::from(if cfg!(windows) { "USERPROFILE" } else { "HOME" }), user_home.as_os_str().to_owned()));
    Env::from_vars(all, None)
}

/// Every file and directory under `root` with its bytes, so a change of any kind shows.
fn snapshot(root: &Path) -> BTreeMap<PathBuf, Option<Vec<u8>>> {
    let mut seen = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                seen.insert(path.clone(), None);
                stack.push(path);
            } else {
                seen.insert(path.clone(), std::fs::read(&path).ok());
            }
        }
    }
    seen
}

fn refused(error: &anyhow::Error) -> bool {
    error.downcast_ref::<RealHomeRefused>().is_some()
}

#[tokio::test]
async fn a_refused_boot_on_a_missing_home_creates_nothing() -> Result<(), EnvError> {
    let t = Temp::new("missing");
    let home = t.0.join(".loom");
    let progress = BootProgress::default();
    let error = prepare(&env(&home, &t.0, &[("LOOM_WORKTREE", "x")])?, &progress).await.err().expect("refused");
    assert!(refused(&error), "{error:#}");
    assert!(!home.exists(), "not even the home directory");
    assert!(!progress.home_locked(), "the lock was never claimed");
    assert!(snapshot(&t.0).is_empty(), "nothing beside it either");
    Ok(())
}

#[tokio::test]
async fn a_refused_boot_leaves_an_existing_home_byte_untouched() -> Result<(), EnvError> {
    let t = Temp::new("existing");
    let home = t.0.join(".loom");
    std::fs::create_dir_all(home.join("logs")).unwrap_or_default();
    std::fs::write(home.join("loom.db"), b"not a database").unwrap_or_default();
    std::fs::write(home.join("secret.key"), b"key bytes").unwrap_or_default();
    let before = snapshot(&t.0);
    let error = prepare(&env(&home, &t.0, &[("LOOM_PROJECT_WORK_DIR", "x")])?, &BootProgress::default()).await.err().expect("refused");
    assert!(refused(&error), "{error:#}");
    assert_eq!(snapshot(&t.0), before, "no lock file, no .gitignore, no key, no changed byte");
    Ok(())
}

#[tokio::test]
async fn the_opt_in_lets_the_boot_go_on_to_claim_the_home() -> Result<(), EnvError> {
    let t = Temp::new("optin");
    let home = t.0.join(".loom");
    let vars = [("LOOM_WORKTREE", "x"), ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")];
    let progress = BootProgress::default();
    let prepared = prepare(&env(&home, &t.0, &vars)?, &progress).await.expect("boots");
    assert!(progress.home_locked());
    assert!(home.join("loom.db").is_file());
    let store = prepared.store.clone();
    drop(prepared);
    assert!(tokio::time::timeout(std::time::Duration::from_secs(30), store.close()).await.is_ok(), "the store closed");
    Ok(())
}
