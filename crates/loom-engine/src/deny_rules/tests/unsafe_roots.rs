//! Each builder that splices a host path into a rule refuses an unsafe one, and only when it splices it (decision 4719181f).

use std::path::{Path, PathBuf};

use loom_contract::enums::SessionRole;

use crate::claude_config::ClaudeDirs;
use crate::deny_rules::{
    loom_home_write_deny_rules, other_project_transcript_deny_rules, role_transcript_deny_rules, settings_dir_read_deny_rules,
    transcript_root_read_deny_rules, PlatformHomePaths,
};
use crate::env::EnvPlatform;

const POSIX: EnvPlatform = EnvPlatform::Posix;
const WINDOWS: EnvPlatform = EnvPlatform::Windows;

fn identity(p: &Path) -> PathBuf {
    p.to_path_buf()
}

fn label_of<T>(result: Result<T, crate::UnsafeDenyRoot>) -> String {
    result.err().expect("refused").label
}

#[test]
fn the_settings_directory_refuses_on_either_spelling() {
    let ok = Path::new("/h/.loom/tmp/settings");
    assert_eq!(label_of(settings_dir_read_deny_rules(Path::new("/h/[a]/s"), ok, POSIX, false)), "settings directory (under LOOM_HOME)");
    assert_eq!(label_of(settings_dir_read_deny_rules(ok, Path::new("/real*/s"), POSIX, false)), "settings directory (under LOOM_HOME)");
    assert!(settings_dir_read_deny_rules(Path::new("/h/[a]/s"), ok, POSIX, true).is_ok());
}

#[test]
fn the_home_refuses_on_the_raw_or_the_real_spelling_and_a_windows_profile_with_brackets_is_one() {
    let safe = Path::new("/real/.loom");
    assert_eq!(label_of(loom_home_write_deny_rules(Path::new("/r[1]/.loom"), safe, None, None, &identity, POSIX, false)), "LOOM_HOME");
    assert_eq!(label_of(loom_home_write_deny_rules(safe, Path::new("/real?/.loom"), None, None, &identity, POSIX, false)), "LOOM_HOME");
    let jo = Path::new(r"C:\Users\Jo [Admin]\.loom");
    assert_eq!(label_of(loom_home_write_deny_rules(jo, jo, None, None, &identity, WINDOWS, false)), "LOOM_HOME");
    let plain = Path::new(r"C:\Users\Jo\.loom");
    assert!(loom_home_write_deny_rules(plain, plain, None, None, &identity, WINDOWS, false).is_ok(), "a Windows separator is no hit");
    assert!(loom_home_write_deny_rules(jo, jo, None, None, &identity, WINDOWS, true).is_ok());
}

#[test]
fn a_posix_home_with_a_backslash_is_refused_even_though_the_rule_text_would_hide_it() {
    let home = Path::new(r"/srv/a\b/.loom");
    assert_eq!(label_of(loom_home_write_deny_rules(home, home, None, None, &identity, POSIX, false)), "LOOM_HOME");
}

#[test]
fn a_rebound_platform_root_refuses_by_its_own_label_only_where_a_rule_is_emitted() {
    let home = Path::new("/real/.loom");
    let worker = SessionRole::from("worker");
    let repo = PlatformHomePaths { repo_paths: vec![PathBuf::from("/rebound[1]")], vault_path: None };
    assert_eq!(label_of(loom_home_write_deny_rules(home, home, Some(&worker), Some(&repo), &identity, POSIX, false)), "Platform repo path");
    let vault = PlatformHomePaths { repo_paths: vec![], vault_path: Some(PathBuf::from("/vault*")) };
    assert_eq!(
        label_of(loom_home_write_deny_rules(home, home, Some(&worker), Some(&vault), &identity, POSIX, false)),
        "Platform vault path"
    );
    let platform = SessionRole::from("platform");
    assert!(
        loom_home_write_deny_rules(home, home, Some(&platform), Some(&repo), &identity, POSIX, false).is_ok(),
        "an exempt role emits no rule for it"
    );
    assert!(
        loom_home_write_deny_rules(home, home, None, Some(&repo), &identity, POSIX, false).is_ok(),
        "a roleless session emits none either"
    );
    let same = PlatformHomePaths { repo_paths: vec![PathBuf::from("/real/.loom")], vault_path: None };
    assert!(loom_home_write_deny_rules(home, home, Some(&worker), Some(&same), &identity, POSIX, false).is_ok());
}

#[test]
fn a_rebound_root_is_checked_as_the_filesystem_names_it_not_after_its_backslashes_are_folded() {
    let home = Path::new("/real/.loom");
    let worker = SessionRole::from("worker");
    let repo = PlatformHomePaths { repo_paths: vec![PathBuf::from("/safe/repo")], vault_path: None };
    let posix_real = |_: &Path| PathBuf::from(r"/a\b");
    assert_eq!(
        label_of(loom_home_write_deny_rules(home, home, Some(&worker), Some(&repo), &posix_real, POSIX, false)),
        "Platform repo path"
    );
    let windows_real = |_: &Path| PathBuf::from(r"C:\x[1]");
    assert_eq!(
        label_of(loom_home_write_deny_rules(home, home, Some(&worker), Some(&repo), &windows_real, WINDOWS, false)),
        "Platform repo path"
    );
    let windows_safe = |_: &Path| PathBuf::from(r"C:\x\y");
    assert!(
        loom_home_write_deny_rules(home, home, Some(&worker), Some(&repo), &windows_safe, WINDOWS, false).is_ok(),
        "a Windows separator is no hit"
    );
}

#[test]
fn the_config_dir_is_checked_only_once_it_is_set() {
    let unset = ClaudeDirs::new(None, PathBuf::from("/h[1]"));
    assert!(transcript_root_read_deny_rules(&unset, POSIX, false).is_ok(), "the home-relative rule splices no host path");
    assert!(other_project_transcript_deny_rules(&unset, POSIX, "p", Path::new("/r"), false).is_ok());
    let set = ClaudeDirs::new(Some("/cfg[a]"), PathBuf::from("/h"));
    assert_eq!(label_of(transcript_root_read_deny_rules(&set, POSIX, false)), "CLAUDE_CONFIG_DIR");
    assert_eq!(label_of(other_project_transcript_deny_rules(&set, POSIX, "p", Path::new("/r"), false)), "CLAUDE_CONFIG_DIR");
    assert!(transcript_root_read_deny_rules(&set, POSIX, true).is_ok());
}

#[test]
fn another_projects_repo_path_is_never_checked_because_no_rule_splices_it() {
    let set = ClaudeDirs::new(Some("/cfg"), PathBuf::from("/h"));
    assert!(other_project_transcript_deny_rules(&set, POSIX, "p", Path::new("C:/x[a]/repo"), false).is_ok());
}

#[test]
fn the_role_transcript_rules_refuse_only_for_a_role_that_gets_them() {
    let set = ClaudeDirs::new(Some("/cfg[a]"), PathBuf::from("/h"));
    assert!(role_transcript_deny_rules(Some(&SessionRole::from("platform")), &set, POSIX, &[], false).is_err());
    assert!(role_transcript_deny_rules(Some(&SessionRole::from("worker")), &set, POSIX, &[], false).is_ok());
    assert!(role_transcript_deny_rules(None, &set, POSIX, &[], false).is_ok());
}

// A POSIX `\` is a filename character: every check below sees the path as the filesystem names it, never its forward-slashed twin (decision
// 86cf53d9). The paths are strings, so they mean the same on a Windows host.

#[test]
fn a_posix_config_dir_with_a_backslash_is_refused() {
    let set = ClaudeDirs::new(Some(r"/x/we\ird"), PathBuf::from("/h"));
    assert_eq!(label_of(transcript_root_read_deny_rules(&set, POSIX, false)), "CLAUDE_CONFIG_DIR");
}

#[test]
fn a_posix_settings_dir_real_with_a_backslash_is_refused_behind_a_clean_raw_spelling() {
    let raw = Path::new("/x/ok/settings");
    let real = Path::new(r"/x/we\ird/settings");
    assert_eq!(label_of(settings_dir_read_deny_rules(raw, real, POSIX, false)), "settings directory (under LOOM_HOME)");
}

#[test]
fn a_posix_home_real_with_a_backslash_is_refused_behind_a_clean_raw_spelling() {
    let raw = Path::new("/x/ok/.loom");
    let real = Path::new(r"/x/we\ird/.loom");
    assert_eq!(label_of(loom_home_write_deny_rules(raw, real, None, None, &identity, POSIX, false)), "LOOM_HOME");
}

#[test]
fn a_posix_settings_real_that_differs_only_by_a_backslash_adds_no_duplicate_rule_under_the_opt_out() {
    let clean = Path::new("/x/we/ird");
    let backslashed = Path::new(r"/x/we\ird");
    let rules = settings_dir_read_deny_rules(clean, backslashed, POSIX, true).unwrap();
    assert_eq!(rules, ["Read(//x/we/ird/**)"], "the rule text is slash-folded, so a second spelling only duplicates");
}

#[test]
fn a_posix_rebound_root_that_differs_from_the_home_only_by_a_backslash_is_still_checked() {
    let home = Path::new("/x/we/ird");
    let worker = SessionRole::from("worker");
    let repo = PlatformHomePaths { repo_paths: vec![PathBuf::from("/x/link")], vault_path: None };
    let vault = PlatformHomePaths { repo_paths: vec![], vault_path: Some(PathBuf::from("/x/link")) };
    let resolves_to_backslashed = |_: &Path| PathBuf::from(r"/x/we\ird");
    assert_eq!(
        label_of(loom_home_write_deny_rules(home, home, Some(&worker), Some(&repo), &resolves_to_backslashed, POSIX, false)),
        "Platform repo path"
    );
    assert_eq!(
        label_of(loom_home_write_deny_rules(home, home, Some(&worker), Some(&vault), &resolves_to_backslashed, POSIX, false)),
        "Platform vault path"
    );
}

/// Real symlinks whose targets hold a backslash: what `canonical_or_resolved` returns for them is the realpath the spawn asserts on.
#[cfg(unix)]
mod symlinked {
    use std::os::unix::fs::symlink;

    use super::*;
    use crate::canonical_or_resolved;

    struct Tree(PathBuf);

    impl Tree {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!("lm-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Self(root)
        }

        fn dir(&self, rel: &str) -> PathBuf {
            let path = self.0.join(rel);
            std::fs::create_dir_all(&path).unwrap();
            path
        }

        fn link(&self, name: &str, target: &Path) -> PathBuf {
            let path = self.0.join(name);
            symlink(target, &path).unwrap();
            path
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_symlinked_settings_dir_whose_target_holds_a_backslash_is_refused() {
        let tree = Tree::new("set");
        let link = tree.link("settings", &tree.dir(r"we\ird"));
        let real = canonical_or_resolved(&link);
        assert!(real.to_string_lossy().contains('\\'), "the realpath keeps the backslash: {real:?}");
        assert_eq!(label_of(settings_dir_read_deny_rules(&link, &real, POSIX, false)), "settings directory (under LOOM_HOME)");
    }

    #[test]
    fn a_symlinked_home_whose_target_holds_a_backslash_is_refused() {
        let tree = Tree::new("home");
        let link = tree.link(".loom", &tree.dir(r"we\ird"));
        let real = canonical_or_resolved(&link);
        assert!(real.to_string_lossy().contains('\\'), "the realpath keeps the backslash: {real:?}");
        assert_eq!(label_of(loom_home_write_deny_rules(&link, &real, None, None, &identity, POSIX, false)), "LOOM_HOME");
    }

    #[test]
    fn a_rebound_root_symlinked_to_a_backslashed_twin_of_the_home_is_refused() {
        let tree = Tree::new("rebound");
        let home = tree.dir("we/ird");
        let link = tree.link("rebound", &tree.dir(r"we\ird"));
        let worker = SessionRole::from("worker");
        let repo = PlatformHomePaths { repo_paths: vec![link], vault_path: None };
        let real_home = canonical_or_resolved(&home);
        assert_eq!(
            label_of(loom_home_write_deny_rules(&home, &real_home, Some(&worker), Some(&repo), &canonical_or_resolved, POSIX, false)),
            "Platform repo path"
        );
    }
}
