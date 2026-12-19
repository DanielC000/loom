//! `build.rs` run as cargo runs it: which sha it bakes and which git files it asks cargo to watch, with git present and with git absent.
//! It is compiled with `rustc` from `PATH` into a scratch folder and run with a fixed `CARGO_MANIFEST_DIR`. A tree that must not be a checkout is
//! built INSIDE a throwaway repository and cut off from it with `GIT_CEILING_DIRECTORIES`, so no host layout (a scratch folder under a CI checkout)
//! decides the answer.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own scratch folder synchronously")]

#[cfg(test)]
mod build_script {
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::time::SystemTime;

    use loom_contract::test_support::skip;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
                "bs-{name}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn have(program: &str) -> bool {
        Command::new(program).arg("--version").output().is_ok_and(|out| out.status.success())
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    /// A repository at `dir` with one empty commit.
    fn repo_at(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["commit", "-q", "--allow-empty", "-m", "one"]);
    }

    /// Compiles `build.rs` once per call into `out` and returns the program's path.
    fn compile(out: &Path) -> PathBuf {
        let exe = out.join(if cfg!(windows) { "build_script.exe" } else { "build_script" });
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("build.rs");
        let status = Command::new("rustc")
            .args(["--edition", "2021", "--crate-name", "build_script"])
            .arg(&source)
            .arg("-o")
            .arg(&exe)
            .status()
            .unwrap();
        assert!(status.success(), "build.rs did not compile");
        exe
    }

    /// What the script prints for `manifest`, with `PATH` holding `path` only and git's upward search stopped at `ceiling` when one is given.
    fn run(exe: &Path, manifest: &Path, path: &Path, ceiling: Option<&Path>) -> Vec<String> {
        let mut command = Command::new(exe);
        command.env_clear().env("CARGO_MANIFEST_DIR", manifest).env("PATH", path);
        if let Some(ceiling) = ceiling {
            command.env("GIT_CEILING_DIRECTORIES", ceiling);
        }
        if cfg!(windows) {
            command.env("SystemRoot", std::env::var_os("SystemRoot").unwrap_or_default());
        }
        let out = command.output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).lines().map(str::to_owned).collect()
    }

    fn git_dir_on_path() -> PathBuf {
        let which = if cfg!(windows) { "where" } else { "which" };
        let out = Command::new(which).arg("git").output().unwrap();
        let first = String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or_default().trim().to_owned();
        Path::new(&first).parent().unwrap().to_path_buf()
    }

    fn watched(lines: &[String]) -> Vec<PathBuf> {
        lines.iter().filter_map(|line| line.strip_prefix("cargo:rerun-if-changed=")).map(PathBuf::from).collect()
    }

    fn baked(lines: &[String]) -> Option<&str> {
        lines.iter().find_map(|line| line.strip_prefix("cargo:rustc-env=LOOM_BUILD_SHA="))
    }

    /// What cargo compares for a watched file: its length and modification time, or `None` once it is gone.
    fn stamp(path: &Path) -> Option<(u64, SystemTime)> {
        let meta = std::fs::metadata(path).ok()?;
        Some((meta.len(), meta.modified().ok()?))
    }

    /// A repository `outer` holding `outer/inner/tree`, the tree being no checkout of its own.
    fn nested(scratch: &Scratch) -> (PathBuf, PathBuf) {
        let outer = scratch.0.join("outer");
        repo_at(&outer);
        let tree = outer.join("inner").join("tree");
        std::fs::create_dir_all(&tree).unwrap();
        (outer, tree)
    }

    #[test]
    fn a_checkout_bakes_its_head_sha_and_watches_head_the_ref_and_the_reflog() {
        if !have("git") || !have("rustc") {
            return skip("git or rustc is not available");
        }
        let scratch = Scratch::new("checkout");
        let exe = compile(&scratch.0);
        let repo = scratch.0.join("repo");
        repo_at(&repo);
        let lines = run(&exe, &repo, &git_dir_on_path(), None);
        assert_eq!(baked(&lines), Some(git(&repo, &["rev-parse", "HEAD"]).as_str()), "{lines:?}");
        let watched = watched(&lines);
        let dot_git = repo.join(".git");
        for expected in [dot_git.join("HEAD"), dot_git.join("refs").join("heads").join("main"), dot_git.join("logs").join("HEAD")] {
            assert!(watched.contains(&expected), "{expected:?} is not watched: {watched:?}");
        }
        assert!(!watched.iter().any(|path| path.ends_with("packed-refs")), "a missing packed-refs must not be watched: {watched:?}");
    }

    #[test]
    fn packed_refs_is_watched_once_it_exists() {
        if !have("git") || !have("rustc") {
            return skip("git or rustc is not available");
        }
        let scratch = Scratch::new("packed");
        let exe = compile(&scratch.0);
        let repo = scratch.0.join("repo");
        repo_at(&repo);
        git(&repo, &["pack-refs", "--all"]);
        let lines = run(&exe, &repo, &git_dir_on_path(), None);
        assert!(watched(&lines).contains(&repo.join(".git").join("packed-refs")), "{lines:?}");
    }

    #[test]
    fn a_commit_after_pack_refs_changes_a_file_the_script_watched() {
        if !have("git") || !have("rustc") {
            return skip("git or rustc is not available");
        }
        let scratch = Scratch::new("after-pack");
        let exe = compile(&scratch.0);
        let repo = scratch.0.join("repo");
        repo_at(&repo);
        git(&repo, &["pack-refs", "--all"]);
        let watched = watched(&run(&exe, &repo, &git_dir_on_path(), None));
        let before: Vec<_> = watched.iter().map(|path| stamp(path)).collect();
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "two"]);
        let after: Vec<_> = watched.iter().map(|path| stamp(path)).collect();
        assert_ne!(before, after, "a new commit left every watched file as it was, so cargo would not rerun: {watched:?}");
    }

    #[test]
    fn a_branch_moved_from_another_worktree_after_pack_refs_changes_a_file_the_script_watched() {
        if !have("git") || !have("rustc") {
            return skip("git or rustc is not available");
        }
        let scratch = Scratch::new("other-worktree");
        let exe = compile(&scratch.0);
        let (repo, linked) = (scratch.0.join("repo"), scratch.0.join("linked"));
        repo_at(&repo);
        git(&repo, &["worktree", "add", "-q", "-b", "feature", linked.to_str().unwrap()]);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "two"]);
        git(&repo, &["pack-refs", "--all"]);
        let watched = watched(&run(&exe, &linked, &git_dir_on_path(), None));
        let before: Vec<_> = watched.iter().map(|path| stamp(path)).collect();
        git(&repo, &["update-ref", "refs/heads/feature", "main"]);
        let after: Vec<_> = watched.iter().map(|path| stamp(path)).collect();
        assert_ne!(before, after, "the branch moved and every watched file stayed as it was, so cargo would not rerun: {watched:?}");
    }

    #[test]
    fn a_tree_inside_a_checkout_bakes_the_enclosing_checkouts_sha() {
        if !have("git") || !have("rustc") {
            return skip("git or rustc is not available");
        }
        let scratch = Scratch::new("enclosing");
        let exe = compile(&scratch.0);
        let (outer, tree) = nested(&scratch);
        let lines = run(&exe, &tree, &git_dir_on_path(), None);
        assert_eq!(baked(&lines), Some(git(&outer, &["rev-parse", "HEAD"]).as_str()), "{lines:?}");
    }

    #[test]
    fn a_tree_that_is_no_checkout_bakes_unknown_and_the_build_does_not_fail() {
        if !have("git") || !have("rustc") {
            return skip("git or rustc is not available");
        }
        let scratch = Scratch::new("tarball");
        let exe = compile(&scratch.0);
        let (_outer, tree) = nested(&scratch);
        let lines = run(&exe, &tree, &git_dir_on_path(), tree.parent());
        assert_eq!(baked(&lines), Some("unknown"), "{lines:?}");
        assert!(watched(&lines).iter().all(|path| path.ends_with("build.rs")), "{lines:?}");
    }

    #[test]
    fn a_machine_with_no_git_bakes_unknown_and_the_build_does_not_fail() {
        if !have("git") || !have("rustc") {
            return skip("git or rustc is not available");
        }
        let scratch = Scratch::new("nogit");
        let exe = compile(&scratch.0);
        let empty = scratch.0.join("empty-path");
        std::fs::create_dir_all(&empty).unwrap();
        let lines = run(&exe, Path::new(env!("CARGO_MANIFEST_DIR")), &empty, None);
        assert_eq!(baked(&lines), Some("unknown"), "{lines:?}");
        assert!(watched(&lines).iter().all(|path| path.ends_with("build.rs")), "{lines:?}");
    }
}
