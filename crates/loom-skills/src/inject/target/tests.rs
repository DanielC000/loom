use std::fs;

use super::*;
use crate::testing::{link_dir, unlink_dir, Tmp};

#[test]
fn a_cwd_below_the_worktrees_directory_is_a_worktree_cwd_and_nothing_else_is() {
    let base = Path::new("/w/trees");
    assert!(is_worktree_cwd(base, Path::new("/w/trees/a")));
    assert!(is_worktree_cwd(base, Path::new("/w/trees/a/b")));
    assert!(!is_worktree_cwd(base, Path::new("/w/trees")), "the directory itself belongs to no one session");
    assert!(!is_worktree_cwd(base, Path::new("/w/trees2/a")), "a sibling that merely shares the prefix");
    assert!(!is_worktree_cwd(base, Path::new("/w/other")));
    assert!(!is_worktree_cwd(base, Path::new("/w/trees/../other")), "dot-dot is folded before comparing");
    assert!(is_worktree_cwd(base, Path::new("/w/trees/a/../b")));
    assert!(is_worktree_cwd(base, Path::new("/w/trees/..foo")), "a name that merely starts with two dots is not an escape");
}

#[test]
fn an_empty_worktrees_directory_or_cwd_is_never_a_worktree_cwd_on_any_platform() {
    let cwd = std::env::current_dir().unwrap();
    assert!(!is_worktree_cwd(Path::new(""), &cwd.join("a")), "an empty worktrees directory holds nothing");
    assert!(!is_worktree_cwd(&cwd, Path::new("")), "an empty cwd is not below anything");
    assert!(!is_worktree_cwd(Path::new(""), Path::new("")));
}

#[cfg(unix)]
#[test]
fn a_dot_dot_at_the_root_stays_at_the_root_as_path_relative_resolves_it() {
    assert!(is_worktree_cwd(Path::new("/w/trees"), Path::new("/../w/trees/a")));
    assert!(is_worktree_cwd(Path::new("/../w/trees"), Path::new("/w/trees/a")));
}

/// The expected answers are `path.win32.relative` (judge/runs/0227fdcc/node-measurement.txt): a segment ending in a dot or space is a different name.
#[cfg(windows)]
#[test]
fn a_trailing_dot_or_space_segment_is_a_different_directory_as_in_node() {
    let base = Path::new(r"C:\w\trees");
    assert!(is_worktree_cwd(base, Path::new(r"C:\w\trees\a.")));
    assert!(is_worktree_cwd(base, Path::new(r"C:\w\trees\a ")));
    assert!(!is_worktree_cwd(base, Path::new(r"C:\w\trees.\a")), "`trees.` is not `trees`");
    assert!(!is_worktree_cwd(base, Path::new(r"C:\w\trees \a")));
    assert!(is_worktree_cwd(base, Path::new(r"C:\w\x. \..\trees\a")), "the dotted segment folds away");
    assert!(is_worktree_cwd(Path::new(r"C:\..\w\trees"), Path::new(r"C:\w\trees\a")), "a dot-dot at the root stays at the root");
}

#[test]
fn windows_compares_paths_case_insensitively_and_other_platforms_do_not() {
    assert_eq!(is_worktree_cwd(Path::new("/w/Trees"), Path::new("/w/trees/a")), cfg!(windows));
}

#[test]
fn a_missing_dot_claude_is_located_and_created_and_resolves_below_the_real_cwd() {
    let t = Tmp::new();
    let located = locate(t.path(), "test").unwrap();
    assert_eq!(located.target_dir, t.path().join(".claude").join("skills"));
    let p = Placement::create(t.path(), &located).unwrap().unwrap();
    assert!(located.target_dir.is_dir());
    assert_eq!(p.skills().path(), fs::canonicalize(&located.target_dir).unwrap());
    assert_eq!(p.claude().with(&["x"]).last().map(String::as_str), Some("x"));
    assert!(Placement::resolve(t.path(), &Located { claude_dir: t.path().join("nope"), target_dir: t.path().join("nope").join("skills") })
        .unwrap()
        .is_none());
}

#[test]
fn a_directory_that_resolves_outside_the_cwd_is_refused_and_one_inside_is_not() {
    let t = Tmp::new();
    let (cwd, outside, inside) = (t.path().join("cwd"), t.path().join("outside"), t.path().join("cwd").join("inside"));
    for d in [&cwd, &outside, &inside] {
        fs::create_dir_all(d).unwrap();
    }
    if !link_dir(&outside, &cwd.join(".claude")) {
        return;
    }
    assert!(locate(&cwd, "test").is_none());
    assert!(per_skill_dir_escapes(&cwd, &cwd.join(".claude")));
    unlink_dir(&cwd.join(".claude"));
    assert!(link_dir(&inside, &cwd.join(".claude")));
    assert!(locate(&cwd, "test").is_some(), "a link that stays inside the working directory keeps working");
    assert!(!per_skill_dir_escapes(&cwd, &cwd.join(".claude")));
    unlink_dir(&cwd.join(".claude"));
}

/// Node's `realpathSync` of `repo.` and `repo ` is ENOENT, and its `mkdirSync` creates a directory of that exact name (judge/runs/f120b18f/node-measurement.txt);
/// Win32 would open the sibling `repo`, so skills would be placed into another directory's tree. The premises are asserted on `std::fs`: a dot is
/// stripped from any segment, a space only from the final one, and `.claude/skills` follow the cwd, so a trailing space is an intermediate one here.
#[cfg(windows)]
#[test]
fn a_cwd_ending_in_a_dot_or_space_is_refused_though_win32_would_open_the_stripped_sibling() {
    let t = Tmp::new();
    let repo = t.path().join("repo");
    fs::create_dir_all(repo.join(".claude").join("skills")).unwrap();
    assert!(locate(&repo, "test").is_some(), "the plain spelling is located");
    assert!(fs::metadata(t.path().join("repo.").join(".claude")).is_ok(), "premise: std opens `repo./.claude` as `repo/.claude`");
    assert!(locate(&t.path().join("repo."), "test").is_none(), "refused: a cwd ending in a dot");
    assert!(fs::metadata(t.path().join("repo ").join(".claude")).is_err(), "premise: an intermediate trailing space is not stripped");
    assert!(locate(&t.path().join("repo "), "test").is_none(), "refused: a cwd ending in a space, found by neither");
    assert!(locate(&repo.join("sub."), "test").is_none(), "refused: a deeper segment ending in a dot");
}

#[cfg(unix)]
#[test]
fn a_cwd_ending_in_a_dot_or_space_is_an_ordinary_name_off_windows() {
    let t = Tmp::new();
    for name in ["repo.", "repo "] {
        assert!(locate(&t.path().join(name), "test").is_some(), "{name:?}");
    }
}

#[test]
fn a_child_literally_named_with_two_leading_dots_counts_as_escaped_as_the_reference_reads_it() {
    let t = Tmp::new();
    let cwd = t.path().join("cwd");
    fs::create_dir_all(cwd.join("..foo")).unwrap();
    fs::create_dir_all(cwd.join("ok")).unwrap();
    assert!(per_skill_dir_escapes(&cwd, &cwd.join("..foo")));
    assert!(!per_skill_dir_escapes(&cwd, &cwd.join("ok")));
}
