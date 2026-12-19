use serde_json::json;

use super::*;
use crate::profile::codex_compat::codex_transcript_role_unsupported_reason;

fn check(raw: Value) -> Result<ValidProfile, String> {
    validate_profile(&raw, &ProfileCheck::default())
}

fn err(raw: Value) -> String {
    check(raw).err().unwrap_or_else(|| "accepted".to_owned())
}

fn on_update(raw: Value, previous: Option<&str>, patch: Value) -> Result<ValidProfile, String> {
    validate_profile(&raw, &ProfileCheck { previous_role: previous, patch: Some(&patch) })
}

#[test]
fn an_empty_or_null_payload_fails_on_the_missing_name_and_defaults_fill_the_rest() {
    assert_eq!(err(json!({})), "name: Invalid input: expected string, received undefined");
    assert_eq!(err(Value::Null), "name: Invalid input: expected string, received undefined");
    let got = check(json!({"name": "n"})).unwrap();
    assert_eq!(
        got,
        ValidProfile {
            name: "n".into(),
            role: None,
            description: String::new(),
            allow_delta: vec![],
            skills: None,
            model: None,
            icon: None,
            browser_testing: false,
            document_conversion: false,
            vault_write: false,
            restricted_tools: false,
            no_commit: false,
            harness: None,
            codex_provider: None,
        }
    );
}

#[test]
fn the_retired_credential_keys_are_refused_before_the_schema_runs() {
    let want = |keys: &str| {
        format!("{keys} are no longer profile fields — credential grants are per-AGENT now: set them on the agent via POST /api/agents/:id (human-only, in the agent editor), not on the profile")
    };
    assert_eq!(err(json!({"name": "n", "connections": []})), want("connections"));
    assert_eq!(err(json!({"capabilities": [], "name": "n"})), want("capabilities"));
    assert_eq!(err(json!({"capabilities": 1, "connections": 2})), want("connections/capabilities"));
}

#[test]
fn the_schema_is_strict_and_reports_every_issue_joined_by_a_semicolon() {
    assert_eq!(err(json!({"name": "n", "bogus": 1})), "(root): Unrecognized key: \"bogus\"");
    assert_eq!(err(json!({"name": ""})), "name: Too small: expected string to have >=1 characters");
    assert_eq!(err(json!([1])), "(root): Invalid input: expected object, received array");
    assert_eq!(
        err(json!({"name": "n", "role": "boss"})),
        "role: Invalid option: expected one of \"manager\"|\"worker\"|\"platform\"|\"setup\"|\"assistant\"|\"auditor\"|\"workspace-auditor\""
    );
    assert_eq!(err(json!({"name": "n", "harness": null})), "harness: Invalid option: expected one of \"claude\"|\"codex\"");
    assert_eq!(
        err(json!({"name": "n", "browserTesting": "yes", "allowDelta": [1]})),
        "allowDelta.0: Invalid input: expected string, received number; browserTesting: Invalid input: expected boolean, received string"
    );
    assert_eq!(err(json!({"name": "n", "codexProvider": {"id": "x", "extra": 1}})), "codexProvider: Unrecognized key: \"extra\"");
}

#[test]
fn nullable_fields_accept_null_and_the_others_do_not() {
    let got = check(json!({"name": "n", "role": null, "skills": null, "model": null, "icon": null, "codexProvider": null})).unwrap();
    assert_eq!((got.role, got.skills, got.model, got.icon, got.codex_provider), (None, None, None, None, None));
    assert_eq!(err(json!({"name": "n", "description": null})), "description: Invalid input: expected string, received null");
    assert_eq!(check(json!({"name": "n", "skills": []})).unwrap().skills, Some(vec![]));
}

#[test]
fn the_auditor_roles_are_carry_forward_only() {
    let want = |role: &str| {
        format!("role \"{role}\" may not be set here — \"auditor\"/\"workspace-auditor\" are caller-set only via their dedicated start* path, never conferred by a profile write. An existing profile already carrying one of these roles may still be edited (other fields), just not have its role reassigned into or out of it through this validator.")
    };
    for role in ["auditor", "workspace-auditor"] {
        assert_eq!(err(json!({"name": "n", "role": role})), want(role), "a create");
        assert!(on_update(json!({"name": "n", "role": role}), Some(role), json!({})).is_ok(), "an unchanged carry-forward");
        assert_eq!(on_update(json!({"name": "n", "role": "worker"}), Some(role), json!({})).err(), Some(want("worker")), "out of {role}");
        assert_eq!(on_update(json!({"name": "n", "role": null}), Some(role), json!({})).err(), Some(want("null")), "cleared out of {role}");
    }
    assert_eq!(on_update(json!({"name": "n", "role": "auditor"}), Some("workspace-auditor"), json!({})).err(), Some(want("auditor")));
}

#[test]
fn an_assistant_must_state_restricted_tools_when_it_becomes_one() {
    let want = "restrictedTools must be stated explicitly (true or false) when a profile becomes assistant-role (create, or a role change into assistant) — a chat-reachable companion's blast radius is a deliberate choice, not a default. Set it to true (least-privilege, dangerous native tools withdrawn) or false (accept the risk) and resubmit.";
    assert_eq!(err(json!({"name": "n", "role": "assistant"})), want);
    assert!(check(json!({"name": "n", "role": "assistant", "restrictedTools": false})).is_ok());
    assert!(check(json!({"name": "n", "role": "assistant", "restrictedTools": true})).is_ok());
    // an unrelated edit to an assistant profile restates nothing
    assert!(on_update(json!({"name": "n", "role": "assistant", "restrictedTools": true}), Some("assistant"), json!({"name": "m"})).is_ok());
    // a role change INTO assistant is judged on the caller's own patch, not the merged object that always carries the stored value
    let merged = json!({"name": "n", "role": "assistant", "restrictedTools": false});
    assert_eq!(on_update(merged.clone(), Some("worker"), json!({"role": "assistant"})).err().as_deref(), Some(want));
    assert!(on_update(merged, Some("worker"), json!({"role": "assistant", "restrictedTools": false})).is_ok());
}

#[test]
fn the_patch_defaults_to_the_payload_when_the_caller_passes_none_or_null() {
    let raw = json!({"name": "n", "role": "assistant"});
    assert!(validate_profile(&raw, &ProfileCheck { previous_role: None, patch: Some(&Value::Null) }).is_err());
    let with = json!({"name": "n", "role": "assistant", "restrictedTools": true});
    assert!(validate_profile(&with, &ProfileCheck { previous_role: None, patch: Some(&Value::Null) }).is_ok());
}

#[test]
fn codex_refuses_restricted_tools_first_then_the_stdio_flags_then_the_role() {
    let base = |extra: Value| {
        let mut m = json!({"name": "n", "harness": "codex"});
        m.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        m
    };
    assert_eq!(err(base(json!({"restrictedTools": true, "browserTesting": true, "role": "manager"}))), CODEX_RESTRICTED_TOOLS_REASON);
    assert_eq!(err(base(json!({"browserTesting": true}))), codex_stdio_capability_reason(&["browserTesting"]));
    assert_eq!(err(base(json!({"documentConversion": true}))), codex_stdio_capability_reason(&["documentConversion"]));
    assert_eq!(
        err(base(json!({"browserTesting": true, "documentConversion": true, "role": "manager"}))),
        codex_stdio_capability_reason(&["browserTesting", "documentConversion"])
    );
    for role in ["manager", "platform", "setup", "assistant"] {
        let extra = if role == "assistant" { json!({"role": role, "restrictedTools": false}) } else { json!({"role": role}) };
        assert_eq!(err(base(extra)), codex_transcript_role_unsupported_reason(role), "{role}");
    }
    assert!(check(base(json!({"role": "worker"}))).is_ok());
    assert!(check(json!({"name": "n", "harness": "claude", "restrictedTools": true, "browserTesting": true})).is_ok());
}

#[test]
fn codex_is_refused_for_a_carried_forward_transcript_role_too() {
    let raw = json!({"name": "n", "harness": "codex", "role": "auditor"});
    assert_eq!(on_update(raw, Some("auditor"), json!({})).err(), Some(codex_transcript_role_unsupported_reason("auditor")));
}

#[test]
fn a_provider_needs_the_codex_harness_and_a_well_formed_shape() {
    let provider = json!({"id": "acme", "baseUrl": "https://api.acme.test/v1", "connectionId": "c1"});
    assert_eq!(
        err(json!({"name": "n", "codexProvider": provider})),
        "codexProvider requires harness \"codex\" — the claude harness never reads a codex model-provider endpoint"
    );
    assert_eq!(
        err(json!({"name": "n", "harness": "claude", "codexProvider": provider})),
        err(json!({"name": "n", "codexProvider": provider}))
    );
    assert_eq!(
        err(json!({"name": "n", "harness": "codex", "codexProvider": {"id": "acme"}})),
        "a custom codexProvider needs both baseUrl and connectionId (the stored Connection holding the API key)"
    );
    assert_eq!(
        err(
            json!({"name": "n", "harness": "codex", "codexProvider": {"id": "acme", "baseUrl": "http://api.acme.test", "connectionId": "c"}})
        ),
        "codexProvider.baseUrl must be https:// (plain http:// is allowed only to a loopback host)"
    );
    assert!(check(json!({"name": "n", "harness": "codex", "codexProvider": {"id": "ollama"}})).is_ok());
}

#[test]
fn a_validated_provider_serializes_in_id_base_url_connection_order_whatever_order_it_arrived_in() {
    let raw = r#"{"name":"n","harness":"codex","codexProvider":{"connectionId":"c1","baseUrl":"https://api.acme.test/v1","id":"acme"}}"#;
    let got = check(serde_json::from_str(raw).unwrap()).unwrap();
    let body = got.inserted_json("p1");
    assert_eq!(
        serde_json::to_string(&body["codexProvider"]).unwrap(),
        r#"{"id":"acme","baseUrl":"https://api.acme.test/v1","connectionId":"c1"}"#
    );
}

#[test]
fn the_post_answer_is_in_the_reference_key_order_with_a_present_null_provider_and_no_unset_harness() {
    let got = check(json!({"name": "n"})).unwrap();
    assert_eq!(
        serde_json::to_string(&got.inserted_json("p1")).unwrap(),
        r#"{"id":"p1","name":"n","role":null,"description":"","allowDelta":[],"skills":null,"model":null,"icon":null,"browserTesting":false,"documentConversion":false,"vaultWrite":false,"restrictedTools":false,"noCommit":false,"codexProvider":null}"#
    );
    let claude = check(json!({"name": "n", "harness": "claude"})).unwrap().inserted_json("p1");
    assert_eq!(claude["harness"], "claude");
    assert!(
        claude.as_object().unwrap().keys().position(|k| k == "harness")
            < claude.as_object().unwrap().keys().position(|k| k == "codexProvider")
    );
}

fn model_err(model: Value) -> String {
    err(json!({"name": "n", "model": model}))
}

#[test]
fn a_model_is_empty_or_an_alphanumeric_start_then_the_allowed_punctuation() {
    for ok in [
        "",
        "opus",
        "claude-opus-4-8",
        "claude-opus-4-8[1m]",
        "us.anthropic.claude-opus-4-8-v1:0",
        "arn:aws:bedrock:us-east-1:123:inference-profile/x",
        "claude-opus-4@20250514",
        "gpt-5-codex",
        "gpt-5.1-codex+x",
        "x/y:z.w_v-u",
    ] {
        assert_eq!(check(json!({"name": "n", "model": ok})).map(|p| p.model), Ok(Some(ok.to_owned())), "{ok}");
    }
    assert_eq!(check(json!({"name": "n", "model": null})).map(|p| p.model), Ok(None));
    assert_eq!(check(json!({"name": "n"})).map(|p| p.model), Ok(None));
}

#[test]
fn the_model_length_boundary_is_200_accepted_and_201_refused() {
    assert!(is_profile_model(&"a".repeat(200)));
    assert!(!is_profile_model(&"a".repeat(201)));
    assert!(is_profile_model(&format!("a{}", "-".repeat(199))));
    assert!(!is_profile_model(&format!("a{}", "-".repeat(200))));
}

#[test]
fn each_allowed_punctuation_character_is_refused_first_and_accepted_after_it() {
    for punct in "._:/@+[]-".chars() {
        assert!(!is_profile_model(&format!("{punct}a")), "first {punct}");
        assert!(!is_profile_model(&punct.to_string()), "alone {punct}");
        assert!(is_profile_model(&format!("a{punct}")), "after {punct}");
        assert!(is_profile_model(&format!("a{punct}b")), "between {punct}");
    }
}

#[test]
fn a_model_with_a_space_a_quote_a_shell_character_or_a_non_ascii_letter_is_refused() {
    for bad in [
        "a b",
        "a\"b",
        "a'b",
        "a&b",
        "a|b",
        "a<b",
        "a>b",
        "a^b",
        "a(b",
        "a)b",
        "a%b",
        "a!b",
        "a;b",
        "a\nb",
        "a\tb",
        "x&calc",
        "é",
        "aé",
        "a\u{ff21}",
        "a\u{0661}",
    ] {
        assert!(model_err(json!(bad)).contains("model"), "{bad:?}");
    }
    assert_eq!(
        model_err(json!("x&calc")),
        "model: model may only contain letters, digits and . _ : / @ + [ ] - (no spaces or shell characters), max 200 characters"
    );
}

#[test]
fn a_model_that_is_not_text_is_refused() {
    assert!(model_err(json!(5)).contains("model"));
}
