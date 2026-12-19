use super::*;

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|a| (*a).to_owned()).collect()
}

#[test]
fn a_fresh_spawn_names_the_session_and_its_arguments_with_the_resume_marker_none() {
    let line = spawn_log_line("s1", None, &args(&["--permission-mode", "acceptEdits"]), &[]);
    assert_eq!(line, r#"[pty] spawn s1 resume=none args=["--permission-mode","acceptEdits"]"#);
}

#[test]
fn a_resume_names_the_engine_session() {
    assert!(spawn_log_line("s1", Some("engine-7"), &args(&["--resume", "engine-7"]), &[]).contains(" resume=engine-7 "));
}

#[test]
fn every_literal_occurrence_of_a_secret_is_redacted_in_every_argument() {
    let secrets = vec!["tok-123".to_owned(), String::new(), "other".to_owned()];
    let line = spawn_log_line("s1", None, &args(&["--model", "tok-123-tok-123", "--x", "has other inside"]), &secrets);
    assert!(!line.contains("tok-123") && !line.contains("other"), "{line}");
    assert!(line.contains("[REDACTED]-[REDACTED]") && line.contains("has [REDACTED] inside"), "{line}");
}

#[test]
fn an_empty_secret_list_leaves_the_text_alone() {
    assert_eq!(redact_secrets("a b", &[]), "a b");
    assert_eq!(redact_secrets("a b", &[String::new()]), "a b", "an empty literal would match everywhere");
}

#[test]
fn the_secret_a_longer_one_contains_is_not_left_as_a_tail() {
    assert_eq!(redact_secrets("abcdef", &["abc".to_owned(), "abcdef".to_owned()]), "[REDACTED]");
}

#[test]
fn the_settings_path_and_a_file_mcp_config_path_never_print() {
    let argv = args(&[
        "--settings",
        "/home/u/tmp/settings/s1.json",
        "--strict-mcp-config",
        "--mcp-config",
        "/home/u/tmp/settings/s1.mcp-config.json",
    ]);
    let line = spawn_log_line("s1", None, &argv, &[]);
    assert!(!line.contains("/home/") && !line.contains("s1.json") && !line.contains("mcp-config.json"), "{line}");
    assert!(line.contains(r#""--settings","<path>""#) && line.contains(r#""--mcp-config","<path>""#), "{line}");
}

#[test]
fn an_inline_mcp_config_prints_as_given_since_it_names_no_path() {
    let inline = r#"{"mcpServers":{"a":{"url":"http://127.0.0.1:1/mcp/s"}}}"#;
    let line = spawn_log_line("s1", None, &args(&["--mcp-config", inline]), &[]);
    assert!(line.contains("mcpServers") && !line.contains("<path>"), "{line}");
}

#[test]
fn a_secret_that_json_would_escape_is_redacted_from_the_argument_it_sits_in() {
    let secret = "pa\"ss\\word\n".to_owned();
    let line = spawn_log_line("s1", None, &args(&["--model", "x pa\"ss\\word\n y"]), &[secret]);
    assert!(line.contains("x [REDACTED] y"), "{line}");
    assert!(!line.contains("word"), "{line}");
}

#[test]
fn a_secret_that_contains_another_is_redacted_whole_whatever_the_list_order() {
    for secrets in [vec!["abc".to_owned(), "abcdef".to_owned()], vec!["abcdef".to_owned(), "abc".to_owned()]] {
        let line = spawn_log_line("s1", None, &args(&["--model", "abcdef"]), &secrets);
        assert!(line.contains(r#"["--model","[REDACTED]"]"#), "the longer secret leaves no tail behind: {line}");
    }
}

#[test]
fn two_secrets_that_overlap_leave_no_tail_whatever_the_list_order() {
    for secrets in [vec!["abcd".to_owned(), "cdef".to_owned()], vec!["cdef".to_owned(), "abcd".to_owned()]] {
        assert_eq!(redact_secrets("xabcdefx", &secrets), "x[REDACTED]x", "{secrets:?}");
    }
    assert_eq!(redact_secrets("ababab", &["abab".to_owned()]), "[REDACTED]", "a secret that overlaps itself is found at every start");
}

#[test]
fn a_secret_inside_an_inline_config_is_still_redacted() {
    let inline = r#"{"mcpServers":{"a":{"env":{"K":"s3cr3t-value"}}}}"#;
    let line = spawn_log_line("s1", None, &args(&["--mcp-config", inline]), &["s3cr3t-value".to_owned()]);
    assert!(!line.contains("s3cr3t-value") && line.contains("[REDACTED]"), "{line}");
}

fn shown(config: &str) -> String {
    inline_mcp_config_shown(config)
}

#[test]
fn a_wrapped_servers_command_and_arguments_print_without_their_absolute_paths_in_either_spelling() {
    let posix = r#"{"gh":{"type":"stdio","command":"/usr/bin/node","args":["/opt/loom/launch.mjs","--allow","A,B","--","gh","--output-dir=/scratch/s1"]}}"#;
    let windows = r#"{"gh":{"type":"stdio","command":"C:\\Program Files\\nodejs\\node.exe","args":["D:/loom/launch.mjs","--allow","A","--","\\\\host\\share\\gh.exe","--out=C:\\s\\x"]}}"#;
    assert_eq!(
        shown(posix),
        r#"{"gh":{"type":"stdio","command":"<path>","args":["<path>","--allow","A,B","--","gh","--output-dir=<path>"]}}"#
    );
    assert_eq!(
        shown(windows),
        r#"{"gh":{"type":"stdio","command":"<path>","args":["<path>","--allow","A","--","<path>","--out=<path>"]}}"#
    );
}

#[test]
fn every_string_leaf_is_elided_not_only_command_and_args() {
    let config = r#"{"a":{"env":{"DIR":"/scratch/x","WIN":"c:\\w","NAME":"plain"},"headers":{"X-Dir":"/h"},"nested":{"deep":[["/p"],{"k":"E:/q"}]}}}"#;
    assert_eq!(
        shown(config),
        r#"{"a":{"env":{"DIR":"<path>","WIN":"<path>","NAME":"plain"},"headers":{"X-Dir":"<path>"},"nested":{"deep":[["<path>"],{"k":"<path>"}]}}}"#
    );
}

#[test]
fn an_http_url_is_kept_and_a_url_that_is_a_path_or_not_http_is_elided() {
    assert_eq!(
        shown(r#"{"a":{"url":"http://127.0.0.1:4317/mcp/s1"},"b":{"url":"HTTPS://h/x"}}"#),
        r#"{"a":{"url":"http://127.0.0.1:4317/mcp/s1"},"b":{"url":"HTTPS://h/x"}}"#
    );
    assert_eq!(shown(r#"{"a":{"url":"/var/run/x.sock"},"b":{"url":"C:\\x"}}"#), r#"{"a":{"url":"<path>"},"b":{"url":"<path>"}}"#);
    assert_eq!(
        shown(r#"{"a":{"other":"http://h/x","url":"https://h/a b"}}"#),
        r#"{"a":{"other":"http://h/x","url":"https://h/a b"}}"#,
        "only a url key keeps a url, and a spaced one is not one"
    );
}

#[test]
fn text_that_is_not_a_whole_path_prints_as_it_is() {
    for text in ["gh", "npx", "--allow", "A,B", "a/b", "C:", "1:/x", "KEY=/p", "--flag=value", "--flag"] {
        assert_eq!(elided_path_text(text), None, "{text}");
    }
    assert_eq!(elided_path_text("--flag=/p").as_deref(), Some("--flag=<path>"));
    assert_eq!(elided_path_text("--f=C:\\p").as_deref(), Some("--f=<path>"));
}

#[test]
fn a_config_that_is_not_a_json_object_prints_as_a_marker_and_never_as_itself() {
    for text in ["{", r#"{"a":"/secret/path""#, "{} trailing", r#"{"a":1}x"#] {
        let line = spawn_log_line("s1", None, &args(&["--mcp-config", text]), &[]);
        assert!(line.contains(r#""--mcp-config","<mcp-config>""#) && !line.contains("secret"), "{text}: {line}");
    }
}

#[test]
fn the_elision_runs_before_the_secrets_are_redacted_and_both_hold() {
    let inline = r#"{"a":{"command":"/bin/x","env":{"K":"tok-77","D":"/s"}}}"#;
    let line = spawn_log_line("s1", None, &args(&["--mcp-config", inline]), &["tok-77".to_owned()]);
    assert!(!line.contains("/bin/x") && !line.contains("tok-77") && !line.contains("/s"), "{line}");
    assert!(line.contains("[REDACTED]") && line.contains("<path>"), "{line}");
}
