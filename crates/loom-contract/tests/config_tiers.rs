//! The config tiers, key class by key class. Three callers write project config and each sees a different set of keys:
//! - the human REST PATCH validates with the full schema (`validate_project_config_override`);
//! - an agent write path validates with the agent schema (`validate_agent_project_config_override`), which omits or rejects the human-only keys;
//! - the elevated Platform Lead validates with the FULL schema and is held off the few keys that stay human-only even for it by
//!   `lead_refusal` (the three lists), so for the Lead the refusal, not the schema, is the wall.

use std::collections::HashSet;

use loom_contract::config::lead_guard::{lead_refusal, LeadWrite};
use loom_contract::config::platform_schema::{
    platform_config_remote_access_keys, platform_config_top_level_keys, validate_platform_config_override, validate_platform_config_patch,
};
use loom_contract::config::project_schema::{
    agent_config_top_level_keys, config_top_level_keys, validate_agent_project_config_override, validate_project_config_override,
    HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS, HUMAN_ONLY_PROJECT_CONFIG_KEYS, NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS,
};
use loom_contract::config::schema::Env;
use serde_json::{json, Value};

fn env() -> Env {
    Env { daemon_port: 4317, home: "/home/u".into(), windows: false }
}

fn human(v: &Value) -> Result<Value, String> {
    validate_project_config_override(v, None, &env())
}

fn agent(v: &Value) -> Result<Value, String> {
    validate_agent_project_config_override(v, &env())
}

/// The Lead's whole pipeline for a merge write: its refusal first, then the full schema.
fn lead(v: &Value) -> Result<Value, String> {
    match lead_refusal(&LeadWrite { config: Some(v), stored: &json!({}), unset: &[], replace: false }) {
        Some(refusal) => Err(refusal),
        None => human(v),
    }
}

fn unrecognized(r: Result<Value, String>, key: &str) -> bool {
    r.is_err_and(|e| e.contains(&format!("Unrecognized key: \"{key}\"")))
}

fn nest(path: &str, value: Value) -> Value {
    path.rsplit('.').fold(value, |inner, seg| json!({ seg: inner }))
}

/// Keys only a human or the elevated Lead may write: host-exec, exfiltration and host-path capable.
fn lead_settable_host_keys() -> Vec<(&'static str, Value)> {
    vec![
        ("orchestration.gateCommand", json!("pnpm test")),
        ("orchestration.gateCommandTimeoutMs", json!(5000)),
        ("orchestration.ungatedLandingCheckCommand", json!("pnpm check")),
        ("orchestration.ungatedLandingCheckTimeoutMs", json!(5000)),
        ("orchestration.kickoffPlanFile", json!("docs/PLAN.md")),
        ("orchestration.deployCommand", json!("pnpm deploy")),
        ("orchestration.deployCommandTimeoutMs", json!(5000)),
        ("orchestration.alertWebhook", json!({"url": "https://hooks.example/x", "events": ["a"]})),
        ("orchestration.alertWebhookTimeoutMs", json!(5000)),
        ("sessionEnv", json!({"TOKEN": "secret"})),
        ("python.interpreterPath", json!("/usr/bin/python3")),
        ("obsidian.path", json!("/opt/obsidian")),
    ]
}

/// Keys that stay human-only even for the Lead: governors the governed party must not loosen, and the default harness.
fn human_only_even_for_the_lead() -> Vec<(&'static str, Value)> {
    vec![
        ("harness", json!({"default": "codex"})),
        ("permission.startupModeCycles", json!(3)),
        ("orchestration.mergeGate", json!("off")),
        ("orchestration.mergeGateInterval", json!(5)),
        ("orchestration.commitTrailers", json!("off")),
        ("orchestration.commitLogBody", json!("off")),
        ("orchestration.cardPolicies", json!([])),
        ("orchestration.tasklessGuardedPaths", json!(["a/**"])),
        ("orchestration.maxNoticesPerHour", json!(10)),
        ("orchestration.attachmentMaxBytes", json!(1000)),
        ("orchestration.attachmentMaxCount", json!(3)),
    ]
}

fn agent_settable() -> Vec<(&'static str, Value)> {
    vec![
        ("docLint", json!(true)),
        ("codescape.enabled", json!(true)),
        ("obsidian.autoStart", json!(true)),
        ("memory.topK", json!(5)),
        ("pty.cols", json!(100)),
        ("permission.allow", json!(["Bash(ls)"])),
        ("permission.deny", json!(["Bash(rm)"])),
        ("permission.mode", json!("acceptEdits")),
        ("orchestration.maxConcurrentWorkers", json!(3)),
        ("orchestration.recycleAtContextRatio", json!(0.5)),
        ("orchestration.resumeDocFilename", json!("resume.md")),
        ("orchestration.rotationMarkers", json!([{"token": "T"}])),
        ("orchestration.crashRecoveryMaxAttempts", json!(2)),
        ("kanbanColumns", json!([{"key": "a", "label": "A", "role": "defaultLanding"}, {"key": "z", "label": "Z", "role": "terminal"}])),
    ]
}

#[test]
fn the_human_schema_accepts_every_key_class() {
    for (path, value) in lead_settable_host_keys().into_iter().chain(human_only_even_for_the_lead()).chain(agent_settable()) {
        assert!(human(&nest(path, value)).is_ok(), "the human path must accept {path}");
    }
}

#[test]
fn an_agent_write_path_refuses_every_human_only_key_as_unrecognized() {
    for (path, value) in lead_settable_host_keys().into_iter().chain(human_only_even_for_the_lead()) {
        let leaf = path.rsplit('.').next().unwrap_or(path);
        assert!(unrecognized(agent(&nest(path, value)), leaf), "the agent path must refuse {path}");
    }
}

#[test]
fn an_agent_write_path_accepts_the_benign_keys() {
    for (path, value) in agent_settable() {
        assert!(agent(&nest(path, value)).is_ok(), "the agent path must accept {path}");
    }
}

#[test]
fn an_agent_may_only_write_the_accept_edits_permission_mode() {
    for mode in ["default", "plan", "bypassPermissions"] {
        let err = agent(&json!({"permission": {"mode": mode}})).unwrap_err();
        assert_eq!(err, format!("permission.mode \"{mode}\" is human-only; agents may set only \"acceptEdits\""));
        assert!(human(&json!({"permission": {"mode": mode}})).is_ok());
    }
    assert!(agent(&json!({"permission": {"mode": "acceptEdits"}})).is_ok());
}

#[test]
fn the_platform_blob_has_no_agent_variant() {
    for key in platform_config_top_level_keys() {
        assert!(unrecognized(agent(&json!({ key: {} })), key), "{key} must not be an agent-writable project key");
    }
}

#[test]
fn the_elevated_lead_may_set_the_host_keys_and_is_refused_the_governors_and_the_harness() {
    for (path, value) in lead_settable_host_keys() {
        assert_eq!(lead(&nest(path, value)).err(), None, "the Lead must be able to set {path}");
    }
    for (path, value) in human_only_even_for_the_lead() {
        let refusal = lead(&nest(path, value)).unwrap_err();
        assert!(refusal.starts_with(&format!("invalid config: {path} may not be set via an agent MCP tool")), "{path}: {refusal}");
    }
    for (path, value) in agent_settable() {
        assert_eq!(lead(&nest(path, value)).err(), None, "the Lead must be able to set {path}");
    }
}

#[test]
fn every_refused_key_is_listed_and_every_listed_key_is_refused() {
    let refused: HashSet<&str> = human_only_even_for_the_lead().into_iter().map(|(p, _)| p).collect();
    let listed: HashSet<&str> = HUMAN_ONLY_PROJECT_CONFIG_KEYS.iter().chain(HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS).copied().collect();
    for k in &listed {
        assert!(refused.contains(k), "{k} is listed but this test does not exercise it");
    }
    for k in NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS {
        assert!(lead_settable_host_keys().iter().any(|(p, _)| p == k), "{k} must be a key the Lead may set but not clear");
    }
}

#[test]
fn the_current_plan_path_is_validated_syntactically_on_the_human_and_lead_paths_and_cleared_by_an_empty_string() {
    let set = |v: Value| json!({"orchestration": {"kickoffPlanFile": v}});
    for write in [human, lead] {
        assert_eq!(write(&set(json!("docs/PLAN.md"))).unwrap(), set(json!("docs/PLAN.md")));
        assert_eq!(write(&set(json!(""))).unwrap(), set(json!("")), "an empty string is how a clear lands");
        for (bad, message) in [
            ("../x.md", "kickoffPlanFile must not contain a `..` segment"),
            ("/etc/passwd", "kickoffPlanFile must be repo-relative (an absolute or drive-qualified path is not allowed)"),
            ("C:x", "kickoffPlanFile must be repo-relative (an absolute or drive-qualified path is not allowed)"),
            (".git/config", "kickoffPlanFile must not point into the .git directory"),
            (" a.md", "kickoffPlanFile must be a non-blank path without leading/trailing whitespace"),
            ("a]b", "kickoffPlanFile must not contain control, invisible/bidi format or ` \u{b7} ` characters, or a `]`"),
            ("a\u{feff}b", "kickoffPlanFile must not contain control, invisible/bidi format or ` \u{b7} ` characters, or a `]`"),
        ] {
            let err = write(&set(json!(bad))).unwrap_err();
            assert!(err.contains(message), "{bad:?}: {err}");
        }
        assert!(write(&set(json!(5))).is_err(), "a non-string is refused");
    }
    assert!(NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS.iter().all(|k| *k != "orchestration.kickoffPlanFile"), "the Lead may clear it");
    assert!(HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS.iter().all(|k| *k != "orchestration.kickoffPlanFile"), "the Lead may set it");
    assert!(unrecognized(agent(&set(json!("docs/PLAN.md"))), "kickoffPlanFile"), "an agent write is refused");
    assert!(unrecognized(agent(&set(json!(""))), "kickoffPlanFile"), "even an empty value is refused to an agent");
}

#[test]
fn the_session_env_rules_hold_on_the_human_path() {
    let with = |env: Value| human(&json!({"sessionEnv": env}));
    assert!(with(json!({"A.B": "x"})).unwrap_err().contains("contains \".\""));
    let prior: HashSet<String> = ["A.B".to_owned()].into();
    let rotate = validate_project_config_override(&json!({"sessionEnv": {"A.B": "new"}}), Some(&prior), &env());
    assert!(rotate.is_ok(), "an already stored dotted name may still have its value rotated");
    let added = validate_project_config_override(&json!({"sessionEnv": {"C.D": "x"}}), Some(&prior), &env());
    assert!(added.is_err(), "a new dotted name is refused");
    assert!(with(json!({"CLAUDE_CONFIG_DIR": "x"})).unwrap_err().contains("may not be set to CLAUDE_CONFIG_DIR"));
    let lowercase = json!({"sessionEnv": {"claude_config_dir": "x"}});
    assert!(validate_project_config_override(&lowercase, None, &env()).is_ok(), "POSIX env names are case-sensitive");
    let windows = Env { windows: true, ..env() };
    assert!(validate_project_config_override(&lowercase, None, &windows).is_err(), "Windows env names are not");
}

#[test]
fn a_session_env_key_naming_a_human_only_opt_in_is_refused_in_every_case_on_every_platform_with_the_references_text() {
    let with = |key: &str| validate_project_config_override(&json!({"sessionEnv": {key: "1"}}), None, &env());
    let text = |key: &str, named: &str| {
        format!("sessionEnv key \"{key}\" may not be set — {named} is a human-only daemon-launch control that is never forwarded into agent sessions")
    };
    for key in ["LOOM_ALLOW_REAL_HOME_IN_SESSION", "loom_allow_real_home_in_session", "Loom_Allow_Real_Home_In_Session"] {
        assert_eq!(with(key).unwrap_err(), text(key, "LOOM_ALLOW_REAL_HOME_IN_SESSION"));
    }
    for key in ["LOOM_ALLOW_UNSAFE_DENY_ROOTS", "loom_allow_unsafe_deny_roots"] {
        assert_eq!(with(key).unwrap_err(), text(key, "LOOM_ALLOW_UNSAFE_DENY_ROOTS"));
    }
    let both = json!({"sessionEnv": {"loom_allow_unsafe_deny_roots": "1", "LOOM_ALLOW_REAL_HOME_IN_SESSION": "1"}});
    assert!(
        validate_project_config_override(&both, None, &env()).unwrap_err().contains("\"loom_allow_unsafe_deny_roots\" may not be set"),
        "the first in key order wins"
    );
    let dotted = json!({"sessionEnv": {"A.B": "x", "LOOM_ALLOW_UNSAFE_DENY_ROOTS": "1"}});
    assert!(
        validate_project_config_override(&dotted, None, &env()).unwrap_err().contains("contains \".\""),
        "the dotted check comes first"
    );
    assert!(with("LOOM_ALLOW_UNSAFE_DENY_ROOTS_X").is_ok());
}

#[test]
fn host_paths_expand_a_leading_tilde_and_empty_groups_are_pruned() {
    let out =
        human(&json!({"obsidian": {"path": "~/vault/app"}, "python": {"interpreterPath": "~"}, "orchestration": {}, "pty": {}})).unwrap();
    assert_eq!(out, json!({"obsidian": {"path": "/home/u/vault/app"}, "python": {"interpreterPath": "/home/u"}}));
    assert_eq!(human(&json!({"obsidian": {"path": "~other/x"}})).unwrap(), json!({"obsidian": {"path": "~other/x"}}));
    assert_eq!(human(&Value::Null).unwrap(), json!({}));
}

#[test]
fn the_platform_validators_agree_on_the_persisted_shape_and_the_patch_adds_only_the_clear_sentinel() {
    assert!(validate_platform_config_override(&json!({"rateLimit": null}), &env()).is_err());
    assert!(validate_platform_config_patch(&json!({"rateLimit": null}), &env()).is_ok());
    assert!(
        validate_platform_config_patch(&json!({"remoteAccess": null}), &env()).is_err(),
        "a whole remoteAccess block cannot be cleared by null"
    );
    assert!(validate_platform_config_patch(&json!({"remoteAccess": {"tls": null, "port": null}}), &env()).is_ok());
}

#[test]
fn the_key_lists_equal_the_ts_exports_in_order() -> Result<(), serde_json::Error> {
    let vectors: Value = serde_json::from_str(include_str!("validator_vectors.json"))?;
    let lists = &vectors["lists"];
    let own = |keys: &[&str]| json!(keys);
    assert_eq!(lists["configTopLevelKeys"], json!(config_top_level_keys()));
    assert_eq!(lists["agentConfigTopLevelKeys"], json!(agent_config_top_level_keys()));
    assert_eq!(lists["humanOnlyProjectKeys"], own(HUMAN_ONLY_PROJECT_CONFIG_KEYS));
    assert_eq!(lists["humanOnlyNestedKeys"], own(HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS));
    assert_eq!(lists["nonClearableNestedKeys"], own(NON_CLEARABLE_NESTED_PROJECT_CONFIG_KEYS));
    assert_eq!(lists["platformTopLevelKeys"], json!(platform_config_top_level_keys()));
    assert_eq!(lists["platformRemoteAccessKeys"], json!(platform_config_remote_access_keys()));
    Ok(())
}
