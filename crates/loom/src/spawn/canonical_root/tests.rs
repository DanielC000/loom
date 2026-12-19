use std::fs;

use loom_contract::test_support::skip;

use super::*;
use crate::spawn::testing::Scratch;

fn dir(path: &Path) -> &Path {
    fs::create_dir_all(path).unwrap();
    path
}

fn real(path: &Path) -> PathBuf {
    canonical_or_resolved(path)
}

/// What the walk answers for a directory only a `gitdir:` pointer or a `commondir` names: the pointer's own text resolved lexically, as
/// `path.resolve` does (repo-lock.ts:229-237), never its realpath. Where the scratch path is spelled by an alias (a hosted Windows runner's
/// 8.3 temp directory) the two differ, and the answer is the spelling written.
fn as_written(path: &Path) -> PathBuf {
    resolve(path)
}

/// A main checkout: `<name>/.git/` as a real directory.
fn plain_repo(scratch: &Scratch, name: &str) -> PathBuf {
    let root = scratch.path().join(name);
    dir(&root.join(".git"));
    root
}

/// A linked worktree of `main`, laid out as `git worktree add` does: a `.git` pointer file and a private dir with a `commondir` file.
fn linked_worktree(scratch: &Scratch, main: &Path, name: &str) -> PathBuf {
    let private = main.join(".git").join("worktrees").join(name);
    dir(&private);
    fs::write(private.join("commondir"), "../..\n").unwrap();
    let worktree = scratch.path().join(name);
    dir(&worktree);
    fs::write(worktree.join(".git"), format!("gitdir: {}\n", private.display())).unwrap();
    worktree
}

#[test]
fn a_plain_repository_and_every_directory_in_it_answer_the_repository_itself() {
    let scratch = Scratch::new("canon-plain");
    let root = plain_repo(&scratch, "repo");
    let sub = root.join("a").join("b");
    dir(&sub);
    assert_eq!(main_checkout_root(&root), Some(real(&root)));
    assert_eq!(main_checkout_root(&sub), Some(real(&root)));
}

#[test]
fn a_linked_worktree_answers_the_main_checkout_not_itself() {
    let scratch = Scratch::new("canon-linked");
    let main = plain_repo(&scratch, "main");
    let worktree = linked_worktree(&scratch, &main, "wt");
    assert_eq!(main_checkout_root(&worktree), Some(as_written(&main)));
    assert_eq!(
        main_checkout_root(&worktree.join("deep")),
        Some(as_written(&main)),
        "a directory that does not exist yet resolves through its parent"
    );
}

#[test]
fn a_submodule_answers_its_own_toplevel_not_its_private_git_dir() {
    let scratch = Scratch::new("canon-submodule");
    let outer = plain_repo(&scratch, "outer");
    let private = outer.join(".git").join("modules").join("sub");
    dir(&private);
    let sub = outer.join("sub");
    dir(&sub);
    fs::write(sub.join(".git"), format!("gitdir: {}\n", private.display())).unwrap();
    assert_eq!(main_checkout_root(&sub), Some(real(&sub)));
}

#[test]
fn a_common_dir_not_named_dot_git_is_returned_as_it_is() {
    let scratch = Scratch::new("canon-bare");
    let common = scratch.path().join("store.git");
    let private = common.join("worktrees").join("w");
    dir(&private);
    fs::write(private.join("commondir"), "../..").unwrap();
    let worktree = scratch.path().join("w");
    dir(&worktree);
    fs::write(worktree.join(".git"), format!("gitdir: {}", private.display())).unwrap();
    assert_eq!(main_checkout_root(&worktree), Some(as_written(&common)));
}

/// A bare store's linked worktree whose `commondir` file holds `content`, and what the walk answers beside what a correct read would.
fn bare_store_walk(tag: &str, content: &str) -> (Option<PathBuf>, PathBuf) {
    let scratch = Scratch::new(tag);
    let common = scratch.path().join("store.git");
    let private = common.join("worktrees").join("w");
    dir(&private);
    fs::write(private.join("commondir"), content).unwrap();
    let worktree = scratch.path().join("w");
    dir(&worktree);
    fs::write(worktree.join(".git"), format!("gitdir: {}", private.display())).unwrap();
    (main_checkout_root(&worktree), as_written(&common))
}

#[test]
fn a_byte_order_mark_around_the_common_dir_is_trimmed_as_javascript_trims_it() {
    let (found, common) = bare_store_walk("canon-bom", "\u{feff}../..\u{feff}\n");
    assert_eq!(found, Some(common), "JS `.trim()` strips U+FEFF; Rust's `trim()` does not");
}

#[test]
fn a_next_line_character_after_the_common_dir_is_kept_as_javascript_keeps_it() {
    let (found, common) = bare_store_walk("canon-nel", "../..\u{85}");
    assert_ne!(found, Some(common), "JS `.trim()` keeps U+0085; Rust's `trim()` strips it, which would find the store");
}

#[test]
fn a_common_dir_that_holds_its_own_dot_git_answers_the_worktree_toplevel() {
    let scratch = Scratch::new("canon-nested");
    let common = scratch.path().join("looks-like-a-checkout");
    dir(&common.join(".git"));
    let private = scratch.path().join("private");
    dir(&private);
    fs::write(private.join("commondir"), "../looks-like-a-checkout").unwrap();
    let worktree = scratch.path().join("w");
    dir(&worktree);
    fs::write(worktree.join(".git"), format!("gitdir: {}", private.display())).unwrap();
    assert_eq!(main_checkout_root(&worktree), Some(real(&worktree)));
}

#[test]
fn a_pointer_that_cannot_be_followed_answers_the_toplevel() {
    let scratch = Scratch::new("canon-broken");
    let not_a_pointer = scratch.path().join("garbled");
    dir(&not_a_pointer);
    fs::write(not_a_pointer.join(".git"), "this is not a pointer\n").unwrap();
    let missing_private = scratch.path().join("dangling");
    dir(&missing_private);
    fs::write(missing_private.join(".git"), "gitdir: /no/such/private/dir\n").unwrap();
    assert_eq!(main_checkout_root(&not_a_pointer), Some(real(&not_a_pointer)));
    assert_eq!(main_checkout_root(&missing_private), Some(real(&missing_private)));
}

#[test]
fn the_gitdir_line_is_found_on_any_line_and_trimmed() {
    assert_eq!(gitdir_target("gitdir: /a/b\n"), Some("/a/b"));
    assert_eq!(gitdir_target("junk\r\ngitdir:   /a/b  \r\n"), Some("/a/b"));
    assert_eq!(gitdir_target("gitdir:/a/b"), Some("/a/b"));
    assert_eq!(gitdir_target("  gitdir: /a/b"), None, "the key starts the line");
    assert_eq!(gitdir_target("gitdir:\n/a/b\n"), Some("/a/b"), "`\\s*` after the colon crosses a line break");
    assert_eq!(gitdir_target("gitdir: /a/b c \t\nnext"), Some("/a/b c"));
    assert_eq!(gitdir_target("gitdir:\n\n"), None);
    assert_eq!(
        gitdir_target("gitdir:\ngitdir: /x\n"),
        Some("gitdir: /x"),
        "the first line's colon whitespace reaches the next line's text"
    );
    assert_eq!(
        gitdir_target("gitdir:   \n"),
        Some(" "),
        "only whitespace follows: the regex backtracks and captures its last non-break character"
    );
}

#[cfg(unix)]
#[test]
fn a_pointer_written_with_an_alias_spelling_is_answered_as_written() {
    let scratch = Scratch::new("canon-alias");
    let real_parent = dir(&scratch.path().join("real-parent")).to_path_buf();
    let alias = scratch.path().join("alias");
    std::os::unix::fs::symlink(&real_parent, &alias).unwrap();
    let main = plain_repo(&scratch, "real-parent/main");
    let via_alias = alias.join("main");
    assert_ne!(real(&via_alias), as_written(&via_alias), "the control: the alias spelling and the realpath differ");
    let worktree = linked_worktree(&scratch, &via_alias, "wt");
    assert_eq!(main_checkout_root(&worktree), Some(as_written(&via_alias)));
    assert_ne!(main_checkout_root(&worktree), Some(real(&main)));
}

#[test]
fn a_directory_in_no_repository_has_no_canonical_root() {
    let scratch = Scratch::new("canon-none");
    let plain = scratch.path().join("plain");
    dir(&plain);
    if scratch.path().ancestors().any(|ancestor| ancestor.join(".git").exists()) {
        return skip("the temp directory sits inside a git checkout, so no directory under it is outside one");
    }
    assert_eq!(main_checkout_root(&plain), None);
}

/// Node's `realpathSync.native` of a directory with a segment ending in a dot or space is ENOENT, so the walk keeps it as a missing tail and its own
/// `existsSync` of `<it>/.git` is false (judge/runs/0227fdcc/node-measurement.txt, judge/runs/f120b18f/node-measurement.txt). The premises are asserted on
/// `std::fs`, never on the code under test: Win32 strips a trailing dot from any segment and a trailing space only from the final one.
#[cfg(windows)]
#[test]
fn a_directory_with_a_trailing_dot_or_space_segment_is_missing_though_win32_would_open_the_stripped_sibling() {
    let scratch = Scratch::new("canon-alias");
    if scratch.path().ancestors().any(|ancestor| ancestor.join(".git").exists()) {
        return skip("the temp directory sits inside a git checkout, so no directory under it is outside one");
    }
    let repo = plain_repo(&scratch, "repo");
    dir(&repo.join("sub"));
    assert_eq!(main_checkout_root(&repo), Some(real(&repo)), "the plain spelling is a repository");
    assert_eq!(main_checkout_root(&repo.join("sub")), Some(real(&repo)), "so is a directory in it");
    for (spelled, why) in [
        (scratch.path().join("repo."), "a final dot"),
        (scratch.path().join("repo "), "a final space"),
        (scratch.path().join("repo.").join("sub"), "an intermediate dot"),
    ] {
        assert!(fs::canonicalize(&spelled).is_ok(), "premise: std opens {why} as the stripped sibling");
        assert_eq!(main_checkout_root(&spelled), None, "refused: {why} is no repository");
    }
    let intermediate_space = scratch.path().join("repo ").join("sub");
    assert!(fs::canonicalize(&intermediate_space).is_err(), "premise: an intermediate trailing space is not stripped");
    assert_eq!(main_checkout_root(&intermediate_space), None, "parity with Node: an intermediate space is found by neither");
}

/// A repository nested in another: the dotted spelling of the inner one is missing, so the walk climbs to the outer one, as Node's does.
#[cfg(windows)]
#[test]
fn a_dotted_nested_directory_climbs_to_the_enclosing_repository() {
    let scratch = Scratch::new("canon-nested");
    let outer = plain_repo(&scratch, "outer");
    let inner = plain_repo(&scratch, "outer/inner");
    assert_eq!(main_checkout_root(&inner), Some(real(&inner)), "the plain spelling is the inner repository");
    assert!(fs::metadata(outer.join("inner.").join(".git")).is_ok(), "premise: std opens `inner./.git` as `inner/.git`");
    assert_eq!(
        main_checkout_root(&outer.join("inner.")),
        Some(real(&outer)),
        "the dotted spelling is missing, so the outer repository answers"
    );
}

#[cfg(unix)]
#[test]
fn a_directory_ending_in_a_dot_or_space_is_an_ordinary_repository_name_off_windows() {
    let scratch = Scratch::new("canon-ordinary");
    for name in ["repo.", "repo "] {
        let repo = plain_repo(&scratch, name);
        assert_eq!(main_checkout_root(&repo), Some(real(&repo)), "{name:?}");
    }
}

#[test]
fn the_resolver_the_trust_write_takes_is_this_walk() {
    let scratch = Scratch::new("canon-resolver");
    let main = plain_repo(&scratch, "main");
    let worktree = linked_worktree(&scratch, &main, "wt");
    assert_eq!(GitMainCheckoutRoot.canonical_root(&worktree), Some(as_written(&main)));
}
