//! The scan over real git repositories and real linked worktrees, with NUL-filled files planted the way a crash leaves them.

use std::path::{Path, PathBuf};
use std::process::Command;

use loom_contract::test_support::skip;

use super::*;
use crate::canonical_git::tests::{have_git, hermetic_env, repo_with, TempDir};

struct Tree {
    _dir: TempDir,
    env: EnvVars,
    main: PathBuf,
    /// A linked worktree of `main` (its `.git` is a pointer file).
    linked: PathBuf,
    scratch: PathBuf,
}

fn git_in(dir: &Path, env: &EnvVars, args: &[&str]) {
    crate::canonical_git::tests::git(dir, env, args);
}

/// `main` has `a.rs` and `b.rs` committed with real text; `linked` is a worktree of it on its own branch.
fn tree() -> Tree {
    let dir = TempDir::new("nulscan");
    let env = hermetic_env(dir.path());
    let main = dir.path().join("main");
    std::fs::create_dir_all(&main).unwrap();
    repo_with(&main, &env, &[("a.rs", "fn a() {}\n"), ("b.rs", "fn b() {}\n"), ("d/c.rs", "fn c() {}\n")]);
    let linked = dir.path().join("linked");
    git_in(&main, &env, &["worktree", "add", "-q", "-b", "w", &linked.to_string_lossy()]);
    let linked = real_path(&linked).unwrap();
    let scratch = dir.path().join("scratch");
    std::fs::create_dir_all(&scratch).unwrap();
    Tree { main: real_path(&main).unwrap(), _dir: dir, env, linked, scratch }
}

fn run(t: &Tree, worktree: &Path, limits: ScanLimits) -> Option<NulScan> {
    let git = CanonicalGit::new(worktree, Duration::from_secs(20), t.env.clone(), t.scratch.join("sentinels"), None);
    scan_worktree(&git, worktree, &limits)
}

fn scan(t: &Tree, worktree: &Path) -> Option<NulScan> {
    run(t, worktree, ScanLimits::default())
}

/// The file as a crash leaves it: the same size, every byte 0x00.
fn zero(path: &Path) {
    let len = std::fs::metadata(path).map_or(16, |m| m.len().max(1));
    std::fs::write(path, vec![0u8; len as usize]).unwrap();
}

fn plant(path: &Path, bytes: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn a_worktree_with_nothing_changed_scans_clean() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    assert_eq!(scan(&t, &t.linked), Some(NulScan::default()), "a scan that ran and found nothing is Some(empty), not None");
}

#[test]
fn a_linked_worktree_is_scanned_and_tracked_untracked_and_newly_added_files_are_told_apart() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    zero(&t.linked.join("a.rs"));
    plant(&t.linked.join("new dir").join("u.rs"), &[0; 32]);
    plant(&t.linked.join("staged.rs"), &[0; 8]);
    git_in(&t.linked, &t.env, &["add", "staged.rs"]);
    let found = scan(&t, &t.linked).unwrap();
    assert_eq!((found.count, found.tracked_count, found.untracked_count), (3, 1, 2));
    assert_eq!(found.paths, ["a.rs"]);
    let mut untracked = found.untracked_paths.clone();
    untracked.sort();
    assert_eq!(untracked, ["new dir/u.rs", "staged.rs"], "a staged new file has no HEAD copy, so it counts as untracked");
}

#[test]
fn a_file_with_any_live_byte_an_empty_file_and_a_deleted_file_are_not_flagged() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    plant(&t.linked.join("a.rs"), &[0, 0, 0, 5, 0, 0]);
    plant(&t.linked.join("empty.rs"), b"");
    std::fs::remove_file(t.linked.join("b.rs")).unwrap();
    plant(&t.linked.join("gone-then-zero.rs"), &[0; 4]);
    git_in(&t.linked, &t.env, &["add", "gone-then-zero.rs"]);
    std::fs::remove_file(t.linked.join("gone-then-zero.rs")).unwrap();
    assert_eq!(scan(&t, &t.linked), Some(NulScan::default()));
}

#[test]
fn a_file_taken_out_of_the_index_but_still_on_disk_is_counted_once() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    zero(&t.linked.join("a.rs"));
    git_in(&t.linked, &t.env, &["rm", "-q", "-f", "--cached", "a.rs"]);
    let found = scan(&t, &t.linked).unwrap();
    assert_eq!(
        (found.count, found.untracked_paths.as_slice()),
        (1, ["a.rs".to_owned()].as_slice()),
        "the `D ` record is skipped, the `??` one counts"
    );
}

#[test]
fn a_renamed_file_that_is_nul_filled_is_named_by_its_new_path() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    git_in(&t.linked, &t.env, &["mv", "a.rs", "moved.rs"]);
    zero(&t.linked.join("moved.rs"));
    let found = scan(&t, &t.linked).unwrap();
    assert_eq!((found.count, found.paths.as_slice()), (1, ["moved.rs".to_owned()].as_slice()));
}

#[test]
fn loom_s_own_injections_are_never_flagged_and_a_real_file_beside_them_still_is() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    plant(&t.linked.join(".claude").join("settings.local.json"), &[0; 16]);
    plant(&t.linked.join(".claude").join("skills").join("s").join("SKILL.md"), &[0; 16]);
    plant(&t.linked.join("AGENTS.md"), &[0; 16]);
    plant(&t.linked.join("real.rs"), &[0; 16]);
    let found = scan(&t, &t.linked).unwrap();
    assert_eq!((found.count, found.untracked_paths.as_slice()), (1, ["real.rs".to_owned()].as_slice()));
}

#[test]
fn only_the_first_files_up_to_the_cap_are_examined_and_only_the_first_paths_are_named() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    for name in ["u1.rs", "u2.rs", "u3.rs", "u4.rs"] {
        plant(&t.linked.join(name), &[0; 8]);
    }
    let capped = run(&t, &t.linked, ScanLimits { max_files: 2, ..ScanLimits::default() }).unwrap();
    assert_eq!(capped.count, 2, "files past the cap are not looked at");
    let named = run(&t, &t.linked, ScanLimits { max_paths_named: 1, ..ScanLimits::default() }).unwrap();
    assert_eq!((named.count, named.untracked_count, named.untracked_paths.len()), (4, 4, 1), "the count is whole, the list is bounded");
}

#[test]
fn a_directory_that_git_cannot_read_is_not_scanned_and_is_never_a_clean_scan() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    let broken = t.scratch.join("broken");
    std::fs::create_dir_all(broken.join(".git")).unwrap();
    plant(&broken.join("z.rs"), &[0; 8]);
    assert_eq!(scan(&t, &broken), None, "git exits non-zero in a .git that is no repository");
    let bare = t.scratch.join("no-git");
    std::fs::create_dir_all(&bare).unwrap();
    assert_eq!(scan(&t, &bare), None, "no .git at all");
    assert_eq!(scan(&t, &t.scratch.join("missing")), None, "no directory at all");
    assert!(scan(&t, &t.linked).is_some(), "control: the same call on a real worktree runs");
}

#[test]
fn the_real_scan_bounds_its_git_call_by_the_shared_runner_timeout() {
    let scan = GitWorktreeScan::new(Vec::new(), PathBuf::from("/s"));
    assert_eq!(scan.timeout, loom_setup_host::GIT_TIMEOUT, "the reference's 15 s, not a longer one of this port's own");
}

#[test]
fn a_worktree_whose_dot_git_is_a_directory_with_a_commondir_redirect_is_refused() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    let planted = t.scratch.join("planted");
    std::fs::create_dir_all(&planted).unwrap();
    git_in(&planted, &t.env, &["init", "-q"]);
    plant(&planted.join("z.rs"), &[0; 8]);
    assert_eq!(scan(&t, &planted).map(|s| s.count), Some(1), "control: the same repository without the redirect is scanned");
    let redirect = format!("{}\n", t.main.join(".git").display());
    plant(&planted.join(".git").join("commondir"), redirect.as_bytes());
    let git = CanonicalGit::new(&planted, Duration::from_secs(20), t.env.clone(), t.scratch.join("sentinels"), None);
    let plain = Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&planted)
        .env_clear()
        .envs(t.env.iter().map(|(k, v)| (k, v)))
        .output()
        .unwrap();
    assert!(plain.status.success(), "control: git itself would answer for this directory, so only the refusal can make the scan None");
    assert_eq!(scan_worktree(&git, &planted, &ScanLimits::default()), None);
}

#[cfg(unix)]
#[test]
fn a_worktree_whose_dot_git_is_a_symlink_is_refused() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    let linked = t.scratch.join("via-link");
    std::fs::create_dir_all(&linked).unwrap();
    std::os::unix::fs::symlink(t.main.join(".git"), linked.join(".git")).unwrap();
    assert_eq!(scan(&t, &linked), None);
    assert!(scan(&t, &t.main).is_some(), "control: the real directory behind the link is scanned");
}

#[test]
fn a_git_call_that_does_not_finish_in_its_bound_is_not_scanned() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    zero(&t.linked.join("a.rs"));
    let impatient = CanonicalGit::new(&t.linked, Duration::ZERO, t.env.clone(), t.scratch.join("sentinels"), None);
    assert_eq!(scan_worktree(&impatient, &t.linked, &ScanLimits::default()), None);
    assert_eq!(scan(&t, &t.linked).map(|s| s.count), Some(1), "control: with a real bound the same worktree is flagged");
}

fn index_bytes(repo: &Path) -> Vec<u8> {
    std::fs::read(repo.join(".git").join("index")).unwrap()
}

fn make_stat_stale(repo: &Path, bump: u64) {
    let when = std::time::SystemTime::now() + Duration::from_secs(5 * bump);
    for name in ["a.rs", "b.rs", "d/c.rs"] {
        std::fs::OpenOptions::new().write(true).open(repo.join(name)).unwrap().set_modified(when).unwrap();
    }
}

#[test]
fn the_scan_leaves_a_stat_stale_index_untouched_where_a_plain_status_rewrites_it() {
    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    make_stat_stale(&t.main, 1);
    let before = index_bytes(&t.main);
    let plain = Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&t.main)
        .env_clear()
        .envs(t.env.iter().map(|(k, v)| (k, v)))
        .output()
        .unwrap();
    assert!(plain.status.success());
    assert_ne!(index_bytes(&t.main), before, "control: a plain status rewrites a stat-stale index");
    make_stat_stale(&t.main, 2);
    let before = index_bytes(&t.main);
    assert_eq!(scan(&t, &t.main), Some(NulScan::default()));
    assert_eq!(index_bytes(&t.main), before, "the scan took no index lock");
    assert!(!t.main.join(".git").join("index.lock").exists());
}

#[cfg(unix)]
#[test]
fn a_configured_fsmonitor_command_is_not_run_by_the_status() {
    use std::os::unix::fs::PermissionsExt;

    if !have_git() {
        return skip("no git on this host");
    }
    let t = tree();
    let marker = t.scratch.join("fsmonitor-ran");
    let hook = t.scratch.join("hook.sh");
    plant(&hook, format!("#!/bin/sh\ntouch '{}'\n", marker.display()).as_bytes());
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    git_in(&t.main, &t.env, &["config", "core.fsmonitor", &hook.to_string_lossy()]);
    let plain = Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&t.main)
        .env_clear()
        .envs(t.env.iter().map(|(k, v)| (k, v)))
        .output()
        .unwrap();
    assert!(plain.status.success() && marker.exists(), "control: a plain status runs the configured fsmonitor command");
    std::fs::remove_file(&marker).unwrap();
    assert!(scan(&t, &t.main).is_some());
    assert!(!marker.exists(), "the scan's status ran the worker-configured fsmonitor command");
}
