use super::*;
use crate::env::EnvPlatform;
use crate::testing::Tmp;
use loom_contract::atomic_write::DEFAULT_RETRY_LIMIT;

struct Fx {
    scripts: HookScripts,
    allow: Vec<String>,
    deny: Vec<String>,
}

impl Fx {
    fn new() -> Self {
        Fx {
            scripts: HookScripts {
                relay: PathBuf::from(a("hook-relay.mjs")),
                vault_lint: PathBuf::from(a("vault-lint.mjs")),
                decision_records: PathBuf::from(a("decision-records.mjs")),
                decision_records_dedupe_dir: PathBuf::from(a("dedupe")),
                comment_anchor_lint: PathBuf::from(a("comment-anchor-lint.mjs")),
                bash_loom_home_guard: PathBuf::from(a("bash-loom-home-guard.mjs")),
            },
            allow: vec!["Bash(git status)".to_owned()],
            deny: vec!["Read(//x/**)".to_owned()],
        }
    }

    fn req(&self) -> SettingsRequest<'_> {
        SettingsRequest {
            session_id: "s-1",
            port: 4317,
            hook_token: "tok_1",
            mode: CliPermissionMode::AcceptEdits,
            allow: &self.allow,
            deny: &self.deny,
            vault_path: None,
            repo_path: None,
            doc_lint: false,
            disable_skill_shell_execution: false,
            guard_loom_home_from_bash: None,
            pre_tool_use_matcher: "mcp__a__b|mcp__c__d",
            scripts: &self.scripts,
        }
    }
}

fn with<'a>(fx: &'a Fx, edit: impl FnOnce(&mut SettingsRequest<'a>)) -> Value {
    let mut req = fx.req();
    edit(&mut req);
    build_session_settings(&req).unwrap().value
}

fn keys(value: &Value) -> Vec<&str> {
    value.as_object().unwrap().keys().map(String::as_str).collect()
}

fn a(name: &str) -> String {
    format!("{}{}{name}", if cfg!(windows) { r"C:\a" } else { "/a" }, std::path::MAIN_SEPARATOR)
}

fn relay_command() -> String {
    format!("node \"{}\" s-1 4317 tok_1", a("hook-relay.mjs"))
}

#[test]
fn the_top_level_keys_and_the_hook_events_come_in_the_order_ts_builds_them() {
    let fx = Fx::new();
    let s = with(&fx, |_| {});
    assert_eq!(keys(&s), ["hooks", "permissions", "includeCoAuthoredBy", "env", "skipAutoPermissionPrompt", "skillOverrides"]);
    assert_eq!(
        keys(&s["hooks"]),
        [
            "SessionStart",
            "UserPromptSubmit",
            "Stop",
            "StopFailure",
            "PreToolUse",
            "SubagentStart",
            "SubagentStop",
            "InstructionsLoaded",
            "PostToolUse"
        ]
    );
    assert_eq!(keys(&s["permissions"]), ["defaultMode", "allow", "deny"]);
}

#[test]
fn the_relay_command_names_the_shipped_script_the_session_the_port_and_the_token_exactly_as_ts_writes_it() {
    let fx = Fx::new();
    let s = with(&fx, |_| {});
    for event in ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "SubagentStart", "SubagentStop", "InstructionsLoaded"] {
        assert_eq!(s["hooks"][event], json!([{ "hooks": [{ "type": "command", "command": relay_command() }] }]), "{event}");
    }
    assert_eq!(
        s["hooks"]["PreToolUse"][0],
        json!({ "matcher": "mcp__a__b|mcp__c__d", "hooks": [{ "type": "command", "command": relay_command() }] })
    );
}

#[test]
fn the_permission_policy_and_the_fixed_overrides_are_written_as_ts_writes_them() {
    let fx = Fx::new();
    let s = with(&fx, |r| r.mode = CliPermissionMode::Plan);
    assert_eq!(s["permissions"], json!({ "defaultMode": "plan", "allow": ["Bash(git status)"], "deny": ["Read(//x/**)"] }));
    assert_eq!(s["includeCoAuthoredBy"], json!(false));
    assert_eq!(s["env"], json!({ "CLAUDE_CODE_RESUME_THRESHOLD_MINUTES": "52560000", "CLAUDE_CODE_RESUME_TOKEN_THRESHOLD": "999999999" }));
    assert_eq!(s["skipAutoPermissionPrompt"], json!(true));
    assert_eq!(s["skillOverrides"], json!({ "auto-mode-setup": "off" }));
    assert!(s.get("disableSkillShellExecution").is_none());
}

#[test]
fn skill_shell_execution_is_disabled_only_when_asked_and_comes_last() {
    let fx = Fx::new();
    let s = with(&fx, |r| r.disable_skill_shell_execution = true);
    assert_eq!(s["disableSkillShellExecution"], json!(true));
    assert_eq!(keys(&s).last(), Some(&"disableSkillShellExecution"));
}

#[test]
fn the_file_text_is_pretty_json_with_two_space_indent_and_no_trailing_newline() {
    let fx = Fx::new();
    let text = serde_json::to_string_pretty(&with(&fx, |_| {})).unwrap();
    assert!(
        text.starts_with(
            "{\n  \"hooks\": {\n    \"SessionStart\": [\n      {\n        \"hooks\": [\n          {\n            \"type\": \"command\","
        ),
        "{text}"
    );
    assert!(!text.ends_with('\n'));
}

#[test]
fn post_tool_use_is_always_present_and_an_empty_one_is_an_empty_array() {
    let tmp = Tmp::new();
    let with_store = tmp.join("repo");
    fs::create_dir_all(with_store.join("docs").join("adr")).unwrap();
    let without_store = tmp.join("bare");
    fs::create_dir_all(&without_store).unwrap();
    let fx = Fx::new();
    let s = with(&fx, |r| r.repo_path = Some(&without_store));
    assert_eq!(s["hooks"]["PostToolUse"], json!([]));
    let s = with(&fx, |r| r.repo_path = Some(&with_store));
    assert_eq!(
        s["hooks"]["PostToolUse"],
        json!([{ "matcher": "Read", "hooks": [{ "type": "command", "command": format!("node \"{}\" \"{}\"", a("decision-records.mjs"), a("dedupe")) }] }])
    );
}

#[test]
fn an_omitted_repo_path_always_wires_the_decision_records_read_hook() {
    let fx = Fx::new();
    let s = with(&fx, |_| {});
    assert_eq!(s["hooks"]["PostToolUse"][0]["matcher"], json!("Read"));
}

#[test]
fn the_store_walk_climbs_to_the_nearest_git_entry_and_falls_back_to_the_directory_itself() {
    let tmp = Tmp::new();
    tmp.write("repo/.git", "gitdir: elsewhere");
    fs::create_dir_all(tmp.join("repo/docs/decisions")).unwrap();
    fs::create_dir_all(tmp.join("repo/packages/x")).unwrap();
    assert!(any_decision_record_store_exists(&tmp.join("repo/packages/x")), "found from a subdirectory through the worktree's .git file");
    fs::create_dir_all(tmp.join("loose/docs/investigations")).unwrap();
    assert!(any_decision_record_store_exists(&tmp.join("loose")), "no .git anywhere: the directory itself");
    fs::create_dir_all(tmp.join("empty")).unwrap();
    assert!(!any_decision_record_store_exists(&tmp.join("empty")));
    fs::create_dir_all(tmp.join("repo2/.git")).unwrap();
    fs::create_dir_all(tmp.join("repo2/sub/docs/adr")).unwrap();
    assert!(!any_decision_record_store_exists(&tmp.join("repo2/sub")), "a store below the nearest .git root does not count");
}

#[test]
fn the_vault_and_comment_lint_hooks_follow_their_own_gates_and_quote_their_paths() {
    let tmp = Tmp::new();
    let repo = tmp.join("repo");
    fs::create_dir_all(repo.join("docs").join("adr")).unwrap();
    let vault = Path::new("/v/my vault");
    let fx = Fx::new();
    let s = with(&fx, |r| {
        r.vault_path = Some(vault);
        r.repo_path = Some(&repo);
        r.doc_lint = true;
    });
    let post = s["hooks"]["PostToolUse"].as_array().unwrap();
    assert_eq!(post.len(), 3);
    assert_eq!(
        post[1],
        json!({ "matcher": "Write|Edit", "hooks": [{ "type": "command", "command": format!("node \"{}\" \"/v/my vault\"", a("vault-lint.mjs")) }] })
    );
    let expected = format!("node \"{}\" --hook \"{}\"", a("comment-anchor-lint.mjs"), repo.to_string_lossy());
    assert_eq!(post[2], json!({ "matcher": "Write|Edit", "hooks": [{ "type": "command", "command": expected }] }));
    let s = with(&fx, |r| {
        r.repo_path = Some(&repo);
        r.doc_lint = false;
    });
    assert_eq!(s["hooks"]["PostToolUse"].as_array().unwrap().len(), 1, "doc lint off: no comment-anchor hook");
    let s = with(&fx, |r| r.doc_lint = true);
    assert_eq!(s["hooks"]["PostToolUse"].as_array().unwrap().len(), 1, "doc lint on but no repo path: no comment-anchor hook");
    let s = with(&fx, |r| r.vault_path = Some(Path::new("")));
    assert_eq!(s["hooks"]["PostToolUse"].as_array().unwrap().len(), 1, "an empty vault path is no vault, as TS reads its truthiness");
}

#[test]
fn the_bash_guard_is_a_second_pre_tool_use_group_naming_the_home_as_base64url() {
    let home = Path::new("/home/me/.loom");
    let fx = Fx::new();
    let s = with(&fx, |r| r.guard_loom_home_from_bash = Some(home));
    let pre = s["hooks"]["PreToolUse"].as_array().unwrap();
    assert_eq!(pre.len(), 2);
    assert_eq!(pre[1]["matcher"], json!("Bash"));
    let expected =
        format!("node \"{}\" b64:{}", a("bash-loom-home-guard.mjs"), URL_SAFE_NO_PAD.encode(resolve(home).to_string_lossy().as_bytes()));
    assert_eq!(pre[1]["hooks"][0]["command"], json!(expected));
    assert!(!expected.contains('='), "base64url without padding, as Node's `base64url`");
}

#[test]
fn a_value_that_would_break_a_command_line_fails_the_build_and_nothing_is_written() {
    let fx = Fx::new();
    for bad_token in ["a b", "a;rm", "a\"b", "t$x"] {
        let mut req = fx.req();
        req.hook_token = bad_token;
        assert!(matches!(build_session_settings(&req), Err(SettingsError::Unquotable(_))), "token {bad_token:?}");
    }
    let tmp = Tmp::new();
    for bad_id in ["../x", "a/b", "", "a b"] {
        let mut req = fx.req();
        req.session_id = bad_id;
        assert!(write_session_settings(tmp.path(), &req, DEFAULT_RETRY_LIMIT).is_err(), "id {bad_id:?}");
    }
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
}

#[test]
fn an_empty_hook_token_is_written_as_ts_writes_it_with_a_trailing_space() {
    let fx = Fx::new();
    let s = with(&fx, |r| r.hook_token = "");
    assert_eq!(s["hooks"]["Stop"][0]["hooks"][0]["command"], json!(format!("node \"{}\" s-1 4317 ", a("hook-relay.mjs"))));
}

#[test]
fn writing_creates_the_file_reads_it_back_and_leaves_no_temp_file() {
    let tmp = Tmp::new();
    let fx = Fx::new();
    let file = write_session_settings(&tmp.join("tmp/settings"), &fx.req(), DEFAULT_RETRY_LIMIT).unwrap().path;
    assert_eq!(file, tmp.join("tmp/settings/s-1.json"));
    let on_disk: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(on_disk["permissions"]["allow"], json!(["Bash(git status)"]));
    assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn the_settings_and_mcp_config_files_are_created_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = Tmp::new();
    let fx = Fx::new();
    let settings = write_session_settings(tmp.path(), &fx.req(), DEFAULT_RETRY_LIMIT).unwrap().path;
    let mcp = write_session_mcp_config(tmp.path(), "s-1", &json!({}), DEFAULT_RETRY_LIMIT).unwrap();
    for file in [settings, mcp] {
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600, "{}", file.display());
    }
}

#[test]
fn the_mcp_config_is_compact_json_under_mcp_servers_and_is_replaced_in_place() {
    let tmp = Tmp::new();
    let servers = json!({ "loom": { "url": "http://127.0.0.1:4317/mcp/s-1" } });
    let file = write_session_mcp_config(tmp.path(), "s-1", &servers, DEFAULT_RETRY_LIMIT).unwrap();
    assert_eq!(file, tmp.join("s-1.mcp-config.json"));
    assert_eq!(fs::read_to_string(&file).unwrap(), r#"{"mcpServers":{"loom":{"url":"http://127.0.0.1:4317/mcp/s-1"}}}"#);
    write_session_mcp_config(tmp.path(), "s-1", &json!({}), DEFAULT_RETRY_LIMIT).unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), r#"{"mcpServers":{}}"#);
    assert!(write_session_mcp_config(tmp.path(), "../s", &json!({}), DEFAULT_RETRY_LIMIT).is_err());
}

#[test]
fn the_mcp_config_writes_numbers_and_key_order_as_javascript_stringifies_them() {
    let tmp = Tmp::new();
    let servers = json!({ "s": { "t": 1.0, "big": 1e21, "neg": -0.0, "exp": 1e2 }, "2": "y", "1": "x" });
    let file = write_session_mcp_config(tmp.path(), "s-1", &servers, DEFAULT_RETRY_LIMIT).unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), r#"{"mcpServers":{"1":"x","2":"y","s":{"t":1,"big":1e+21,"neg":0,"exp":100}}}"#);
}

#[test]
fn unlinking_removes_the_files_and_never_fails_for_a_missing_file_or_a_bad_id() {
    let tmp = Tmp::new();
    let fx = Fx::new();
    let settings = write_session_settings(tmp.path(), &fx.req(), DEFAULT_RETRY_LIMIT).unwrap().path;
    let mcp = write_session_mcp_config(tmp.path(), "s-1", &json!({}), DEFAULT_RETRY_LIMIT).unwrap();
    unlink_session_settings(tmp.path(), "s-1");
    unlink_session_mcp_config(tmp.path(), "s-1");
    assert!(!settings.exists() && !mcp.exists());
    unlink_session_settings(tmp.path(), "s-1");
    unlink_session_mcp_config(tmp.path(), "../x");
}

#[test]
fn the_shape_check_names_every_way_the_nesting_can_be_wrong() {
    let cases: [(Value, &str); 8] = [
        (json!([]), "settings.hooks is not an object"),
        (json!({ "Stop": {} }), "Stop: not an array of groups (got object)"),
        (json!({ "Stop": ["x"] }), "Stop[0]: group is not an object"),
        (json!({ "Stop": [{ "matcher": 1, "hooks": [] }] }), "Stop[0]: matcher present but not a string"),
        (json!({ "Stop": [{}] }), "Stop[0]: group.hooks is not an array (got undefined)"),
        (json!({ "Stop": [{ "hooks": "no" }] }), "Stop[0]: group.hooks is not an array (got string)"),
        (
            json!({ "Stop": [{ "hooks": [{ "type": "command" }] }] }),
            "Stop[0].hooks[0]: not { type: \"command\", command: <string> } (got object)",
        ),
        (
            json!({ "Stop": [{ "hooks": [[{ "type": "command", "command": "x" }]] }] }),
            "Stop[0].hooks[0]: not { type: \"command\", command: <string> } (got object)",
        ),
    ];
    for (hooks, expected) in cases {
        assert_eq!(hooks_shape_violations(&hooks), [expected], "{hooks}");
    }
    assert!(hooks_shape_violations(&json!({ "Stop": [{ "matcher": "m", "hooks": [{ "type": "command", "command": "x" }] }] })).is_empty());
}

#[test]
fn a_bad_shape_is_refused_with_the_context_and_every_violation() {
    let err = assert_valid_hooks_shape(&json!({ "Stop": [{}], "Start": 1 }), "ctx").unwrap_err();
    let text = err.to_string();
    assert!(text.starts_with("ctx: generated settings.hooks is invalid"), "{text}");
    assert!(text.contains("Stop[0]: group.hooks is not an array") && text.contains("Start: not an array of groups (got number)"), "{text}");
}

#[test]
fn a_violation_text_never_carries_a_hooks_command_or_token() {
    const SENTINEL: &str = "tok-SENTINEL-9f3a";
    let hooks =
        json!({ "Stop": [{ "hooks": [{ "type": "command", "command": 7, "token": SENTINEL }] }], "Start": [{ "hooks": SENTINEL }] });
    let err = assert_valid_hooks_shape(&hooks, "ctx").unwrap_err();
    assert!(!err.to_string().contains(SENTINEL) && !format!("{err:?}").contains(SENTINEL), "{err}");
    assert!(err.to_string().contains("Stop[0].hooks[0]"), "{err}");
}

#[test]
fn a_relative_hook_script_is_refused_for_the_relay_and_drops_an_advisory_hook() {
    let mut fx = Fx::new();
    fx.scripts.relay = PathBuf::from("hook-relay.mjs");
    assert!(matches!(build_session_settings(&fx.req()), Err(SettingsError::NotAbsolute { .. })));
    let tmp = Tmp::new();
    assert!(write_session_settings(tmp.path(), &fx.req(), DEFAULT_RETRY_LIMIT).is_err());
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0, "nothing is written");
    let mut fx = Fx::new();
    fx.scripts.decision_records = PathBuf::from("rel/decision-records.mjs");
    let built = build_session_settings(&fx.req()).unwrap();
    assert_eq!(built.value["hooks"]["PostToolUse"], json!([]));
    assert_eq!(built.dropped_hooks.len(), 1);
    assert_eq!(built.dropped_hooks[0].hook, "decision-records");
    assert!(built.dropped_hooks[0].reason.contains("not an absolute path"), "{:?}", built.dropped_hooks);
}

#[test]
fn a_refused_value_drops_each_advisory_hook_and_fails_the_relay_and_the_bash_guard_at_every_call_site() {
    let tmp = Tmp::new();
    let repo = tmp.join("repo");
    fs::create_dir_all(repo.join("docs").join("adr")).unwrap();
    let fx = Fx::new();
    let bad_vault = Path::new("/v/a\"b");
    let built = {
        let mut req = fx.req();
        req.vault_path = Some(bad_vault);
        build_session_settings(&req).unwrap()
    };
    assert_eq!(built.dropped_hooks.iter().map(|d| d.hook).collect::<Vec<_>>(), ["vault-lint"]);
    assert_eq!(built.value["hooks"]["PostToolUse"].as_array().unwrap().len(), 1, "the decision-records hook stays");
    let bad_repo = tmp.join("re$po");
    fs::create_dir_all(bad_repo.join("docs").join("adr")).unwrap();
    let mut req = fx.req();
    req.repo_path = Some(&bad_repo);
    req.doc_lint = true;
    let built = build_session_settings(&req).unwrap();
    assert_eq!(built.dropped_hooks.iter().map(|d| d.hook).collect::<Vec<_>>(), ["comment-anchor-lint"]);
    let mut dedupe = Fx::new();
    dedupe.scripts.decision_records_dedupe_dir = PathBuf::from(a("de$dupe"));
    let built = build_session_settings(&dedupe.req()).unwrap();
    assert_eq!(built.dropped_hooks.iter().map(|d| d.hook).collect::<Vec<_>>(), ["decision-records"]);
    let mut req = fx.req();
    req.hook_token = "a b";
    assert!(matches!(build_session_settings(&req), Err(SettingsError::Unquotable(_))), "the relay fails closed");
    let mut guarded = Fx::new();
    guarded.scripts.bash_loom_home_guard = PathBuf::from(a("gu$ard.mjs"));
    let mut req = guarded.req();
    req.guard_loom_home_from_bash = Some(Path::new("/home/me/.loom"));
    assert!(matches!(build_session_settings(&req), Err(SettingsError::Unquotable(_))), "the Bash guard fails closed");
}

#[cfg(unix)]
#[test]
fn a_path_that_is_not_utf8_is_refused_never_written_as_a_different_path() {
    use std::os::unix::ffi::OsStrExt;
    let bad = Path::new(std::ffi::OsStr::from_bytes(b"/v/caf\xE9"));
    let fx = Fx::new();
    let mut req = fx.req();
    req.vault_path = Some(bad);
    let built = build_session_settings(&req).unwrap();
    assert_eq!(built.dropped_hooks.len(), 1);
    assert!(built.dropped_hooks[0].reason.contains("not valid UTF-8"));
    let mut relay = Fx::new();
    relay.scripts.relay = PathBuf::from(std::ffi::OsStr::from_bytes(b"/a/caf\xE9.mjs"));
    assert!(matches!(build_session_settings(&relay.req()), Err(SettingsError::NotUtf8 { .. })));
    let mut req = fx.req();
    req.guard_loom_home_from_bash = Some(bad);
    assert!(matches!(build_session_settings(&req), Err(SettingsError::NotUtf8 { .. })));
}

#[test]
fn a_config_has_a_secret_when_a_servers_env_or_headers_block_holds_a_non_empty_string() {
    let has = |servers: Value| mcp_config_has_secret(&servers);
    assert!(has(json!({ "a": { "env": { "K": "v" } } })));
    assert!(has(json!({ "a": { "headers": { "Authorization": "Bearer t" } } })), "a header-only map counts");
    assert!(has(json!({ "a": { "env": { "K": "" } }, "b": { "headers": { "H": "x" } } })), "any server counts");
    assert!(!has(json!({ "a": { "env": { "K": "" }, "headers": { "H": "" } } })), "empty values do not count");
    assert!(!has(json!({ "a": { "type": "http", "url": "http://127.0.0.1:1/mcp/s" } })));
    assert!(!has(json!({ "a": { "url": "secret-looking" }, "env": { "K": "v" } })), "only a server's own blocks are read");
    assert!(!has(json!({})) && !has(Value::Null));
}

#[test]
fn the_secrets_are_the_js_string_of_every_truthy_value_in_each_servers_env_then_headers() {
    let servers = json!({
        "a": { "headers": { "H": "h1" }, "env": { "K": "k1", "E": "", "N": 7, "Z": 0, "T": true, "F": false, "L": null } },
        "b": { "env": { "K": "k2" }, "url": "not-a-secret" },
    });
    assert_eq!(collect_mcp_env_secrets(&servers), ["k1", "7", "true", "h1", "k2"]);
    assert!(collect_mcp_env_secrets(&json!({})).is_empty() && collect_mcp_env_secrets(&Value::Null).is_empty());
}

#[test]
fn a_truthy_value_where_an_object_is_expected_fails_closed_as_a_secret() {
    let collected = |servers: Value| collect_mcp_env_secrets(&servers);
    assert_eq!(collected(json!({ "a": { "headers": ["Bearer t"] } })), ["Bearer t"], "a headers array");
    assert_eq!(collected(json!({ "a": { "env": "token" } })), ["token"], "a string block");
    assert_eq!(collected(json!({ "a": { "env": 5 } })), ["5"], "a number block");
    assert_eq!(collected(json!({ "a": "text" })), ["text"], "a string server");
    assert_eq!(collected(json!(["x"])), ["x"], "an array of servers");
    assert_eq!(collected(json!("whole")), ["whole"], "a string map");
    assert!(mcp_config_has_secret(&json!({ "a": { "headers": ["Bearer t"] } })));
    assert!(collected(json!({ "a": { "env": "", "headers": [] } })).is_empty(), "an empty string and an empty array hold nothing");
}

#[test]
fn a_secret_is_any_truthy_value_not_only_a_string() {
    let has = |value: Value| mcp_config_has_secret(&json!({ "a": { "env": { "K": value } } }));
    for truthy in [json!(1), json!(-1), json!(true), json!([]), json!({}), json!("x")] {
        assert!(has(truthy.clone()), "{truthy} is truthy in the reference's `if (v)`");
    }
    for falsy in [json!(0), json!(false), json!(null), json!("")] {
        assert!(!has(falsy.clone()), "{falsy} is falsy");
    }
}

#[test]
fn the_mcp_token_rides_the_environment_on_windows_only() {
    assert!(mcp_token_rides_env(EnvPlatform::Windows));
    assert!(!mcp_token_rides_env(EnvPlatform::Posix));
}
