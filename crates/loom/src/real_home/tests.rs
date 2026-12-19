use std::ffi::OsString;

use loom_contract::test_support::{link_dir, unlink_dir};

use super::*;

struct Temp(PathBuf);

impl Temp {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("loom-rh-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).unwrap_or_default();
        assert!(std::fs::create_dir_all(&dir).is_ok(), "the test directory {} must exist", dir.display());
        Self(dir)
    }
}

impl Temp {
    /// A scratch directory under the working directory, so a path relative to it can name it on every host (the temp directory may be on another drive).
    fn under_cwd(tag: &str) -> Self {
        let cwd = std::env::current_dir();
        assert!(cwd.is_ok(), "the working directory must be readable");
        let dir = cwd.unwrap_or_default().join(format!("loom-rh-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).unwrap_or_default();
        assert!(std::fs::create_dir_all(&dir).is_ok(), "the test directory {} must exist", dir.display());
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

fn env_of(vars: &[(&str, &str)], user_home: &Path) -> Env {
    let mut all: Vec<(OsString, OsString)> = vars.iter().map(|(k, v)| (OsString::from(*k), OsString::from(*v))).collect();
    all.push((OsString::from(if cfg!(windows) { "USERPROFILE" } else { "HOME" }), user_home.as_os_str().to_owned()));
    Env::from_vars(all, None).expect("env")
}

fn text(path: &Path) -> &str {
    path.to_str().expect("utf-8 temp path")
}

fn weak(path: &Path) -> PathBuf {
    resolve(path)
}

/// The refusal with no account-home answer, so the check fails closed on the env-derived home: what most tests below assume. The identity
/// fallback is off here, so these tests show what the string compare alone decides; `identity.rs`'s tests and the `unc_*` tests cover the fallback.
fn refusal(env: &Env, canonical: &dyn Fn(&Path) -> PathBuf) -> Option<RealHomeRefused> {
    decide(env, None, canonical, None)
}

#[test]
fn the_account_home_is_protected_when_home_is_overridden_and_the_stamp_names_another_home() {
    let t = Temp::new("account");
    let (account, fake_home, judge_home) = (t.0.join("account"), t.0.join("fake-home"), t.0.join("judge-home"));
    let real = account.join(".loom");
    let vars = [("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&real)), ("LOOM_DAEMON_HOME", text(&judge_home))];
    let env = env_of(&vars, &fake_home);
    assert_eq!(super::refusal(&env, Some(&account), &canonical_home).map(|r| r.home), Some(text(&real).to_owned()));
    assert_eq!(super::refusal(&env, None, &canonical_home), None, "without the account answer only the env-derived home is protected");
}

#[test]
fn the_env_derived_home_is_not_protected_when_the_account_home_is_known() {
    let t = Temp::new("not-env");
    let (account, fake_home) = (t.0.join("account"), t.0.join("fake-home"));
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&fake_home.join(".loom")))], &fake_home);
    assert_eq!(super::refusal(&env, Some(&account), &canonical_home), None, "TS protects the account home and the stamp only");
}

#[test]
fn a_failed_account_lookup_keeps_protecting_the_env_derived_home() {
    let t = Temp::new("failclosed");
    let env = env_of(&[("LOOM_WORKTREE", "x")], &t.0);
    assert!(super::refusal(&env, None, &canonical_home).is_some());
}

#[test]
fn the_whole_message_is_the_ts_template() {
    let t = Temp::new("whole");
    let home = t.0.join(".loom");
    let env = env_of(&[("LOOM_PROJECT_WORK_DIR", "x")], &t.0);
    let want = format!(
        "[boot] REFUSING to start: this process runs inside a Loom agent session (LOOM_PROJECT_WORK_DIR is set) and LOOM_HOME resolves to a real Loom home ({}). Starting a daemon here would touch the live home's records. Set LOOM_HOME to a throwaway directory (and LOOM_PORT to a free port); to deliberately run on the real home set LOOM_ALLOW_REAL_HOME_IN_SESSION=1 (human-only).",
        home.display()
    );
    assert_eq!(refusal(&env, &canonical_home).map(|r| r.to_string()), Some(want));
}

#[cfg(windows)]
#[test]
fn a_lower_case_opt_in_name_opts_in_on_windows() {
    let t = Temp::new("optin-lower");
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("loom_allow_real_home_in_session", "1")], &t.0);
    assert_eq!(refusal(&env, &canonical_home), None);
}

#[cfg(not(windows))]
#[test]
fn a_lower_case_opt_in_name_does_not_opt_in_on_posix() {
    let t = Temp::new("optin-lower");
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("loom_allow_real_home_in_session", "1")], &t.0);
    assert!(refusal(&env, &canonical_home).is_some());
}

#[test]
fn an_empty_stamp_is_no_stamp() {
    let t = Temp::new("emptystamp");
    let cwd = std::env::current_dir().expect("cwd");
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&cwd)), ("LOOM_DAEMON_HOME", "")], &t.0);
    assert_eq!(env.daemon_home_stamp, None);
    assert_eq!(refusal(&env, &canonical_home), None, "an empty stamp must not protect the working directory");
}

#[test]
fn each_marker_alone_refuses_the_default_real_home() {
    let t = Temp::new("markers");
    let expected = ["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR"];
    assert_eq!(AGENT_SESSION_ENV_MARKERS, expected, "the marker set is the three names the daemon stamps into a session");
    for marker in expected {
        let env = env_of(&[(marker, "x")], &t.0);
        let refused = refusal(&env, &canonical_home).unwrap_or_else(|| panic!("{marker} did not refuse"));
        assert_eq!(refused.marker, marker);
        assert_eq!(refused.home, text(&t.0.join(".loom")));
    }
}

#[test]
fn no_marker_or_an_empty_marker_goes_on() {
    let t = Temp::new("nomarker");
    assert_eq!(refusal(&env_of(&[], &t.0), &canonical_home), None);
    for marker in AGENT_SESSION_ENV_MARKERS {
        assert_eq!(refusal(&env_of(&[(marker, "")], &t.0), &canonical_home), None, "{marker} empty");
    }
    assert_eq!(
        refusal(&env_of(&[("LOOM_SUPERVISED", "1")], &t.0), &canonical_home),
        None,
        "a name a human's terminal can carry is no marker"
    );
}

#[test]
fn only_the_literal_one_opts_in() {
    let t = Temp::new("optin");
    let opted =
        |value: &str| refusal(&env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_ALLOW_REAL_HOME_IN_SESSION", value)], &t.0), &canonical_home);
    assert_eq!(opted("1"), None);
    for not_one in ["", "0", "true", " 1", "yes"] {
        assert!(opted(not_one).is_some(), "{not_one:?} must not opt in");
    }
}

#[test]
fn a_custom_home_is_refused_only_when_it_is_the_stamped_daemon_home() {
    let t = Temp::new("stamp");
    let (custom, other) = (t.0.join("custom-home"), t.0.join("other-home"));
    let refused = env_of(&[("LOOM_SCRATCH_DIR", "x"), ("LOOM_HOME", text(&custom)), ("LOOM_DAEMON_HOME", text(&custom))], &t.0);
    assert_eq!(refusal(&refused, &canonical_home).map(|r| r.marker), Some("LOOM_SCRATCH_DIR"));
    let throwaway = env_of(&[("LOOM_SCRATCH_DIR", "x"), ("LOOM_HOME", text(&other)), ("LOOM_DAEMON_HOME", text(&custom))], &t.0);
    assert_eq!(refusal(&throwaway, &canonical_home), None, "a throwaway home beside the real one boots");
    let unstamped = env_of(&[("LOOM_SCRATCH_DIR", "x"), ("LOOM_HOME", text(&custom))], &t.0);
    assert_eq!(refusal(&unstamped, &canonical_home), None, "with no stamp a custom home is not known to be real");
}

#[test]
fn the_message_names_the_marker_the_home_and_the_opt_in() {
    let t = Temp::new("message");
    let env = env_of(&[("LOOM_PROJECT_WORK_DIR", "x")], &t.0);
    let message = refusal(&env, &canonical_home).expect("refused").to_string();
    assert!(message.starts_with("[boot] REFUSING to start: "), "{message}");
    for part in ["LOOM_PROJECT_WORK_DIR is set", text(&t.0.join(".loom")), "LOOM_ALLOW_REAL_HOME_IN_SESSION=1 (human-only)"] {
        assert!(message.contains(part), "{part} missing from {message}");
    }
}

#[test]
fn a_link_to_the_real_home_is_the_real_home() {
    let t = Temp::new("link");
    let real = t.0.join(".loom");
    std::fs::create_dir_all(&real).unwrap_or_default();
    let alias = t.0.join("alias");
    if !link_dir(&real, &alias) {
        return;
    }
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&alias))], &t.0);
    assert!(refusal(&env, &canonical_home).is_some(), "the link spelling must be refused");
    assert_eq!(refusal(&env, &weak), None, "a lexical comparison misses the alias: this is what canonical_home adds");
    unlink_dir(&alias);
}

#[test]
fn a_home_that_does_not_exist_yet_under_a_linked_ancestor_is_still_the_real_home() {
    let t = Temp::new("ancestor");
    let real_parent = t.0.join("real-parent");
    std::fs::create_dir_all(&real_parent).unwrap_or_default();
    let alias = t.0.join("alias-parent");
    if !link_dir(&real_parent, &alias) {
        return;
    }
    let stamp = real_parent.join("home");
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&alias.join("home"))), ("LOOM_DAEMON_HOME", text(&stamp))], &t.0);
    assert!(refusal(&env, &canonical_home).is_some());
    assert_eq!(refusal(&env, &weak), None);
    unlink_dir(&alias);
}

#[test]
fn a_dotted_spelling_is_the_same_home() {
    let t = Temp::new("dots");
    std::fs::create_dir_all(t.0.join("a")).expect("the `a` the spelling steps out of");
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&t.0.join("a").join("..").join(".loom")))], &t.0);
    assert_eq!(refusal(&env, &canonical_home).map(|refused| refused.kind), Some(RefusalKind::RealHome));
}

#[cfg(windows)]
#[test]
fn case_does_not_hide_the_real_home_on_windows() {
    let t = Temp::new("case");
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", &text(&t.0.join(".loom")).to_uppercase())], &t.0);
    assert!(refusal(&env, &canonical_home).is_some());
}

#[cfg(windows)]
#[test]
fn a_marker_name_in_any_case_counts_on_windows() {
    let t = Temp::new("namecase");
    assert!(refusal(&env_of(&[("loom_worktree", "x")], &t.0), &canonical_home).is_some());
}

#[cfg(not(windows))]
#[test]
fn a_marker_name_in_another_case_is_no_marker_on_posix() {
    let t = Temp::new("namecase");
    assert_eq!(refusal(&env_of(&[("loom_worktree", "x")], &t.0), &canonical_home), None);
}

#[cfg(windows)]
#[test]
fn an_8_3_short_name_of_the_real_home_is_the_real_home() {
    let t = Temp::new("short");
    let long = t.0.join("a-rather-long-directory-name").join(".loom");
    std::fs::create_dir_all(&long).unwrap_or_default();
    let parent = long.parent().expect("parent");
    use std::os::windows::process::CommandExt;
    let shown = std::process::Command::new("cmd").arg("/C").raw_arg(format!("for %I in (\"{}\") do @echo %~sI", parent.display())).output();
    let short_parent = shown.ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned()).filter(|s| !s.is_empty());
    let Some(short_parent) = short_parent.filter(|s| s.to_lowercase() != parent.to_string_lossy().to_lowercase()) else {
        loom_contract::test_support::skip("this volume has no 8.3 short names");
        return;
    };
    let alias = PathBuf::from(short_parent).join(".loom");
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&alias)), ("LOOM_DAEMON_HOME", text(&long))], &t.0);
    assert!(refusal(&env, &canonical_home).is_some(), "the short spelling must be refused");
    assert_eq!(refusal(&env, &weak), None, "a lexical comparison misses the short name");
}

#[test]
fn check_is_the_refusal_with_the_real_canonicaliser() {
    let t = Temp::new("check");
    let Some(account) = account_home() else {
        loom_contract::test_support::skip("this account has no home entry (an unmapped container uid)");
        return;
    };
    let real = account.join(".loom");
    let refused = check(&env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&real))], &t.0));
    assert!(refused.is_err(), "the account's own home is refused whatever HOME says");
    assert!(check(&env_of(&[("LOOM_HOME", text(&real))], &t.0)).is_ok(), "no marker, no refusal");
    assert!(check(&env_of(&[("LOOM_WORKTREE", "x")], &t.0)).is_ok(), "a scratch HOME's own default home is not the account's");
}

#[test]
fn a_trailing_separator_spelling_of_the_real_home_is_the_real_home() {
    let t = Temp::new("trailing");
    let spelled = format!("{}{}", text(&t.0.join(".loom")), std::path::MAIN_SEPARATOR);
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", &spelled)], &t.0);
    assert!(refusal(&env, &canonical_home).is_some(), "{spelled} must be refused");
}

#[test]
fn a_relative_spelling_of_the_real_home_is_the_real_home() {
    let t = Temp::under_cwd("relative");
    let relative = Path::new(t.0.file_name().expect("a directory name")).join(".loom");
    assert!(relative.is_relative());
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&relative))], &t.0);
    assert!(refusal(&env, &canonical_home).is_some(), "{} must be refused", relative.display());
}

#[test]
fn an_ambiguous_home_is_refused_with_the_ts_second_message() {
    let refused = RealHomeRefused {
        marker: "LOOM_WORKTREE",
        home: "X".to_owned(),
        kind: RefusalKind::Ambiguous(AmbiguousReason::UncUnresolvable),
        stage: None,
        runtime: false,
    };
    let want = "[boot] REFUSING to start: this process runs inside a Loom agent session (LOOM_WORKTREE is set) and LOOM_HOME cannot be resolved physically (a path component is unreadable, not a directory, or a symlink loop) (X): the daemon derives its paths lexically while the OS resolves them physically, so the home it would touch is ambiguous. Starting a daemon here is refused; use a plain path with no `..` after a symlink (a throwaway LOOM_HOME and a free LOOM_PORT), or set LOOM_ALLOW_REAL_HOME_IN_SESSION=1 (human-only).";
    assert_eq!(refused.to_string(), want);
}

fn at_runtime(kind: RefusalKind) -> String {
    RealHomeRefused { marker: "LOOM_WORKTREE", home: "X".to_owned(), kind, stage: Some("a runtime write"), runtime: false }
        .at_runtime()
        .to_string()
}

#[test]
fn a_real_home_refusal_of_a_runtime_write_is_worded_for_the_running_daemon() {
    assert_eq!(
        at_runtime(RefusalKind::RealHome),
        "[run] REFUSING to write under LOOM_HOME (X) is a real Loom home and this process runs inside a Loom agent session (LOOM_WORKTREE is set). (before: a runtime write)"
    );
}

#[test]
fn an_ambiguous_home_refusal_of_a_runtime_write_is_worded_for_the_running_daemon() {
    assert_eq!(
        at_runtime(RefusalKind::Ambiguous(AmbiguousReason::TailDotDot)),
        "[run] REFUSING to write under LOOM_HOME (X) is ambiguous inside a Loom agent session (LOOM_WORKTREE is set): LOOM_HOME has a `..` after a path component that does not exist yet (it could step back through a symlink once created). (before: a runtime write)"
    );
}

mod physical;

/// The refusal with the real identity fallback and the real canonicaliser, for an account home `account`.
fn identity_refusal(env: &Env, account: &Path) -> Option<RealHomeRefused> {
    super::refusal(env, Some(account), &canonical_home)
}

#[test]
fn a_link_to_the_real_home_is_refused_by_identity_when_the_string_compare_misses_it() {
    let t = Temp::new("idlink");
    let account = t.0.join("acct");
    let real = account.join(".loom");
    std::fs::create_dir_all(&real).unwrap_or_default();
    let alias = t.0.join("alias");
    if !link_dir(&real, &alias) {
        loom_contract::test_support::skip("this account cannot create a directory link");
        return;
    }
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&alias))], &t.0);
    assert_eq!(decide(&env, Some(&account), &weak, None), None, "control: the string compare alone misses the link");
    let refused = super::refusal(&env, Some(&account), &weak);
    assert_eq!(refused.map(|r| r.kind), Some(RefusalKind::RealHome), "identity sees one directory behind both spellings");
    unlink_dir(&alias);
}

#[test]
fn a_different_directory_is_not_the_real_home() {
    let t = Temp::new("iddifferent");
    let account = t.0.join("acct");
    let other = t.0.join("other");
    std::fs::create_dir_all(account.join(".loom")).unwrap_or_default();
    std::fs::create_dir_all(&other).unwrap_or_default();
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&other))], &t.0);
    assert_eq!(super::refusal(&env, Some(&account), &weak), None);
    let missing = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&other.join("not").join("yet")))], &t.0);
    assert_eq!(identity_refusal(&missing, &account), None, "a nonexistent home beside the real one is not the real home");
}

#[test]
fn a_real_home_that_does_not_exist_yet_is_refused_through_its_existing_ancestor() {
    let t = Temp::new("idancestor");
    let account = t.0.join("acct");
    std::fs::create_dir_all(&account).unwrap_or_default();
    let alias = t.0.join("alias");
    if !link_dir(&account, &alias) {
        loom_contract::test_support::skip("this account cannot create a directory link");
        return;
    }
    let env = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&alias.join(".loom")))], &t.0);
    assert_eq!(decide(&env, Some(&account), &weak, None), None);
    assert!(super::refusal(&env, Some(&account), &weak).is_some());
    unlink_dir(&alias);
}

#[cfg(windows)]
mod unc {
    use super::*;

    const LEG_SPELLINGS: [&str; 5] = ["localhost", "127.0.0.1", "extended", "computername", "loopback6"];

    /// One loopback UNC spelling of `path` (a local `X:\…` path), or `None` for a spelling this host does not offer.
    fn spelling(kind: &str, path: &Path) -> Option<PathBuf> {
        let text = path.to_str()?;
        let (drive, rest) = (text.get(0..1)?, text.get(2..)?);
        let share = |host: &str| format!(r"\\{host}\{drive}${rest}");
        Some(PathBuf::from(match kind {
            "localhost" => share("localhost"),
            "127.0.0.1" => share("127.0.0.1"),
            "extended" => format!(r"\\?\UNC\localhost\{drive}${rest}"),
            "computername" => share(&std::env::var("COMPUTERNAME").ok()?),
            "loopback6" => share("[::1]"),
            _ => return None,
        }))
    }

    /// The `kind` spelling of `target`, which may not exist yet, or a named skip when the admin share cannot be reached (every refusal below
    /// would be vacuous). Reachability is probed on `existing`, a directory that does exist and sits on the same drive as `target`.
    fn alias_of(kind: &str, existing: &Path, target: &Path) -> Option<PathBuf> {
        let reached = spelling(kind, existing).is_some_and(|probe| std::fs::metadata(probe).is_ok());
        let alias = spelling(kind, target).filter(|_| reached);
        if alias.is_none() {
            loom_contract::test_support::skip(&format!("the {kind} admin share of this drive is unreachable on this host"));
        }
        alias
    }

    fn reachable(kind: &str, path: &Path) -> Option<PathBuf> {
        alias_of(kind, path, path)
    }

    struct Homes {
        t: Temp,
        account: PathBuf,
        stamp: PathBuf,
        other: PathBuf,
    }

    fn homes(tag: &str) -> Homes {
        let t = Temp::new(tag);
        let (account, stamp, other) = (t.0.join("acct"), t.0.join("daemonhome"), t.0.join("other"));
        for dir in [&account.join(".loom"), &stamp, &other] {
            std::fs::create_dir_all(dir).unwrap_or_default();
        }
        Homes { t, account, stamp, other }
    }

    fn env_for(home: &Path, stamp: Option<&Path>, h: &Homes) -> Env {
        let mut vars = vec![("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(home))];
        if let Some(stamp) = stamp {
            vars.push(("LOOM_DAEMON_HOME", text(stamp)));
        }
        env_of(&vars, &h.t.0)
    }

    fn refused_as_real_home(env: &Env, account: &Path) -> bool {
        identity_refusal(env, account).is_some_and(|r| r.kind == RefusalKind::RealHome)
    }

    #[test]
    fn unc_localhost_alias_of_the_account_home_is_refused() {
        let h = homes("unc-localhost");
        let Some(alias) = reachable("localhost", &h.account.join(".loom")) else { return };
        let env = env_for(&alias, None, &h);
        assert!(refused_as_real_home(&env, &h.account), "{} must be refused", alias.display());
        assert_eq!(decide(&env, Some(&h.account), &canonical_home, None), None, "control: the string compare alone misses the alias");
    }

    #[test]
    fn unc_127_0_0_1_alias_of_the_account_home_is_refused() {
        let h = homes("unc-loopback4");
        let Some(alias) = reachable("127.0.0.1", &h.account.join(".loom")) else { return };
        assert!(refused_as_real_home(&env_for(&alias, None, &h), &h.account), "{} must be refused", alias.display());
    }

    #[test]
    fn unc_extended_prefix_alias_of_the_account_home_is_refused() {
        let h = homes("unc-extended");
        let Some(alias) = reachable("extended", &h.account.join(".loom")) else { return };
        assert!(refused_as_real_home(&env_for(&alias, None, &h), &h.account), "{} must be refused", alias.display());
    }

    #[test]
    fn unc_aliases_of_the_stamped_daemon_home_are_refused() {
        let h = homes("unc-stamp");
        for kind in LEG_SPELLINGS {
            let Some(alias) = reachable(kind, &h.stamp) else { continue };
            let nobody = h.t.0.join("nobody");
            assert!(
                refused_as_real_home(&env_for(&alias, Some(&h.stamp), &h), &nobody),
                "{} must be refused on the stamp leg",
                alias.display()
            );
        }
    }

    #[test]
    fn unc_alias_of_a_real_home_that_does_not_exist_yet_is_refused() {
        let h = homes("unc-ancestor");
        let account = h.t.0.join("acct2");
        std::fs::create_dir_all(&account).unwrap_or_default();
        let Some(alias) = alias_of("localhost", &account, &account.join(".loom")) else { return };
        assert!(refused_as_real_home(&env_for(&alias, None, &h), &account), "{} must be refused through its ancestor", alias.display());
        let Some(elsewhere) = alias_of("localhost", &account, &account.join("elsewhere")) else { return };
        assert_eq!(identity_refusal(&env_for(&elsewhere, None, &h), &account), None, "an unrelated nonexistent sibling passes");
    }

    #[test]
    fn unc_alias_of_a_different_directory_passes() {
        let h = homes("unc-other");
        for kind in LEG_SPELLINGS {
            let Some(alias) = reachable(kind, &h.other) else { continue };
            assert_eq!(
                identity_refusal(&env_for(&alias, Some(&h.stamp), &h), &h.account),
                None,
                "{} is another directory",
                alias.display()
            );
        }
        assert_eq!(identity_refusal(&env_for(&h.other, Some(&h.stamp), &h), &h.account), None, "a plain different directory passes");
    }

    #[test]
    fn a_unc_alias_with_no_marker_or_with_the_opt_in_passes() {
        let h = homes("unc-optin");
        let Some(alias) = reachable("localhost", &h.account.join(".loom")) else { return };
        let bare = env_of(&[("LOOM_HOME", text(&alias))], &h.t.0);
        assert_eq!(identity_refusal(&bare, &h.account), None, "no marker: the owner's own terminal");
        let opted = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", text(&alias)), ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")], &h.t.0);
        assert_eq!(identity_refusal(&opted, &h.account), None);
    }

    #[test]
    fn a_unc_share_that_does_not_exist_is_refused_as_unresolvable() {
        let h = homes("unc-ghost");
        let pid = std::process::id();
        for ghost in [
            format!(r"\\localhost\NoSuchShare{pid}$\x\y"),
            format!(r"\\.\UNC\localhost\NoSuchShare{pid}$\x"),
            format!(r"\\?\GLOBALROOT\Device\Mup\localhost\NoSuchShare{pid}$\x"),
        ] {
            let env = env_for(Path::new(&ghost), None, &h);
            let refused = identity_refusal(&env, &h.account).unwrap_or_else(|| panic!("{ghost} was not refused"));
            assert_eq!(refused.kind, RefusalKind::Ambiguous(AmbiguousReason::UncUnresolvable), "{ghost}");
            assert!(refused.to_string().contains("cannot be resolved physically"), "{refused}");
        }
        let local = env_for(&h.t.0.join("no").join("such").join("dir"), None, &h);
        assert_eq!(identity_refusal(&local, &h.account), None, "a nonexistent LOCAL path is not failed closed");
    }

    #[test]
    fn measurement_a_path_and_its_unc_alias_have_one_file_index() {
        let h = homes("unc-measure");
        let Some(alias) = reachable("localhost", &h.other) else { return };
        let (local, unc) =
            (loom_pty::file_stat(&h.other).expect("local stat").identity, loom_pty::file_stat(&alias).expect("unc stat").identity);
        // Node reports dev 0 for the local path and the share's serial for the alias. The file index must agree whatever the runner does;
        // the two devices are only recorded, because `same_directory`'s Windows leniency carries the verdict when they differ.
        eprintln!("MEASUREMENT local dev={} ino={}; unc dev={} ino={}", local.dev, local.ino, unc.dev, unc.ino);
        assert_eq!(local.ino, unc.ino, "the file index of a path and of its loopback UNC alias");
    }
}

/// `opened_in_home` against a pin that is NOT the current home (card f7c02809): the compare is made against the PIN, never against the home as the path
/// leads now, so a mutant that stats the home again instead of using the pin passes every boot test but dies here.
#[cfg(unix)]
mod opened_in_home_tests {
    use super::*;

    #[test]
    fn the_opened_parent_is_compared_with_the_pin_not_with_the_home_as_it_is_now() {
        let t = Temp::new("opened-pin");
        let (home, elsewhere) = (t.0.join("home"), t.0.join("elsewhere"));
        for dir in [&home, &elsewhere] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let db = loom_sqlite_handle::TestDb::open(&home.join("loom.db")).unwrap();
        let opened = db.opened();
        let id = |dir: &Path| loom_pty::file_stat(dir).unwrap().identity;
        assert!(opened_in_home(&home, id(&home), &opened), "the control: pinned to the directory it was opened in");
        assert!(
            !opened_in_home(&home, id(&elsewhere), &opened),
            "a pin of another directory was accepted because the home leads to the opened one now"
        );
        assert!(
            opened_in_home(&elsewhere, id(&home), &opened),
            "POSIX decides by the pin alone: the home path argument is not consulted (Windows is the only OS that reads it)"
        );
    }

    #[test]
    fn a_database_whose_place_cannot_be_looked_up_is_refused() {
        let t = Temp::new("opened-unknown");
        let pinned = loom_pty::file_stat(&t.0).unwrap().identity;
        let db = loom_sqlite_handle::TestDb::open(Path::new(":memory:")).unwrap();
        let opened = db.opened();
        assert!(opened.path().is_err(), "premise: an in-memory database reports no path");
        assert!(!opened_in_home(&t.0, pinned, &opened), "a lookup that failed was taken for an answer that the database is in the home");
    }

    #[test]
    fn a_database_that_has_moved_is_refused_even_when_its_directory_is_the_pinned_one() {
        let t = Temp::new("opened-moved");
        let home = t.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let db = loom_sqlite_handle::TestDb::open(&home.join("loom.db")).unwrap();
        let pinned = loom_pty::file_stat(&home).unwrap().identity;
        assert!(opened_in_home(&home, pinned, &db.opened()), "the control: an unmoved database in the pinned directory");
        std::fs::rename(home.join("loom.db"), home.join("old.db")).unwrap();
        std::fs::write(home.join("loom.db"), b"").unwrap();
        assert!(loom_pty::file_stat(&home).unwrap().identity == pinned, "premise: the parent is still the pinned directory");
        assert!(
            !opened_in_home(&home, pinned, &db.opened()),
            "a database found moved was accepted because its parent is the pinned directory"
        );
    }
}
