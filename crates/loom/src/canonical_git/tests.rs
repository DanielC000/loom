use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use loom_contract::test_support::{link_dir, skip, unlink_dir};

use super::merge_driver::{assert_none_live, blanking_prefix, can_run_merge_driver, configured_names};
use super::*;

/// A temp directory removed when the test ends.
pub(crate) struct TempDir(PathBuf);

impl TempDir {
    pub(crate) fn new(name: &str) -> Self {
        Self::under(&std::env::temp_dir(), name).unwrap()
    }

    /// A fresh directory inside `parent`, or `None` when `parent` cannot be written.
    pub(crate) fn under(parent: &Path, name: &str) -> Option<Self> {
        let dir = parent.join(format!("cg-{name}-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).ok()?;
        Some(Self(loom_engine::real_path(&dir).unwrap_or(dir)))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A daemon environment that reads no user or system git config: HOME is `home`, the global config is an empty file.
pub(crate) fn hermetic_env(home: &Path) -> EnvVars {
    let global = home.join("gitconfig-global");
    std::fs::write(&global, "").unwrap();
    let mut env: EnvVars = ["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP"]
        .iter()
        .filter_map(|k| std::env::var_os(k).map(|v| (OsString::from(k), v)))
        .collect();
    env.push(("HOME".into(), home.as_os_str().to_owned()));
    env.push(("USERPROFILE".into(), home.as_os_str().to_owned()));
    env.push(("GIT_CONFIG_GLOBAL".into(), global.into_os_string()));
    env.push(("GIT_CONFIG_NOSYSTEM".into(), "1".into()));
    env
}

/// Plain git in `dir` (the test's own setup, not the code under test).
pub(crate) fn git(dir: &Path, env: &EnvVars, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(args)
        .current_dir(dir)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

pub(crate) fn have_git() -> bool {
    Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// A depth-1 clone (`dir/clone`) of a repository with two commits, and its HEAD sha: the shape of a hosted runner's default checkout and of a user's
/// `--depth 1` clone.
pub(crate) fn shallow_clone(dir: &Path, env: &EnvVars) -> (PathBuf, String) {
    let (source, clone) = (dir.join("source"), dir.join("clone"));
    std::fs::create_dir_all(&source).unwrap();
    repo_with(&source, env, &[("crates/a/lib.rs", "one")]);
    std::fs::write(source.join("crates/a/lib.rs"), "two").unwrap();
    git(&source, env, &["commit", "-q", "-a", "-m", "second"]);
    let head = git(&source, env, &["rev-parse", "HEAD"]).trim().to_owned();
    let url = format!("file://{}", source.to_string_lossy().replace('\\', "/"));
    git(dir, env, &["clone", "-q", "--depth", "1", &url, "clone"]);
    assert!(clone.join(".git").join("shallow").exists(), "the clone is not shallow, so the test proves nothing");
    (clone, head)
}

/// A repository with one commit; `files` are written and committed.
pub(crate) fn repo_with(dir: &Path, env: &EnvVars, files: &[(&str, &str)]) {
    git(dir, env, &["init", "-q", "-b", "main"]);
    for (name, text) in files {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    git(dir, env, &["add", "-A"]);
    git(dir, env, &["commit", "-q", "-m", "first"]);
}

pub(crate) fn canonical(repo: &Path, scratch: &Path, env: &EnvVars) -> CanonicalGit {
    CanonicalGit::new(repo, Duration::from_secs(20), env.clone(), scratch.join("sentinels"), None)
}

pub(crate) fn canonical_pinned(repo: &Path, scratch: &Path, env: &EnvVars, pin: &Path) -> CanonicalGit {
    CanonicalGit::new(repo, Duration::from_secs(20), env.clone(), scratch.join("sentinels"), Some(pin.to_string_lossy().into_owned()))
}

fn kv(k: &str, v: &str) -> (OsString, OsString) {
    (k.into(), v.into())
}

fn value<'a>(env: &'a EnvVars, key: &str) -> Option<&'a OsString> {
    env.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

#[test]
fn the_env_drops_editors_pagers_transport_repo_selectors_the_config_file_and_every_test_variable() {
    const STRIPPED: [&str; 23] = [
        "GIT_EDITOR",
        "GIT_SEQUENCE_EDITOR",
        "EDITOR",
        "GIT_PAGER",
        "PAGER",
        "GIT_EXTERNAL_DIFF",
        "GIT_ASKPASS",
        "SSH_ASKPASS",
        "GIT_SSH",
        "GIT_SSH_COMMAND",
        "GIT_PROXY_COMMAND",
        "GIT_TEMPLATE_DIR",
        "GIT_CONFIG_COUNT",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_CONFIG",
        "GIT_TEST_COMMIT_GRAPH",
        "GIT_TEST_X",
    ];
    // GIT_CONFIG_PARAMETERS and the pathspec switches are not scrubbed by the reference either (parity, recorded in decision eae46e99).
    const KEPT: [&str; 8] = [
        "PATH",
        "HOME",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_EXEC_PATH",
        "GIT_CONFIG_PARAMETERS",
        "GIT_LITERAL_PATHSPECS",
        "GIT_GLOB_PATHSPECS",
    ];
    let base: EnvVars = STRIPPED.iter().chain(&KEPT).map(|k| kv(k, "x")).collect();
    let out = canonical_env(&base, Path::new("/r/repo"), Path::new("/s"), false);
    let keys: Vec<String> = out.iter().map(|(k, _)| k.to_string_lossy().into_owned()).collect();
    for kept in KEPT {
        assert!(keys.contains(&kept.to_owned()), "{kept} must pass through: {keys:?}");
    }
    for gone in STRIPPED {
        assert!(!keys.contains(&gone.to_owned()), "{gone} must be stripped: {keys:?}");
    }
}

#[test]
fn on_windows_the_strips_match_any_spelling_of_the_key_and_on_unix_they_do_not() {
    let base: EnvVars = vec![kv("Git_Config", "f"), kv("git_test_graph", "1"), kv("Git_Dir", "d"), kv("Path", "p")];
    let win = canonical_env(&base, Path::new("/r/repo"), Path::new("/s"), true);
    let win_keys: Vec<String> = win.iter().map(|(k, _)| k.to_string_lossy().into_owned()).collect();
    assert!(!win_keys.iter().any(|k| ["Git_Config", "git_test_graph", "Git_Dir"].contains(&k.as_str())), "{win_keys:?}");
    assert!(win_keys.contains(&"Path".to_owned()));
    let unix = canonical_env(&base, Path::new("/r/repo"), Path::new("/s"), false);
    assert!(unix.iter().any(|(k, _)| k == "Git_Config"), "a different spelling is a different variable on unix");
}

#[test]
fn every_call_gets_fresh_unused_graft_and_shallow_sentinels_and_the_repo_parent_as_the_ceiling() {
    let dir = TempDir::new("sentinel");
    let a = canonical_env(&[], &dir.path().join("repo"), &dir.path().join("s"), false);
    let b = canonical_env(&[], &dir.path().join("repo"), &dir.path().join("s"), false);
    for key in ["GIT_GRAFT_FILE", "GIT_SHALLOW_FILE"] {
        let (x, y) = (value(&a, key).unwrap(), value(&b, key).unwrap());
        assert_ne!(x, y, "{key} must be fresh per call");
        assert!(Path::new(x).starts_with(dir.path().join("s")) && Path::new(x).is_absolute() && !Path::new(x).exists());
    }
    assert_eq!(value(&a, "GIT_CEILING_DIRECTORIES").unwrap(), dir.path().as_os_str());
    let ambient: EnvVars = vec![kv("GIT_CEILING_DIRECTORIES", "/amb")];
    let with = canonical_env(&ambient, Path::new("/r/repo"), Path::new("/s"), false);
    assert_eq!(value(&with, "GIT_CEILING_DIRECTORIES").unwrap(), &OsString::from("/r:/amb"));
    let with_win = canonical_env(&ambient, Path::new("/r/repo"), Path::new("/s"), true);
    assert_eq!(value(&with_win, "GIT_CEILING_DIRECTORIES").unwrap(), &OsString::from("/r;/amb"));
}

#[test]
fn only_a_named_pure_read_skips_the_merge_driver_check() {
    assert!(!can_run_merge_driver(&["rev-parse", "HEAD"]));
    assert!(!can_run_merge_driver(&["log", "-1"]));
    assert!(can_run_merge_driver(&["check-ignore", "--", "a"]));
    assert!(can_run_merge_driver(&["merge", "x"]));
    assert!(can_run_merge_driver(&["unknown-thing"]));
    assert!(can_run_merge_driver(&[]));
    assert!(can_run_merge_driver(&["log", "--remerge-diff"]));
    assert!(can_run_merge_driver(&["show", "--diff-merges=on"]));
    assert!(can_run_merge_driver(&["log", "-m"]));
    assert!(can_run_merge_driver(&["log", "-cm"]));
    assert!(!can_run_merge_driver(&["log", "--max-count=1", "-1"]));
}

#[test]
fn drivers_are_listed_from_the_config_blanked_and_verified_empty() {
    let config = "user.name\nt\0merge.Foo.driver\nrun %A\0MERGE.bar.DRIVER\nx\0merge..driver\ny\0merge.driver\nz\0core.bare\nfalse\0";
    let names = configured_names(config);
    assert_eq!(names, vec!["Foo".to_owned(), "bar".to_owned(), String::new()]);
    let prefix = blanking_prefix(&names, &["check-ignore"]).unwrap();
    assert_eq!(prefix, ["-c", "merge.Foo.driver=", "-c", "merge.bar.driver=", "-c", "merge..driver="]);
    let blanked = "merge.Foo.driver\n\0merge.Foo.driver\nrun\0merge.Foo.driver\n\0merge.bar.driver\n\0";
    assert_eq!(assert_none_live(blanked, &["check-ignore"]), Ok(()), "the last value wins");
    let live = "merge.Foo.driver\n\0merge.Foo.driver\nrun\0";
    assert!(matches!(assert_none_live(live, &["check-ignore"]), Err(GitError::Refusal(m)) if m.contains("merge.Foo.driver")));
    assert!(
        matches!(assert_none_live("merge.valueless.driver\0", &["check-ignore"]), Err(GitError::Refusal(_))),
        "a key with no value is live"
    );
    assert!(
        matches!(blanking_prefix(&["a=b".to_owned()], &["check-ignore"]), Err(GitError::Refusal(m)) if m.contains("cannot be blanked"))
    );
    assert!(matches!(blanking_prefix(&["a\u{fffd}".to_owned()], &["check-ignore"]), Err(GitError::Refusal(_))));
    assert!(matches!(blanking_prefix(&["a\nb".to_owned()], &["check-ignore"]), Err(GitError::Refusal(_))));
}

#[test]
fn a_git_that_is_not_the_plain_directory_git_made_is_refused_before_any_process_runs() {
    let dir = TempDir::new("shape");
    let refused = |repo: &Path| matches!(shape::check(repo, None), Err(GitError::Refusal(_)));
    let none = dir.path().join("none");
    std::fs::create_dir_all(&none).unwrap();
    assert!(refused(&none), "no .git of its own: git would discover a parent's");
    let file = dir.path().join("file");
    std::fs::create_dir_all(&file).unwrap();
    std::fs::write(file.join(".git"), "gitdir: ../elsewhere\n").unwrap();
    assert!(refused(&file), "a pointer file is a linked worktree or a redirect");
    let redirect = dir.path().join("redirect");
    std::fs::create_dir_all(redirect.join(".git")).unwrap();
    std::fs::write(redirect.join(".git").join("commondir"), "../../elsewhere\n").unwrap();
    assert!(refused(&redirect), "a commondir file inside a directory .git redirects the object store");
    let plain = dir.path().join("plain");
    std::fs::create_dir_all(plain.join(".git")).unwrap();
    assert_eq!(shape::check(&plain, None), Ok(()));
}

#[test]
fn a_file_dot_git_or_a_commondir_redirect_is_refused_through_raw_before_any_git_runs() {
    let dir = TempDir::new("raw-shape");
    let env = hermetic_env(dir.path());
    let file = dir.path().join("file");
    std::fs::create_dir_all(&file).unwrap();
    std::fs::write(file.join(".git"), "gitdir: ../elsewhere\n").unwrap();
    let redirect = dir.path().join("redirect");
    std::fs::create_dir_all(redirect.join(".git")).unwrap();
    std::fs::write(redirect.join(".git").join("commondir"), "../../elsewhere\n").unwrap();
    for repo in [&file, &redirect] {
        let result = canonical(repo, dir.path(), &env).raw(&["rev-parse", "--is-inside-work-tree"]);
        assert!(matches!(result, Err(GitError::Refusal(_))), "{}: {result:?}", repo.display());
    }
}

/// `top/` is a repository, `top/sub/` the project's directory: it has no `.git` of its own.
fn subdir_of_a_repo(dir: &TempDir, env: &EnvVars) -> (PathBuf, PathBuf) {
    let top = dir.path().join("top");
    let sub = top.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    repo_with(&top, env, &[("sub/a.txt", "a")]);
    (top, sub)
}

#[test]
fn a_pinned_subdir_is_read_through_its_pinned_toplevel_and_never_without_a_pin() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("pin-ok");
    let env = hermetic_env(dir.path());
    let (top, sub) = subdir_of_a_repo(&dir, &env);
    assert!(matches!(canonical(&sub, dir.path(), &env).raw(&["rev-parse", "HEAD"]), Err(GitError::Refusal(_))), "no pin, no .git: refused");
    let pinned = canonical_pinned(&sub, dir.path(), &env, &top);
    assert_eq!(
        pinned.raw(&["rev-parse", "--is-inside-work-tree"]).unwrap().trim(),
        "true",
        "the pin lets git discover the repository above"
    );
}

#[test]
fn a_git_init_in_a_pinned_subdir_after_the_pin_is_refused() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("pin-mismatch");
    let env = hermetic_env(dir.path());
    let (top, sub) = subdir_of_a_repo(&dir, &env);
    git(&sub, &env, &["init", "-q", "-b", "main"]);
    let result = canonical_pinned(&sub, dir.path(), &env, &top).raw(&["rev-parse", "HEAD"]);
    let sub_text = sub.to_string_lossy().into_owned();
    assert!(matches!(&result, Err(GitError::Refusal(m)) if m.contains("live toplevel is now") && m.contains(&sub_text)), "{result:?}");
}

#[test]
fn a_pin_whose_live_walk_no_longer_resolves_is_refused() {
    let dir = TempDir::new("pin-gone");
    let env = hermetic_env(dir.path());
    let gone = dir.path().join("gone");
    let result = canonical_pinned(&gone, dir.path(), &env, dir.path()).raw(&["rev-parse", "HEAD"]);
    assert!(matches!(&result, Err(GitError::Refusal(m)) if m.contains("fails to confirm")), "{result:?}");
}

#[test]
fn a_dot_git_that_is_a_link_or_junction_is_refused() {
    let dir = TempDir::new("shape-link");
    let real = dir.path().join("decoy");
    std::fs::create_dir_all(real.join("objects")).unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    if !link_dir(&real, &repo.join(".git")) {
        return;
    }
    assert!(matches!(shape::check(&repo, None), Err(GitError::Refusal(m)) if m.contains("symlink/junction")));
    unlink_dir(&repo.join(".git"));
}

#[test]
fn a_call_that_could_not_finish_is_a_failed_call_with_the_canonical_wording() {
    let bound = Duration::from_millis(1500);
    assert_eq!(failed(RunError::Timeout, bound), GitError::Failed("git did not finish within 1500 ms".to_owned()));
    assert_eq!(failed(RunError::Spawn("no such file".to_owned()), bound), GitError::Failed("git could not start: no such file".to_owned()));
    assert_eq!(failed(RunError::Wait("gone".to_owned()), bound), GitError::Failed("git could not be waited on: gone".to_owned()));
    assert_eq!(failed(RunError::OutputTooLarge, bound), GitError::Failed("git wrote more than the output cap".to_owned()));
    assert_eq!(failed(RunError::DrainFailed, bound), GitError::Failed("git output could not be read".to_owned()));
}

const ENV_FIXTURE: &str = "LOOM_CANONICAL_ENV_FIXTURE";

/// The test executable as a real child that prints the names of its environment; it does nothing unless `ENV_FIXTURE` is set.
#[test]
fn env_fixture() {
    if std::env::var_os(ENV_FIXTURE).is_none() {
        return;
    }
    for (name, _) in std::env::vars_os() {
        println!("ENV-NAME {}", name.to_string_lossy());
    }
}

#[test]
fn a_real_canonical_child_inherits_nothing_from_the_daemons_own_environment() {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "canonical_git::tests::env_fixture", "--nocapture", "--test-threads=1"]);
    isolate(&mut command, Path::new("."));
    command.envs([(ENV_FIXTURE, "1"), ("LOOM_GIVEN_ONLY", "yes")]);
    let out = run_bounded(command, Duration::from_secs(60)).unwrap();
    let child: Vec<String> = out.stdout.lines().filter_map(|l| l.strip_prefix("ENV-NAME ")).map(str::to_lowercase).collect();
    assert!(child.contains(&"loom_given_only".to_owned()), "the given environment arrives: {child:?}");
    let ambient: Vec<String> = std::env::vars_os()
        .map(|(k, _)| k.to_string_lossy().to_lowercase())
        .filter(|k| k != "loom_given_only" && k != &ENV_FIXTURE.to_lowercase())
        .collect();
    assert!(!ambient.is_empty(), "the test process has an environment of its own to leak");
    let leaked: Vec<&String> = ambient.iter().filter(|k| child.contains(k)).collect();
    assert!(leaked.is_empty(), "the child inherited the daemon's environment: {leaked:?}");
}

#[test]
fn the_canonical_command_carries_every_config_pair_first_and_exactly_the_given_environment() {
    let env: EnvVars = vec![kv("ONLY", "this")];
    let command = canonical_command(Path::new("/r/repo"), &env, &["-c".to_owned(), "x=y".to_owned()], &["status", "--porcelain"]);
    let args: Vec<_> = command.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    let expected: Vec<String> = CANONICAL_CONFIG
        .iter()
        .flat_map(|c| ["-c".to_owned(), (*c).to_owned()])
        .chain(["-c", "x=y", "status", "--porcelain"].map(String::from))
        .collect();
    assert_eq!(args, expected);
    assert!(CANONICAL_CONFIG.contains(&"diff.autoRefreshIndex=false"));
    let envs: Vec<_> =
        command.get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned()))).collect();
    assert_eq!(envs, vec![("ONLY".to_owned(), Some("this".to_owned()))]);
}

#[test]
fn a_quiet_non_zero_exit_is_a_success_and_a_loud_one_is_a_failure() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("exit");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("a.txt", "a")]);
    let g = canonical(&repo, dir.path(), &env);
    assert_eq!(g.raw(&["check-ignore", "--", "a.txt"]), Ok(String::new()), "exit 1, nothing on stderr: not ignored");
    assert!(matches!(g.raw(&["rev-parse", "--verify", "no-such-ref"]), Err(GitError::Failed(_))), "exit 128 with a message");
}

#[test]
fn replace_refs_and_grafts_do_not_change_what_a_canonical_read_sees() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("replace");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("a.txt", "a")]);
    git(&repo, &env, &["commit", "-q", "--allow-empty", "-m", "second"]);
    git(&repo, &env, &["commit", "-q", "--allow-empty", "-m", "third"]);
    let (first, second) =
        (git(&repo, &env, &["rev-parse", "HEAD~2"]).trim().to_owned(), git(&repo, &env, &["rev-parse", "HEAD~1"]).trim().to_owned());
    git(&repo, &env, &["replace", &first, &second]);
    let plain = git(&repo, &env, &["log", "-1", "--format=%s", &first]);
    assert_eq!(plain.trim(), "second", "setup: plain git follows the replace ref");
    let g = canonical(&repo, dir.path(), &env);
    assert_eq!(g.raw(&["log", "-1", "--format=%s", &first]).unwrap().trim(), "first", "the canonical read ignores replace refs");
    std::fs::create_dir_all(repo.join(".git").join("info")).unwrap();
    let head = git(&repo, &env, &["rev-parse", "HEAD"]).trim().to_owned();
    std::fs::write(repo.join(".git").join("info").join("grafts"), format!("{head}\n")).unwrap();
    let grafted = git(&repo, &env, &["-c", "core.useReplaceRefs=false", "rev-list", "--count", "HEAD"]);
    if grafted.trim() == "3" {
        return skip("this git ignores info/grafts, so there is nothing to neutralise");
    }
    assert_eq!(g.raw(&["rev-list", "--count", "HEAD"]).unwrap().trim(), "3", "the canonical read ignores a planted graft file");
}

#[test]
fn a_live_merge_driver_is_blanked_and_an_unblankable_one_refuses_a_check_ignore() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("driver");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("a.txt", "a")]);
    git(&repo, &env, &["config", "merge.evil.driver", "touch pwned"]);
    let g = canonical(&repo, dir.path(), &env);
    assert_eq!(g.raw(&["check-ignore", "--", "a.txt"]), Ok(String::new()));
    let set = Command::new("git")
        .args(["config", "merge.a=b.driver", "x"])
        .current_dir(&repo)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .status()
        .unwrap();
    if !set.success() {
        return skip("this git cannot store a driver key with an equals sign");
    }
    assert!(matches!(g.raw(&["check-ignore", "--", "a.txt"]), Err(GitError::Refusal(m)) if m.contains("cannot be blanked")));
    assert_eq!(g.raw(&["rev-parse", "HEAD"]).map(|s| s.trim().len()), Ok(40), "a pure read never enumerates drivers");
}

#[cfg(windows)]
#[test]
fn a_git_exe_planted_in_the_repository_directory_is_never_the_one_that_runs() {
    if !have_git() {
        return skip("no git on this host");
    }
    let dir = TempDir::new("planted");
    let env = hermetic_env(dir.path());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("a.txt", "a")]);
    let system = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap().join("System32").join("cmd.exe");
    std::fs::copy(system, repo.join("git.exe")).unwrap();
    let out = canonical(&repo, dir.path(), &env).raw(&["rev-parse", "HEAD"]).unwrap();
    assert_eq!(out.trim().len(), 40, "the real git ran, not the planted binary: {out}");
}

#[test]
fn the_default_env_hides_the_shallow_file_and_only_the_opt_in_env_leaves_it_to_git() {
    let ambient: EnvVars = vec![kv("GIT_SHALLOW_FILE", "/planted")];
    let repo = Path::new("/r/repo");
    let default = canonical_env(&ambient, repo, Path::new("/s"), false);
    let last = default.iter().rev().find(|(k, _)| k == "GIT_SHALLOW_FILE").map(|(_, v)| v).unwrap();
    assert!(Path::new(last).starts_with("/s"), "the sentinel must win over the ambient file: {default:?}");
    let honouring = canonical_env_honouring_shallow(&ambient, repo, Path::new("/s"), false);
    assert!(value(&honouring, "GIT_SHALLOW_FILE").is_none(), "{honouring:?}");
    let win = canonical_env_honouring_shallow(&[kv("Git_Shallow_File", "x")], repo, Path::new("/s"), true);
    assert!(!win.iter().any(|(k, _)| k.to_string_lossy().eq_ignore_ascii_case("GIT_SHALLOW_FILE")), "{win:?}");
    let keys = |env: &EnvVars| {
        let mut keys: Vec<_> = env.iter().map(|(k, _)| k.clone()).filter(|k| k != "GIT_SHALLOW_FILE").collect();
        keys.sort();
        keys
    };
    let wide: EnvVars = vec![
        kv("PATH", "/bin"),
        kv("HOME", "/h"),
        kv("GIT_DIR", "/d"),
        kv("GIT_SHALLOW_FILE", "/planted"),
        kv("GIT_CEILING_DIRECTORIES", "/amb"),
    ];
    assert_eq!(
        keys(&canonical_env_honouring_shallow(&wide, repo, Path::new("/s"), false)),
        keys(&canonical_env(&wide, repo, Path::new("/s"), false)),
        "the opt-in must differ from the default in the shallow file alone"
    );
}

#[test]
fn a_canonical_call_hides_a_shallow_checkouts_history_unless_it_opts_in() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("shallow-default");
    let env = hermetic_env(dir.path());
    let (clone, _) = shallow_clone(dir.path(), &env);
    let sentinels = dir.path().join("sentinels");
    let default = CanonicalGit::new(&clone, Duration::from_secs(20), env.clone(), sentinels.clone(), None);
    assert_eq!(
        default.run(&["log", "-1", "--format=%H"]).unwrap().code,
        Some(128),
        "the default must neutralise the checkout's shallow file"
    );
    let honouring = CanonicalGit::new(&clone, Duration::from_secs(20), env, sentinels, None).honouring_shallow();
    assert_eq!(honouring.run(&["log", "-1", "--format=%H"]).unwrap().code, Some(0));
}
