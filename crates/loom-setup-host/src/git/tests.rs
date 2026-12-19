use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use super::*;

fn temp(tag: &str) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "loom-sg-{tag}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Answers each `git config <key>` (and `git remote get-url origin`, under the key `origin`) from a table; a key not in it exits 1 (unset).
type Entry = (&'static str, Result<(i32, &'static str), &'static str>);

struct Config(Vec<Entry>, Mutex<usize>);

impl Git for Config {
    fn run(&self, _: &Path, args: &[&str]) -> Result<GitOutput, String> {
        *self.1.lock().unwrap() += 1;
        match self.0.iter().find(|(key, _)| args == ["config", *key] || (*key == "origin" && args == ["remote", "get-url", "origin"])) {
            Some((_, Ok((code, out)))) => Ok(GitOutput { code: Some(*code), stdout: (*out).into(), stderr: String::new() }),
            Some((_, Err(e))) => Err((*e).into()),
            None => Ok(GitOutput { code: Some(1), stdout: String::new(), stderr: String::new() }),
        }
    }
}

fn identity(entries: Vec<Entry>) -> Option<String> {
    check_commit_identity(&Config(entries, Mutex::new(0)), Path::new("."))
}

const MISSING: &str =
    "no commit identity is configured for this repository (git user.name / user.email) — commits here will fail until one is set.";
const UNRESOLVED: &str = "could not resolve a commit identity for this repository (not a git repo, or git is unavailable).";

#[test]
fn a_resolvable_name_and_email_give_no_advisory() {
    assert_eq!(identity(vec![("user.name", Ok((0, "Ada\n"))), ("user.email", Ok((0, "ada@example.com\n")))]), None);
}

#[test]
fn a_missing_or_blank_half_of_the_identity_is_the_missing_advisory() {
    assert_eq!(identity(vec![("user.name", Ok((0, "Ada")))]).as_deref(), Some(MISSING));
    assert_eq!(identity(vec![("user.email", Ok((0, "a@b.c")))]).as_deref(), Some(MISSING));
    assert_eq!(identity(vec![]).as_deref(), Some(MISSING));
    assert_eq!(identity(vec![("user.name", Ok((0, "  \n"))), ("user.email", Ok((0, "a@b.c")))]).as_deref(), Some(MISSING));
}

#[test]
fn a_git_that_cannot_answer_is_the_unresolved_advisory_and_never_an_error() {
    assert_eq!(identity(vec![("user.name", Err("no such file"))]).as_deref(), Some(UNRESOLVED));
    assert_eq!(identity(vec![("user.name", Ok((0, "Ada"))), ("user.email", Ok((128, "")))]).as_deref(), Some(UNRESOLVED));
}

#[test]
fn an_origin_host_is_read_from_the_scheme_and_scp_forms_and_lower_cased() {
    for (url, host) in [
        ("https://GitHub.com/o/r.git", Some("github.com")),
        ("ssh://git@git.example.org:22/o/r", Some("git.example.org")),
        ("ssh://git.example.org", Some("git.example.org")),
        ("git@github.com:o/r.git", Some("github.com")),
        ("host.example:o/r", Some("host.example")),
        ("  https://h.example/o\n", Some("h.example")),
        ("C:/repo", Some("c")),
        ("", None),
        ("   ", None),
        ("/local/path/repo", None),
        ("https://", None),
        ("no-colon-no-slash", None),
    ] {
        assert_eq!(origin_host(url).as_deref(), host, "{url:?}");
    }
}

#[test]
fn the_host_rule_warns_for_a_noreply_identity_off_github_and_a_real_one_on_it_and_for_nothing_else() {
    let noreply = "Ada@Users.Noreply.GitHub.com";
    assert_eq!(
        commit_identity_host_warning(Some("git.example.org"), Some(noreply)).as_deref(),
        Some("Commit identity ada@users.noreply.github.com is a GitHub noreply address, but origin (git.example.org) is self-hosted — this email is unroutable there. Consider a real identity for this remote.")
    );
    assert_eq!(
        commit_identity_host_warning(Some("gist.github.com"), Some(" ada@example.com ")).as_deref(),
        Some("Commit identity ada@example.com is a real address being published to GitHub (gist.github.com) — consider a @users.noreply.github.com identity to avoid leaking it.")
    );
    assert_eq!(commit_identity_host_warning(Some("github.com"), Some(noreply)), None);
    assert_eq!(commit_identity_host_warning(Some("git.example.org"), Some("ada@example.com")), None);
    assert!(commit_identity_host_warning(Some("notgithub.com"), Some(noreply)).is_some(), "only github.com and its subdomains are GitHub");
    assert_eq!(commit_identity_host_warning(None, Some("ada@example.com")), None);
    assert_eq!(commit_identity_host_warning(Some(""), Some("ada@example.com")), None);
    assert_eq!(commit_identity_host_warning(Some("github.com"), None), None);
    assert_eq!(commit_identity_host_warning(Some("github.com"), Some("  ")), None);
}

#[test]
fn a_resolved_identity_is_judged_against_the_origin_host_and_an_unreadable_origin_adds_nothing() {
    let named = |origin: Option<Result<(i32, &'static str), &'static str>>, email: &'static str| {
        let mut entries = vec![("user.name", Ok((0, "Ada"))), ("user.email", Ok((0, email)))];
        entries.extend(origin.map(|o| ("origin", o)));
        identity(entries)
    };
    let github = Some(Ok((0, "git@github.com:o/r.git\n")));
    assert!(named(github, "ada@example.com").is_some_and(|w| w.contains("published to GitHub (github.com)")));
    assert_eq!(named(github, "ada@users.noreply.github.com"), None);
    assert!(named(Some(Ok((0, "https://git.example.org/o/r"))), "ada@users.noreply.github.com").is_some_and(|w| w.contains("self-hosted")));
    assert_eq!(named(None, "ada@example.com"), None, "no origin remote");
    assert_eq!(named(Some(Ok((128, ""))), "ada@users.noreply.github.com"), None, "git could not read it");
    assert_eq!(named(Some(Err("gone")), "ada@users.noreply.github.com"), None);
    assert_eq!(identity(vec![("origin", Ok((0, "https://github.com/o/r"))), ("user.email", Ok((0, "a@b.c")))]).as_deref(), Some(MISSING));
}

#[test]
fn init_reports_stdout_then_stderr_as_simple_git_does_and_a_call_that_could_not_finish() {
    struct Exit(Result<GitOutput, String>);
    impl Git for Exit {
        fn run(&self, _: &Path, _: &[&str]) -> Result<GitOutput, String> {
            self.0.clone()
        }
    }
    let out = |code, stderr: &str| GitOutput { code, stdout: String::new(), stderr: stderr.into() };
    assert!(git_init(&Exit(Ok(out(Some(0), ""))), Path::new(".")).is_ok());
    assert_eq!(git_init(&Exit(Ok(out(Some(1), "\n  boom \nnext"))), Path::new(".")).unwrap_err(), "\n  boom \nnext");
    let both = GitOutput { code: Some(1), stdout: "out ".into(), stderr: "err".into() };
    assert_eq!(git_init(&Exit(Ok(both)), Path::new(".")).unwrap_err(), "out err");
    assert_eq!(git_init(&Exit(Ok(out(Some(2), ""))), Path::new(".")).unwrap_err(), "git init exited with Some(2)");
    assert_eq!(git_init(&Exit(Ok(out(None, ""))), Path::new(".")).unwrap_err(), "git init exited with None");
    assert_eq!(git_init(&Exit(Err("spawn failed".into())), Path::new(".")).unwrap_err(), "spawn failed");
}

#[test]
fn the_real_git_initialises_a_repository_and_reads_back_a_configured_identity() {
    let dir = temp("real");
    let git = RealGit::new();
    git_init(&git, &dir).unwrap();
    assert!(dir.join(".git").is_dir());
    for (key, value) in [("user.name", "Test Person"), ("user.email", "test@example.com")] {
        assert_eq!(git.run(&dir, &["config", key, value]).unwrap().code, Some(0));
    }
    assert_eq!(check_commit_identity(&git, &dir), None);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[cfg(unix)]
fn sleeper(seconds: &str) -> (&'static str, Vec<String>) {
    ("sleep", vec![seconds.to_owned()])
}

#[cfg(windows)]
fn sleeper(seconds: &str) -> (&'static str, Vec<String>) {
    ("ping", vec!["-n".into(), format!("{}", seconds.parse::<u32>().unwrap() + 1), "127.0.0.1".into()])
}

#[test]
fn a_call_that_does_not_finish_in_time_is_killed_and_reported_as_a_timeout() {
    let (program, args) = sleeper("30");
    let git = RealGit::with(program, Duration::from_millis(300));
    let started = Instant::now();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let err = git.run(Path::new("."), &args).unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(10), "the bound ends the call, not the child: {:?}", started.elapsed());
    assert_eq!(err, format!("git {} exceeded 300ms (hung git child?)", args[0]));
}

#[test]
fn a_program_that_is_not_there_is_an_error_not_a_panic() {
    let git = RealGit::with("loom-no-such-program-here", GIT_TIMEOUT);
    assert!(git.run(Path::new("."), &["init"]).is_err());
}

fn env_of(command: &Command) -> Vec<(String, Option<String>)> {
    command.get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned()))).collect()
}

#[test]
fn the_setup_layer_turns_prompts_off_scrubs_the_repository_selectors_and_adds_no_other_pin() {
    let envs = env_of(&RealGit::new().command(Path::new("."), &["status"]));
    assert!(envs.contains(&("GIT_TERMINAL_PROMPT".to_owned(), Some("0".to_owned()))), "{envs:?}");
    for name in SCRUBBED_GIT_ENV {
        assert!(envs.contains(&(name.to_owned(), None)), "{name} must be removed from the child: {envs:?}");
    }
    assert!(!envs.iter().any(|(k, _)| k.eq_ignore_ascii_case("GIT_OPTIONAL_LOCKS")), "the plain layer pins nothing else: {envs:?}");
}

#[test]
fn a_listing_past_a_pipe_buffer_comes_back_whole_and_well_inside_the_bound() {
    let dir = temp("big-list");
    let git = RealGit::new();
    git_init(&git, &dir).unwrap();
    const ALIASES: usize = 5000;
    let mut config = std::fs::OpenOptions::new().append(true).open(dir.join(".git").join("config")).unwrap();
    std::io::Write::write_all(&mut config, b"[alias]\n").unwrap();
    for i in 0..ALIASES {
        std::io::Write::write_all(&mut config, format!("\tk{i:05} = value-{i:05}-padding\n").as_bytes()).unwrap();
    }
    drop(config);
    let started = Instant::now();
    let out = git.run(&dir, &["config", "--list"]).unwrap();
    assert!(started.elapsed() < GIT_TIMEOUT / 2, "the call did not stall on a full pipe: {:?}", started.elapsed());
    assert_eq!(out.code, Some(0));
    assert!(out.stdout.len() > 128 * 1024, "the fixture is past any pipe buffer: {}", out.stdout.len());
    assert_eq!(out.stdout.lines().filter(|l| l.starts_with("alias.k")).count(), ALIASES);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_non_zero_exit_is_an_ok_the_caller_reads_and_a_quiet_one_is_simple_gits_success() {
    let dir = temp("exit");
    let git = RealGit::new();
    git_init(&git, &dir).unwrap();
    let unset = git.run(&dir, &["config", "--local", "--get", "loom.not.set"]).unwrap();
    assert_eq!((unset.code, unset.stderr.as_str()), (Some(1), ""));
    assert_eq!(unset.into_stdout(), Ok(String::new()));
    let loud = git.run(&dir, &["rev-parse", "--verify", "no-such-ref"]).unwrap();
    assert_eq!(loud.code, Some(128));
    assert!(loud.into_stdout().is_err());
    std::fs::remove_dir_all(&dir).unwrap();
}
