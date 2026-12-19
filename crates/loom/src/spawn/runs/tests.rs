use super::*;
use crate::spawn::testing::Scratch;

const RUN: u64 = 1;

struct Case {
    _scratch: Scratch,
    runs: SessionRuns,
    paths: SessionFilePaths,
    token: Secret,
}

impl Case {
    fn new(name: &str) -> Self {
        let scratch = Scratch::new(name);
        let paths = SessionFilePaths { settings: scratch.file("s1.json"), mcp_config: scratch.file("s1.mcp-config.json") };
        let runs = SessionRuns::default();
        let token = Secret::from("hook-token-1");
        runs.offer("s1", &token, &Secret::from("mcp"), paths.clone());
        runs.own(RUN, "s1", &token);
        Self { _scratch: scratch, runs, paths, token }
    }

    fn present(&self) -> (bool, bool) {
        (self.paths.settings.exists(), self.paths.mcp_config.exists())
    }
}

#[test]
fn an_mcp_token_verifies_for_its_own_session_only_and_not_as_the_hook_token() {
    let c = Case::new("runs-mcp-own");
    let other = Secret::from("hook-token-2");
    let paths = SessionFilePaths { settings: c._scratch.file("s2.json"), mcp_config: c._scratch.file("s2.mcp-config.json") };
    c.runs.offer("s2", &other, &Secret::from("mcp-2"), paths);
    assert_eq!((c.runs.check_mcp_token("s1", "mcp"), c.runs.check_mcp_token("s2", "mcp-2")), (Some(true), Some(true)));
    assert_eq!(c.runs.check_mcp_token("s1", "mcp-2"), Some(false), "another session's token is refused");
    assert_eq!(c.runs.check_mcp_token("s1", "hook-token-1"), Some(false), "the hook token is not the MCP token");
    assert_eq!(c.runs.check_mcp_token("s1", ""), Some(false), "an empty token is refused");
    assert_eq!(c.runs.check_mcp_token("s3", "mcp"), None, "a session with no run has no verdict");
    assert!(!c.runs.verify_hook_token("s1", "mcp"), "the MCP token is not the hook token");
}

#[test]
fn nothing_is_removed_while_the_session_boots() {
    let c = Case::new("runs-boot");
    assert_eq!(c.present(), (true, true));
}

#[test]
fn ready_without_session_start_removes_the_mcp_config_and_keeps_the_settings_file() {
    let c = Case::new("runs-ready-no-start");
    c.runs.on_ready(RUN);
    assert_eq!(c.present(), (true, false), "(settings, mcp-config)");
}

#[test]
fn ready_after_session_start_removes_both() {
    let c = Case::new("runs-ready-started");
    c.runs.on_session_start(RUN);
    c.runs.on_ready(RUN);
    assert_eq!(c.present(), (false, false));
}

#[test]
fn a_session_start_after_ready_removes_the_settings_file_that_ready_kept() {
    let c = Case::new("runs-late-start");
    c.runs.on_ready(RUN);
    c.runs.on_session_start(RUN);
    assert_eq!(c.present(), (false, false));
}

#[test]
fn a_session_start_before_ready_removes_nothing() {
    let c = Case::new("runs-early-start");
    c.runs.on_session_start(RUN);
    assert_eq!(c.present(), (true, true), "ready decides, not the SessionStart itself");
}

#[test]
fn exit_removes_both_whether_or_not_the_session_ever_got_ready() {
    let never_ready = Case::new("runs-exit-boot");
    never_ready.runs.on_exit(RUN, "s1");
    assert_eq!(never_ready.present(), (false, false));
    let after_ready = Case::new("runs-exit-ready");
    after_ready.runs.on_ready(RUN);
    after_ready.runs.on_exit(RUN, "s1");
    assert_eq!(after_ready.present(), (false, false));
}

#[test]
fn only_the_named_runs_files_are_touched_and_a_repeat_or_unknown_run_is_harmless() {
    let c = Case::new("runs-scope");
    let other = SessionFilePaths {
        settings: c.paths.settings.with_file_name("s2.json"),
        mcp_config: c.paths.mcp_config.with_file_name("s2.mcp-config.json"),
    };
    std::fs::write(&other.settings, "x").unwrap();
    std::fs::write(&other.mcp_config, "x").unwrap();
    let other_token = Secret::from("hook-token-2");
    c.runs.offer("s2", &other_token, &Secret::from("mcp-2"), other.clone());
    c.runs.own(2, "s2", &other_token);
    c.runs.on_exit(RUN, "s1");
    c.runs.on_exit(RUN, "s1");
    c.runs.on_ready(99);
    c.runs.on_session_start(99);
    assert_eq!(c.present(), (false, false));
    assert!(other.settings.exists() && other.mcp_config.exists());
    assert!(c.runs.verify_hook_token("s2", "hook-token-2"));
}

/// A removal that fails at ready (on Windows, a scanner holding the file; here, a read-only directory) must not make the run forget the file:
/// exit tries again, so the token never outlives its session. Fails, never skips, where the directory permission does not bind (root).
#[cfg(unix)]
#[test]
fn a_removal_that_failed_early_is_tried_again_at_exit() {
    use std::os::unix::fs::PermissionsExt;
    let c = Case::new("runs-retry");
    let dir = c.paths.mcp_config.parent().unwrap().to_owned();
    let set_mode = |mode| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
    set_mode(0o500);
    c.runs.on_session_start(RUN);
    c.runs.on_ready(RUN);
    let after_ready = c.present();
    set_mode(0o700);
    assert_eq!(after_ready, (true, true), "the ready-time removals failed: the directory was read-only");
    c.runs.on_exit(RUN, "s1");
    assert_eq!(c.present(), (false, false));
}

#[test]
fn a_file_already_gone_is_not_an_error() {
    let c = Case::new("runs-gone");
    std::fs::remove_file(&c.paths.mcp_config).unwrap();
    c.runs.on_session_start(RUN);
    c.runs.on_ready(RUN);
    assert_eq!(c.present(), (false, false));
}

#[test]
fn a_ready_and_a_session_start_seen_before_own_are_applied_when_it_comes() {
    let scratch = Scratch::new("runs-replay");
    let paths = SessionFilePaths { settings: scratch.file("s1.json"), mcp_config: scratch.file("s1.mcp-config.json") };
    let runs = SessionRuns::default();
    let token = Secret::from("t");
    runs.offer("s1", &token, &Secret::from("mcp"), paths.clone());
    runs.on_session_start(RUN);
    runs.on_ready(RUN);
    assert!(paths.settings.exists() && paths.mcp_config.exists(), "nothing is owned yet, so nothing is removed");
    runs.own(RUN, "s1", &token);
    assert!(!paths.settings.exists() && !paths.mcp_config.exists());
}

#[test]
fn an_exit_before_own_removes_the_offered_files_and_token_and_the_own_after_it_only_drops_state() {
    let scratch = Scratch::new("runs-own-after-exit");
    let paths = SessionFilePaths { settings: scratch.file("s1.json"), mcp_config: scratch.file("s1.mcp-config.json") };
    let runs = SessionRuns::default();
    let token = Secret::from("t");
    runs.offer("s1", &token, &Secret::from("mcp"), paths.clone());
    runs.on_exit(RUN, "s1");
    assert!(!paths.settings.exists() && !paths.mcp_config.exists(), "the exit removed what was offered, owned or not");
    assert!(!runs.verify_hook_token("s1", "t"), "a dead run's token verifies for nothing");
    runs.own(RUN, "s1", &token);
    assert!(runs.book().runs.is_empty(), "the late own left no state behind");
}

/// Run 1 exits before its `own`; run 2 of the same id (the registry frees the id once run 1's exit write ended) offers its token and writes the
/// same paths; only then does run 1's `own` land. It must touch nothing of run 2.
#[test]
fn a_late_own_of_run_one_leaves_the_files_and_the_token_of_run_two() {
    let scratch = Scratch::new("runs-late-own");
    let paths = SessionFilePaths { settings: scratch.file("s1.json"), mcp_config: scratch.file("s1.mcp-config.json") };
    let runs = SessionRuns::default();
    let (first, second) = (Secret::from("first"), Secret::from("second"));
    runs.offer("s1", &first, &Secret::from("mcp-first"), paths.clone());
    runs.on_exit(1, "s1");
    std::fs::write(&paths.settings, "run two").unwrap();
    std::fs::write(&paths.mcp_config, "run two").unwrap();
    runs.offer("s1", &second, &Secret::from("mcp-second"), paths.clone());
    runs.own(1, "s1", &first);
    assert!(paths.settings.exists() && paths.mcp_config.exists(), "run 2's files survive run 1's late own");
    assert!(runs.verify_hook_token("s1", "second"));
    runs.own(2, "s1", &second);
    runs.on_exit(2, "s1");
    assert!(!paths.settings.exists() && !paths.mcp_config.exists());
    assert!(!runs.verify_hook_token("s1", "second"));
}

#[test]
fn an_event_for_an_ended_run_does_not_bring_it_back() {
    let c = Case::new("runs-ended-event");
    c.runs.on_exit(RUN, "s1");
    c.runs.on_ready(RUN);
    c.runs.on_session_start(RUN);
    assert!(c.runs.book().runs.is_empty());
}

#[test]
fn the_exit_of_run_one_leaves_the_files_and_the_token_of_run_two() {
    let c = Case::new("runs-two-runs");
    c.runs.on_exit(RUN, "s1");
    let second_token = Secret::from("hook-token-2");
    std::fs::write(&c.paths.settings, "again").unwrap();
    std::fs::write(&c.paths.mcp_config, "again").unwrap();
    c.runs.offer("s1", &second_token, &Secret::from("mcp-second"), c.paths.clone());
    c.runs.own(2, "s1", &second_token);
    c.runs.on_exit(RUN, "s1");
    assert_eq!(c.present(), (true, true), "a second exit of run 1 deletes nothing of run 2");
    assert!(c.runs.verify_hook_token("s1", "hook-token-2"));
    c.runs.on_exit(2, "s1");
    assert_eq!(c.present(), (false, false));
    assert!(!c.runs.verify_hook_token("s1", "hook-token-2"));
}

#[test]
fn the_exit_of_a_run_never_removes_the_offer_another_run_has_bound() {
    let c = Case::new("runs-other-run");
    c.runs.on_exit(7, "s1");
    assert!(c.runs.verify_hook_token("s1", c.token.as_str()), "run 7 never held this offer");
    assert_eq!(c.present(), (true, true));
}

#[test]
fn a_hook_token_verifies_only_for_its_own_session_and_only_while_the_run_lives() {
    let c = Case::new("runs-verify");
    assert!(c.runs.verify_hook_token("s1", c.token.as_str()));
    assert!(!c.runs.verify_hook_token("s1", "other"));
    assert!(!c.runs.verify_hook_token("s2", c.token.as_str()));
    assert!(!c.runs.verify_hook_token("s1", ""));
    c.runs.on_exit(RUN, "s1");
    assert!(!c.runs.verify_hook_token("s1", c.token.as_str()));
}

#[test]
fn a_failed_start_withdraws_its_own_token_and_never_a_later_starts() {
    let runs = SessionRuns::default();
    let paths = SessionFilePaths { settings: PathBuf::from("a"), mcp_config: PathBuf::from("b") };
    let (first, second) = (Secret::from("first"), Secret::from("second"));
    runs.offer("s1", &first, &Secret::from("mcp-first"), paths.clone());
    runs.offer("s1", &second, &Secret::from("mcp-second"), paths);
    runs.withdraw("s1", &first);
    assert!(runs.verify_hook_token("s1", "second"), "the later start's token stays");
    runs.withdraw("s1", &second);
    assert!(!runs.verify_hook_token("s1", "second"));
}

#[test]
fn a_refused_start_that_withdraws_cannot_remove_a_live_runs_token() {
    let c = Case::new("runs-refused");
    c.runs.withdraw("s1", &c.token);
    assert!(c.runs.verify_hook_token("s1", c.token.as_str()), "a bound token is the run's, not the start's");
}

#[test]
fn the_tombstones_are_bounded() {
    let runs = SessionRuns::default();
    for run in 0..(MAX_ENDED as u64 + 10) {
        runs.on_exit(run, "s1");
    }
    let book = runs.book();
    assert_eq!(book.ended.len(), MAX_ENDED);
    assert!(book.ended.contains(&(MAX_ENDED as u64 + 9)) && !book.ended.contains(&0));
}
