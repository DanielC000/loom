use std::ffi::OsString;
use std::time::{Duration, Instant};

use super::*;
use crate::spawn::testing::{capture, fixture, fixture_pid, is_alive, started_pid, Scratch};

const LIMIT: Duration = Duration::from_secs(10);

#[test]
fn the_first_version_in_the_text_is_taken() {
    assert_eq!(parse_version("2.1.7 (Claude Code) 9.9.9"), Some("2.1.7".to_owned()));
    assert_eq!(parse_version("claude v10.20.30\n"), Some("10.20.30".to_owned()));
    assert_eq!(parse_version("1.2 and then 3.4.5"), Some("3.4.5".to_owned()));
    assert_eq!(parse_version("1.2.3.4"), Some("1.2.3".to_owned()));
    assert_eq!(parse_version("12.3.x 4.5.6"), Some("4.5.6".to_owned()));
}

#[test]
fn text_without_three_dotted_numbers_has_no_version() {
    for text in ["", "no version", "12.3", "1..2.3", "1.2."] {
        assert_eq!(parse_version(text), None, "{text:?}");
    }
    assert_eq!(parse_version(".1.2.3x"), Some("1.2.3".to_owned()));
}

#[tokio::test]
async fn a_real_child_that_prints_a_version_fills_the_cache() {
    let scratch = Scratch::new("version-ok");
    let cache = ClaudeVersion::default();
    assert_eq!(cache.get(), None);
    cache.prewarm_within(Some(fixture(&scratch, "ok")), "test", LIMIT).await;
    assert_eq!(cache.get(), Some("2.1.7".to_owned()));
}

#[tokio::test]
async fn a_failed_probe_caches_nothing_warns_without_a_path_and_a_later_prewarm_retries() {
    let scratch = Scratch::new("version-fail");
    let cache = ClaudeVersion::default();
    let (log, _guard) = capture();
    let missing = scratch.path().join("secret-dir").join("no-such-claude");
    for bin in [Some(fixture(&scratch, "fail")), Some(fixture(&scratch, "silent")), Some(missing.clone()), None] {
        cache.prewarm_within(bin, "LOOM_CLAUDE_BIN", LIMIT).await;
        assert_eq!(cache.get(), None);
    }
    let text = log.text();
    assert_eq!(text.matches("prewarm failed (continuing, claude from LOOM_CLAUDE_BIN)").count(), 3, "{text}");
    assert!(text.contains("prewarm skipped") && text.contains("(LOOM_CLAUDE_BIN)"), "{text}");
    assert!(!text.contains("secret-dir"), "a path reached the log: {text}");
    cache.prewarm_within(Some(fixture(&scratch, "ok")), "test", LIMIT).await;
    assert_eq!(cache.get(), Some("2.1.7".to_owned()));
}

#[tokio::test]
async fn a_cached_version_is_never_probed_again() {
    let scratch = Scratch::new("version-cached");
    let cache = ClaudeVersion::default();
    cache.prewarm_within(Some(fixture(&scratch, "ok")), "test", LIMIT).await;
    cache.prewarm_within(Some(fixture(&scratch, "fail")), "test", LIMIT).await;
    assert_eq!(cache.get(), Some("2.1.7".to_owned()));
    assert_eq!(cache.clone().get(), cache.get(), "a clone shares the cache");
}

#[tokio::test]
async fn a_hanging_probe_is_killed_and_reaped_when_the_timeout_expires() {
    let scratch = Scratch::new("version-hang");
    let bin = fixture(&scratch, "hang");
    let cache = ClaudeVersion::default();
    let started = Instant::now();
    cache.prewarm_within(Some(bin.clone()), "test", Duration::from_secs(3)).await;
    assert!(started.elapsed() < Duration::from_secs(30), "the probe outlived its bound");
    assert_eq!(cache.get(), None);
    assert!(!is_alive(fixture_pid(&bin)), "the timed-out probe is still in the process table (running or unreaped)");
}

#[tokio::test]
async fn a_probe_that_floods_stdout_is_cut_at_once_killed_and_caches_nothing() {
    let scratch = Scratch::new("version-flood");
    let bin = fixture(&scratch, "flood");
    let cache = ClaudeVersion::default();
    let (log, _guard) = capture();
    cache.prewarm_within(Some(bin.clone()), "test", Duration::from_secs(20)).await;
    let text = log.text();
    assert!(text.contains("it wrote more than 64 KiB") && !text.contains("in time"), "the cap, not the timeout, ended the probe: {text}");
    assert_eq!(cache.get(), None);
    assert!(!is_alive(fixture_pid(&bin)), "the flooding probe is still in the process table");
}

#[test]
fn the_tree_kill_is_the_system_roots_taskkill_on_windows_only() {
    let scratch = Scratch::new("version-taskkill");
    let vars = [
        (OsString::from("SystemRoot"), OsString::from(r"C:\Windows")),
        (OsString::from("LOOM_HOME"), scratch.path().as_os_str().to_owned()),
    ];
    let env = Env::from_vars(vars, None).unwrap();
    let expected = cfg!(windows).then(|| PathBuf::from(r"C:\Windows").join("System32").join("taskkill.exe"));
    assert_eq!(taskkill_path(&env), expected);
}

fn env_with_system_root(scratch: &Scratch, name: &str, root: Option<&str>) -> Env {
    let mut vars = vec![(OsString::from("LOOM_HOME"), scratch.path().as_os_str().to_owned())];
    vars.extend(root.map(|root| (OsString::from(name), OsString::from(root))));
    Env::from_vars(vars, None).unwrap()
}

#[cfg(unix)]
#[test]
fn no_system_root_value_gives_a_tree_kill_path_or_a_warning_off_windows() {
    let scratch = Scratch::new("version-taskkill-unix");
    let (log, _guard) = capture();
    for root in [Some(r"C:\Windows"), Some("/windows"), Some(""), None] {
        assert_eq!(taskkill_path(&env_with_system_root(&scratch, "SystemRoot", root)), None, "{root:?}");
    }
    assert!(!log.text().contains("SystemRoot"), "a platform with no taskkill warned about it: {}", log.text());
}

const ABSOLUTE_ROOTS: [&str; 5] = [r"C:\Windows", r"D:/Win", r"\\srv\share\Windows", r"\\server\share", r"\\?\C:\Windows"];
const RELATIVE_ROOTS: [&str; 11] =
    ["C:", "C:Windows", "Windows", r"\Windows", "/Windows", "secret-root", "", r"\\server", r"\\", "//", r"\/srv"];
/// A UNC prefix whose share is empty: refused by this rule (a server AND a share). Left out of the Windows equality test below, because what
/// `Path::is_absolute` says about it has not been run.
const EMPTY_SHARE_ROOTS: [&str; 1] = [r"\\server\"];

/// The rule on every platform: an absolute root gives the `taskkill` under it and no warning; any other value, an unset one included, gives `None` and
/// one warning that names `SystemRoot` and never the value.
#[test]
fn the_tree_kill_path_needs_an_absolute_system_root_and_a_rejected_one_warns_without_its_value() {
    for root in ABSOLUTE_ROOTS {
        let (log, _guard) = capture();
        assert_eq!(taskkill_under(Some(root)), Some(PathBuf::from(root).join("System32").join("taskkill.exe")), "{root:?}");
        assert!(!log.text().contains("SystemRoot"), "{root:?} warned: {}", log.text());
    }
    for root in RELATIVE_ROOTS.into_iter().chain(EMPTY_SHARE_ROOTS).map(Some).chain([None]) {
        let (log, _guard) = capture();
        assert_eq!(taskkill_under(root), None, "{root:?}");
        let text = log.text();
        assert_eq!(text.matches("SystemRoot is unset or not an absolute path").count(), 1, "{root:?}: {text}");
        assert!(!text.contains("secret-root"), "the value reached the log: {text}");
    }
}

/// On Windows the written-out rule agrees with `Path::is_absolute`, and the key is found whatever its case.
#[cfg(windows)]
#[test]
fn on_windows_the_rule_is_what_path_is_absolute_says_and_the_variable_is_found_in_any_case() {
    for root in ABSOLUTE_ROOTS.iter().chain(&RELATIVE_ROOTS) {
        assert_eq!(is_windows_absolute(root), Path::new(root).is_absolute(), "{root:?}");
    }
    let scratch = Scratch::new("version-taskkill-root");
    let under = |root: &str| PathBuf::from(root).join("System32").join("taskkill.exe");
    for (name, root, expected) in [
        ("SystemRoot", Some(r"C:\Windows"), Some(under(r"C:\Windows"))),
        ("systemroot", Some(r"D:\Win"), Some(under(r"D:\Win"))),
        ("SYSTEMROOT", Some("Windows"), None),
        ("SystemRoot", None, None),
    ] {
        assert_eq!(taskkill_path(&env_with_system_root(&scratch, name, root)), expected, "{name} {root:?}");
    }
}

#[tokio::test]
async fn a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child() {
    let scratch = Scratch::new("version-cancel");
    let bin = fixture(&scratch, "hang");
    let cache = ClaudeVersion::default();
    let (log, _guard) = capture();
    let probing = tokio::spawn({
        let (cache, bin) = (cache.clone(), bin.clone());
        async move { cache.prewarm_within(Some(bin), "test", Duration::from_secs(60)).await }
    });
    let pid = started_pid(&bin).await;
    cache.cancel();
    tokio::time::timeout(STOP_BOUND, probing).await.expect("the cancel did not end the probe within the stop bound").unwrap();
    assert_eq!(cache.get(), None);
    assert!(!is_alive(pid), "the cancelled probe's child is still in the process table");
    assert!(!log.text().contains("prewarm failed"), "a stop was logged as a failure: {}", log.text());
}

#[tokio::test]
async fn a_probe_started_after_the_cancel_never_runs_the_child() {
    let scratch = Scratch::new("version-cancelled-first");
    let bin = fixture(&scratch, "hang");
    let cache = ClaudeVersion::default();
    cache.cancel();
    cache.prewarm_within(Some(bin.clone()), "test", LIMIT).await;
    assert_eq!(cache.get(), None);
    assert!(!bin.parent().unwrap().join("pid").exists(), "the child was started after the cancel");
}

#[cfg(windows)]
#[tokio::test]
async fn a_cancelled_cmd_probe_takes_down_the_process_it_started() {
    let scratch = Scratch::new("version-cancel-tree");
    let hang = fixture(&scratch, "hang");
    let cmd = scratch.path().join("claude.cmd");
    std::fs::write(&cmd, format!("@\"{}\" %*\r\n", hang.display())).unwrap();
    let system_root = std::env::var_os("SystemRoot").unwrap();
    let cache = ClaudeVersion::new(Some(PathBuf::from(system_root).join("System32").join("taskkill.exe")));
    let probing = tokio::spawn({
        let cache = cache.clone();
        async move { cache.prewarm_within(Some(cmd), "test", Duration::from_secs(60)).await }
    });
    let pid = started_pid(&hang).await;
    cache.cancel();
    tokio::time::timeout(STOP_BOUND, probing).await.expect("the cancel did not end the probe within the stop bound").unwrap();
    assert!(!is_alive(pid), "the process the .cmd started outlived the cancel");
}

#[cfg(windows)]
#[tokio::test]
async fn a_timed_out_cmd_probe_takes_down_the_process_it_started() {
    let scratch = Scratch::new("version-tree");
    let hang = fixture(&scratch, "hang");
    let cmd = scratch.path().join("claude.cmd");
    std::fs::write(&cmd, format!("@\"{}\" %*\r\n", hang.display())).unwrap();
    let system_root = std::env::var_os("SystemRoot").unwrap();
    let cache = ClaudeVersion::new(Some(PathBuf::from(system_root).join("System32").join("taskkill.exe")));
    cache.prewarm_within(Some(cmd), "test", Duration::from_secs(3)).await;
    assert_eq!(cache.get(), None);
    assert!(!is_alive(fixture_pid(&hang)), "the process the .cmd started outlived the probe's timeout");
}

#[cfg(windows)]
#[tokio::test]
async fn a_real_cmd_file_is_run_and_its_version_read() {
    let scratch = Scratch::new("version-cmd");
    let cmd = scratch.path().join("claude.cmd");
    std::fs::write(&cmd, "@echo claude 2.3.4 (Claude Code)\r\n").unwrap();
    let cache = ClaudeVersion::default();
    cache.prewarm_within(Some(cmd), "test", LIMIT).await;
    assert_eq!(cache.get(), Some("2.3.4".to_owned()));
}
