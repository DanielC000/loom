//! Offline checks: recorded bytes and synthetic strings, never a live spawn.
use pty_spike::argv::{
    build_spawn_args, command_line_len, preflight_windows_command_line, windows_command_line,
    WINDOWS_COMMAND_LINE_LIMIT,
};
use pty_spike::screen::{
    collapse_boot, detect_blocking_dialog, detect_permission_mode, prompt_echo, redacted_excerpt,
};
use serde_json::Value;
use std::path::PathBuf;

fn corpus() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("corpus")
}

fn json(name: &str) -> Value {
    serde_json::from_slice(&std::fs::read(corpus().join(name)).expect(name)).expect(name)
}

fn check_screen(label: &str, text: &str, want: &Value) {
    let flat = collapse_boot(text);
    assert_eq!(
        redacted_excerpt(&flat),
        want["collapse_boot"].as_str().unwrap(),
        "{label}: collapse_boot"
    );
    assert_eq!(
        detect_permission_mode(text).as_str(),
        want["mode"].as_str().unwrap(),
        "{label}: mode"
    );
    assert_eq!(
        detect_blocking_dialog(&flat),
        want["dialog"].as_str(),
        "{label}: dialog"
    );
}

#[test]
fn recorded_pty_bytes_match_the_ts_functions() {
    let expected = json("expected.json");
    let recordings = expected["recordings"].as_object().unwrap();
    assert!(recordings.len() >= 3, "corpus has too few recordings");
    for (name, want) in recordings {
        let bytes = std::fs::read(corpus().join(name)).unwrap();
        check_screen(name, &String::from_utf8_lossy(&bytes), want);
    }
}

#[test]
fn synthetic_screens_match_the_ts_functions() {
    let texts = json("synthetic-screens.json");
    let expected = json("expected.json");
    let wants = expected["synthetic_screens"].as_array().unwrap();
    assert_eq!(texts.as_array().unwrap().len(), wants.len());
    for (i, (t, w)) in texts.as_array().unwrap().iter().zip(wants).enumerate() {
        check_screen(&format!("synthetic[{i}]"), t.as_str().unwrap(), w);
    }
}

#[test]
fn prompt_echo_signatures_match_the_ts_hash() {
    let texts = json("echo-texts.json");
    let expected = json("expected.json");
    for (t, w) in texts
        .as_array()
        .unwrap()
        .iter()
        .zip(expected["echo"].as_array().unwrap())
    {
        let t = t.as_str().unwrap();
        let echo = prompt_echo(t, t);
        assert!(echo.byte_identical);
        assert_eq!(echo.written, w.as_str().unwrap(), "{t:?}");
    }
}

#[test]
fn prompt_echo_flags_any_byte_difference() {
    assert!(!prompt_echo("a\nb", "a\r\nb").byte_identical);
    assert!(!prompt_echo("ok ", "ok").byte_identical);
}

#[test]
fn argv_ceiling_is_exact() {
    let exe = "claude";
    let at = |target: usize| {
        let base = command_line_len(exe, &["".to_string()]);
        vec!["a".repeat(target + 2 - base)]
    };
    let ok = at(WINDOWS_COMMAND_LINE_LIMIT);
    assert_eq!(command_line_len(exe, &ok), WINDOWS_COMMAND_LINE_LIMIT);
    assert!(preflight_windows_command_line(exe, &ok).is_ok());
    let over = at(WINDOWS_COMMAND_LINE_LIMIT + 1);
    assert!(preflight_windows_command_line(exe, &over)
        .unwrap_err()
        .contains("32766"));
}

#[test]
fn argv_quoting_matches_node_pty() {
    let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(windows_command_line("c", &args(&["a b"])), "c \"a b\"");
    assert_eq!(windows_command_line("c", &args(&["a\"b"])), "c a\\\"b");
    assert_eq!(
        windows_command_line("c", &args(&["a b\\"])),
        "c \"a b\\\\\""
    );
    assert_eq!(windows_command_line("c", &args(&[""])), "c \"\"");
}

#[test]
fn spawn_args_never_carry_the_kickoff_and_end_on_mcp_config() {
    let args = build_spawn_args("s.json", "auto", "{}");
    assert_eq!(
        &args[..4],
        ["--settings", "s.json", "--permission-mode", "auto"]
    );
    assert_eq!(
        &args[args.len() - 3..],
        ["--strict-mcp-config", "--mcp-config", "{}"]
    );
}
