use std::sync::Mutex;

use crate::git::GitOutput;

use loom_contract::test_support::{link_dir, unlink_dir};

use super::*;

fn temp(tag: &str) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "loom-sb-{tag}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct FakeGit {
    exit: i32,
    stderr: &'static str,
    calls: Mutex<Vec<String>>,
}

impl FakeGit {
    fn new(exit: i32, stderr: &'static str) -> Self {
        Self { exit, stderr, calls: Mutex::new(Vec::new()) }
    }
}

impl Git for FakeGit {
    fn run(&self, dir: &Path, args: &[&str]) -> Result<GitOutput, String> {
        self.calls.lock().unwrap().push(format!("{} in {}", args.join(" "), dir.file_name().unwrap().to_string_lossy()));
        Ok(GitOutput { code: Some(self.exit), stdout: String::new(), stderr: self.stderr.into() })
    }
}

#[test]
fn a_vault_directory_is_made_with_the_seed_and_no_git() {
    let base = temp("vault").join("workspaces");
    let target = base.join("notes");
    assert_eq!(bootstrap_project_dir(&base, &target, None).unwrap(), target);
    assert_eq!(std::fs::read_to_string(target.join("docs").join("decisions").join("README.md")).unwrap(), DECISION_RECORD_README);
    assert!(!target.join(".git").exists());
    std::fs::remove_dir_all(base.parent().unwrap()).unwrap();
}

#[test]
fn a_git_directory_is_initialised_in_the_new_directory_and_seeded() {
    let base = temp("git");
    let target = base.join("app");
    let git = FakeGit::new(0, "");
    bootstrap_project_dir(&base, &target, Some(&git)).unwrap();
    assert_eq!(*git.calls.lock().unwrap(), ["init in app"]);
    assert!(target.join("docs").join("decisions").join("README.md").is_file());
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn a_failed_init_removes_the_directory_it_made_and_says_why() {
    let base = temp("fail");
    let target = base.join("app");
    let git = FakeGit::new(128, "\nfatal: cannot mkdir .git: Permission denied\nmore");
    assert_eq!(
        bootstrap_project_dir(&base, &target, Some(&git)).unwrap_err(),
        "git init failed: \nfatal: cannot mkdir .git: Permission denied\nmore"
    );
    assert!(!target.exists(), "nothing is stranded, so a retry under the same name works");
    assert!(base.is_dir());
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn a_directory_that_appeared_since_the_resolve_is_refused_and_left_untouched() {
    let base = temp("race");
    let target = base.join("app");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("precious"), b"mine").unwrap();
    let git = FakeGit::new(128, "fatal");
    assert_eq!(
        bootstrap_project_dir(&base, &target, Some(&git)).unwrap_err(),
        format!("a directory already exists at {} — choose a different name", target.display())
    );
    assert!(git.calls.lock().unwrap().is_empty(), "git never ran in a directory this call did not make");
    assert_eq!(std::fs::read(target.join("precious")).unwrap(), b"mine");
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn the_base_is_made_when_missing() {
    let root = temp("mkbase");
    let base = root.join("a").join("workspaces");
    let target = base.join("app");
    bootstrap_project_dir(&base, &target, None).unwrap();
    assert!(target.is_dir());
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn only_a_direct_child_directory_of_the_base_is_removed() {
    let base = temp("rm");
    let made = base.join("made");
    std::fs::create_dir_all(made.join("nested")).unwrap();
    let elsewhere = temp("rm-else");
    assert!(!remove_created(&base, &elsewhere), "not under the base");
    assert!(elsewhere.is_dir());
    assert!(!remove_created(&base, &made.join("nested")), "not a direct child");
    assert!(remove_created(&base, &made));
    assert!(!made.exists());
    assert!(!remove_created(&base, &made), "already gone");
    std::fs::remove_dir_all(&base).unwrap();
    std::fs::remove_dir_all(&elsewhere).unwrap();
}

#[test]
fn a_link_at_the_name_is_never_followed_or_removed() {
    let base = temp("link");
    let outside = temp("link-outside");
    std::fs::write(outside.join("keep"), b"x").unwrap();
    if link_dir(&outside, &base.join("swapped")) {
        assert!(!remove_created(&base, &base.join("swapped")));
        assert!(outside.join("keep").is_file(), "what the link points at is untouched");
        assert!(base.join("swapped").symlink_metadata().is_ok(), "and so is the link");
    }
    unlink_dir(&base.join("swapped"));
    std::fs::remove_dir_all(&base).unwrap();
    std::fs::remove_dir_all(&outside).unwrap();
}

#[test]
fn a_workspace_base_that_is_a_link_is_refused_and_nothing_is_made_behind_it() {
    let root = temp("base-link");
    let behind = temp("base-link-behind");
    let base = root.join("workspaces");
    if link_dir(&behind, &base) {
        let err = bootstrap_project_dir(&base, &base.join("app"), None).unwrap_err();
        assert_eq!(err, "refused: the workspace base is a link, so a new project directory could land anywhere");
        assert!(std::fs::read_dir(&behind).unwrap().next().is_none(), "nothing was made behind the link");
    }
    unlink_dir(&base);
    std::fs::remove_dir_all(&root).unwrap();
    std::fs::remove_dir_all(&behind).unwrap();
}

#[test]
fn a_dangling_link_at_the_name_is_left_alone() {
    let base = temp("dangle-rm");
    let gone = base.join("gone");
    std::fs::create_dir(&gone).unwrap();
    let linked = link_dir(&gone, &base.join("swapped"));
    std::fs::remove_dir(&gone).unwrap();
    if linked {
        assert!(!remove_created(&base, &base.join("swapped")));
        assert!(base.join("swapped").symlink_metadata().is_ok(), "the link is still there");
    }
    unlink_dir(&base.join("swapped"));
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn the_seed_is_the_references_text_for_both_kinds() {
    assert!(DECISION_RECORD_README.starts_with("# Decision records\n\nThis folder holds durable decision records: the WHY behind"));
    assert!(DECISION_RECORD_README.contains("anchor comment: `@decision <id> — <the prohibition or consequence>`."));
    assert!(DECISION_RECORD_README.contains("shipped `/worker` doctrine (\"Extracting a decision record\"), not here."));
    assert!(DECISION_RECORD_README.ends_with("itself is present from the start.\n"));
    assert!(!DECISION_RECORD_README.contains('\r'));
    assert_eq!(DECISION_RECORD_README.lines().count(), 13);
}

#[test]
fn the_seed_is_byte_for_byte_the_references_text() {
    let reference = [
        "# Decision records",
        "",
        "This folder holds durable decision records: the WHY behind a load-bearing choice made somewhere in this",
        "project, kept out of the code itself so a long comment does not have to grow inline forever.",
        "",
        "A record lives here as `<id>-slug.md`. The choice it explains is marked at its point of use with a short",
        "anchor comment: `@decision <id> — <the prohibition or consequence>`. A future reader who lands on that",
        "anchor gets the record's title and its guidance surfaced automatically, without needing to open this file.",
        "",
        "The full rules for writing and anchoring a record — when to extract one, the anchor grammar, and the split",
        "between a mutable record here and an immutable architecture decision under `docs/adr/` — live in the",
        "shipped `/worker` doctrine (\"Extracting a decision record\"), not here. This file exists only so the store",
        "itself is present from the start.",
        "",
    ]
    .join("\n");
    assert_eq!(DECISION_RECORD_README, reference);
}
