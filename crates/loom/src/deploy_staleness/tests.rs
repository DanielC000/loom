use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use loom_contract::test_support::skip;

use super::compute::ReadFuture;
use super::*;
use crate::canonical_git::tests::{git, have_git, hermetic_env, repo_with, shallow_clone, TempDir};

const BUILT: &str = "1111111111111111111111111111111111111111";
const HEAD: &str = "2222222222222222222222222222222222222222";

/// A git whose answers are fixed per subcommand, recording every call.
struct Script {
    head: Result<String, GitReadError>,
    ancestry: Result<String, GitReadError>,
    history: Result<String, GitReadError>,
    diff: Result<String, GitReadError>,
    calls: Mutex<Vec<Vec<String>>>,
}

fn error(exit_status: Option<i32>, message: &str) -> GitReadError {
    GitReadError { exit_status, message: message.to_owned() }
}

impl Script {
    fn ancestor(behind: u64) -> Self {
        Self {
            head: Ok(format!("{HEAD}\u{1f}2026-12-12T10:00:00+00:00\n")),
            ancestry: Ok(String::new()),
            history: Ok(format!("{behind}\n")),
            diff: Ok(String::new()),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn diverged(behind: u64, diff: Result<String, GitReadError>) -> Self {
        Self { ancestry: Err(error(Some(1), "")), diff, ..Self::ancestor(behind) }
    }

    fn subcommands(&self) -> Vec<String> {
        self.calls.lock().unwrap().iter().map(|args| args[0].clone()).collect()
    }
}

impl GitReader for Script {
    fn read<'a>(&'a self, _repo: &'a Path, args: Vec<String>) -> ReadFuture<'a> {
        self.calls.lock().unwrap().push(args.clone());
        let answer = match args[0].as_str() {
            "log" => self.head.clone(),
            "merge-base" => self.ancestry.clone(),
            "rev-list" => self.history.clone(),
            _ => self.diff.clone(),
        };
        Box::pin(async move { answer })
    }
}

fn facts(replaced: bool) -> BuiltFacts {
    BuiltFacts { built_sha: Some(BUILT.to_owned()), exe_replaced_after_start: replaced }
}

async fn run(script: &Script) -> DeployStaleness {
    compute(script, Path::new("/repo"), &facts(false)).await
}

fn measured(staleness: DeployStaleness) -> Measured {
    match staleness {
        DeployStaleness::Measured(measured) => measured,
        other => panic!("expected a measured answer, got {other:?}"),
    }
}

fn could_not(staleness: DeployStaleness) -> String {
    match staleness {
        DeployStaleness::Unavailable { reason, kind: ReasonKind::CouldNotMeasure } => reason,
        other => panic!("expected could-not-measure, got {other:?}"),
    }
}

#[tokio::test]
async fn commits_the_build_lacks_make_it_stale_and_carry_the_head_it_is_compared_with() {
    let answer = measured(run(&Script::ancestor(3)).await);
    assert_eq!(
        answer,
        Measured {
            stale: true,
            commits_behind: 3,
            mainline_head_sha: HEAD.to_owned(),
            mainline_head_date: "2026-12-12T10:00:00+00:00".to_owned(),
            dist_ahead_of_process: false,
            built_sha: BUILT.to_owned(),
        }
    );
}

#[tokio::test]
async fn a_build_with_no_missing_commit_is_current() {
    let answer = measured(run(&Script::ancestor(0)).await);
    assert!(!answer.stale);
    assert_eq!(answer.commits_behind, 0);
}

#[tokio::test]
async fn the_executable_replaced_after_the_start_is_carried_into_the_answer() {
    let script = Script::ancestor(1);
    assert!(measured(compute(&script, Path::new("/repo"), &facts(true)).await).dist_ahead_of_process);
}

#[tokio::test]
async fn a_divergent_build_whose_shipped_paths_match_is_not_stale_though_commits_differ() {
    let script = Script::diverged(2, Ok("\n".to_owned()));
    let answer = measured(run(&script).await);
    assert!(!answer.stale);
    assert_eq!(answer.commits_behind, 2);
    assert!(script.subcommands().contains(&"diff".to_owned()));
}

#[tokio::test]
async fn a_divergent_build_whose_shipped_paths_differ_is_stale() {
    assert!(measured(run(&Script::diverged(2, Ok("crates/loom/src/a.rs\n".to_owned()))).await).stale);
}

#[tokio::test]
async fn a_divergent_build_whose_diff_cannot_be_read_stays_stale_by_its_commit_count() {
    assert!(measured(run(&Script::diverged(2, Err(error(Some(128), "bad object")))).await).stale);
}

#[tokio::test]
async fn an_ancestor_build_never_reads_the_content_diff() {
    let script = Script::ancestor(2);
    run(&script).await;
    assert!(!script.subcommands().contains(&"diff".to_owned()));
}

#[tokio::test]
async fn a_divergent_build_with_no_missing_commit_spends_no_diff() {
    let script = Script::diverged(0, Ok(String::new()));
    run(&script).await;
    assert!(!script.subcommands().contains(&"diff".to_owned()));
}

#[tokio::test]
async fn the_history_read_is_scoped_to_the_daemon_paths_and_counts_from_the_built_commit() {
    let script = Script::ancestor(1);
    run(&script).await;
    let calls = script.calls.lock().unwrap();
    let history = calls.iter().find(|args| args[0] == "rev-list").expect("the history read");
    assert_eq!(history, &["rev-list", "--count", &format!("{BUILT}..{HEAD}"), "--", "crates", "Cargo.toml", "Cargo.lock"]);
    let ancestry = calls.iter().find(|args| args[0] == "merge-base").expect("the ancestry read");
    assert_eq!(ancestry, &["merge-base", "--is-ancestor", BUILT, HEAD]);
}

#[tokio::test]
async fn head_is_read_once_without_signature_checks_and_every_later_read_names_its_sha() {
    let script = Script::diverged(2, Ok("crates/a.rs\n".to_owned()));
    run(&script).await;
    let calls = script.calls.lock().unwrap();
    assert_eq!(calls.iter().filter(|args| args[0] == "log").count(), 1);
    assert_eq!(calls[0][..3], ["log", "-1", "--no-show-signature"]);
    let diff = calls.iter().find(|args| args[0] == "diff").expect("the content diff");
    assert_eq!(diff, &["diff", "--name-only", BUILT, HEAD, "--", "crates", "Cargo.toml", "Cargo.lock"]);
    assert!(
        calls.iter().all(|args| !args.contains(&"HEAD".to_owned())),
        "a read named the moving HEAD instead of the sha read once: {calls:?}"
    );
}

#[tokio::test]
async fn a_head_that_is_not_a_full_sha_is_never_put_on_a_command_line() {
    let mut script = Script::ancestor(1);
    script.head = Ok("--upload-pack=evil\u{1f}2026-12-12T10:00:00+00:00\n".to_owned());
    assert_eq!(could_not(run(&script).await), "git log returned a mainline HEAD that is not a commit sha");
    assert_eq!(script.subcommands(), ["log"]);
}

#[tokio::test]
async fn a_baked_sha_that_is_not_a_full_sha_is_never_put_on_a_command_line() {
    let script = Script::ancestor(1);
    let flag = BuiltFacts { built_sha: Some("--output=x".to_owned()), exe_replaced_after_start: false };
    assert!(could_not(compute(&script, Path::new("/repo"), &flag).await).starts_with("no usable commit sha"));
    assert!(script.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_build_with_no_baked_sha_cannot_be_measured_and_reads_no_git() {
    let script = Script::ancestor(1);
    let none = BuiltFacts { built_sha: None, exe_replaced_after_start: false };
    let reason = could_not(compute(&script, Path::new("/repo"), &none).await);
    assert!(reason.starts_with("no usable commit sha is compiled into this binary"), "{reason}");
    assert!(script.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_failed_read_is_could_not_measure_with_its_own_reason_and_never_a_verdict() {
    let mut head = Script::ancestor(1);
    head.head = Err(error(None, "git could not be started"));
    assert_eq!(could_not(run(&head).await), "could not read mainline HEAD: git could not be started");

    let mut empty = Script::ancestor(1);
    empty.head = Ok("\n".to_owned());
    assert_eq!(could_not(run(&empty).await), "git log returned no HEAD commit (a commitless repo?)");

    let mut ancestry = Script::ancestor(1);
    ancestry.ancestry = Err(error(Some(128), "Not a valid commit name"));
    assert_eq!(
        could_not(run(&ancestry).await),
        "could not tell whether the running build is an ancestor of mainline HEAD: Not a valid commit name"
    );

    let mut history = Script::ancestor(1);
    history.history = Err(error(Some(128), "bad revision"));
    assert_eq!(could_not(run(&history).await), "could not read the daemon source commit history: bad revision");

    let mut garbled = Script::ancestor(1);
    garbled.history = Ok("many\n".to_owned());
    assert_eq!(could_not(run(&garbled).await), "git rev-list returned no commit count");
}

fn stale_answer(dist_ahead: bool) -> DeployStaleness {
    DeployStaleness::Measured(Measured {
        stale: true,
        commits_behind: 3,
        mainline_head_sha: HEAD.to_owned(),
        mainline_head_date: "2026-12-12T10:00:00+00:00".to_owned(),
        dist_ahead_of_process: dist_ahead,
        built_sha: BUILT.to_owned(),
    })
}

#[test]
fn the_stale_notice_names_the_head_the_count_and_the_build_and_points_at_daemon_restart() {
    assert_eq!(
        render_note(&stale_answer(false)),
        "[loom:deploy-stale] ⚠️ THIS DAEMON PROCESS IS RUNNING STALE CODE. Mainline HEAD `22222222` (committed 2026-12-12T10:00:00+00:00) carries 3 \
         `crates`/`Cargo` commit(s) this process was NOT built with (it was built from `11111111`). Those changes are MERGED but NOT LIVE, for EVERY \
         project this daemon serves. Don't assume a recently-merged daemon fix is in effect; a manager can bring it live via `daemon_restart`."
    );
}

#[test]
fn a_replaced_executable_is_said_in_the_stale_notice() {
    let note = render_note(&stale_answer(true));
    assert!(note.contains("(it was built from `11111111` (the executable on disk was ALSO replaced after this process started"), "{note}");
}

#[test]
fn a_current_daemon_and_a_packaged_install_say_nothing() {
    let current = DeployStaleness::Measured(Measured { stale: false, commits_behind: 0, ..measured(stale_answer(false)) });
    assert_eq!(render_note(&current), "");
    let packaged = DeployStaleness::Unavailable { reason: "x".to_owned(), kind: ReasonKind::NotApplicable };
    assert_eq!(render_note(&packaged), "");
}

#[test]
fn a_check_that_failed_says_so_without_claiming_stale_or_current() {
    let failed =
        DeployStaleness::Unavailable { reason: "could not read mainline HEAD: boom".to_owned(), kind: ReasonKind::CouldNotMeasure };
    assert_eq!(
        render_note(&failed),
        "[loom:deploy-staleness-unknown] Could not determine whether this daemon is current, because could not read mainline HEAD: boom. \
         This does NOT claim it is stale, only that the check failed. See `served_status`'s `deployStaleness`, or re-check later."
    );
}

#[test]
fn the_not_measured_notice_is_the_reference_line() {
    assert_eq!(
        DEPLOY_STALENESS_NOT_MEASURED_NOTICE,
        "[loom:deploy-staleness-not-measured] Deploy staleness was not measured at spawn. This does NOT claim the daemon is current or stale; check \
         `served_status`'s `deployStaleness` for the live answer."
    );
}

/// A source that answers as told and counts its reads.
pub(crate) struct Fixed {
    pub answer: Result<DeployStaleness, StalenessReadFailed>,
    pub packaged: bool,
    pub reads: std::sync::atomic::AtomicUsize,
}

impl Fixed {
    pub(crate) fn new(answer: Result<DeployStaleness, StalenessReadFailed>, packaged: bool) -> Self {
        Self { answer, packaged, reads: std::sync::atomic::AtomicUsize::new(0) }
    }
}

impl StalenessSource for Fixed {
    fn read(&self) -> source::StalenessFuture<'_> {
        self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let answer = self.answer.clone();
        Box::pin(async move { answer })
    }

    fn packaged(&self) -> bool {
        self.packaged
    }
}

#[tokio::test]
async fn a_throwing_read_degrades_to_not_measured_and_never_fails_the_start() {
    let source = Fixed::new(Err(StalenessReadFailed("took too long".to_owned())), false);
    assert_eq!(prefetch_note(&source).await, DEPLOY_STALENESS_NOT_MEASURED_NOTICE);
}

#[tokio::test]
async fn a_throwing_read_on_a_packaged_install_stays_silent() {
    let source = Fixed::new(Err(StalenessReadFailed("x".to_owned())), true);
    assert_eq!(prefetch_note(&source).await, "");
}

#[tokio::test]
async fn a_good_read_is_rendered_as_the_notice() {
    let source = Fixed::new(Ok(stale_answer(false)), false);
    assert_eq!(prefetch_note(&source).await, render_note(&stale_answer(false)));
}

fn source_over(git: Arc<dyn GitReader>, root: Option<&str>) -> GitStalenessSource {
    GitStalenessSource::new(git, root.map(PathBuf::from), Some(BUILT.to_owned()), None, SystemTime::now())
}

#[tokio::test]
async fn every_read_asks_git_again_and_nothing_is_cached() {
    let script = Arc::new(Script::ancestor(1));
    let source = source_over(script.clone(), Some("/repo"));
    source.read().await.unwrap();
    source.read().await.unwrap();
    assert_eq!(script.subcommands().iter().filter(|name| *name == "rev-list").count(), 2);
}

#[tokio::test]
async fn a_source_with_no_checkout_is_not_applicable_and_runs_no_git() {
    let script = Arc::new(Script::ancestor(1));
    let source = source_over(script.clone(), None);
    assert!(source.packaged());
    assert_eq!(render_note(&source.read().await.unwrap()), "");
    assert!(matches!(source.read().await.unwrap(), DeployStaleness::Unavailable { kind: ReasonKind::NotApplicable, .. }));
    assert!(script.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_executable_modified_after_the_process_started_reads_as_ahead_of_the_process() {
    let dir = TempDir::new("exe-after");
    let exe = dir.path().join("loom-test-exe");
    std::fs::write(&exe, "x").unwrap();
    let script = Arc::new(Script::ancestor(1));
    let earlier = SystemTime::now() - Duration::from_secs(3600);
    let source = GitStalenessSource::new(script.clone(), Some(PathBuf::from("/repo")), Some(BUILT.to_owned()), Some(exe.clone()), earlier);
    assert!(measured(source.read().await.unwrap()).dist_ahead_of_process);
    let later = SystemTime::now() + Duration::from_secs(3600);
    let source = GitStalenessSource::new(script, Some(PathBuf::from("/repo")), Some(BUILT.to_owned()), Some(exe), later);
    assert!(!measured(source.read().await.unwrap()).dist_ahead_of_process);
}

/// `<root>/repo/target/debug/loom`, with `repo` marked a git checkout (and a Loom one when `loom`).
fn exe_in_checkout(dir: &TempDir, loom: bool) -> PathBuf {
    let repo = dir.path().join("repo");
    let bin = repo.join("target").join("debug");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(repo.join(".git"), "gitdir: elsewhere").unwrap();
    if loom {
        std::fs::create_dir_all(repo.join("crates").join("loom")).unwrap();
        std::fs::write(repo.join("crates").join("loom").join("Cargo.toml"), "").unwrap();
    }
    bin.join("loom")
}

#[test]
fn the_checkout_is_the_nearest_ancestor_of_the_executable_that_is_a_loom_checkout() {
    let dir = TempDir::new("repo-root");
    let exe = exe_in_checkout(&dir, true);
    assert_eq!(resolve_repo_root(Some(&exe), None), Some(dir.path().join("repo")));
}

#[test]
fn a_foreign_repository_the_executable_sits_in_is_a_packaged_install() {
    let dir = TempDir::new("repo-root-foreign");
    let exe = exe_in_checkout(&dir, false);
    assert_eq!(resolve_repo_root(Some(&exe), None), None);
    assert_eq!(resolve_repo_root(None, None), None);
}

#[test]
fn the_nearest_loom_checkout_wins_over_an_enclosing_one() {
    let dir = TempDir::new("repo-root-nested");
    let outer_exe = exe_in_checkout(&dir, true);
    let inner = dir.path().join("repo").join("sub");
    std::fs::create_dir_all(inner.join("crates").join("loom")).unwrap();
    std::fs::write(inner.join(".git"), "gitdir: elsewhere").unwrap();
    std::fs::write(inner.join("crates").join("loom").join("Cargo.toml"), "").unwrap();
    let exe = inner.join("target").join("loom");
    assert_eq!(resolve_repo_root(Some(&exe), None), Some(inner));
    assert_eq!(resolve_repo_root(Some(&outer_exe), None), Some(dir.path().join("repo")));
}

/// A reader whose reads never finish.
struct Hang;

impl GitReader for Hang {
    fn read<'a>(&'a self, _repo: &'a Path, _args: Vec<String>) -> ReadFuture<'a> {
        Box::pin(std::future::pending())
    }
}

#[tokio::test(start_paused = true)]
async fn a_read_that_never_finishes_is_given_up_on_and_reported_as_a_failed_read() {
    let source = source_over(Arc::new(Hang), Some("/repo"));
    let finished = tokio::time::timeout(Duration::from_secs(120), source.read()).await;
    assert!(finished.is_ok(), "the source waited on a git that never answers");
    let failed = finished.unwrap().unwrap_err();
    assert_eq!(failed, StalenessReadFailed("the staleness read took longer than 30 s".to_owned()));
}

#[test]
fn a_configured_root_wins_over_the_walk_and_must_hold_a_dot_git() {
    let dir = TempDir::new("repo-root-configured");
    let exe = exe_in_checkout(&dir, true);
    let other = dir.path().join("other");
    std::fs::create_dir_all(&other).unwrap();
    assert_eq!(resolve_repo_root(Some(&exe), Some(&other)), None);
    std::fs::write(other.join(".git"), "gitdir: elsewhere").unwrap();
    assert_eq!(resolve_repo_root(Some(&exe), Some(&other)), Some(other.clone()));
    assert_eq!(resolve_repo_root(None, Some(&other)), Some(other));
}

fn real(dir: &TempDir) -> (CanonicalReader, crate::canonical_git::EnvVars) {
    let env = hermetic_env(dir.path());
    (CanonicalReader::new(env.clone(), dir.path().join("sentinels")), env)
}

fn sha_of(dir: &Path, env: &crate::canonical_git::EnvVars) -> String {
    git(dir, env, &["rev-parse", "HEAD"]).trim().to_owned()
}

fn commit(dir: &Path, env: &crate::canonical_git::EnvVars, file: &str, text: &str) -> String {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
    git(dir, env, &["add", "-A"]);
    git(dir, env, &["commit", "-q", "-m", file]);
    sha_of(dir, env)
}

/// A real repository: the build was made at the first commit, then one daemon commit and one docs commit landed.
#[tokio::test]
async fn real_git_counts_only_the_daemon_commits_after_the_built_commit() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("real-ancestry");
    let (reader, env) = real(&dir);
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("crates/a/lib.rs", "one")]);
    let built = sha_of(&repo, &env);
    commit(&repo, &env, "docs/notes.md", "docs only");
    let facts = BuiltFacts { built_sha: Some(built.clone()), exe_replaced_after_start: false };
    let current = measured(compute(&reader, &repo, &facts).await);
    assert_eq!((current.stale, current.commits_behind), (false, 0));
    let head = commit(&repo, &env, "crates/a/lib.rs", "two");
    let behind = measured(compute(&reader, &repo, &facts).await);
    assert_eq!((behind.stale, behind.commits_behind), (true, 1));
    assert_eq!((behind.mainline_head_sha.as_str(), behind.built_sha.as_str()), (head.as_str(), built.as_str()));
}

#[tokio::test]
async fn real_git_reads_a_divergent_build_with_the_same_shipped_tree_as_current() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("real-diverged");
    let (reader, env) = real(&dir);
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("crates/a/lib.rs", "one")]);
    git(&repo, &env, &["checkout", "-q", "-b", "worker"]);
    let built = commit(&repo, &env, "crates/a/lib.rs", "two");
    git(&repo, &env, &["checkout", "-q", "main"]);
    git(&repo, &env, &["checkout", "-q", "worker", "--", "crates"]);
    git(&repo, &env, &["commit", "-q", "-m", "squash"]);
    let facts = BuiltFacts { built_sha: Some(built), exe_replaced_after_start: false };
    let answer = measured(compute(&reader, &repo, &facts).await);
    assert_eq!((answer.stale, answer.commits_behind), (false, 1));
}

#[tokio::test]
async fn real_git_reports_an_unknown_built_sha_as_could_not_measure() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("real-unknown");
    let (reader, env) = real(&dir);
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("crates/a/lib.rs", "one")]);
    let facts = BuiltFacts { built_sha: Some("3".repeat(40)), exe_replaced_after_start: false };
    let reason = could_not(compute(&reader, &repo, &facts).await);
    assert!(reason.starts_with("could not tell whether the running build is an ancestor of mainline HEAD"), "{reason}");
}

#[tokio::test]
async fn real_git_that_passes_its_bound_is_a_failed_read_not_a_hang() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("real-bound");
    let (reader, env) = real(&dir);
    let reader = reader.with_bound(Duration::from_millis(200));
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    repo_with(&repo, &env, &[("crates/a/lib.rs", "one")]);
    // An alias that sleeps 3 s keeps git running past the bound; the killed git leaves at most that one `sleep` behind, which ends by itself.
    let args = ["-c", "alias.wait=!sleep 3", "wait"].map(str::to_owned).to_vec();
    let started = std::time::Instant::now();
    let failed = reader.read(&repo, args).await.unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(2), "the read waited for git past its bound");
    assert_eq!(failed.exit_status, None);
    assert_eq!(failed.message, "git did not finish within 200 ms");
}

#[tokio::test]
async fn real_git_in_a_directory_that_is_no_checkout_is_refused_and_never_discovers_a_repository_above() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("real-nocheckout");
    let (reader, env) = real(&dir);
    repo_with(dir.path(), &env, &[("crates/a/lib.rs", "one")]);
    let inner = dir.path().join("inner");
    std::fs::create_dir_all(&inner).unwrap();
    let failed = reader.read(&inner, vec!["rev-parse".to_owned(), "HEAD".to_owned()]).await.unwrap_err();
    assert_eq!(failed.exit_status, None);
    assert!(failed.message.starts_with("canonicalGit: refusing"), "{}", failed.message);
}

#[tokio::test]
async fn real_git_answers_for_the_repository_asked_about_even_when_the_daemon_environment_names_another() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("real-git-dir");
    let env = hermetic_env(dir.path());
    let (repo, decoy) = (dir.path().join("repo"), dir.path().join("decoy"));
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::create_dir_all(&decoy).unwrap();
    repo_with(&repo, &env, &[("crates/a/lib.rs", "one")]);
    repo_with(&decoy, &env, &[("crates/b/lib.rs", "other")]);
    let built = sha_of(&repo, &env);
    commit(&repo, &env, "crates/a/lib.rs", "two");
    let mut planted = env.clone();
    planted.push(("GIT_DIR".into(), decoy.join(".git").into_os_string()));
    planted.push(("GIT_WORK_TREE".into(), decoy.clone().into_os_string()));
    let reader = CanonicalReader::new(planted, dir.path().join("sentinels"));
    let facts = BuiltFacts { built_sha: Some(built), exe_replaced_after_start: false };
    let answer = measured(compute(&reader, &repo, &facts).await);
    assert_eq!((answer.stale, answer.commits_behind), (true, 1));
}

#[tokio::test]
async fn a_shallow_checkout_whose_head_is_the_build_reads_current_and_never_could_not_measure() {
    if !have_git() {
        return skip("git is not available");
    }
    let dir = TempDir::new("real-shallow");
    let (reader, env) = real(&dir);
    let (clone, head) = shallow_clone(dir.path(), &env);
    let facts = BuiltFacts { built_sha: Some(head.clone()), exe_replaced_after_start: false };
    let answer = measured(compute(&reader, &clone, &facts).await);
    assert_eq!((answer.stale, answer.commits_behind, answer.mainline_head_sha.as_str()), (false, 0, head.as_str()));
}

#[test]
fn a_configured_root_is_made_absolute_so_the_discovery_ceiling_is_never_relative() {
    let Some(dir) = TempDir::under(&std::env::current_dir().unwrap(), "relative-root") else {
        return skip("the working directory cannot be written");
    };
    std::fs::create_dir_all(dir.path().join(".git")).unwrap();
    let relative = PathBuf::from(dir.path().file_name().unwrap());
    let root = resolve_repo_root(None, Some(&relative)).expect("the configured root holds a .git");
    assert!(root.is_absolute(), "{root:?}");
    assert_eq!(root, std::env::current_dir().unwrap().join(&relative));
}

/// Node's `existsSync(path.join("<root>.", ".git"))` is false. The premise is asserted on `std::fs`, never on the code under test.
#[cfg(windows)]
#[test]
fn a_configured_root_ending_in_a_dot_or_space_is_not_a_checkout_though_win32_would_open_the_stripped_one() {
    let dir = TempDir::new("dotted-checkout");
    std::fs::create_dir_all(dir.path().join("repo").join(".git")).unwrap();
    let plain = dir.path().join("repo");
    let (dotted, spaced) = (dir.path().join("repo."), dir.path().join("repo "));
    // Measured on windows-2025: Win32 strips a trailing dot from any segment but a trailing space only from the final one.
    assert!(dotted.join(".git").exists(), "premise: std opens `repo./.git` as `repo/.git`");
    assert!(!spaced.join(".git").exists(), "premise: an intermediate trailing space is not stripped");
    assert!(resolve_repo_root(None, Some(&plain)) == Some(plain.clone()), "the plain spelling is a checkout");
    assert!(resolve_repo_root(None, Some(&dotted)).is_none(), "refused: a root ending in a dot is not a checkout");
    assert!(resolve_repo_root(None, Some(&spaced)).is_none(), "parity with Node: a root ending in a space is not a checkout");
    assert!(
        resolve_repo_root(None, Some(&dir.path().join("x.").join("..").join("repo"))) == Some(plain),
        "a dotted segment that folds away is not one"
    );
}

#[cfg(unix)]
#[test]
fn a_configured_root_ending_in_a_dot_is_an_ordinary_name_off_windows() {
    let dir = TempDir::new("dotted-checkout-unix");
    std::fs::create_dir_all(dir.path().join("repo.").join(".git")).unwrap();
    assert_eq!(resolve_repo_root(None, Some(&dir.path().join("repo."))), Some(dir.path().join("repo.")));
}

#[test]
fn a_configured_root_has_its_dots_folded_like_path_resolve() {
    let Some(dir) = TempDir::under(&std::env::current_dir().unwrap(), "dotted-root") else {
        return skip("the working directory cannot be written");
    };
    std::fs::create_dir_all(dir.path().join(".git")).unwrap();
    let name = PathBuf::from(dir.path().file_name().unwrap());
    let expected = std::env::current_dir().unwrap().join(&name);
    let dotted = Path::new(".").join(&name).join("sub").join("..").join(".");
    assert_eq!(resolve_repo_root(None, Some(&dotted)), Some(expected.clone()));
    assert_eq!(resolve_repo_root(None, Some(&name.join(".."))), None, "the parent of the checkout holds no .git");
    assert_eq!(
        resolve_repo_root(None, Some(&Path::new("..").join(std::env::current_dir().unwrap().file_name().unwrap()).join(&name))),
        Some(expected)
    );
}
