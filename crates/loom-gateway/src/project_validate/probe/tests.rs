use std::process::Command;

use super::*;
use crate::fixture::scratch;

fn init(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    assert!(Command::new("git").args(["init", "-q"]).arg(dir).status().unwrap().success());
}

fn text(p: &Path) -> String {
    p.to_str().unwrap().to_owned()
}

#[test]
fn a_git_work_tree_is_a_repo_and_nothing_else_is() {
    let s = scratch("probe-repo");
    let repo = s.0.join("repo");
    init(&repo);
    std::fs::create_dir_all(repo.join("sub")).unwrap();
    std::fs::create_dir_all(s.0.join("plain")).unwrap();
    std::fs::write(s.0.join("file.txt"), b"x").unwrap();
    let probe = RealProbe;
    assert!(probe.is_git_repo(&text(&repo)));
    assert!(
        probe.is_git_repo(&text(&repo.join("sub"))),
        "a directory inside the work tree counts, as `rev-parse --is-inside-work-tree` says"
    );
    for no in [text(&s.0.join("plain")), text(&s.0.join("file.txt")), text(&s.0.join("missing")), String::new()] {
        assert!(!probe.is_git_repo(&no), "{no:?}");
    }
}

#[test]
fn the_git_dir_itself_is_not_inside_a_work_tree() {
    let s = scratch("probe-gitdir");
    init(&s.0.join("repo"));
    assert!(!RealProbe.is_git_repo(&text(&s.0.join("repo").join(".git"))));
}

#[test]
fn the_toplevel_of_a_subdirectory_is_the_repo_root_and_a_plain_directory_has_none() {
    let s = scratch("probe-top");
    let repo = s.0.join("repo");
    init(&repo);
    std::fs::create_dir_all(repo.join("sub")).unwrap();
    std::fs::create_dir_all(s.0.join("plain")).unwrap();
    let probe = RealProbe;
    let top = probe.git_toplevel(&text(&repo.join("sub"))).unwrap();
    assert_eq!(std::fs::canonicalize(top).unwrap(), std::fs::canonicalize(&repo).unwrap());
    assert_eq!(probe.git_toplevel(&text(&s.0.join("plain"))), None);
    assert_eq!(probe.git_toplevel(&text(&s.0.join("missing"))), None);
    assert_eq!(probe.git_toplevel(""), None);
}

#[test]
fn is_dir_follows_the_filesystem_and_refuses_a_file_a_missing_path_and_an_empty_one() {
    let s = scratch("probe-dir");
    std::fs::write(s.0.join("f"), b"x").unwrap();
    let probe = RealProbe;
    assert!(probe.is_dir(&text(&s.0)));
    assert!(!probe.is_dir(&text(&s.0.join("f"))));
    assert!(!probe.is_dir(&text(&s.0.join("missing"))));
    assert!(!probe.is_dir(""));
}

#[test]
fn realpath_resolves_what_exists_and_has_no_verbatim_prefix() {
    let s = scratch("probe-real");
    let probe = RealProbe;
    let real = probe.realpath(&text(&s.0)).unwrap();
    assert!(!real.starts_with(r"\\?\"), "{real}");
    assert_eq!(probe.realpath(&text(&s.0.join("missing"))), None);
}

#[test]
fn a_verbatim_prefix_is_dropped_the_way_node_reports_a_real_path() {
    assert_eq!(strip_verbatim(r"\\?\C:\a\b".to_owned()), r"C:\a\b");
    assert_eq!(strip_verbatim(r"\\?\UNC\srv\share\x".to_owned()), r"\\srv\share\x");
    assert_eq!(strip_verbatim(r"\\?\Volume{1}\x".to_owned()), r"\\?\Volume{1}\x");
    assert_eq!(strip_verbatim("/usr/lib".to_owned()), "/usr/lib");
}

fn trusted(path: &Path) -> Result<String, String> {
    RealProbe.trusted_toplevel(&text(path))
}

fn real(path: &Path) -> String {
    RealProbe.realpath(&text(path)).unwrap()
}

#[test]
fn the_trusted_toplevel_is_the_first_directory_up_that_holds_a_plain_dot_git() {
    let s = scratch("probe-trusted");
    let repo = s.0.join("repo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::create_dir_all(repo.join("a").join("b")).unwrap();
    assert_eq!(trusted(&repo), Ok(real(&repo)));
    assert_eq!(trusted(&repo.join("a").join("b")), Ok(real(&repo)), "walks up from a subdirectory");
}

#[test]
fn a_path_that_is_not_a_real_directory_has_no_trusted_toplevel() {
    let s = scratch("probe-trusted-missing");
    let error = trusted(&s.0.join("missing")).unwrap_err();
    assert!(error.contains("does not resolve to a real, existing directory"), "{error}");
}

#[test]
fn a_dot_git_file_is_a_pointer_not_a_toplevel() {
    let s = scratch("probe-trusted-file");
    let tree = s.0.join("worktree");
    std::fs::create_dir_all(&tree).unwrap();
    std::fs::write(tree.join(".git"), b"gitdir: /elsewhere").unwrap();
    let error = trusted(&tree).unwrap_err();
    assert!(error.contains("is a FILE, not a plain checkout directory"), "{error}");
}

#[test]
fn a_dot_git_directory_with_its_own_commondir_is_refused() {
    let s = scratch("probe-trusted-commondir");
    let tree = s.0.join("linked");
    std::fs::create_dir_all(tree.join(".git")).unwrap();
    std::fs::write(tree.join(".git").join("commondir"), b"../main").unwrap();
    let error = trusted(&tree).unwrap_err();
    assert!(error.contains("carries its own \"commondir\" file"), "{error}");
}

#[test]
fn a_walk_that_reaches_the_filesystem_root_finds_no_toplevel() {
    let s = scratch("probe-trusted-none");
    let plain = s.0.join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    if trusted(&plain).is_ok() {
        return;
    }
    let error = trusted(&plain).unwrap_err();
    assert!(error.contains("reached the filesystem root without finding any \".git\""), "{error}");
}

#[cfg(unix)]
#[test]
fn a_symlinked_dot_git_is_refused() {
    let s = scratch("probe-trusted-link");
    let (tree, target) = (s.0.join("tree"), s.0.join("elsewhere"));
    std::fs::create_dir_all(&tree).unwrap();
    std::fs::create_dir_all(&target).unwrap();
    std::os::unix::fs::symlink(&target, tree.join(".git")).unwrap();
    let error = trusted(&tree).unwrap_err();
    assert!(error.contains("is a symlink/junction, not a real directory git created"), "{error}");
}
