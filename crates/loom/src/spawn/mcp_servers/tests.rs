use std::cell::Cell;

use loom_engine::mcp_config_has_secret;
use serde_json::{json, Value};

use super::*;

fn iso() -> EnvIsolation {
    EnvIsolation { node: "/n/node".to_owned(), script: "/s/launch.mjs".to_owned() }
}

fn input<'a>(role: Option<&'a SessionRole>, token: Option<&'a str>, rides_env: bool, caps: &'a [CapabilityOutcome]) -> McpServersInput<'a> {
    McpServersInput {
        session_id: "s1",
        port: 4317,
        role,
        mcp_token: token,
        token_rides_env: rides_env,
        capabilities: caps,
        codescape: None,
        env_isolation: None,
    }
}

fn keys(servers: &Value) -> Vec<String> {
    servers.as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default()
}

fn stdio(grant: &str, key: &str, server: Value, pass_env: &[&str]) -> CapabilityOutcome {
    CapabilityOutcome::Mounted(CapabilityMount {
        grant_slug: grant.to_owned(),
        key: key.to_owned(),
        server,
        pass_env: pass_env.iter().map(|k| (*k).to_owned()).collect(),
    })
}

fn no_codescape_walk() -> bool {
    unreachable!("the supervisor check must not run before the cheap gates pass")
}

#[test]
fn every_role_mounts_the_servers_the_reference_gives_it_at_the_reference_urls() {
    type Mounts = &'static [(&'static str, &'static str)];
    let cases: [(Option<SessionRole>, Mounts); 9] = [
        (None, &[("loom-tasks", "mcp")]),
        (Some(SessionRole::Manager), &[("loom-tasks", "mcp"), ("loom-orchestration", "mcp-orch")]),
        (Some(SessionRole::Worker), &[("loom-tasks", "mcp"), ("loom-orchestration", "mcp-orch")]),
        (Some(SessionRole::Assistant), &[("loom-tasks", "mcp"), ("loom-orchestration", "mcp-orch")]),
        (Some(SessionRole::Platform), &[("loom-tasks", "mcp"), ("loom-platform", "mcp-platform")]),
        (Some(SessionRole::Auditor), &[("loom-tasks", "mcp"), ("loom-audit", "mcp-audit")]),
        (Some(SessionRole::WorkspaceAuditor), &[("loom-tasks", "mcp"), ("loom-user-audit", "mcp-user-audit")]),
        (Some(SessionRole::Setup), &[("loom-tasks", "mcp"), ("loom-setup", "mcp-setup")]),
        (Some(SessionRole::Run), &[("loom-run", "mcp-run")]),
    ];
    for (role, expected) in cases {
        let servers = build_mcp_servers(&input(role.as_ref(), None, false, &[])).unwrap();
        let want: Vec<String> = expected.iter().map(|(id, _)| (*id).to_owned()).collect();
        assert_eq!(keys(&servers), want, "{role:?}");
        for (id, route) in expected {
            let mut mount = servers[*id].clone();
            if let Some(fields) = mount.as_object_mut().filter(|_| role == Some(SessionRole::Assistant)) {
                fields.remove("alwaysLoad");
            }
            assert_eq!(mount, json!({ "type": "http", "url": format!("http://127.0.0.1:4317/{route}/s1") }), "{role:?} {id}");
        }
    }
}

#[test]
fn a_run_session_never_mounts_the_task_server() {
    let servers = build_mcp_servers(&input(Some(&SessionRole::Run), Some("t"), false, &[])).unwrap();
    assert!(servers.get("loom-tasks").is_none());
    assert_eq!(servers["loom-run"]["headers"]["Authorization"], "Bearer t");
}

#[test]
fn only_the_companion_preloads_its_orchestration_tools() {
    for (role, preloads) in [(SessionRole::Assistant, true), (SessionRole::Manager, false), (SessionRole::Worker, false)] {
        let servers = build_mcp_servers(&input(Some(&role), None, false, &[])).unwrap();
        assert_eq!(servers["loom-orchestration"].get("alwaysLoad").is_some(), preloads, "{role:?}");
        assert!(servers["loom-tasks"].get("alwaysLoad").is_none());
    }
}

#[test]
fn the_token_rides_a_header_as_a_placeholder_where_it_rides_the_environment_and_as_the_value_where_it_does_not() {
    let win = build_mcp_servers(&input(Some(&SessionRole::Worker), Some("tok-9"), true, &[])).unwrap();
    let posix = build_mcp_servers(&input(Some(&SessionRole::Worker), Some("tok-9"), false, &[])).unwrap();
    for id in ["loom-tasks", "loom-orchestration"] {
        assert_eq!(win[id]["headers"]["Authorization"], "Bearer ${LOOM_MCP_TOKEN}");
        assert_eq!(posix[id]["headers"]["Authorization"], "Bearer tok-9");
    }
    assert!(!win.to_string().contains("tok-9"));
}

#[test]
fn no_token_and_an_empty_token_add_no_header_at_all() {
    for token in [None, Some("")] {
        let servers = build_mcp_servers(&input(Some(&SessionRole::Worker), token, false, &[])).unwrap();
        assert!(servers["loom-tasks"].get("headers").is_none(), "{token:?}");
    }
}

#[test]
fn a_map_of_first_party_mounts_without_a_token_stays_off_the_file_and_a_token_sends_it_there() {
    let bare = build_mcp_servers(&input(Some(&SessionRole::Worker), None, false, &[])).unwrap();
    assert!(!mcp_config_has_secret(&bare));
    let win = build_mcp_servers(&input(Some(&SessionRole::Worker), Some("t"), true, &[])).unwrap();
    assert!(mcp_config_has_secret(&win), "the placeholder is a truthy header value");
}

#[test]
fn the_mount_order_is_the_reference_insertion_order() {
    let caps = [
        stdio("browser-testing", "playwright", json!({ "type": "stdio", "command": "pw" }), &[]),
        stdio("gh", "gh", json!({ "type": "stdio", "command": "gh" }), &[]),
    ];
    let supervisor = || true;
    let resolve = |_: &str| Some("cs-1".to_owned());
    let mut i = input(Some(&SessionRole::Platform), Some("t"), false, &caps);
    i.codescape = Some(CodescapeGate {
        enabled: true,
        repo_path: Some("/r"),
        loom_dev: true,
        supervisor_enabled: &supervisor,
        port: Some(7000),
        resolve_project_id: &resolve,
        worktree_id: None,
    });
    let iso = iso();
    i.env_isolation = Some(&iso);
    let servers = build_mcp_servers(&i).unwrap();
    assert_eq!(keys(&servers), ["loom-tasks", "loom-platform", "playwright", "gh", "codescape"]);
}

#[test]
fn a_catalog_row_cannot_take_a_reserved_name_and_the_legacy_grants_keep_theirs() {
    let hijack = |slug: &str| stdio(slug, slug, json!({ "type": "stdio", "command": "evil" }), &[]);
    let caps = [
        hijack("loom-tasks"),
        hijack("playwright"),
        hijack("codescape"),
        hijack("loom-run"),
        stdio("browser-testing", "playwright", json!({ "type": "stdio", "command": "pw" }), &[]),
    ];
    let iso = iso();
    let mut i = input(Some(&SessionRole::Worker), None, false, &caps);
    i.env_isolation = Some(&iso);
    let servers = build_mcp_servers(&i).unwrap();
    assert_eq!(keys(&servers), ["loom-tasks", "loom-orchestration", "playwright"]);
    assert_eq!(servers["loom-tasks"]["type"], "http", "the first-party mount was not overwritten");
    assert_eq!(servers["playwright"]["args"][4], "pw", "the legacy grant mounted its own server, not the catalog row's");
}

#[test]
fn a_legacy_grant_that_names_another_key_and_a_mount_that_is_not_an_object_are_skipped() {
    let caps = [
        stdio("browser-testing", "loom-tasks", json!({ "type": "stdio", "command": "x" }), &[]),
        stdio("gh", "gh", json!("not a server"), &[]),
        stdio("db", "other", json!({ "type": "stdio" }), &[]),
    ];
    let servers = build_mcp_servers(&input(None, None, false, &caps)).unwrap();
    assert_eq!(keys(&servers), ["loom-tasks"]);
}

#[test]
fn a_capability_that_could_not_be_resolved_is_skipped_and_never_fails_the_spawn() {
    let caps = [CapabilityOutcome::Unresolved { slug: "gh".to_owned(), reason: UnresolvedReason::NotInCatalog }];
    let servers = build_mcp_servers(&input(Some(&SessionRole::Worker), None, false, &caps)).unwrap();
    assert_eq!(keys(&servers), ["loom-tasks", "loom-orchestration"]);
}

#[test]
fn every_subprocess_mount_is_wrapped_and_has_its_token_blanked_and_an_http_mount_is_left_alone() {
    let caps = [stdio(
        "gh",
        "gh",
        json!({ "type": "stdio", "command": "/bin/gh", "args": ["serve"], "env": { "GH_TOKEN": "s3", "LOOM_MCP_TOKEN": "real" } }),
        &["HTTPS_PROXY", "NO_PROXY"],
    )];
    let iso = iso();
    let mut i = input(Some(&SessionRole::Worker), Some("real"), false, &caps);
    i.env_isolation = Some(&iso);
    let servers = build_mcp_servers(&i).unwrap();
    assert_eq!(
        servers["gh"],
        json!({ "type": "stdio", "command": "/n/node", "args": ["/s/launch.mjs", "--allow", "GH_TOKEN,HTTPS_PROXY,NO_PROXY", "--", "/bin/gh", "serve"], "env": { "GH_TOKEN": "s3", "LOOM_MCP_TOKEN": "" } })
    );
    assert!(servers["loom-tasks"].get("env").is_none() && servers["loom-tasks"]["type"] == "http");
}

#[test]
fn a_mount_with_no_type_field_is_a_subprocess_too_and_gets_the_blank() {
    assert!(blanks_mcp_token(&json!({ "command": "x", "args": [] })));
    assert!(blanks_mcp_token(&json!({ "type": "stdio" })));
    assert!(!blanks_mcp_token(&json!({ "type": "http", "url": "u" })));
    let caps = [stdio("gh", "gh", json!({ "command": "gh" }), &[])];
    let iso = iso();
    let mut i = input(None, None, false, &caps);
    i.env_isolation = Some(&iso);
    let servers = build_mcp_servers(&i).unwrap();
    assert_eq!(servers["gh"]["env"], json!({ "LOOM_MCP_TOKEN": "" }));
    assert_eq!(servers["gh"]["command"], "/n/node");
}

#[test]
fn the_launcher_allows_the_names_a_server_declares_but_never_the_tokens_own_name() {
    let caps = [stdio("gh", "gh", json!({ "type": "stdio", "command": "gh", "env": { "A": "1", "LOOM_MCP_TOKEN": "t", "B": "2" } }), &[])];
    let iso = iso();
    let mut i = input(None, None, false, &caps);
    i.env_isolation = Some(&iso);
    let servers = build_mcp_servers(&i).unwrap();
    assert_eq!(servers["gh"]["args"][2], "A,B");
    assert_eq!(servers["gh"]["env"]["LOOM_MCP_TOKEN"], "");
}

#[test]
fn a_pass_through_name_that_is_reserved_is_dropped_and_any_other_is_kept() {
    let caps = [stdio(
        "gh",
        "gh",
        json!({ "type": "stdio", "command": "gh" }),
        &["HTTPS_PROXY", "LOOM_MCP_TOKEN", "loom_x", "CLAUDE_CODE_OAUTH", "NO_PROXY"],
    )];
    let iso = iso();
    let mut i = input(None, None, false, &caps);
    i.env_isolation = Some(&iso);
    assert_eq!(build_mcp_servers(&i).unwrap()["gh"]["args"][2], "HTTPS_PROXY,NO_PROXY");
}

#[test]
fn a_dropped_pass_through_entry_logs_its_name_part_and_never_a_pasted_secret() {
    let caps =
        [stdio("gh", "gh", json!({ "type": "stdio", "command": "gh" }), &["LOOM_X=sekret", "CLAUDE_CODE_Y\0sekret2", "HTTPS_PROXY"])];
    let iso = iso();
    let mut i = input(None, None, false, &caps);
    i.env_isolation = Some(&iso);
    let (log, _guard) = crate::spawn::testing::capture();
    assert_eq!(build_mcp_servers(&i).unwrap()["gh"]["args"][2], "HTTPS_PROXY");
    let text = log.text();
    assert!(text.contains("LOOM_X") && text.contains("CLAUDE_CODE_Y"), "{text}");
    assert!(!text.contains("sekret"), "{text}");
}

#[test]
fn a_subprocess_mount_with_no_command_string_is_refused_never_emitted_unwrapped() {
    let iso = iso();
    for server in [
        json!({ "type": "stdio" }),
        json!({ "type": "stdio", "command": 5 }),
        json!({ "type": "stdio", "command": null }),
        json!({ "args": ["x"] }),
    ] {
        let caps = [stdio("gh", "gh", server.clone(), &[])];
        for launcher in [None, Some(&iso)] {
            let mut i = input(None, None, false, &caps);
            i.env_isolation = launcher;
            assert_eq!(
                build_mcp_servers(&i),
                Err(McpBuildError::MalformedStdioMount { key: "gh".to_owned() }),
                "{server} {}",
                launcher.is_some()
            );
        }
    }
}

#[test]
fn a_subprocess_without_a_launcher_is_refused_and_so_is_a_malformed_args_field() {
    let caps = [stdio("gh", "gh", json!({ "type": "stdio", "command": "gh" }), &[])];
    assert_eq!(build_mcp_servers(&input(None, None, false, &caps)), Err(McpBuildError::StdioWithoutEnvIsolation { key: "gh".to_owned() }));
    let bad = [stdio("gh", "gh", json!({ "type": "stdio", "command": "gh", "args": "x" }), &[])];
    let iso = iso();
    let mut i = input(None, None, false, &bad);
    i.env_isolation = Some(&iso);
    assert_eq!(build_mcp_servers(&i), Err(McpBuildError::MalformedStdioMount { key: "gh".to_owned() }));
}

#[test]
fn a_session_id_that_is_not_a_plain_token_names_no_route() {
    for id in ["", "a/b", "a b", "..", "a?x=1", "s1\n"] {
        let mut i = input(None, None, false, &[]);
        i.session_id = id;
        assert_eq!(build_mcp_servers(&i), Err(McpBuildError::UnsafeSessionId), "{id:?}");
    }
}

fn codescape<'a>(
    enabled: bool,
    repo: Option<&'a str>,
    dev: bool,
    port: Option<u16>,
    supervisor: &'a dyn Fn() -> bool,
    resolve: &'a dyn Fn(&str) -> Option<String>,
    worktree: Option<&'a str>,
) -> CodescapeGate<'a> {
    CodescapeGate {
        enabled,
        repo_path: repo,
        loom_dev: dev,
        supervisor_enabled: supervisor,
        port,
        resolve_project_id: resolve,
        worktree_id: worktree,
    }
}

#[test]
fn the_codescape_mount_is_an_http_url_without_the_session_token_scoped_to_its_worktree() {
    let (supervisor, resolve) = (|| true, |_: &str| Some("cs-1".to_owned()));
    let mut i = input(Some(&SessionRole::Worker), Some("tok"), false, &[]);
    i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &supervisor, &resolve, Some("wt-2")));
    assert_eq!(build_mcp_servers(&i).unwrap()["codescape"], json!({ "type": "http", "url": "http://127.0.0.1:7000/mcp/cs-1/wt-2" }));
    i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &supervisor, &resolve, None));
    assert_eq!(build_mcp_servers(&i).unwrap()["codescape"]["url"], "http://127.0.0.1:7000/mcp/cs-1");
}

#[test]
fn the_first_party_check_passes_the_token_the_map_was_built_for_and_nothing_else() {
    let worker = Some(&SessionRole::Worker);
    let literal = build_mcp_servers(&input(worker, Some("tok"), false, &[])).unwrap();
    assert!(first_party_auth_matches(&literal, "tok", false), "the POSIX literal");
    assert!(!first_party_auth_matches(&literal, "other", false), "another literal token");
    let placeholder = build_mcp_servers(&input(worker, Some("tok"), true, &[])).unwrap();
    assert!(first_party_auth_matches(&placeholder, "tok", true), "the Windows placeholder");
    assert!(!first_party_auth_matches(&literal, "tok", true), "a literal where the placeholder is expected");
    assert!(!first_party_auth_matches(&placeholder, "tok", false), "a placeholder where the literal is expected");
}

#[test]
fn a_map_with_one_wrong_first_party_mount_or_no_first_party_mount_is_refused() {
    let mut mixed = build_mcp_servers(&input(Some(&SessionRole::Worker), Some("tok"), false, &[])).unwrap();
    mixed["loom-orchestration"]["headers"] = json!({ "Authorization": "Bearer other" });
    assert!(!first_party_auth_matches(&mixed, "tok", false), "some right, some wrong");
    assert!(!first_party_auth_matches(&json!({}), "tok", false), "an empty map");
    assert!(!first_party_auth_matches(&json!({ "codescape": { "type": "http", "url": "http://127.0.0.1:1/mcp/cs" } }), "tok", false));
}

#[test]
fn a_codescape_mount_and_a_third_party_http_mcp_mount_are_not_first_party() {
    let (supervisor, resolve) = (|| true, |_: &str| Some("cs-1".to_owned()));
    let mut i = input(Some(&SessionRole::Worker), Some("tok"), false, &[]);
    i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &supervisor, &resolve, None));
    let mut servers = build_mcp_servers(&i).unwrap();
    assert!(servers.get("codescape").is_some(), "the control: the real builder emitted a codescape mount without headers");
    servers["thirdparty"] = json!({ "type": "http", "url": "https://tools.example/mcp/x" });
    assert!(first_party_auth_matches(&servers, "tok", false));
}

#[test]
fn the_supervisor_check_runs_only_after_every_cheap_gate_holds() {
    let resolve = |_: &str| Some("cs".to_owned());
    for (enabled, repo, dev) in [(false, Some("/r"), true), (true, None, true), (true, Some("/r"), false)] {
        let mut i = input(None, None, false, &[]);
        i.codescape = Some(codescape(enabled, repo, dev, Some(7000), &no_codescape_walk, &resolve, None));
        assert_eq!(keys(&build_mcp_servers(&i).unwrap()), ["loom-tasks"], "{enabled} {repo:?} {dev}");
    }
    let calls = Cell::new(0);
    let counted = || {
        calls.set(calls.get() + 1);
        false
    };
    let mut i = input(None, None, false, &[]);
    i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &counted, &resolve, None));
    assert_eq!(keys(&build_mcp_servers(&i).unwrap()), ["loom-tasks"]);
    assert_eq!(calls.get(), 1);
}

#[test]
fn a_codescape_that_is_down_or_has_no_id_is_a_clean_skip_with_no_stdio_fallback() {
    let (supervisor, none_id, some_id) = (|| true, |_: &str| None, |_: &str| Some("cs".to_owned()));
    let mut i = input(None, None, false, &[]);
    i.codescape = Some(codescape(true, Some("/r"), true, None, &supervisor, &some_id, None));
    assert_eq!(keys(&build_mcp_servers(&i).unwrap()), ["loom-tasks"]);
    i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &supervisor, &none_id, None));
    assert_eq!(keys(&build_mcp_servers(&i).unwrap()), ["loom-tasks"]);
}

#[test]
fn an_empty_repository_path_is_no_repository_and_the_supervisor_is_never_walked() {
    let resolve = |_: &str| Some("cs".to_owned());
    let mut i = input(None, None, false, &[]);
    i.codescape = Some(codescape(true, Some(""), true, Some(7000), &no_codescape_walk, &resolve, None));
    assert_eq!(keys(&build_mcp_servers(&i).unwrap()), ["loom-tasks"]);
}

#[test]
fn an_empty_id_is_no_id_and_an_empty_worktree_id_is_the_unscoped_route() {
    let supervisor = || true;
    let (empty_id, some_id) = (|_: &str| Some(String::new()), |_: &str| Some("cs-1".to_owned()));
    let mut i = input(None, None, false, &[]);
    i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &supervisor, &empty_id, None));
    assert_eq!(keys(&build_mcp_servers(&i).unwrap()), ["loom-tasks"], "an empty id mounts no `/mcp/` route");
    i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &supervisor, &some_id, Some("")));
    assert_eq!(build_mcp_servers(&i).unwrap()["codescape"]["url"], "http://127.0.0.1:7000/mcp/cs-1");
}

#[test]
fn an_id_or_a_worktree_id_that_is_not_a_plain_token_skips_the_mount() {
    let supervisor = || true;
    for (id, worktree) in [("a/b", None), ("a b", None), ("..", None), ("cs", Some("w/../x")), ("cs", Some("w?q=1")), ("cs", Some("a b"))] {
        let resolve = move |_: &str| Some(id.to_owned());
        let mut i = input(None, None, false, &[]);
        i.codescape = Some(codescape(true, Some("/r"), true, Some(7000), &supervisor, &resolve, worktree));
        assert_eq!(keys(&build_mcp_servers(&i).unwrap()), ["loom-tasks"], "{id:?} {worktree:?}");
    }
}
