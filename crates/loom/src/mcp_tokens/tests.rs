use std::path::PathBuf;

use loom_contract::secret::Secret;

use super::*;
use crate::spawn::prepare::tests::Fx;
use crate::spawn::session_files::SessionFilePaths;

fn fixed_file(name: &str, entries: &str) -> (Fx, PathBuf) {
    let dir = Fx::new(name);
    let path = dir.scratch.path().join("slice-mcp-tokens.json");
    std::fs::write(&path, entries).unwrap();
    (dir, path)
}

fn paths() -> SessionFilePaths {
    SessionFilePaths { settings: "settings.json".into(), mcp_config: "mcp.json".into() }
}

#[test]
fn the_fixed_file_is_read_in_test_mode_only() {
    let (_dir, file) = fixed_file("mcp-tokens-mode", r#"{ "s9": "fixed" }"#);
    let runs = Arc::new(SessionRuns::default());
    assert!(McpTokens::new(Arc::clone(&runs), true, &file).verify("s9", "fixed"), "the control: test mode answers from the file");
    assert!(!McpTokens::new(runs, false, &file).verify("s9", "fixed"), "outside test mode no file grants a token");
}

#[test]
fn the_shared_fixed_table_exists_in_test_mode_only() {
    let (_dir, file) = fixed_file("mcp-tokens-table", r#"{ "s9": "fixed" }"#);
    assert!(fixed_table(true, &file).is_some_and(|table| table.knows("s9") && !table.knows("s1")), "test mode reads the file");
    assert!(fixed_table(false, &file).is_none(), "production reads no file");
}

#[test]
fn a_fixed_entry_never_answers_for_a_session_with_a_run_offer() {
    let (_dir, file) = fixed_file("mcp-tokens-shadow", r#"{ "s1": "fixed" }"#);
    let runs = Arc::new(SessionRuns::default());
    let tokens = McpTokens::new(Arc::clone(&runs), true, &file);
    assert!(tokens.verify("s1", "fixed"), "the control: with no run the file answers");
    runs.offer("s1", &Secret::from("hook"), &Secret::from("real"), paths());
    assert!(tokens.verify("s1", "real"));
    assert!(!tokens.verify("s1", "fixed"), "the run's own token decides, not the file");
}

#[test]
fn an_unknown_session_and_an_empty_token_are_refused() {
    let runs = Arc::new(SessionRuns::default());
    runs.offer("s1", &Secret::from("hook"), &Secret::from("real"), paths());
    let tokens = McpTokens::new(runs, false, std::path::Path::new("none.json"));
    assert!(!tokens.verify("s2", "real") && !tokens.verify("s1", ""));
    assert!(!tokens.verify("s1", "hook"), "the hook token is not the MCP token");
}
