use std::fs;

use super::*;
use crate::testing::{write, Tmp};

#[test]
fn the_production_wiring_finds_the_obsidian_fragment_in_the_package_assets_and_scratches_under_the_home() {
    let store =
        SkillStore::new(Path::new("h"), Path::new("elsewhere").join("skills")).with_package_assets(Some(Path::new("pkg").join("assets")));
    let env = InjectEnv::for_home(store, PathBuf::from("wt"));
    assert_eq!(env.obsidian_fragment, Path::new("pkg").join("assets").join("skill-fragments").join("obsidian-preflight.md"));
    assert_eq!((&*env.scratch_home, env.worktrees_dir), (Path::new("h"), PathBuf::from("wt")));
}

/// TS `OBSIDIAN_PREFLIGHT_FRAGMENT` is a `__dirname` path: `LOOM_ASSET_SKILLS` moves the bundled skills and never the fragment, and an override
/// ending in `..` or a dot cannot give it a lexically wrong parent.
#[test]
fn the_fragment_never_follows_the_bundled_skills_override() {
    for override_dir in [Path::new("elsewhere").join("skills"), PathBuf::from(".."), PathBuf::from("assets."), PathBuf::from("assets ")] {
        let store = SkillStore::new(Path::new("h"), override_dir).with_package_assets(Some(PathBuf::from("pkg")));
        let env = InjectEnv::for_home(store, PathBuf::from("wt"));
        assert_eq!(
            env.obsidian_fragment,
            Path::new("pkg").join("skill-fragments").join("obsidian-preflight.md"),
            "the override moved the fragment"
        );
    }
}

#[test]
fn with_no_package_assets_there_is_no_fragment_and_reading_it_fails() {
    let env = InjectEnv::for_home(SkillStore::new(Path::new("h"), Path::new("pkg").join("assets").join("skills")), PathBuf::from("wt"));
    assert_eq!(env.obsidian_fragment, PathBuf::new(), "no assets directory, no guessed path");
    assert!(fs::read(&env.obsidian_fragment).is_err(), "an empty path reads as a missing file");
}

#[test]
fn a_git_directory_is_its_own_common_dir() {
    let t = Tmp::new();
    fs::create_dir_all(t.path().join("r").join(".git")).unwrap();
    assert_eq!(FsGitDirs.common_dir(&t.path().join("r")), Some(t.path().join("r").join(".git")));
    assert_eq!(FsGitDirs.common_dir(&t.path().join("none")), None);
}

#[test]
fn a_worktree_pointer_resolves_through_its_private_dir_to_the_shared_common_dir() {
    let t = Tmp::new();
    let main = t.path().join("main").join(".git");
    let private = main.join("worktrees").join("w");
    write(&private.join("HEAD"), "ref: refs/heads/x");
    write(&private.join("commondir"), "../..\n");
    let wt = t.path().join("wt");
    write(&wt.join(".git"), &format!("gitdir: {}\n", private.display()));
    assert_eq!(FsGitDirs.common_dir(&wt), Some(main));
}

#[test]
fn a_worktree_pointer_may_be_relative_and_a_submodule_without_commondir_keeps_its_private_dir() {
    let t = Tmp::new();
    let private = t.path().join("super").join(".git").join("modules").join("m");
    write(&private.join("HEAD"), "x");
    let sub = t.path().join("sub");
    write(&sub.join(".git"), "gitdir: ../super/.git/modules/m\r\n");
    assert_eq!(FsGitDirs.common_dir(&sub), Some(resolve(&sub, "../super/.git/modules/m")));
    assert_eq!(resolve(&sub, "../super/.git/modules/m"), private);
}

#[test]
fn a_pointer_that_is_not_gitdir_shaped_or_whose_target_has_no_head_resolves_nothing() {
    let t = Tmp::new();
    let a = t.path().join("a");
    write(&a.join(".git"), "not a pointer");
    assert_eq!(FsGitDirs.common_dir(&a), None);
    let b = t.path().join("b");
    write(&b.join(".git"), "gitdir: ../missing");
    assert_eq!(FsGitDirs.common_dir(&b), None);
}

#[test]
#[cfg(windows)]
fn a_worktree_dot_git_file_with_a_drive_letter_path_resolves_the_common_dir() {
    let t = Tmp::new();
    let main = t.path().join("main").join(".git");
    let private = main.join("worktrees").join("w");
    write(&private.join("HEAD"), "x");
    write(&private.join("commondir"), "../..");
    let wt = t.path().join("wt");
    write(&wt.join(".git"), &format!("gitdir: {}\n", private.display().to_string().replace('\\', "/")));
    assert_eq!(FsGitDirs.common_dir(&wt), Some(main));
}

#[test]
fn the_cwd_comparison_key_folds_case_only_where_the_file_system_does() {
    assert_eq!(comparison_key("C:\\Repo\\X") == "c:\\repo\\x", cfg!(windows));
    assert_eq!(comparison_key("abc"), "abc");
}

#[test]
fn the_fail_closed_check_answers_unknown_for_everything() {
    assert_eq!(FailClosedTrackedCheck.tracked_files(Path::new("/r"), "x"), None);
}

#[test]
fn the_system_clock_reads_a_plausible_time() {
    assert!(SystemClock.now_ms() > 1_600_000_000_000);
}
