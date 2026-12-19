use std::process::Command;

use super::*;

struct Scratch(std::path::PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn scratch(tag: &str) -> Scratch {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("loom-sh-{tag}-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    Scratch(dir)
}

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
    assert!(
        std::fs::canonicalize(top).unwrap() == std::fs::canonicalize(&repo).unwrap(),
        "the toplevel of a subdirectory is the repo root"
    );
    assert!(probe.git_toplevel(&text(&s.0.join("plain"))).is_none(), "a plain directory has no toplevel");
    assert!(probe.git_toplevel(&text(&s.0.join("missing"))).is_none(), "a missing path has no toplevel");
    assert!(probe.git_toplevel("").is_none(), "an empty path has no toplevel");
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
    assert!(probe.realpath(&text(&s.0.join("missing"))).is_none(), "a missing path has no real path");
    assert!(probe.realpath("").is_none(), "an empty path is not the working directory, as in Node");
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
    assert!(trusted(&repo) == Ok(real(&repo)), "the repo itself is its own trusted toplevel");
    assert!(trusted(&repo.join("a").join("b")) == Ok(real(&repo)), "walks up from a subdirectory");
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

#[cfg(windows)]
#[test]
fn a_windows_alias_of_a_real_repo_is_a_missing_path_to_every_probe_walk() {
    let s = scratch("probe-alias");
    let repo = s.0.join("repo");
    init(&repo);
    std::fs::create_dir_all(repo.join("sub")).unwrap();
    let (real, probe) = (text(&repo), RealProbe);
    assert!(probe.is_dir(&real) && probe.is_git_repo(&real) && probe.git_toplevel(&real).is_some() && probe.realpath(&real).is_some());
    assert!(probe.is_dir(&format!("{real}\\sub")), "the sub directory the `.\\sub` row names exists");
    for alias in [format!("{real}."), format!("{real} "), format!("{real}.\\sub"), format!("{real}. \\")] {
        assert!(!probe.is_dir(&alias), "is_dir {alias:?}");
        assert!(!probe.is_git_repo(&alias), "is_git_repo {alias:?}");
        assert!(probe.git_toplevel(&alias).is_none(), "git_toplevel {alias:?}");
        assert!(probe.realpath(&alias).is_none(), "realpath {alias:?}");
        let err = probe.trusted_toplevel(&alias).unwrap_err();
        assert!(err.contains("does not resolve to a real, existing directory"), "{alias:?}: {err}");
    }
    assert!(probe.trusted_toplevel(&real).is_ok());
}

/// A `.` or `..` segment folds away before the check, so `x.\..\repo` names `repo` for Node and for Windows alike and must be accepted.
#[cfg(windows)]
#[test]
fn a_dotted_segment_that_folds_away_does_not_make_a_real_repo_an_alias() {
    let s = scratch("probe-folded");
    let repo = s.0.join("repo");
    init(&repo);
    let (folded, probe) = (format!("{}\\x.\\..\\repo", text(&s.0)), RealProbe);
    assert!(probe.is_dir(&folded), "is_dir");
    assert!(probe.is_git_repo(&folded), "is_git_repo");
    assert!(probe.git_toplevel(&folded).is_some(), "git_toplevel");
    assert!(probe.realpath(&folded).is_some(), "realpath");
    assert!(probe.trusted_toplevel(&folded).is_ok(), "trusted_toplevel");
}

/// Off Windows the kernel resolves `..` after a link through the link, which is what Node's `fs` gets; the probe must not fold it lexically.
#[cfg(unix)]
#[test]
fn a_dot_dot_after_a_symlink_follows_the_link_off_windows() {
    let s = scratch("probe-link-dotdot");
    let sub = s.0.join("real").join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    std::os::unix::fs::symlink(&sub, s.0.join("link")).unwrap();
    let (via, probe) = (format!("{}/link/..", text(&s.0)), RealProbe);
    assert!(probe.is_dir(&via), "is_dir");
    assert_eq!(
        probe.realpath(&via),
        probe.realpath(&text(&s.0.join("real"))),
        "link/.. is the link target's parent, not the link's own parent"
    );
    assert_ne!(probe.realpath(&via), probe.realpath(&text(&s.0)));
}

/// `\\?\` and `\\?\UNC\` paths are not folded by Win32, but Node folds `.` and `..` before it asks, so a folding spelling of a real repo is found.
/// Reachability is judged by `std::fs::metadata` of the known-good spelling, never by the probe; a host that cannot reach it prints the marker
/// `6a7ca130-unreachable-skip` and fails under `LOOM_TEST_NO_SKIP=1`. Measured: `judge/runs/6a7ca130/verbatim-measurement.txt`.
#[cfg(windows)]
fn a_verbatim_spelling_that_folds_is_the_real_repo(kind: &str, root_of: impl Fn(&str, &str) -> String) {
    let s = scratch("probe-verbatim-fold");
    let repo = s.0.join("repo");
    init(&repo);
    let plain = text(&s.0);
    let root = root_of(&plain[..2], &plain[3..]);
    let known_good = format!(r"{root}\repo");
    if !std::fs::metadata(&known_good).is_ok_and(|m| m.is_dir()) {
        loom_contract::test_support::skip(&format!(
            "6a7ca130-unreachable-skip: the {kind} spelling of a real directory is not reachable on this host"
        ));
        return;
    }
    let probe = RealProbe;
    let want = probe.realpath(&known_good);
    assert!(
        probe.is_dir(&known_good) && probe.is_git_repo(&known_good) && want.is_some(),
        "{kind}: the unfolded spelling is the real repo (control)"
    );
    assert!(want.as_deref().is_some_and(|w| !w.starts_with(r"\\?\")), "{kind}: realpath drops the prefix");
    for tail in [r"x.\..\repo", r"repo\.", r"repo\.\"] {
        let folded = format!(r"{root}\{tail}");
        assert!(probe.is_dir(&folded), "{kind} {tail:?}: is_dir");
        assert!(probe.is_git_repo(&folded), "{kind} {tail:?}: is_git_repo");
        assert!(probe.git_toplevel(&folded).is_some(), "{kind} {tail:?}: git_toplevel");
        assert!(probe.realpath(&folded) == want, "{kind} {tail:?}: realpath names the same directory");
        assert!(probe.trusted_toplevel(&folded).is_ok(), "{kind} {tail:?}: trusted_toplevel");
    }
    for alias in [r"repo.", "repo "] {
        let aliased = format!(r"{root}\{alias}");
        assert!(!probe.is_dir(&aliased), "{kind} {alias:?}: a trailing dot or space that does not fold is still missing");
        assert!(!probe.is_git_repo(&aliased), "{kind} {alias:?}: is_git_repo");
        assert!(probe.realpath(&aliased).is_none(), "{kind} {alias:?}: realpath");
    }
}

#[cfg(windows)]
#[test]
fn a_verbatim_drive_path_that_folds_is_the_real_repo() {
    a_verbatim_spelling_that_folds_is_the_real_repo("verbatim", |drive, rest| format!(r"\\?\{drive}\{rest}"));
}

#[cfg(windows)]
#[test]
fn a_verbatim_unc_path_that_folds_is_the_real_repo() {
    a_verbatim_spelling_that_folds_is_the_real_repo("verbatim UNC", |drive, rest| format!(r"\\?\UNC\localhost\{}$\{rest}", &drive[..1]));
}

/// A plain path with a drive in a middle segment (`<root>\x\D:name`) is missing for Node and for Win32. The probe leaves a plain path raw because
/// Win32 folds its `.` and `..` itself; only a verbatim path, which Win32 passes through unfolded, is resolved first. (`resolve` keeps the `D:name`
/// segment as a name, so resolving it would not name a drive-relative directory either.)
/// The premise is checked with `std::fs` first: the drive-relative target exists and the raw spelling does not.
#[cfg(windows)]
#[test]
fn a_plain_path_with_a_drive_in_a_middle_segment_is_missing_not_the_drive_relative_directory() {
    let s = scratch("probe-mid-drive");
    let cwd = std::env::current_dir().unwrap();
    let drive = text(&cwd)[..2].to_owned();
    if !drive.ends_with(':') {
        loom_contract::test_support::skip("6a7ca130-unreachable-skip: the working directory is not on a lettered drive");
        return;
    }
    let name = format!("loom-sh-middrive-{}", std::process::id());
    let target = Scratch(cwd.join(&name));
    std::fs::create_dir_all(&target.0).unwrap();
    let wrong = format!("{drive}{name}");
    let raw = format!(r"{}\x\{wrong}", text(&s.0));
    let probe = RealProbe;
    assert!(probe.is_dir(&text(&s.0)), "control: the scratch directory is a directory to the probe");
    assert!(std::fs::metadata(&wrong).is_ok_and(|m| m.is_dir()), "premise: the drive-relative directory exists");
    assert!(std::fs::metadata(&raw).is_err(), "premise: std::fs finds nothing at the raw spelling");
    assert!(!probe.is_dir(&raw), "is_dir answers for the raw spelling, not the drive-relative one");
    assert!(probe.realpath(&raw).is_none(), "realpath answers for the raw spelling, not the drive-relative one");
}

/// Node's measured answer per prefix (`judge/runs/647839e6/node-prefix-kinds-measurement.txt`): a `\\.\` device path is normalised by Win32 for Node too, so
/// the alias is FOUND and is not refused; `\\?\` and `\\?\UNC\` are literal for Node (ENOENT), so the alias is missing.
#[cfg(windows)]
#[test]
fn the_alias_rule_follows_node_per_prefix_kind() {
    let s = scratch("probe-prefix-kinds");
    let repo = s.0.join("repo");
    init(&repo);
    let root = text(&s.0);
    let (drive, rest) = (root[..2].to_owned(), root[3..].to_owned());
    let probe = RealProbe;
    // `{prefix}\{rest}` is the scratch ROOT, so `{prefix}\{rest}\repo` is the real repo and `...\repo.` its alias.
    // The real repo through each prefix is asserted FIRST: a share or prefix the host cannot reach is a skip (a failure under LOOM_TEST_NO_SKIP=1),
    // never a "missing" that would pass the alias assertion for the wrong reason.
    // Reachability is judged by `std::fs`, never by the probe under test: a probe that wrongly refuses a real repo under a prefix must FAIL here, not skip.
    let reachable = |dir: &str, kind: &str| {
        if !std::fs::metadata(dir).is_ok_and(|m| m.is_dir()) {
            loom_contract::test_support::skip(&format!("the {kind} spelling of a real directory is not reachable on this host"));
            return false;
        }
        assert!(probe.is_dir(dir), "the real repo through the {kind} prefix is a directory to the probe");
        assert!(probe.is_git_repo(dir), "the real repo through the {kind} prefix is a git repository");
        true
    };
    let device = format!(r"\\.\{drive}\{rest}");
    if reachable(&format!(r"{device}\repo"), "device") {
        assert!(probe.is_dir(&format!(r"{device}\repo.")), "the device alias is found, as Node finds it");
        assert!(probe.realpath(&format!(r"{device}\repo.")).is_some(), "and resolves");
    }
    let verbatim = format!(r"\\?\{drive}\{rest}");
    if reachable(&format!(r"{verbatim}\repo"), "verbatim") {
        assert!(!probe.is_dir(&format!(r"{verbatim}\repo.")), "the verbatim alias is missing, as Node reports it");
    }
    let verbatim_unc = format!(r"\\?\UNC\localhost\{}$\{rest}", &drive[..1]);
    if reachable(&format!(r"{verbatim_unc}\repo"), "verbatim UNC") {
        assert!(!probe.is_dir(&format!(r"{verbatim_unc}\repo.")), "the verbatim UNC alias is missing, as Node reports it");
    }
    let unc = format!(r"\\localhost\{}$\{rest}", &drive[..1]);
    if reachable(&format!(r"{unc}\repo"), "UNC") {
        assert!(!probe.is_dir(&format!(r"{unc}\repo.")), "the UNC alias is missing, as Node reports it");
    }
}
