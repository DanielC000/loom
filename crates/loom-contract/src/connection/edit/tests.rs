use serde_json::json;

use super::*;
use crate::connection::testing::row;

fn no_users(_: &str) -> Result<CodexUsers, Fault> {
    Ok(CodexUsers::default())
}

fn plan_with(row: Option<&ConnectionRow>, patch: Value, owner: Option<&str>) -> Result<ConnectionEdit, EditError> {
    let owner = owner.map(str::to_owned);
    let name_owner = move |_: &str| Ok(owner.clone());
    let encrypt = |plain: &str| Ok(Secret::from(format!("ENC({plain})")));
    let env = EditEnv { reserved_ports: &[4317], name_owner: &name_owner, codex_users: &no_users, encrypt: &encrypt };
    plan_edit(row, patch.as_object().unwrap(), &env)
}

fn plan(scheme: ConnectionAuthScheme, patch: Value) -> Result<ConnectionEdit, EditError> {
    plan_with(Some(&row(scheme)), patch, None)
}

fn refused(result: Result<ConnectionEdit, EditError>) -> String {
    match result {
        Err(EditError::Input(e)) => e.message,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn an_empty_patch_or_one_that_repeats_the_stored_values_writes_nothing() {
    for patch in [
        json!({}),
        json!({ "name": " gh ", "host": "api.github.com", "authScheme": "api-key", "allowPlainHttp": false, "secret": "  ", "apiKeyHeader": null }),
    ] {
        let edit = plan(ConnectionAuthScheme::ApiKey, patch).unwrap();
        assert!(edit.patch.is_none() && edit.changed_fields.is_empty() && !edit.secret_rotated, "{edit:?}");
    }
    let echoed = plan(ConnectionAuthScheme::ApiKey, json!({ "projectId": null, "secret": null })).unwrap();
    assert!(echoed.patch.is_none());
}

#[test]
fn a_change_names_its_fields_in_order_and_a_rotation_is_flagged_without_the_value() {
    let edit = plan(
        ConnectionAuthScheme::ApiKey,
        json!({ "name": "other", "authScheme": "bearer", "host": "new.example.com", "secret": " fresh " }),
    )
    .unwrap();
    assert_eq!(edit.changed_fields, ["name", "authScheme", "host"]);
    assert!(edit.secret_rotated);
    assert!(!format!("{edit:?}").contains("fresh"), "the plan prints no plaintext");
    let patch = edit.patch.unwrap();
    assert_eq!(
        (patch.name.as_deref(), patch.auth_scheme.clone(), patch.host.as_deref(), patch.secret_blob.as_ref().map(Secret::as_str)),
        (Some("other"), Some(ConnectionAuthScheme::Bearer), Some("new.example.com"), Some("ENC(fresh)"))
    );
}

#[test]
fn a_secret_only_edit_still_writes_and_is_audited() {
    let edit = plan(ConnectionAuthScheme::Bearer, json!({ "secret": "x" })).unwrap();
    assert!(edit.patch.is_some() && edit.changed_fields.is_empty() && edit.secret_rotated);
    assert_eq!(edit.audit_detail("c1"), Some(json!({ "connectionId": "c1", "fields": [], "secretRotated": true })));
}

#[test]
fn the_audit_detail_names_fields_only_and_a_no_op_has_none() {
    let edit = plan(ConnectionAuthScheme::ApiKey, json!({ "name": "other", "secret": "TOPSECRET" })).unwrap();
    let detail = edit.audit_detail("c1").unwrap();
    assert_eq!(detail, json!({ "connectionId": "c1", "fields": ["name"], "secretRotated": true }));
    assert!(!detail.to_string().contains("TOPSECRET") && !detail.to_string().contains("ENC("));
    assert_eq!(plan(ConnectionAuthScheme::ApiKey, json!({})).unwrap().audit_detail("c1"), None);
}

#[test]
fn the_refusals_come_in_the_reference_order() {
    assert_eq!(refused(plan_with(None, json!({}), None)), "no connection with that id");
    assert_eq!(refused(plan(ConnectionAuthScheme::Ssh, json!({}))), "an ssh connection is edited through PUT /api/connections/:id/ssh");
    assert_eq!(
        refused(plan(ConnectionAuthScheme::ApiKey, json!({ "provider": "x", "name": "" }))),
        "provider cannot be changed on a api-key connection (immutable; editable: name, host, authScheme, secret, allowPlainHttp, apiKeyHeader) — delete and re-create the connection to change it"
    );
    assert_eq!(
        refused(plan(ConnectionAuthScheme::ApiKey, json!({ "flavour": 1 }))),
        "flavour cannot be changed on a api-key connection (unsupported; editable: name, host, authScheme, secret, allowPlainHttp, apiKeyHeader) — delete and re-create the connection to change it"
    );
    assert_eq!(
        refused(plan(ConnectionAuthScheme::Oauth2, json!({ "secret": "x" }))),
        "secret cannot be changed on a oauth2 connection (immutable; editable: name, host) — delete and re-create the connection to change it"
    );
    assert_eq!(refused(plan(ConnectionAuthScheme::ApiKey, json!({ "projectId": "other" }))).split(' ').next(), Some("projectId"));
    assert_eq!(
        refused(plan(ConnectionAuthScheme::ApiKey, json!({ "name": 5, "authScheme": "ssh" }))),
        "name must be a non-empty string of at most 200 characters"
    );
    assert_eq!(
        refused(plan(ConnectionAuthScheme::ApiKey, json!({ "authScheme": "ssh", "allowPlainHttp": 1 }))),
        "authScheme must be 'api-key' or 'bearer'"
    );
    assert_eq!(refused(plan(ConnectionAuthScheme::ApiKey, json!({ "authScheme": null }))), "authScheme must be 'api-key' or 'bearer'");
    assert_eq!(
        refused(plan(ConnectionAuthScheme::ApiKey, json!({ "allowPlainHttp": null, "host": "https://x" }))),
        "allowPlainHttp, when given, must be a boolean"
    );
    assert!(refused(plan(ConnectionAuthScheme::ApiKey, json!({ "apiKeyHeader": "Cookie", "host": "https://x" })))
        .starts_with("apiKeyHeader may not be"));
    assert_eq!(
        refused(plan(ConnectionAuthScheme::Bearer, json!({ "apiKeyHeader": "X-Token", "host": "https://x" }))),
        "apiKeyHeader applies to an api-key connection only"
    );
    assert!(
        refused(plan(ConnectionAuthScheme::ApiKey, json!({ "host": "https://x", "secret": 5 }))).starts_with("host must be host[:port]")
    );
    assert_eq!(refused(plan(ConnectionAuthScheme::ApiKey, json!({ "secret": 5 }))), "secret, when given, must be a string");
    assert_eq!(
        refused(plan(ConnectionAuthScheme::ApiKey, json!({ "secret": "s".repeat(8193) }))),
        "secret must be at most 8192 characters"
    );
}

#[test]
fn a_rename_onto_another_connections_name_is_a_409_and_onto_its_own_is_fine() {
    let busy = plan_with(Some(&row(ConnectionAuthScheme::ApiKey)), json!({ "name": "taken" }), Some("c2"));
    let Err(EditError::Input(e)) = busy else { panic!("{busy:?}") };
    assert_eq!((e.kind, e.message.as_str()), (crate::error::ErrorKind::Conflict, "a connection with that name already exists"));
    let own = plan_with(Some(&row(ConnectionAuthScheme::ApiKey)), json!({ "name": "taken" }), Some("c1")).unwrap();
    assert_eq!(own.changed_fields, ["name"]);
    let same_name = plan_with(Some(&row(ConnectionAuthScheme::ApiKey)), json!({ "name": "gh" }), Some("c2")).unwrap();
    assert!(same_name.patch.is_none(), "an unchanged name is never looked up");
}

#[test]
fn the_api_key_header_is_set_cleared_and_dropped_with_a_swap_to_bearer() {
    let mut stored = row(ConnectionAuthScheme::ApiKey);
    stored.api_key_header = Some("X-Old".into());
    let run = |patch| plan_with(Some(&stored), patch, None).unwrap();
    let set = run(json!({ "apiKeyHeader": " X-New " }));
    assert_eq!((set.changed_fields.clone(), set.patch.unwrap().api_key_header), (vec!["apiKeyHeader"], Maybe::Value("X-New".into())));
    let same = run(json!({ "apiKeyHeader": "X-Old" }));
    assert!(same.patch.is_none());
    for blank in [json!(null), json!("  ")] {
        let cleared = run(json!({ "apiKeyHeader": blank }));
        assert_eq!(cleared.patch.unwrap().api_key_header, Maybe::Null);
    }
    let swapped = run(json!({ "authScheme": "bearer" }));
    assert_eq!(swapped.changed_fields, ["authScheme", "apiKeyHeader"]);
    assert_eq!(swapped.patch.unwrap().api_key_header, Maybe::Null);
    let untouched = plan(ConnectionAuthScheme::ApiKey, json!({ "apiKeyHeader": null })).unwrap();
    assert!(untouched.patch.is_none(), "clearing an unset header changes nothing");
}

#[test]
fn flipping_the_plain_http_flag_revalidates_the_stored_host_under_the_new_form() {
    let mut stored = row(ConnectionAuthScheme::ApiKey);
    stored.host = "8.8.8.8".into();
    let flip = plan_with(Some(&stored), json!({ "allowPlainHttp": true }), None);
    assert!(refused(flip).starts_with("plain http is only allowed"));
    stored.host = "192.168.1.5".into();
    let ok = plan_with(Some(&stored), json!({ "allowPlainHttp": true }), None).unwrap();
    assert_eq!(ok.changed_fields, ["allowPlainHttp"]);
}

#[test]
fn a_legacy_invalid_host_may_be_resent_unchanged_unless_the_flag_flips() {
    let mut stored = row(ConnectionAuthScheme::ApiKey);
    stored.host = "https://legacy.example".into();
    let resent = plan_with(Some(&stored), json!({ "host": "https://legacy.example", "name": "renamed" }), None).unwrap();
    assert_eq!(resent.changed_fields, ["name"]);
    let flipped = plan_with(Some(&stored), json!({ "host": "https://legacy.example", "allowPlainHttp": true }), None);
    assert!(refused(flipped).starts_with("host must be host[:port]"));
    let moved = plan_with(Some(&stored), json!({ "host": "https://other.example" }), None);
    assert!(refused(moved).starts_with("host must be host[:port]"));
    let blank = plan_with(Some(&stored), json!({ "host": "  " }), None);
    assert_eq!(refused(blank), "host must be a non-empty string of at most 300 characters");
}

#[test]
fn an_oauth2_row_takes_name_and_host_only() {
    let edit = plan(ConnectionAuthScheme::Oauth2, json!({ "name": "g", "host": "oauth.example.com" })).unwrap();
    assert_eq!(edit.changed_fields, ["name", "host"]);
    assert!(refused(plan(ConnectionAuthScheme::Oauth2, json!({ "allowPlainHttp": true })))
        .starts_with("allowPlainHttp cannot be changed on a oauth2"));
}

#[test]
fn a_failed_read_or_encryption_is_a_fault_not_a_refusal() {
    let stored = row(ConnectionAuthScheme::ApiKey);
    let failing_read = |_: &str| Err(Fault);
    let ok_encrypt = |_: &str| Ok(Secret::from("x"));
    let env = EditEnv { reserved_ports: &[], name_owner: &failing_read, codex_users: &no_users, encrypt: &ok_encrypt };
    assert_eq!(plan_edit(Some(&stored), json!({ "name": "n" }).as_object().unwrap(), &env).unwrap_err(), EditError::Fault);
    let no_owner = |_: &str| Ok(None);
    let failing_encrypt = |_: &str| Err(Fault);
    let env = EditEnv { reserved_ports: &[], name_owner: &no_owner, codex_users: &no_users, encrypt: &failing_encrypt };
    assert_eq!(plan_edit(Some(&stored), json!({ "secret": "s" }).as_object().unwrap(), &env).unwrap_err(), EditError::Fault);
    let failing_users = |_: &str| Err(Fault);
    let env = EditEnv { reserved_ports: &[], name_owner: &no_owner, codex_users: &failing_users, encrypt: &ok_encrypt };
    assert_eq!(plan_edit(Some(&stored), json!({ "host": "other.example.com" }).as_object().unwrap(), &env).unwrap_err(), EditError::Fault);
    assert!(plan_edit(Some(&stored), json!({ "name": "n" }).as_object().unwrap(), &env).is_ok(), "no codex read without a host change");
}

fn bound(base_url: &str) -> CodexProvider {
    CodexProvider { id: "p".into(), base_url: Some(base_url.into()), connection_id: Some("c1".into()) }
}

fn plan_with_users(patch: Value, users: CodexUsers) -> Result<ConnectionEdit, EditError> {
    let (name_owner, encrypt) = (|_: &str| Ok(None), |plain: &str| Ok(Secret::from(plain)));
    let read = move |_: &str| Ok(users.clone());
    let env = EditEnv { reserved_ports: &[], name_owner: &name_owner, codex_users: &read, encrypt: &encrypt };
    let mut stored = row(ConnectionAuthScheme::ApiKey);
    stored.id = "c1".into();
    plan_edit(Some(&stored), patch.as_object().unwrap(), &env)
}

#[test]
fn a_host_change_that_breaks_a_codex_provider_binding_is_refused_with_a_409() {
    let matching = bound("https://api.github.com/v1");
    let users = CodexUsers {
        profiles: vec![("zed".into(), matching.clone()), ("ok".into(), bound("https://new.example.com"))],
        sessions: vec![("0123456789abcdef".into(), matching)],
    };
    match plan_with_users(json!({ "host": "new.example.com" }), users.clone()) {
        Err(EditError::Input(e)) => {
            assert_eq!(e.kind, crate::error::ErrorKind::Conflict);
            assert_eq!(
                e.message,
                "host change refused: profile(s) \"zed\" and resumable session(s) 01234567 use this connection as their codexProvider and the new host no longer matches the provider's baseUrl host — update or retire those first"
            );
        }
        other => panic!("{other:?}"),
    }
    assert!(
        plan_with_users(json!({ "host": "api.github.com" }), users.clone()).unwrap().patch.is_none(),
        "the stored host keeps every binding"
    );
    assert!(plan_with_users(json!({ "name": "other" }), users).is_ok(), "only a host change is judged");
    let only_sessions = CodexUsers { profiles: vec![], sessions: vec![("abcdefghij".into(), bound("https://api.github.com"))] };
    match plan_with_users(json!({ "host": "new.example.com" }), only_sessions) {
        Err(EditError::Input(e)) => {
            assert!(e.message.starts_with("host change refused: resumable session(s) abcdefgh use"), "{}", e.message)
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_scoped_connection_accepts_only_its_own_project_id_echoed_back() {
    let mut scoped = row(ConnectionAuthScheme::ApiKey);
    scoped.project_id = Some("p1".into());
    assert!(plan_with(Some(&scoped), json!({ "projectId": "p1" }), None).unwrap().patch.is_none());
    assert_eq!(refused(plan_with(Some(&scoped), json!({ "projectId": "p2" }), None)).split(' ').next(), Some("projectId"));
    assert_eq!(refused(plan_with(Some(&scoped), json!({ "projectId": null }), None)).split(' ').next(), Some("projectId"));
}
