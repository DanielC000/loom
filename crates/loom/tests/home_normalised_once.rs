//! `LOOM_HOME` is folded once, lexically, where `Env` reads it, so every derived path names one directory; the refusals keep the raw spelling.
//! TS: `loom-home-normalised-once.mjs` sections (1) to (4), decision 35dfb0af. The folded home carries no `..`, so what `join` builds and what the
//! kernel resolves agree; the raw home is the only value an agent-session refusal may read, because the fold erases a `..` through a link.

#![allow(clippy::disallowed_methods, reason = "a test inspects its own temp home synchronously")]

use std::ffi::OsString;
use std::path::{Path, PathBuf, MAIN_SEPARATOR};

use loom::boot::prepare;
use loom::env::{sibling_of, Env, EnvError};
use loom::real_home::{check, RealHomeRefused, RefusalKind};
use loom::stopping::BootProgress;
use loom_gateway::ProjectDirs;
use loom_store::{HomeLock, StoreError};

/// The bound on each `store.close()` and on the claim made after a close, so a regression there fails instead of hanging. Not bounded: the `prepare()`
/// awaits, and the claim made while the boot is held (`HomeLock::acquire` takes a non-blocking `try_lock`, so it returns at once).
const CLOSE_BOUND: std::time::Duration = std::time::Duration::from_secs(30);

struct Temp(PathBuf);

impl Temp {
    fn new(tag: &str) -> Self {
        let dir = loom_engine::canonical_or_resolved(&std::env::temp_dir()).join(format!("loom-lhno-{tag}-{}", std::process::id()));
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

fn env_of(home: impl Into<OsString>, vars: &[(&str, &str)]) -> Result<Env, EnvError> {
    let mut all: Vec<(OsString, OsString)> = vars.iter().map(|(k, v)| (OsString::from(*k), OsString::from(*v))).collect();
    all.push((OsString::from("LOOM_HOME"), home.into()));
    all.push((OsString::from("LOOM_PORT"), OsString::from("0")));
    Env::from_vars(all, None)
}

fn has_dotdot(path: &Path) -> bool {
    path.components().any(|c| matches!(c, std::path::Component::ParentDir))
}

/// The two directories that sit beside a home, as the daemon derives them.
fn beside(env: &Env) -> (PathBuf, PathBuf) {
    (ProjectDirs::under(&env.home, &env.project_work_root).worktrees, env.project_work_root.clone())
}

#[test]
fn a_home_spelled_with_dotdot_is_folded_once_and_the_raw_spelling_is_kept() -> Result<(), EnvError> {
    let t = Temp::new("lex");
    let spelled = t.0.join("a").join("..").join("h");
    let env = env_of(spelled.as_os_str(), &[])?;
    assert_eq!(env.home, t.0.join("h"), "the home is the folded absolute path");
    assert_eq!(env.home_raw, spelled, "the raw spelling is what a refusal reads");
    assert!(!has_dotdot(&env.home) && has_dotdot(&env.home_raw));
    let (worktrees, work) = beside(&env);
    assert_eq!((worktrees, work), (t.0.join("h-worktrees"), t.0.join("h-projects")));
    Ok(())
}

#[test]
fn a_relative_home_is_made_absolute_and_its_raw_text_stays_relative() -> Result<(), EnvError> {
    let env = env_of("some/where/../else", &[])?;
    assert_eq!(env.home_raw, Path::new("some/where/../else"));
    assert!(env.home.is_absolute() && env.home.ends_with("some/else") && !has_dotdot(&env.home), "{}", env.home.display());
    Ok(())
}

#[test]
fn the_worktrees_and_project_dirs_change_only_for_a_home_whose_last_segment_is_dotdot() -> Result<(), EnvError> {
    let t = Temp::new("sib");
    let home = t.0.join("h");
    let trailing = format!("{}{MAIN_SEPARATOR}", home.display());
    let same: [(&str, PathBuf); 3] = [
        ("a trailing separator", PathBuf::from(&trailing)),
        ("an interior `..`", t.0.join("x").join("..").join("h")),
        ("a final `.`", home.join(".")),
    ];
    for (what, spelled) in same {
        let env = env_of(spelled.as_os_str(), &[])?;
        let (worktrees, work) = beside(&env);
        assert_eq!((&worktrees, &work), (&t.0.join("h-worktrees"), &t.0.join("h-projects")), "{what}");
        let before = loom_engine::resolve(&sibling_of(&env.home_raw, "-worktrees"));
        assert_eq!(before, worktrees, "{what}: the unfolded spelling already named this directory, so nothing moves for it");
    }
    // `<t>/h/..` is `<t>`: node's `path.resolve` then `basename` names the sibling `<name of t>-worktrees` beside `<t>`, never `<t>/h/-worktrees`.
    let up = env_of(home.join("..").as_os_str(), &[])?;
    let name = t.0.file_name().expect("temp name").to_string_lossy().into_owned();
    let parent = t.0.parent().expect("temp parent");
    assert_eq!(up.home, t.0);
    assert_eq!(beside(&up), (parent.join(format!("{name}-worktrees")), parent.join(format!("{name}-projects"))));
    assert_ne!(
        loom_engine::resolve(&sibling_of(&up.home_raw, "-worktrees")),
        beside(&up).0,
        "the unfolded spelling named a different directory: this is the one case that moves"
    );
    Ok(())
}

#[test]
fn an_explicit_project_work_root_is_kept_as_given() -> Result<(), EnvError> {
    let t = Temp::new("override");
    let given = t.0.join("w").join("..").join("w2");
    let env = env_of(t.0.join("h").as_os_str(), &[("LOOM_PROJECT_WORK_ROOT", given.to_str().expect("utf-8"))])?;
    assert_eq!(env.project_work_root, given, "TS reads this override raw");
    Ok(())
}

#[tokio::test]
async fn a_boot_on_a_dotdot_home_makes_the_folded_directory_and_no_stray_one() -> Result<(), EnvError> {
    let t = Temp::new("boot");
    let spelled = t.0.join("stray").join("..").join(".loom");
    let vars = [("LOOM_WORKTREE", "x"), ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")];
    let prepared = prepare(&env_of(spelled.as_os_str(), &vars)?, &BootProgress::default()).await.expect("boots");
    assert!(t.0.join(".loom").join("loom.db").is_file(), "the data is in the folded home");
    assert!(!t.0.join("stray").exists(), "a raw mkdir through `stray/..` would have made this");
    let store = prepared.store.clone();
    drop(prepared);
    assert!(tokio::time::timeout(std::time::Duration::from_secs(30), store.close()).await.is_ok(), "the store closed");
    Ok(())
}

/// A normal home boots through the real `prepare`, the lock file and the database exist, a second claim fails with the home-locked error while the
/// boot is held, and the claim is free again once the boot is dropped and its store closed (the claim spans the boot and no longer).
#[tokio::test]
async fn a_normal_home_boots_and_holds_its_lock() -> Result<(), EnvError> {
    let t = Temp::new("lock");
    let env = env_of(t.0.join("h").as_os_str(), &[("LOOM_WORKTREE", "x"), ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")])?;
    let prepared = prepare(&env, &BootProgress::default()).await.expect("boots");
    assert!(env.home.join("daemon.lock").is_file() && env.home.join("loom.db").is_file());
    let held = HomeLock::acquire(&env.home).await;
    assert!(matches!(held, Err(StoreError::HomeLocked(_))), "the boot's claim is still held: {held:?}");
    let store = prepared.store.clone();
    drop(prepared);
    assert!(tokio::time::timeout(CLOSE_BOUND, store.close()).await.is_ok(), "the store closed");
    let freed = HomeLock::acquire_once_released(&env.home, CLOSE_BOUND).await;
    assert!(freed.is_ok(), "the claim is released once the boot is dropped and the store closed: {:?}", freed.err());
    Ok(())
}

/// Node makes `loom.` literally; `std::fs` makes `loom`. A Windows home ending in a dot or space is therefore refused where `Env` reads it, before
/// anything can create it. Where a build does NOT refuse, the real `prepare` runs on that home, so the directory listing at the end can fail: a
/// removed refusal leaves a `loom` behind (what Win32 makes of `loom.`), and so does a refusal that is checked after something has created the home.
#[cfg(windows)]
#[tokio::test]
async fn a_refused_windows_home_never_creates_a_directory() {
    let t = Temp::new("trail");
    for name in ["loom.", "loom ", "loom.."] {
        let spelled = format!("{}{MAIN_SEPARATOR}{name}", t.0.display());
        match env_of(spelled.as_str(), &[]) {
            Err(refused) => assert!(matches!(refused, EnvError::TrailingDotOrSpace { var: "LOOM_HOME", .. }), "{name:?}: {refused:?}"),
            Ok(env) => {
                if let Ok(prepared) = prepare(&env, &BootProgress::default()).await {
                    let store = prepared.store.clone();
                    drop(prepared);
                    assert!(tokio::time::timeout(CLOSE_BOUND, store.close()).await.is_ok(), "the store closed");
                }
            }
        }
    }
    let left = std::fs::read_dir(&t.0).map(|entries| entries.count());
    assert_eq!(left.ok(), Some(0), "nothing was created under any of the spellings");
}

#[test]
fn the_refusal_reads_and_names_the_raw_spelling() -> Result<(), EnvError> {
    let t = Temp::new("refuse");
    let home = t.0.join(".loom");
    std::fs::create_dir_all(&home).unwrap_or_default();
    std::fs::create_dir_all(t.0.join("a")).expect("the `a` the spelling steps out of");
    let spelled = t.0.join("a").join("..").join(".loom");
    let stamp = home.to_str().expect("utf-8");
    let refused = check(&env_of(spelled.as_os_str(), &[("LOOM_WORKTREE", "x"), ("LOOM_DAEMON_HOME", stamp)])?).expect_err("refused");
    let RealHomeRefused { home: named, kind, .. } = refused;
    assert_eq!(kind, RefusalKind::RealHome, "an existing `a` makes the dotted spelling the real home, not an ambiguous tail");
    assert_eq!(Path::new(&named), spelled, "the message echoes the spelling the human typed, as the TS does");
    assert!(Path::new(&named).components().any(|c| c == std::path::Component::ParentDir));
    let human = check(&env_of(spelled.as_os_str(), &[("LOOM_DAEMON_HOME", stamp)])?);
    assert!(human.is_ok(), "no agent-session marker, no refusal");
    Ok(())
}
