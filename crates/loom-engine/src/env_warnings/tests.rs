use super::*;

fn keys(names: &[&str]) -> Vec<String> {
    names.iter().map(|n| (*n).to_owned()).collect()
}

fn scrubbed() -> SpawnEnvNotes {
    SpawnEnvNotes {
        scrubbed_anthropic: keys(&["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]),
        scrubbed_openai: keys(&["OPENAI_API_KEY"]),
        ..Default::default()
    }
}

#[test]
fn nothing_to_report_is_no_line() {
    assert!(SpawnEnvWarnings::default().lines(&SpawnEnvNotes::default(), "/w").is_empty());
}

#[test]
fn the_silent_scrub_lines_are_once_per_process_and_the_two_latches_are_independent() {
    let warnings = SpawnEnvWarnings::default();
    let first = warnings.lines(&scrubbed(), "/w");
    assert_eq!(
        first,
        [
            "[pty] not forwarding the daemon's inherited ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL into sessions (subscription login stays in force); set LOOM_PASS_ANTHROPIC_ENV=1 to forward them, or use the project's sessionEnv for a per-project gateway (logged once per daemon process)",
            "[pty] not forwarding the daemon's inherited OPENAI_API_KEY into codex sessions (the ChatGPT login in CODEX_HOME stays in force); set LOOM_PASS_OPENAI_ENV=1 to forward them, or use the project's sessionEnv (logged once per daemon process)",
        ]
    );
    assert!(warnings.lines(&scrubbed(), "/other").is_empty(), "the second spawn repeats neither");
    let fresh = SpawnEnvWarnings::default();
    let only_anthropic = SpawnEnvNotes { scrubbed_anthropic: keys(&["ANTHROPIC_API_KEY"]), ..Default::default() };
    assert_eq!(fresh.lines(&only_anthropic, "/w").len(), 1);
    assert_eq!(fresh.lines(&scrubbed(), "/w").len(), 1, "the openai line was never spent by the anthropic one");
}

#[test]
fn a_spawn_with_nothing_scrubbed_does_not_spend_the_latch() {
    let warnings = SpawnEnvWarnings::default();
    assert!(warnings.lines(&SpawnEnvNotes::default(), "/w").is_empty());
    assert_eq!(warnings.lines(&scrubbed(), "/w").len(), 2, "the first spawn that has something to say says it");
}

#[test]
fn the_per_spawn_lines_repeat_on_every_spawn_and_name_the_cwd() {
    let warnings = SpawnEnvWarnings::default();
    let notes = SpawnEnvNotes {
        session_anthropic: keys(&["ANTHROPIC_BASE_URL"]),
        passed_anthropic: keys(&["ANTHROPIC_API_KEY"]),
        session_openai: keys(&["OPENAI_BASE_URL"]),
        passed_openai: keys(&["OPENAI_API_KEY"]),
        dropped_claude_config_dir: keys(&["claude_config_dir"]),
        ..Default::default()
    };
    let want = [
        "[pty] cwd=/w project sessionEnv sets ANTHROPIC_BASE_URL — this session will NOT use the subscription login (per-token billing and/or a rerouted endpoint)",
        "[pty] cwd=/w LOOM_PASS_ANTHROPIC_ENV=1 — forwarding the daemon's own ANTHROPIC_API_KEY into this session (per-token billing and/or a rerouted endpoint)",
        "[pty] cwd=/w project sessionEnv sets OPENAI_BASE_URL — this codex session may bill per token and/or use another endpoint instead of the ChatGPT login",
        "[pty] cwd=/w LOOM_PASS_OPENAI_ENV=1 — forwarding the daemon's own OPENAI_API_KEY into this codex session (per-token billing and/or a rerouted endpoint)",
        "[pty] cwd=/w dropping sessionEnv key \"claude_config_dir\" — a per-project CLAUDE_CONFIG_DIR override is refused; set it in the daemon's own environment instead",
    ];
    assert_eq!(warnings.lines(&notes, "/w"), want);
    assert_eq!(warnings.lines(&notes, "/w"), want, "unlatched lines repeat");
}

#[test]
fn a_newline_in_a_dropped_session_env_key_stays_inside_its_one_line() {
    let notes = SpawnEnvNotes { dropped_invalid_session_env: keys(&["BAD\nFORGED line"]), ..Default::default() };
    let lines = SpawnEnvWarnings::default().lines(&notes, "/w");
    assert_eq!(lines.len(), 1);
    assert!(lines[0].starts_with("[pty] cwd=/w dropping sessionEnv entry \"BAD\\nFORGED line\""), "{}", lines[0]);
    assert!(!lines[0].contains('\n'), "{}", lines[0]);
}

#[test]
fn every_dropped_config_dir_key_gets_its_own_line() {
    let notes = SpawnEnvNotes { dropped_claude_config_dir: keys(&["CLAUDE_CONFIG_DIR", "claude_config_dir"]), ..Default::default() };
    assert_eq!(SpawnEnvWarnings::default().lines(&notes, "/w").len(), 2);
}

#[test]
fn a_dropped_real_home_opt_in_and_a_dropped_unspawnable_entry_each_get_a_line_naming_only_the_key() {
    let notes = SpawnEnvNotes {
        dropped_human_only_opt_in: keys(&["LOOM_ALLOW_REAL_HOME_IN_SESSION"]),
        dropped_invalid_session_env: keys(&["BAD=<…>"]),
        ..Default::default()
    };
    let lines = SpawnEnvWarnings::default().lines(&notes, "/w");
    assert_eq!(lines.len(), 2);
    assert!(lines[0].starts_with("[pty] cwd=/w dropping sessionEnv key \"LOOM_ALLOW_REAL_HOME_IN_SESSION\""), "{}", lines[0]);
    assert!(lines[1].starts_with("[pty] cwd=/w dropping sessionEnv entry \"BAD=<…>\""), "{}", lines[1]);
}
