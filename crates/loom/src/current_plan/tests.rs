use std::path::Path;

use loom_contract::current_plan::{
    unavailable_note, Unavailable, CURRENT_PLAN_CLOSE, CURRENT_PLAN_FRAME, KICKOFF_PLAN_MAX_CHARS, READ_CAP_BYTES,
};
use loom_contract::project::Project;
use loom_contract::test_support::{link_dir, link_file, skip, unlink_dir};
use loom_pty::FileStat;
use loom_store::Store;
use serde_json::{json, Value};

use super::*;
use crate::canonical_git::tests::{canonical, git, have_git, hermetic_env, repo_with, TempDir};

/// A fake git: the ignore answer and the HEAD the stamp shows.
struct Fake(Result<bool, GitError>, Option<&'static str>);

impl PlanGit for Fake {
    fn is_ignored(&self, _: &str) -> Result<bool, GitError> {
        self.0.clone()
    }
    fn head(&self) -> Option<String> {
        self.1.map(str::to_owned)
    }
}

const CLEAN: Fake = Fake(Ok(false), Some("abcdef12"));

fn note(rel: &str, class: Unavailable) -> String {
    unavailable_note(rel, class)
}

/// A directory tree: `repo/` (no git) with `repo/docs/PLAN.md`, and `outside/` beside it with `secret.md`.
fn tree(name: &str) -> (TempDir, std::path::PathBuf, std::path::PathBuf) {
    tree_in(TempDir::new(name))
}

fn tree_in(dir: TempDir) -> (TempDir, std::path::PathBuf, std::path::PathBuf) {
    let repo = dir.path().join("repo");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(repo.join("docs")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(repo.join("docs").join("PLAN.md"), "# Plan\nship it\n").unwrap();
    std::fs::write(outside.join("secret.md"), "TOKEN=hunter2\n").unwrap();
    (dir, repo, outside)
}

fn read(repo: &Path, rel: &str) -> String {
    read_plan_block(repo, rel, &CLEAN)
}

fn project(repo: &Path, config: Value) -> Project {
    Project {
        id: "p".into(),
        name: "p".into(),
        repo_path: repo.to_string_lossy().into_owned(),
        vault_path: String::new(),
        config,
        created_at: String::new(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    }
}

/// A booted store under `dir`, whose home is `dir/home`.
fn store(rt: &tokio::runtime::Runtime, dir: &TempDir) -> Store {
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    rt.block_on(Store::boot(&home)).unwrap()
}

/// Records `toplevel` as the commondir-trust pin of `path`, the row a bind writes.
fn pin(rt: &tokio::runtime::Runtime, store: &Store, path: &Path, toplevel: &Path) {
    let key = format!("commondir-trust-pin:{}", loom_store::literal_repo_path_key(&path.to_string_lossy()));
    let value = json!({"toplevel": toplevel.to_string_lossy(), "pinnedAt": "2026-12-10T00:00:00.000Z", "source": "test", "projectId": "p", "repoKey": "primary"});
    rt.block_on(store.call(move |c| {
        c.execute("INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, '2026-12-10T00:00:00.000Z')", [key, value.to_string()])?;
        Ok(())
    }))
    .unwrap();
}

#[test]
fn a_pinned_subdir_bound_project_reads_its_plan_and_a_git_init_after_the_pin_is_refused() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("pinned");
    let env = hermetic_env(dir.path());
    let top = dir.path().join("top");
    let sub = top.join("sub");
    std::fs::create_dir_all(sub.join("docs")).unwrap();
    repo_with(&top, &env, &[("sub/docs/PLAN.md", "# pinned plan\n")]);
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let store = store(&rt, &dir);
    let plan_env = PlanEnv { base_env: env.clone(), sentinel_dir: dir.path().join("s"), store: store.clone() };
    let project = project(&sub, json!({"orchestration": {"kickoffPlanFile": "docs/PLAN.md"}}));
    let unpinned = rt.block_on(resolve_current_plan_block(&project, &plan_env)).unwrap();
    assert_eq!(unpinned, note("docs/PLAN.md", Unavailable::Unreadable), "no pin and no .git of its own is refused");
    pin(&rt, &store, &sub, &top);
    let pinned = rt.block_on(resolve_current_plan_block(&project, &plan_env)).unwrap();
    assert!(pinned.contains("# pinned plan"), "{pinned}");
    git(&sub, &env, &["init", "-q", "-b", "main"]);
    std::fs::write(sub.join(".env"), "TOKEN=x\n").unwrap();
    let planted = rt.block_on(resolve_current_plan_block(&project, &plan_env)).unwrap();
    assert_eq!(planted, note("docs/PLAN.md", Unavailable::Unreadable), "a repository planted in the pinned subdirectory is refused");
}

#[test]
fn a_plan_inside_the_repo_is_read_and_framed_with_the_configured_spelling() {
    let (_dir, repo, _) = tree("ok");
    let block = read(&repo, "docs/PLAN.md");
    assert!(block.starts_with("[loom:current-plan docs/PLAN.md \u{b7} mtime "), "{block}");
    assert!(block.contains(&format!(" \u{b7} HEAD abcdef12] {CURRENT_PLAN_FRAME}\n\n# Plan\nship it\n\n{CURRENT_PLAN_CLOSE}")), "{block}");
}

#[test]
fn a_configured_path_the_validator_refuses_is_outside_repo_before_anything_is_read() {
    let (_dir, repo, outside) = tree("syntax");
    for rel in ["../outside/secret.md", ".git/config", "docs/../../outside/secret.md", "a\nb", ""] {
        assert_eq!(read(&repo, rel), note(rel, Unavailable::OutsideRepo), "{rel:?}");
    }
    let absolute = outside.join("secret.md").to_string_lossy().into_owned();
    assert_eq!(read(&repo, &absolute), note(&absolute, Unavailable::OutsideRepo));
}

#[test]
fn a_missing_file_a_directory_and_a_missing_repo_each_have_their_own_class() {
    let (dir, repo, _) = tree("classes");
    assert_eq!(read(&repo, "docs/NONE.md"), note("docs/NONE.md", Unavailable::Missing));
    assert_eq!(read(&repo, "docs"), note("docs", Unavailable::NotAFile));
    assert_eq!(read(&dir.path().join("no-repo"), "docs/PLAN.md"), note("docs/PLAN.md", Unavailable::Unreadable));
    std::fs::write(repo.join("docs").join("f"), "x").unwrap();
    assert_eq!(read(&repo, "docs/f/g"), note("docs/f/g", if cfg!(windows) { Unavailable::Missing } else { Unavailable::Unreadable }));
}

#[test]
fn a_symlink_to_a_file_outside_the_repo_is_refused() {
    let (_dir, repo, outside) = tree("filelink");
    if !link_file(&outside.join("secret.md"), &repo.join("docs").join("link.md")) {
        return;
    }
    assert_eq!(read(&repo, "docs/link.md"), note("docs/link.md", Unavailable::OutsideRepo));
}

#[test]
fn a_directory_link_or_junction_to_outside_the_repo_is_refused_at_any_component() {
    let (_dir, repo, outside) = tree("dirlink");
    if !link_dir(&outside, &repo.join("docs").join("out")) {
        return;
    }
    assert_eq!(read(&repo, "docs/out/secret.md"), note("docs/out/secret.md", Unavailable::OutsideRepo));
    unlink_dir(&repo.join("docs").join("out"));
}

#[test]
fn a_link_that_stays_inside_the_repo_is_read_under_the_configured_spelling() {
    let (_dir, repo, _) = tree("inlink");
    if !link_dir(&repo.join("docs"), &repo.join("alias")) {
        return;
    }
    let block = read(&repo, "alias/PLAN.md");
    assert!(block.starts_with("[loom:current-plan alias/PLAN.md \u{b7} mtime "), "{block}");
    assert!(block.contains("# Plan\nship it"));
    unlink_dir(&repo.join("alias"));
}

#[test]
fn a_link_into_the_git_directory_is_refused_by_its_real_path() {
    let (_dir, repo, _) = tree("gitlink");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::write(repo.join(".git").join("config"), "[core]\n").unwrap();
    if !link_dir(&repo.join(".git"), &repo.join("docs").join("meta")) {
        return;
    }
    assert_eq!(read(&repo, "docs/meta/config"), note("docs/meta/config", Unavailable::OutsideRepo));
    unlink_dir(&repo.join("docs").join("meta"));
}

#[test]
fn a_hardlink_to_a_file_outside_or_inside_the_repo_is_refused() {
    let (_dir, repo, outside) = tree("hardlink");
    std::fs::hard_link(outside.join("secret.md"), repo.join("docs").join("alias.md")).unwrap();
    assert_eq!(read(&repo, "docs/alias.md"), note("docs/alias.md", Unavailable::Hardlinked));
    std::fs::hard_link(repo.join("docs").join("PLAN.md"), repo.join("docs").join("twin.md")).unwrap();
    assert_eq!(read(&repo, "docs/PLAN.md"), note("docs/PLAN.md", Unavailable::Hardlinked), "both names of an in-repo pair are refused");
}

#[test]
fn a_path_swapped_for_another_file_between_the_stat_and_the_open_is_never_read() {
    let (_dir, repo, outside) = tree("swap");
    let plan = repo.join("docs").join("PLAN.md");
    let before = file_stat(&plan).unwrap();
    assert!(open_and_read(&plan, &before, &repo).is_ok(), "control: the same file reads");
    // The original stays alive under another name: a file removed and recreated may be given the same inode.
    std::fs::rename(&plan, repo.join("docs").join("PLAN.old")).unwrap();
    std::fs::copy(outside.join("secret.md"), &plan).unwrap();
    assert_eq!(
        open_and_read(&plan, &before, &repo).map(|r| r.0),
        Err(Unavailable::Hardlinked),
        "a different file at the same path is refused"
    );
    let gained = repo.join("docs").join("gained.md");
    std::fs::write(&gained, "x").unwrap();
    let stat = file_stat(&gained).unwrap();
    std::fs::hard_link(&gained, repo.join("docs").join("gained-twin.md")).unwrap();
    assert_eq!(open_and_read(&gained, &stat, &repo).map(|r| r.0), Err(Unavailable::Hardlinked), "a link gained after the stat is refused");
}

#[test]
fn a_directory_swapped_for_a_link_after_the_resolve_is_caught_by_the_second_resolve() {
    let (_dir, repo, outside) = tree("dir-swap");
    let before_outside = file_stat(&outside.join("secret.md")).unwrap();
    // `before` describes the outside file, so the identity check alone would pass: only resolving the path again shows it left the root.
    if !link_dir(&outside, &repo.join("swapped")) {
        return skip("no directory links here");
    }
    let through = repo.join("swapped").join("secret.md");
    assert_eq!(open_and_read(&through, &before_outside, &repo).map(|r| r.0), Err(Unavailable::OutsideRepo));
    unlink_dir(&repo.join("swapped"));
}

#[cfg(unix)]
#[test]
fn a_fifo_swapped_in_for_the_plan_is_refused_and_never_waited_on() {
    let (_dir, repo, _) = tree("fifo");
    let plan = repo.join("docs").join("PLAN.md");
    let before = file_stat(&plan).unwrap();
    std::fs::rename(&plan, repo.join("docs").join("PLAN.old")).unwrap();
    assert!(std::process::Command::new("mkfifo").arg(&plan).status().unwrap().success());
    let (send, recv) = std::sync::mpsc::channel();
    let root = repo.clone();
    std::thread::spawn(move || {
        let _ = send.send(open_and_read(&plan, &before, &root).map(|r| r.0));
    });
    let result = recv.recv_timeout(std::time::Duration::from_secs(10)).expect("the open waited on the FIFO");
    assert_eq!(result, Err(Unavailable::Hardlinked));
}

#[test]
fn a_zero_zero_identity_is_not_comparable() {
    use loom_pty::FileIdentity;
    let stat = |dev, ino| FileStat { identity: FileIdentity { dev, ino }, mtime_ms: 0, nlink: 1, is_dir: false };
    assert!(!is_comparable(&stat(0, 0)));
    assert!(is_comparable(&stat(0, 7)) && is_comparable(&stat(3, 0)) && is_comparable(&stat(3, 7)));
}

#[test]
fn an_ignore_answer_that_is_true_or_unavailable_refuses_and_only_false_reads() {
    let (_dir, repo, _) = tree("ignore-seam");
    assert_eq!(read_plan_block(&repo, "docs/PLAN.md", &Fake(Ok(true), None)), note("docs/PLAN.md", Unavailable::Ignored));
    assert_eq!(
        read_plan_block(&repo, "docs/PLAN.md", &Fake(Err(GitError::Failed("boom".into())), None)),
        note("docs/PLAN.md", Unavailable::Unreadable),
        "an unverifiable ignore state fails closed"
    );
    let block = read_plan_block(&repo, "docs/PLAN.md", &Fake(Ok(false), None));
    assert!(block.contains(" \u{b7} HEAD unknown] "), "no readable HEAD stamps unknown: {block}");
}

#[test]
fn the_byte_cap_and_the_char_cap_mark_their_truncation() {
    let (_dir, repo, _) = tree("caps");
    let big = repo.join("docs").join("big.md");
    std::fs::write(&big, "x".repeat(usize::try_from(READ_CAP_BYTES).unwrap())).unwrap();
    let at_cap = read(&repo, "docs/big.md");
    assert!(
        at_cap.contains(&format!("\n[truncated: showing {KICKOFF_PLAN_MAX_CHARS} of {} chars]\n", READ_CAP_BYTES)),
        "an exactly-capped file is cut by the char cap only"
    );
    std::fs::write(&big, "x".repeat(usize::try_from(READ_CAP_BYTES).unwrap() + 1)).unwrap();
    let over = read(&repo, "docs/big.md");
    assert!(
        over.contains(&format!("\n[truncated: showing {KICKOFF_PLAN_MAX_CHARS} of {}+ chars]\n", READ_CAP_BYTES)),
        "one byte over is marked with a plus"
    );
    let mut cut = "x".repeat(usize::try_from(READ_CAP_BYTES).unwrap() - 1).into_bytes();
    cut.extend_from_slice(&[0xe2, 0x82, 0xac, b'y']);
    std::fs::write(&big, cut).unwrap();
    let mid = read(&repo, "docs/big.md");
    assert!(
        mid.contains(&format!("of {}+ chars]", READ_CAP_BYTES - 1)),
        "the half character at the byte cut is dropped, not counted: {}",
        &mid[mid.len() - 80..]
    );
}

#[test]
fn invalid_utf8_decodes_as_node_does() {
    let (_dir, repo, _) = tree("utf8");
    let bytes = [0x61, 0xff, 0x62, 0xe2, 0x82, 0x63, 0xf0, 0x9f, 0x98, 0x64, 0xc0, 0xaf, 0xed, 0xa0, 0x80, 0x65];
    std::fs::write(repo.join("docs").join("bad.md"), bytes).unwrap();
    // recorded from Node: Buffer.from(bytes).toString("utf8")
    assert!(read(&repo, "docs/bad.md").contains("\n\na\u{fffd}b\u{fffd}c\u{fffd}d\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}e\n"));
}

#[test]
fn an_unset_empty_or_non_string_key_is_none_and_a_set_one_resolves_through_the_entry_point() {
    let (dir, repo, _) = tree("entry");
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let env = PlanEnv { base_env: vec![], sentinel_dir: dir.path().join("s"), store: store(&rt, &dir) };
    for config in [
        json!({}),
        json!({"orchestration": {}}),
        json!({"orchestration": {"kickoffPlanFile": ""}}),
        json!({"orchestration": {"kickoffPlanFile": null}}),
        json!({"orchestration": {"kickoffPlanFile": 5}}),
        json!({"orchestration": "x"}),
        json!(null),
    ] {
        assert_eq!(rt.block_on(resolve_current_plan_block(&project(&repo, config.clone()), &env)), None, "{config}");
    }
    let set = project(&repo, json!({"orchestration": {"kickoffPlanFile": "docs/NONE.md"}}));
    let missing = rt.block_on(resolve_current_plan_block(&set, &env));
    assert_eq!(missing, Some(note("docs/NONE.md", Unavailable::Missing)), "a set key always yields a block or a note");
}

#[test]
fn through_the_entry_point_with_real_git_a_plan_edited_after_the_commit_arrives_fresh_with_head_and_mtime() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("fresh");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("docs/PLAN.md", "# old plan\n")]);
    std::fs::write(repo.join("docs").join("PLAN.md"), "# today's plan\n").unwrap();
    let head = git(&repo, &env, &["rev-parse", "HEAD"]);
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let plan_env = PlanEnv { base_env: env.clone(), sentinel_dir: dir.path().join("s"), store: store(&rt, &dir) };
    let project = project(&repo, json!({"orchestration": {"kickoffPlanFile": "docs/PLAN.md"}}));
    let block = rt.block_on(resolve_current_plan_block(&project, &plan_env)).unwrap();
    let modified = std::fs::metadata(repo.join("docs").join("PLAN.md")).unwrap().modified().unwrap();
    let ms = i64::try_from(modified.duration_since(std::time::UNIX_EPOCH).unwrap().as_millis()).unwrap();
    let want = format!(
        "[loom:current-plan docs/PLAN.md \u{b7} mtime {} \u{b7} HEAD {}] {CURRENT_PLAN_FRAME}\n\n# today's plan\n\n{CURRENT_PLAN_CLOSE}",
        loom_session::text::iso_8601(ms),
        &head.trim()[..8]
    );
    assert_eq!(block, want);
}

#[test]
fn git_decides_ignored_from_the_gitignore_the_info_exclude_and_the_global_excludes_file_and_a_tracked_file_is_never_ignored() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("ignored");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("docs/keep.md", "k")]);
    let git_real = canonical(&repo, dir.path(), &env);
    let ignored = |rel: &str| read_plan_block(&repo, rel, &git_real) == note(rel, Unavailable::Ignored);
    for (name, rule) in [("local.md", ".gitignore"), ("exclude.md", ".git/info/exclude")] {
        std::fs::write(repo.join("docs").join(name), "x").unwrap();
        let rel = format!("docs/{name}");
        assert!(!ignored(&rel), "control: not ignored before its rule exists");
        let rule_file = repo.join(rule);
        std::fs::write(&rule_file, format!("docs/{name}\n")).unwrap();
        assert!(ignored(&rel), "{rule}");
    }
    let global_excludes = dir.path().join("global-excludes");
    std::fs::write(&global_excludes, "global.md\n").unwrap();
    std::fs::write(repo.join("docs").join("global.md"), "x").unwrap();
    assert!(!ignored("docs/global.md"), "control: the global excludes file is not configured yet");
    git(
        &repo,
        &env,
        &[
            "config",
            "--file",
            dir.path().join("gitconfig-global").to_str().unwrap(),
            "core.excludesFile",
            global_excludes.to_str().unwrap(),
        ],
    );
    assert!(
        ignored("docs/global.md"),
        "a global excludes file named by the global config is honoured, as the reference's canonicalGit does"
    );
    std::fs::write(repo.join(".gitignore"), "docs/keep.md\n").unwrap();
    assert!(!ignored("docs/keep.md"), "a tracked file is read even when a rule matches it");
    std::fs::write(repo.join("docs").join("forced.md"), "x").unwrap();
    git(&repo, &env, &["add", "-f", "docs/forced.md"]);
    assert!(!ignored("docs/forced.md"), "a force-added file is tracked");
}

/// Undoes a plant when it goes out of scope, panics included, so the temp directory can always be removed.
struct Restore(Option<Box<dyn FnOnce()>>);

impl Drop for Restore {
    fn drop(&mut self) {
        if let Some(undo) = self.0.take() {
            undo();
        }
    }
}

/// Plant number `attempt` (0, 1, ...) that may make git unable to read the rule file at `path`: its name and the undo, or `None` when there is no
/// such attempt on this OS. Whether git actually complains is for the caller to prove.
#[cfg(windows)]
fn plant(path: &Path, attempt: usize) -> Option<(&'static str, Restore)> {
    let owner = std::env::var("USERNAME").ok()?;
    let icacls = |args: &[&str]| std::process::Command::new("icacls").arg(path).args(args).output().is_ok_and(|o| o.status.success());
    match attempt {
        0 => {
            if !path.exists() {
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, "docs/PLAN.md\n").unwrap();
            }
            let deny = format!("{owner}:(RD)");
            icacls(&["/deny", &deny]).then(|| {
                let path = path.to_path_buf();
                ("a file with a read-deny ACE", Restore(Some(Box::new(move || restore_acl(&path, &owner)))))
            })
        }
        1 => {
            let _ = std::fs::remove_file(path);
            std::fs::create_dir_all(path).unwrap();
            let path = path.to_path_buf();
            Some(("a directory", Restore(Some(Box::new(move || drop(std::fs::remove_dir(&path)))))))
        }
        _ => None,
    }
}

#[cfg(windows)]
fn restore_acl(path: &Path, owner: &str) {
    let _ = std::process::Command::new("icacls").arg(path).args(["/remove:d", owner]).output();
}

#[cfg(unix)]
fn plant(path: &Path, attempt: usize) -> Option<(&'static str, Restore)> {
    use std::os::unix::fs::PermissionsExt;
    if attempt != 0 {
        return None;
    }
    if !path.exists() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "docs/PLAN.md\n").unwrap();
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let path = path.to_path_buf();
    Some((
        "a file with mode 000",
        Restore(Some(Box::new(move || drop(std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)))))),
    ))
}

#[test]
fn a_rule_source_git_cannot_read_makes_the_plan_unreadable_never_not_ignored() {
    if !have_git() {
        return skip("no git on this host");
    }
    for rule in [".gitignore", ".git/info/exclude"] {
        let dir = TempDir::new("rule");
        let env = hermetic_env(dir.path());
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        repo_with(&repo, &env, &[("README.md", "r")]);
        // Untracked: for a tracked path git skips the per-directory `.gitignore` rules (`.git/info/exclude` is read at setup either way).
        std::fs::create_dir_all(repo.join("docs")).unwrap();
        std::fs::write(repo.join("docs").join("PLAN.md"), "# plan\n").unwrap();
        let g = canonical(&repo, dir.path(), &env);
        assert!(read_plan_block(&repo, "docs/PLAN.md", &g).contains("# plan"), "control: {rule} readable, the plan reads");
        // The premise, proven per host: a plant counts only when git itself complains (a non-zero exit AND text on stderr).
        let mut exercised = None;
        for attempt in 0.. {
            let Some((kind, undo)) = plant(&repo.join(rule), attempt) else { break };
            let ran = g.run(&["check-ignore", "--", "docs/PLAN.md"]).unwrap();
            if ran.code != Some(0) && !ran.stderr.is_empty() {
                exercised = Some((kind, ran.code, ran.stderr.lines().next().unwrap_or("").to_owned(), undo));
                break;
            }
        }
        let Some((kind, code, warning, _undo)) = exercised else {
            return skip(&format!("no plant makes this host's git complain about an unreadable {rule}"));
        };
        let shape = format!("{rule}: {kind}, git exited {code:?} saying {warning:?}");
        eprintln!("exercised {shape}");
        assert_eq!(read_plan_block(&repo, "docs/PLAN.md", &g), note("docs/PLAN.md", Unavailable::Unreadable), "{shape}");
    }
}

#[test]
fn a_repository_git_cannot_read_fails_closed() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("broken");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(repo.join("docs")).unwrap();
    std::fs::write(repo.join("docs").join("PLAN.md"), "p").unwrap();
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::write(repo.join(".git").join("HEAD"), "garbage\n").unwrap();
    let g = canonical(&repo, dir.path(), &env);
    assert_eq!(read_plan_block(&repo, "docs/PLAN.md", &g), note("docs/PLAN.md", Unavailable::Unreadable));
}

#[test]
fn a_repo_with_no_git_directory_of_its_own_is_unreadable_never_a_parents_repository() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("nogit");
    let env = hermetic_env(dir.path());
    repo_with(dir.path(), &env, &[("outer.md", "o")]);
    let inner = dir.path().join("inner");
    std::fs::create_dir_all(inner.join("docs")).unwrap();
    std::fs::write(inner.join("docs").join("PLAN.md"), "p").unwrap();
    let g = canonical(&inner, dir.path(), &env);
    assert_eq!(read_plan_block(&inner, "docs/PLAN.md", &g), note("docs/PLAN.md", Unavailable::Unreadable));
}

#[cfg(windows)]
mod windows {
    use super::*;

    /// The 8.3 short spelling of `path`, or `None` when the volume has short names off.
    fn short(path: &Path) -> Option<String> {
        use std::os::windows::process::CommandExt;
        // `raw_arg`: cmd does not understand the `\"` escape Rust puts around a quoted argument.
        let out = std::process::Command::new("cmd")
            .arg("/C")
            .raw_arg(format!("for %I in (\"{}\") do @echo %~sI", path.display()))
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        (text.contains('~') && !text.is_empty()).then_some(text)
    }

    /// A tree where the volume creates 8.3 names: under the temp directory, else under the user profile (never another drive: a disconnected
    /// mapped drive can stall, and a drive root is not ours to write to). `None` when neither makes short names.
    fn short_name_tree(name: &str) -> Option<(TempDir, std::path::PathBuf, std::path::PathBuf)> {
        let parents = [Some(std::env::temp_dir()), std::env::var_os("USERPROFILE").map(std::path::PathBuf::from)];
        parents.into_iter().flatten().filter_map(|parent| TempDir::under(&parent, name)).find_map(|dir| {
            let probe = dir.path().join("A long probe directory name");
            std::fs::create_dir_all(&probe).ok()?;
            short(&probe).is_some().then(|| tree_in(dir))
        })
    }

    #[test]
    fn a_short_name_for_the_git_directory_is_refused_by_its_real_path() {
        let Some((_dir, repo, _)) = short_name_tree("short-git") else { return skip("no writable volume creates 8.3 short names") };
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(repo.join(".git").join("config"), "[core]\n").unwrap();
        let Some(short_git) = short(&repo.join(".git")) else { return skip("short names are off on this volume") };
        let short_name = Path::new(&short_git).file_name().unwrap().to_string_lossy().into_owned();
        let rel = format!("{short_name}/config");
        assert_eq!(read(&repo, &rel), note(&rel, Unavailable::OutsideRepo), "{short_git}");
    }

    #[test]
    fn a_short_spelling_of_the_repo_root_and_of_a_directory_reads_the_same_plan() {
        let Some((_dir, repo, _)) = short_name_tree("short-root") else { return skip("no writable volume creates 8.3 short names") };
        std::fs::write(repo.join("docs").join("A long plan name.md"), "# long\n").unwrap();
        let (Some(short_repo), Some(short_file)) = (short(&repo), short(&repo.join("docs").join("A long plan name.md"))) else {
            return skip("short names are off on this volume");
        };
        let by_long = read(&repo, "docs/A long plan name.md");
        let short_rel = format!("docs/{}", Path::new(&short_file).file_name().unwrap().to_string_lossy());
        let by_short_root = read_plan_block(Path::new(&short_repo), "docs/A long plan name.md", &CLEAN);
        let by_short_file = read(&repo, &short_rel);
        let body = |b: &str| b.split_once("\n\n").map(|(_, rest)| rest.to_owned()).unwrap();
        assert_eq!(body(&by_short_root), body(&by_long));
        assert_eq!(body(&by_short_file), body(&by_long), "{short_rel}");
    }

    #[test]
    fn a_case_variant_of_the_path_reads_the_file_and_a_case_variant_of_dot_git_is_refused() {
        let (_dir, repo, _) = tree("case");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(repo.join(".git").join("config"), "x").unwrap();
        assert!(read(&repo, "DOCS/plan.MD").contains("# Plan\nship it"), "the file system is case-insensitive here");
        assert_eq!(read(&repo, ".GIT/config"), note(".GIT/config", Unavailable::OutsideRepo));
        assert_eq!(read(&repo, "Docs/../.git/config"), note("Docs/../.git/config", Unavailable::OutsideRepo));
    }
}
