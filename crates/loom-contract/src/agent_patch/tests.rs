use std::collections::HashMap;

use serde_json::{json, Value};

use super::*;
use crate::agent_name::NewNameScope;

fn rename_scope() -> RenameScope {
    RenameScope { agent_id: "a".into(), current_name: "Scout".into(), scope: NewNameScope::default() }
}

fn body(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn validate(value: Value) -> Result<AgentPatch, PatchRefusal> {
    validate_agent_patch(&body(value), |id| id == "p1" || id == "p2", &rename_scope())
}

fn refusal(value: Value) -> (bool, String) {
    let r = validate(value).unwrap_err();
    (r.not_found, r.error)
}

#[test]
fn an_empty_body_is_an_empty_patch() {
    assert_eq!(validate(json!({})), Ok(AgentPatch::default()));
}

#[test]
fn only_the_keys_present_reach_the_patch() {
    let patch = validate(json!({"startupPrompt": "hi", "endpoint": true})).unwrap();
    assert_eq!(patch, AgentPatch { startup_prompt: Some("hi".into()), endpoint: Some(true), ..AgentPatch::default() });
}

#[test]
fn a_profile_id_of_null_clears_the_binding_and_an_absent_one_leaves_it() {
    assert_eq!(validate(json!({"profileId": null})).unwrap().profile_id, Maybe::Null);
    assert_eq!(validate(json!({"profileId": "p1"})).unwrap().profile_id, Maybe::Value("p1".into()));
    assert_eq!(validate(json!({"name": "Scout"})).unwrap().profile_id, Maybe::Absent);
}

#[test]
fn an_unknown_profile_is_a_404_and_a_wrong_type_a_400() {
    assert_eq!(refusal(json!({"profileId": "nope"})), (true, "profile not found".into()));
    assert_eq!(refusal(json!({"profileId": ""})), (true, "profile not found".into()));
    assert_eq!(refusal(json!({"profileId": 7})), (false, "profileId must be a string or null".into()));
}

#[test]
fn an_io_schema_of_null_clears_it_and_any_other_value_is_kept_whole() {
    assert_eq!(validate(json!({"ioSchema": null})).unwrap().io_schema, Maybe::Null);
    assert_eq!(validate(json!({"ioSchema": {"in": 1}})).unwrap().io_schema, Maybe::Value(json!({"in": 1})));
    assert_eq!(validate(json!({"ioSchema": 5})).unwrap().io_schema, Maybe::Value(json!(5)));
    assert_eq!(validate(json!({})).unwrap().io_schema, Maybe::Absent);
}

#[test]
fn an_io_schema_number_is_kept_as_javascript_writes_it() {
    let sent: Value = serde_json::from_str(r#"{"a": 1.0, "b": 1e2, "c": -0, "d": [2.50, {"e": 1e21}], "f": 0.1}"#).unwrap();
    let kept = validate(json!({ "ioSchema": sent })).unwrap().io_schema;
    assert_eq!(
        kept,
        Maybe::Value(serde_json::from_str(r#"{"a": 1, "b": 100, "c": 0, "d": [2.5, {"e": 1000000000000000000000}], "f": 0.1}"#).unwrap())
    );
}

#[test]
fn each_scalar_has_its_own_type_refusal() {
    assert_eq!(refusal(json!({"name": 1})), (false, "name must be a string".into()));
    assert_eq!(refusal(json!({"name": null})), (false, "name must be a string".into()));
    assert_eq!(refusal(json!({"startupPrompt": null})), (false, "startupPrompt must be a string".into()));
    assert_eq!(refusal(json!({"endpoint": "yes"})), (false, "endpoint must be a boolean".into()));
}

#[test]
fn a_rename_goes_through_the_name_rules() {
    assert_eq!(refusal(json!({"name": "  "})), (false, "name must not be empty".into()));
    assert_eq!(validate(json!({"name": " Scout2 "})).unwrap().name, Some("Scout2".into()));
}

#[test]
fn the_first_failing_key_wins_in_the_reference_order() {
    let all_bad = json!({"capabilities": 1, "connections": 1, "endpoint": 1, "profileId": 1, "startupPrompt": 1, "name": 1});
    assert_eq!(refusal(all_bad).1, "name must be a string");
    assert_eq!(
        refusal(json!({"capabilities": 1, "connections": 1, "endpoint": 1, "profileId": 1})).1,
        "profileId must be a string or null"
    );
    assert_eq!(refusal(json!({"capabilities": 1, "connections": 1, "endpoint": 1})).1, "endpoint must be a boolean");
    assert_eq!(refusal(json!({"capabilities": 1, "connections": 1})).1, "connections must be a string[]");
}

#[test]
fn connections_must_be_an_array_of_strings() {
    assert_eq!(validate(json!({"connections": ["a", "b"]})).unwrap().connections, Some(vec!["a".into(), "b".into()]));
    assert_eq!(validate(json!({"connections": []})).unwrap().connections, Some(vec![]));
    for bad in [json!(null), json!("a"), json!(["a", 1]), json!({"0": "a"})] {
        assert_eq!(refusal(json!({ "connections": bad })).1, "connections must be a string[]");
    }
}

#[test]
fn capabilities_must_be_objects_with_a_string_slug_and_an_optional_string_connection() {
    let ok = validate(json!({"capabilities": [{"slug": "gh"}, {"slug": "db", "connectionId": "c1"}]})).unwrap();
    assert_eq!(
        ok.capabilities,
        Some(vec![
            CapabilityGrant { slug: "gh".into(), connection_id: None },
            CapabilityGrant { slug: "db".into(), connection_id: Some("c1".into()) }
        ])
    );
    let message = "capabilities must be an array of {slug: string, connectionId?: string}";
    for bad in [
        json!(null),
        json!({}),
        json!([null]),
        json!([[]]),
        json!([{"slug": 1}]),
        json!([{}]),
        json!([{"slug": "x", "connectionId": null}]),
        json!([{"slug": "x", "connectionId": 3}]),
    ] {
        assert_eq!(refusal(json!({ "capabilities": bad })).1, message);
    }
}

#[test]
fn a_reserved_capability_slug_is_refused_with_the_whole_list() {
    for slug in ["browser-testing", "codescape", "loom-tasks", "loom-run"] {
        let error = refusal(json!({"capabilities": [{"slug": "ok"}, {"slug": slug}]})).1;
        assert!(error.starts_with("capabilities may not name a reserved builtin slug (browser-testing, document-conversion, playwright, markitdown, codescape, loom-tasks,"), "{error}");
        assert!(error.ends_with("— those stay on the Profile's browserTesting/documentConversion fields"), "{error}");
    }
}

#[test]
fn a_key_that_is_not_an_agent_field_is_ignored_never_refused() {
    let patch = validate(json!({
        "harness": "codex", "codexProvider": {"id": "x"}, "browserTesting": true, "documentConversion": true, "vaultWrite": true, "id": "other", "projectId": "other"
    }));
    assert_eq!(patch, Ok(AgentPatch::default()));
}

struct Lookups {
    connections: HashMap<&'static str, (Option<&'static str>, &'static str)>,
    needs_connection: Vec<&'static str>,
    harnesses: HashMap<&'static str, Harness>,
}

impl Lookups {
    fn new() -> Self {
        Self {
            connections: HashMap::from([
                ("global", (None, "api-key")),
                ("mine", (Some("proj"), "api-key")),
                ("theirs", (Some("other"), "api-key")),
                ("oauth", (None, "oauth2")),
            ]),
            needs_connection: vec!["gh"],
            harnesses: HashMap::from([("codex-profile", Harness::Codex), ("claude-profile", Harness::Claude)]),
        }
    }
}

impl GrantLookups for Lookups {
    fn connection_project(&self, id: &str) -> Option<Option<String>> {
        self.connections.get(id).map(|(project, _)| project.map(str::to_owned))
    }
    fn capability_requires_connection(&self, slug: &str) -> Option<bool> {
        Some(self.needs_connection.contains(&slug))
    }
    fn connection_auth_scheme(&self, id: &str) -> Option<String> {
        self.connections.get(id).map(|(_, scheme)| (*scheme).to_owned())
    }
    fn profile_harness(&self, id: &str) -> Option<Harness> {
        self.harnesses.get(id).cloned()
    }
}

fn agent(profile: Option<&str>, capabilities: Vec<CapabilityGrant>) -> Agent {
    Agent {
        id: "a".into(),
        project_id: "proj".into(),
        name: "Scout".into(),
        startup_prompt: String::new(),
        position: 0,
        profile_id: profile.map(str::to_owned),
        endpoint: false,
        io_schema: Value::Null,
        connections: vec![],
        capabilities,
    }
}

fn grant(slug: &str, connection: Option<&str>) -> CapabilityGrant {
    CapabilityGrant { slug: slug.into(), connection_id: connection.map(str::to_owned) }
}

fn write_error(existing: &Agent, patch: &AgentPatch) -> Option<String> {
    agent_credential_grant_write_error(existing, patch, &Lookups::new())
}

#[test]
fn a_connection_global_or_of_the_agents_own_project_may_be_granted() {
    let patch = AgentPatch { connections: Some(vec!["global".into(), "mine".into(), "unknown".into()]), ..AgentPatch::default() };
    assert_eq!(write_error(&agent(None, vec![]), &patch), None);
}

#[test]
fn a_connection_of_another_project_is_refused_by_name() {
    let patch = AgentPatch { connections: Some(vec!["global".into(), "theirs".into()]), ..AgentPatch::default() };
    assert_eq!(
        write_error(&agent(None, vec![]), &patch),
        Some("cannot grant connection 'theirs': it is scoped to a different project than this agent — an agent may only be granted a connection that is global or scoped to its own project".into())
    );
}

#[test]
fn a_capability_connection_of_another_project_is_refused_too_and_an_empty_id_is_skipped() {
    let patch = AgentPatch { capabilities: Some(vec![grant("db", Some("")), grant("db", Some("theirs"))]), ..AgentPatch::default() };
    assert!(write_error(&agent(None, vec![]), &patch).unwrap().starts_with("cannot grant connection 'theirs'"));
}

#[test]
fn the_scope_error_comes_before_the_binding_error() {
    let patch = AgentPatch {
        connections: Some(vec!["theirs".into()]),
        capabilities: Some(vec![grant("gh", Some("oauth"))]),
        ..AgentPatch::default()
    };
    assert!(write_error(&agent(None, vec![]), &patch).unwrap().starts_with("cannot grant connection"));
}

#[test]
fn an_oauth_connection_cannot_be_bound_to_a_capability_that_needs_a_credential() {
    let patch = AgentPatch { capabilities: Some(vec![grant("gh", Some("oauth"))]), ..AgentPatch::default() };
    assert!(write_error(&agent(None, vec![]), &patch).unwrap().contains("capability 'gh' is bound to an oauth2 connection"));
}

#[test]
fn capabilities_on_a_codex_bound_agent_are_refused() {
    let patch = AgentPatch { capabilities: Some(vec![grant("gh", Some("global"))]), ..AgentPatch::default() };
    let error = write_error(&agent(Some("codex-profile"), vec![]), &patch).unwrap();
    assert!(
        error.starts_with(
            "cannot grant capabilities to this agent: its bound profile runs the codex harness — capabilities is not supported"
        ),
        "{error}"
    );
}

#[test]
fn the_codex_check_reads_the_profile_the_patch_binds_not_the_stored_one() {
    let onto_claude = AgentPatch {
        capabilities: Some(vec![grant("gh", None)]),
        profile_id: Maybe::Value("claude-profile".into()),
        ..AgentPatch::default()
    };
    assert_eq!(write_error(&agent(Some("codex-profile"), vec![]), &onto_claude), None);
    let cleared = AgentPatch { capabilities: Some(vec![grant("gh", None)]), profile_id: Maybe::Null, ..AgentPatch::default() };
    assert_eq!(write_error(&agent(Some("codex-profile"), vec![]), &cleared), None);
    let onto_codex = AgentPatch {
        capabilities: Some(vec![grant("gh", None)]),
        profile_id: Maybe::Value("codex-profile".into()),
        ..AgentPatch::default()
    };
    assert!(write_error(&agent(Some("claude-profile"), vec![]), &onto_codex).is_some());
}

#[test]
fn a_connections_only_patch_on_a_codex_agent_that_already_carries_capabilities_is_refused() {
    let patch = AgentPatch { connections: Some(vec!["global".into()]), ..AgentPatch::default() };
    assert!(write_error(&agent(Some("codex-profile"), vec![grant("gh", None)]), &patch).is_some());
    assert_eq!(write_error(&agent(Some("codex-profile"), vec![]), &patch), None);
}

#[test]
fn a_dangling_profile_binding_reads_as_no_harness() {
    let patch = AgentPatch { capabilities: Some(vec![grant("gh", None)]), ..AgentPatch::default() };
    assert_eq!(write_error(&agent(Some("gone"), vec![]), &patch), None);
}
