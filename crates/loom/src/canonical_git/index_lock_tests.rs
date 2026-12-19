//! A canonical read must not rewrite the index: git refreshes the stat cache of `status` and porcelain `diff` by taking `index.lock`, and a call killed
//! holding it leaves a stale lock. TS: `canonical-git-optional-locks.mjs`. The index hash is the observable: it changes exactly when git rewrote it.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use loom_contract::test_support::skip;

use super::tests::{canonical, git, have_git, hermetic_env, repo_with, TempDir};
use super::*;

const FILES: usize = 40;

fn index_bytes(repo: &Path) -> Vec<u8> {
    std::fs::read(repo.join(".git").join("index")).unwrap()
}

/// Same content, new mtimes: every index entry is stat-stale, so a refreshing `status` or `diff` has to rewrite the index.
fn make_stat_stale(repo: &Path, bump: u64) {
    let when = SystemTime::now() + Duration::from_secs(5 * bump);
    for i in 0..FILES {
        let file = std::fs::OpenOptions::new().write(true).open(repo.join(format!("d{}", i % 4)).join(format!("f{i}.txt"))).unwrap();
        file.set_modified(when).unwrap();
    }
}

struct Fixture {
    _dir: TempDir,
    repo: PathBuf,
    env: EnvVars,
    base: String,
}

fn fixture() -> Fixture {
    let dir = TempDir::new("optlocks");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let names: Vec<String> = (0..FILES).map(|i| format!("d{}/f{i}.txt", i % 4)).collect();
    let files: Vec<(&str, &str)> = names.iter().map(|n| (n.as_str(), "x\n")).collect();
    repo_with(&repo, &env, &files);
    let base = git(&repo, &env, &["rev-parse", "HEAD"]).trim().to_owned();
    Fixture { _dir: dir, repo, env, base }
}

/// Plain `git` with none of the canonical pins (the control); `optional_locks` adds only `GIT_OPTIONAL_LOCKS=0`.
fn plain(f: &Fixture, optional_locks: bool, args: &[&str]) {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(&f.repo).env_clear().envs(f.env.iter().map(|(k, v)| (k, v)));
    if optional_locks {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    assert!(cmd.output().unwrap().status.success(), "git {args:?}");
}

fn diff_shapes(base: &str) -> Vec<Vec<String>> {
    [vec!["diff"], vec!["diff", "HEAD"], vec!["diff", base], vec!["diff", "--stat", base]]
        .into_iter()
        .map(|a| a.into_iter().map(str::to_owned).collect())
        .collect()
}

#[test]
fn canonical_env_pins_optional_locks_to_zero_in_any_windows_spelling_and_keeps_one_entry() {
    let key = |k: &(OsString, OsString)| k.0.to_string_lossy().to_ascii_uppercase() == "GIT_OPTIONAL_LOCKS";
    let ambient: EnvVars = vec![("GIT_OPTIONAL_LOCKS".into(), "1".into())];
    let unix = canonical_env(&ambient, Path::new("/r/repo"), Path::new("/s"), false);
    let pins: Vec<_> = unix.iter().filter(|e| key(e)).collect();
    assert_eq!(pins.len(), 1, "{pins:?}");
    assert_eq!(pins[0].1, "0");
    let none = canonical_env(&[], Path::new("/r/repo"), Path::new("/s"), false);
    assert_eq!(none.iter().filter(|e| key(e)).map(|e| e.1.clone()).collect::<Vec<_>>(), vec![OsString::from("0")]);
    let mixed: EnvVars = vec![("Git_Optional_Locks".into(), "1".into())];
    let win = canonical_env(&mixed, Path::new("/r/repo"), Path::new("/s"), true);
    let win_pins: Vec<_> = win.iter().filter(|e| key(e)).collect();
    assert_eq!(win_pins.len(), 1, "{win_pins:?}");
    assert_eq!(win_pins[0].1, "0");
}

#[test]
fn a_canonical_status_on_a_stat_stale_index_leaves_the_index_untouched_even_under_an_ambient_one() {
    if !have_git() {
        return skip("no git on this host");
    }
    let f = fixture();
    make_stat_stale(&f.repo, 1);
    let before = index_bytes(&f.repo);
    plain(&f, false, &["status", "--porcelain"]);
    assert_ne!(index_bytes(&f.repo), before, "control: a plain status rewrites a stat-stale index");

    make_stat_stale(&f.repo, 2);
    let before = index_bytes(&f.repo);
    let mut env = f.env.clone();
    env.push(("GIT_OPTIONAL_LOCKS".into(), "1".into()));
    canonical(&f.repo, f.repo.parent().unwrap(), &env).raw(&["status", "--porcelain"]).unwrap();
    assert_eq!(index_bytes(&f.repo), before, "the canonical status took no lock");
}

#[test]
fn canonical_diffs_on_a_stat_stale_index_leave_the_index_untouched() {
    if !have_git() {
        return skip("no git on this host");
    }
    let f = fixture();
    let g = canonical(&f.repo, f.repo.parent().unwrap(), &f.env);
    for (i, args) in diff_shapes(&f.base).iter().enumerate() {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        make_stat_stale(&f.repo, 10 + 2 * i as u64);
        let before = index_bytes(&f.repo);
        plain(&f, true, &args);
        assert_ne!(
            index_bytes(&f.repo),
            before,
            "control: a plain git {args:?} rewrites a stat-stale index even under GIT_OPTIONAL_LOCKS=0"
        );
        make_stat_stale(&f.repo, 11 + 2 * i as u64);
        let before = index_bytes(&f.repo);
        g.raw(&args).unwrap();
        assert_eq!(index_bytes(&f.repo), before, "the canonical git {args:?} took no lock");
    }
}

#[test]
fn the_canonical_diff_reports_only_the_real_edit_among_stat_stale_files() {
    if !have_git() {
        return skip("no git on this host");
    }
    let f = fixture();
    let edited = f.repo.join("d1").join("f1.txt");
    std::fs::write(&edited, "CHANGED\n").unwrap();
    make_stat_stale(&f.repo, 1);
    let g = canonical(&f.repo, f.repo.parent().unwrap(), &f.env);
    let stat = g.raw(&["diff", "--stat", &f.base]).unwrap();
    assert_eq!(stat.lines().filter(|l| l.contains("f") && l.contains('|')).count(), 1, "{stat}");
    assert!(stat.contains("f1.txt"), "{stat}");
    let patch = g.raw(&["diff", &f.base]).unwrap();
    assert_eq!(patch.matches("diff --git ").count(), 1, "{patch}");
    assert!(patch.contains("+CHANGED"), "{patch}");
}
