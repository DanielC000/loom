//! The expected strings are Node v22.16.0's `path.win32.join(root, id)` / `path.posix.join(root, id)`, measured by
//! `judge/runs/126a7013/node-path-join.mjs` (output in `node-path-join.txt`). A path is the host's own type, so the Windows rows run on a Windows
//! host and the POSIX rows on a POSIX one.

use std::path::Path;

use super::*;

fn dir(root: &str, id: &str) -> String {
    project_work_dir(Path::new(root), id).unwrap().to_string_lossy().into_owned()
}

#[cfg(windows)]
#[test]
fn a_windows_root_folds_like_path_win32_join() {
    for (root, expected) in [
        (r"C:\w\x.\..\y", r"C:\w\y\id"),
        (r"C:\w\x\..\y", r"C:\w\y\id"),
        (r"C:\w\\a\.\b\", r"C:\w\a\b\id"),
        (r"C:\w\.", r"C:\w\id"),
        (r"C:/w/a/../b", r"C:\w\b\id"),
        (r"C:\w\x. \..\y", r"C:\w\y\id"),
        (r"C:\w\a..\..\b", r"C:\w\b\id"),
        (r"C:\..\..", r"C:\id"),
        (r"\\srv\sh\a\..\b", r"\\srv\sh\b\id"),
        (r"C:\w\x...\..\y", r"C:\w\y\id"),
    ] {
        assert_eq!(dir(root, "id"), expected, "{root}");
    }
}

#[cfg(windows)]
#[test]
fn a_trailing_dot_or_space_that_nothing_pops_stays_in_the_path() {
    assert_eq!(dir(r"C:\w\x.", "id"), r"C:\w\x.\id");
    assert_eq!(dir(r"C:\w\x ", "id"), r"C:\w\x \id");
}

/// `path.win32.join` keeps `\w\x` (rooted, no drive) and `C:w\x` (drive-relative) as written; the daemon anchors them, on the current drive and on
/// drive C's working directory, because a session would read them against its own.
#[cfg(windows)]
#[test]
fn a_root_without_a_drive_or_a_drive_relative_one_is_anchored() {
    let cwd = std::env::current_dir().unwrap();
    let drive = cwd.components().next().unwrap().as_os_str().to_string_lossy().into_owned();
    assert_eq!(dir(r"\w\x", "id"), format!(r"{drive}\w\x\id"));
    assert_eq!(dir(r"\w\x\..\y", "id"), format!(r"{drive}\w\y\id"));
    for (root, tail) in [(r"C:w\x", r"w\x\id"), (r"C:w\x\..\y", r"w\y\id")] {
        let got = project_work_dir(Path::new(root), "id").unwrap();
        assert!(got.is_absolute(), "{root}: {got:?}");
        assert!(got.to_string_lossy().starts_with("C:"), "{root}: {got:?}");
        assert!(got.ends_with(tail), "{root}: {got:?}");
    }
}

#[cfg(unix)]
#[test]
fn a_posix_root_folds_like_path_posix_join() {
    for (root, expected) in [
        ("/w/a/../b", "/w/b/id"),
        ("/w//a/./b/", "/w/a/b/id"),
        ("/w/x./../y", "/w/y/id"),
        ("/w/x /../y", "/w/y/id"),
        ("/w/..", "/id"),
        ("/..", "/id"),
        ("/w/a/..", "/w/id"),
    ] {
        assert_eq!(dir(root, "id"), expected, "{root}");
    }
}

/// `path.join` keeps a relative root relative. The session reads that string against ITS cwd (its worktree), not the daemon's, so TS points it at
/// the wrong directory; the folded path is absolute against the daemon's cwd, the directory the daemon made.
#[test]
fn a_relative_root_comes_back_absolute_against_the_daemons_cwd() {
    let cwd = std::env::current_dir().unwrap();
    let got = project_work_dir(Path::new("rel/a/../b"), "id").unwrap();
    assert!(got.is_absolute(), "{got:?}");
    assert_eq!(got, resolve(&cwd).join("rel").join("b").join("id"));
}

#[test]
fn an_id_that_is_not_a_plain_token_is_refused_and_never_folded_into_the_path() {
    for id in ["", ".", "..", "...", " ", "p1.", "p1 ", "p 1", ".p1", "../x", "a/b", r"a\b", "/abs", r"C:\abs", "C:"] {
        assert!(project_work_dir(Path::new("/w"), id).is_err(), "{id:?}");
    }
}

#[test]
fn a_daemon_made_uuid_id_and_an_inner_dotted_name_are_plain_tokens() {
    for id in ["c36e8691-44d8-44ae-91ed-1bae3c632b33", "p.1", "a..b", "P_1-x"] {
        assert!(project_work_dir(Path::new("/w"), id).unwrap().ends_with(id), "{id:?}");
    }
}
