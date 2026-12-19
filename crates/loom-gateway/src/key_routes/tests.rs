use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::bearer::api_key_from_bearer;
use crate::fixture::{rig, send, send_with, Rig, LOOPBACK};

const P: &str = "key-project-p";
const Q: &str = "key-project-q";
const VIEW: [&str; 8] = ["id", "projectId", "name", "endpointAgentIds", "caps", "status", "createdAt", "rotatedAt"];
const CAPS: [&str; 3] = ["maxConcurrentRuns", "dailyTokenCap", "dailySpendCap"];

/// Two projects, and agents: `ep` and `ep2` are endpoint agents of P, `plain` is not, `foreign` is an endpoint agent of Q.
async fn world() -> Rig {
    let r = rig().await;
    r.add_project(P, "p", "/v/p").await;
    r.add_project(Q, "q", "/v/q").await;
    let sql = format!(
        "INSERT INTO agents (id, project_id, name, endpoint) VALUES ('ep', '{P}', 'ep', 1), ('ep2', '{P}', 'ep2', 1), \
         ('plain', '{P}', 'plain', 0), ('foreign', '{Q}', 'foreign', 1);"
    );
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    r
}

fn keys_url(project: &str) -> String {
    format!("/api/projects/{project}/keys")
}

async fn post(r: &Rig, path: &str, body: Value) -> (StatusCode, Value) {
    r.call("POST", path, &body.to_string()).await
}

async fn issue_key(r: &Rig, body: Value) -> (String, String) {
    let (status, made) = post(r, &keys_url(P), body).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    (made["key"]["id"].as_str().unwrap().to_owned(), made["plaintext"].as_str().unwrap().to_owned())
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

fn names(value: &Value) -> Vec<&str> {
    value.as_object().unwrap().keys().map(String::as_str).collect()
}

fn secret_of(plaintext: &str) -> &str {
    plaintext.split_once('.').unwrap().1
}

/// The view's exact key set and order, and no secret anywhere in the text.
async fn assert_masked(r: &Rig, view: &Value, id: &str, text: &str) {
    assert_eq!(names(view), VIEW, "{view}");
    assert_eq!(names(&view["caps"]), CAPS);
    let stored = r.state.store.api_key_record(id.to_owned()).await.unwrap().unwrap();
    for secret in [stored.salt.as_str(), stored.hash.as_str()] {
        assert!(!text.contains(secret), "a stored secret leaked into {text}");
    }
}

async fn stored(r: &Rig, id: &str) -> Option<Value> {
    r.state.store.api_key_get(id.to_owned()).await.unwrap().map(|k| serde_json::to_value(k).unwrap())
}

async fn count(r: &Rig, project: &str) -> usize {
    r.state.store.api_keys_list(project.to_owned()).await.unwrap().len()
}

#[tokio::test]
async fn a_key_is_minted_listed_edited_rotated_and_deleted_and_no_answer_carries_a_stored_secret() {
    let r = world().await;
    let (status, made) =
        post(&r, &keys_url(P), json!({ "name": "ci", "endpointAgentIds": ["ep"], "caps": { "dailySpendCap": 1.5 } })).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(names(&made), ["key", "plaintext"]);
    let id = made["key"]["id"].as_str().unwrap().to_owned();
    let plaintext = made["plaintext"].as_str().unwrap().to_owned();
    assert!(plaintext.starts_with(&format!("lrk_{id}.")), "{plaintext}");
    assert_masked(&r, &made["key"], &id, &made["key"].to_string()).await;
    assert_eq!(
        made["key"],
        json!({ "id": id, "projectId": P, "name": "ci", "endpointAgentIds": ["ep"],
                "caps": { "maxConcurrentRuns": null, "dailyTokenCap": null, "dailySpendCap": 1.5 },
                "status": "active", "createdAt": made["key"]["createdAt"], "rotatedAt": null })
    );
    assert!(api_key_from_bearer(&r.state.store, Some(&plaintext)).await.is_ok());

    let (status, listed) = r.call("GET", &keys_url(P), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_masked(&r, &listed[0], &id, &listed.to_string()).await;
    assert!(!listed.to_string().contains(secret_of(&plaintext)), "the list never shows the secret");
    assert_eq!(listed[0], made["key"]);

    let (status, edited) = post(&r, &format!("/api/keys/{id}"), json!({ "name": "renamed", "status": "paused" })).await;
    assert_eq!((status, &edited["name"], &edited["status"]), (StatusCode::OK, &json!("renamed"), &json!("paused")));
    assert_masked(&r, &edited, &id, &edited.to_string()).await;
    assert!(api_key_from_bearer(&r.state.store, Some(&plaintext)).await.is_err(), "a paused key no longer authenticates");

    let (status, rotated) = post(&r, &format!("/api/keys/{id}/rotate"), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(names(&rotated), ["key", "plaintext"]);
    let fresh = rotated["plaintext"].as_str().unwrap().to_owned();
    assert_ne!(fresh, plaintext);
    assert!(fresh.starts_with(&format!("lrk_{id}.")), "a rotation keeps the row id");
    assert_masked(&r, &rotated["key"], &id, &rotated["key"].to_string()).await;
    assert!(rotated["key"]["rotatedAt"].is_string());
    assert_eq!(
        (&rotated["key"]["status"], &rotated["key"]["name"], &rotated["key"]["endpointAgentIds"]),
        (&json!("paused"), &json!("renamed"), &json!(["ep"])),
        "a rotation changes only the secret"
    );
    assert!(!rotated["key"].to_string().contains(secret_of(&fresh)));
    assert_eq!(post(&r, &format!("/api/keys/{id}"), json!({ "status": "active" })).await.0, StatusCode::OK);
    assert!(api_key_from_bearer(&r.state.store, Some(&plaintext)).await.is_err(), "the old secret is dead once the key is rotated");
    assert!(api_key_from_bearer(&r.state.store, Some(&fresh)).await.is_ok(), "the new one works once the key is active");

    let (status, same) = r.call("GET", &keys_url(P), "").await;
    assert_eq!((status, same.to_string().contains(secret_of(&fresh))), (StatusCode::OK, false));
    assert_eq!(r.call("DELETE", &format!("/api/keys/{id}"), "").await, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(r.call("GET", &keys_url(P), "").await.1, json!([]));
    assert!(api_key_from_bearer(&r.state.store, Some(&fresh)).await.is_err());
}

#[tokio::test]
async fn the_list_is_per_project_newest_first_and_an_unknown_project_is_a_404() {
    let r = world().await;
    let (older, _) = issue_key(&r, json!({ "name": "older" })).await;
    let (newer, _) = issue_key(&r, json!({ "name": "newer" })).await;
    assert_eq!(post(&r, &keys_url(Q), json!({ "name": "elsewhere" })).await.0, StatusCode::CREATED);
    let sql = format!(
        "UPDATE api_keys SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = '{older}'; \
         UPDATE api_keys SET created_at = '2026-02-01T00:00:00.000Z' WHERE id = '{newer}';"
    );
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    let (_, listed) = r.call("GET", &keys_url(P), "").await;
    let order: Vec<&str> = listed.as_array().unwrap().iter().map(|k| k["id"].as_str().unwrap()).collect();
    assert_eq!(order, [newer.as_str(), older.as_str()]);
    assert_eq!(r.call("GET", &keys_url("ghost"), "").await, (StatusCode::NOT_FOUND, json!({ "error": "project not found" })));
    let (status, _, _) = r.call_full("HEAD", &keys_url(P), &[], "").await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_create_is_refused_in_the_order_of_the_reference_and_stores_nothing() {
    let r = world().await;
    let bad = StatusCode::BAD_REQUEST;
    let refused = |body: Value| {
        let r = &r;
        async move {
            let (status, answer) = post(r, &keys_url(P), body).await;
            (status, error(&answer).to_owned())
        }
    };
    let status_error = "status must be active|paused|revoked";
    let agent = |id: &str| format!("agent {id} is not an endpoint agent in this project");
    let all_bad = json!({ "status": "gone", "endpointAgentIds": ["plain"], "caps": { "dailyTokenCap": -1 } });
    assert_eq!(refused(all_bad).await, (bad, status_error.into()), "the status comes before the allowlist and the caps");
    for status in [json!(5), json!(null), json!("Active"), json!("")] {
        assert_eq!(refused(json!({ "status": status })).await, (bad, status_error.into()));
    }
    let list_error = "endpointAgentIds must be a string[]";
    for ids in [json!("ep"), json!(null), json!([1]), json!(["ep", null]), json!({})] {
        let both = json!({ "endpointAgentIds": ids, "caps": { "dailyTokenCap": -1 } });
        assert_eq!(refused(both).await, (bad, list_error.into()), "{ids}");
    }
    let bad_agent_and_caps = |ids: Value| json!({ "endpointAgentIds": ids, "caps": { "maxConcurrentRuns": "x" } });
    assert_eq!(refused(bad_agent_and_caps(json!(["plain"]))).await, (bad, agent("plain")), "an allowlist entry is checked before the caps");
    assert_eq!(refused(bad_agent_and_caps(json!(["ep", "ghost", "plain"]))).await, (bad, agent("ghost")), "the first offender is named");
    assert_eq!(
        refused(bad_agent_and_caps(json!(["foreign"]))).await,
        (bad, agent("foreign")),
        "another project's endpoint agent is refused"
    );
    for (field, value) in [
        ("maxConcurrentRuns", json!(-1)),
        ("dailyTokenCap", json!("5")),
        ("dailySpendCap", json!(true)),
        ("dailySpendCap", json!([1])),
        ("maxConcurrentRuns", json!({})),
    ] {
        let message = format!("{field} must be a non-negative number or null");
        assert_eq!(refused(json!({ "caps": { field: value } })).await, (bad, message));
    }
    let two = json!({ "caps": { "dailySpendCap": -2, "maxConcurrentRuns": -1 } });
    assert_eq!(refused(two).await, (bad, "maxConcurrentRuns must be a non-negative number or null".into()), "fields are read in order");
    assert_eq!(count(&r, P).await, 0, "no refusal stored a key");
    let (status, answer) = post(&r, &keys_url("ghost"), json!({ "status": "gone" })).await;
    assert_eq!((status, error(&answer)), (StatusCode::NOT_FOUND, "project not found"), "the project is looked up first");
}

#[tokio::test]
async fn a_create_reads_the_members_the_way_the_reference_does() {
    let r = world().await;
    for (name, expected) in [
        (json!("n"), "n"),
        (json!(5), "5"),
        (json!(null), ""),
        (json!(true), "true"),
        (json!([1, [2, 3]]), "1,2,3"),
        (json!({ "a": 1 }), "[object Object]"),
    ] {
        let (_, made) = post(&r, &keys_url(P), json!({ "name": name })).await;
        assert_eq!(made["key"]["name"], expected, "{name}");
    }
    let (_, made) = post(&r, &keys_url(P), json!({})).await;
    assert_eq!(
        (&made["key"]["name"], &made["key"]["status"], &made["key"]["endpointAgentIds"]),
        (&json!(""), &json!("active"), &json!([]))
    );
    for caps in [json!(null), json!(5), json!("x"), json!([1]), json!({}), json!({ "maxConcurrentRuns": null })] {
        let (status, made) = post(&r, &keys_url(P), json!({ "caps": caps })).await;
        let all_null = json!({ "maxConcurrentRuns": null, "dailyTokenCap": null, "dailySpendCap": null });
        assert_eq!((status, &made["key"]["caps"]), (StatusCode::CREATED, &all_null), "{caps}");
    }
    let (_, made) = post(&r, &keys_url(P), json!({ "status": "revoked", "caps": { "maxConcurrentRuns": 0, "dailyTokenCap": 1e3 } })).await;
    assert_eq!(
        (&made["key"]["status"], &made["key"]["caps"]["maxConcurrentRuns"], &made["key"]["caps"]["dailyTokenCap"]),
        (&json!("revoked"), &json!(0), &json!(1000))
    );
    let (status, none) = r.call("POST", &keys_url(P), "").await;
    assert_eq!((status, &none["key"]["name"]), (StatusCode::CREATED, &json!("")), "no body mints an unnamed key");
    let (status, list_body) = r.call("POST", &keys_url(P), "[1]").await;
    assert_eq!((status, &list_body["key"]["name"]), (StatusCode::CREATED, &json!("")), "an array body has no members");
}

#[tokio::test]
async fn an_edit_is_refused_in_the_order_of_the_reference_and_writes_none_of_its_fields() {
    let r = world().await;
    let (id, _) = issue_key(&r, json!({ "name": "keep", "endpointAgentIds": ["ep"], "caps": { "dailyTokenCap": 7 } })).await;
    let before = stored(&r, &id).await;
    let path = format!("/api/keys/{id}");
    let bad = StatusCode::BAD_REQUEST;
    let refused = |body: Value| {
        let (r, path) = (&r, &path);
        async move {
            let (status, answer) = post(r, path, body).await;
            (status, error(&answer).to_owned())
        }
    };
    let agent = |id: &str| format!("agent {id} is not an endpoint agent in this project");
    let caps_error = "dailyTokenCap must be a non-negative number or null".to_owned();
    let status_error = "status must be active|paused|revoked".to_owned();
    let all_bad = json!({ "name": "x", "endpointAgentIds": ["plain"], "caps": { "dailyTokenCap": -1 }, "status": "gone" });
    assert_eq!(refused(all_bad).await, (bad, agent("plain")), "the allowlist comes before the caps and the status");
    let caps_and_status = json!({ "name": "x", "caps": { "dailyTokenCap": -1 }, "status": "gone" });
    assert_eq!(refused(caps_and_status).await, (bad, caps_error.clone()), "the caps come before the status");
    assert_eq!(refused(json!({ "name": "x", "status": "gone" })).await, (bad, status_error.clone()));
    assert_eq!(refused(json!({ "status": null })).await, (bad, status_error), "a null status is not absent");
    assert_eq!(refused(json!({ "endpointAgentIds": null })).await, (bad, "endpointAgentIds must be a string[]".into()));
    assert_eq!(refused(json!({ "endpointAgentIds": ["foreign"] })).await, (bad, agent("foreign")), "the key's own project decides");
    assert_eq!(refused(json!({ "caps": { "dailyTokenCap": "9" } })).await, (bad, caps_error));
    assert_eq!(stored(&r, &id).await, before, "no refused edit wrote a field");
    let (status, answer) = post(&r, "/api/keys/ghost", json!({ "status": "gone", "endpointAgentIds": ["plain"] })).await;
    assert_eq!((status, error(&answer)), (StatusCode::NOT_FOUND, "key not found"), "the key is looked up before anything else");
}

#[tokio::test]
async fn an_edit_changes_only_the_members_it_names_and_replaces_the_caps_as_a_set() {
    let r = world().await;
    let (id, plaintext) =
        issue_key(&r, json!({ "name": "keep", "endpointAgentIds": ["ep"], "caps": { "dailyTokenCap": 7, "dailySpendCap": 2 } })).await;
    let path = format!("/api/keys/{id}");
    let (status, same) = post(&r, &path, json!({})).await;
    assert_eq!((status, Some(same)), (StatusCode::OK, stored(&r, &id).await));
    let (_, edited) = post(&r, &path, json!({ "name": 5, "caps": { "maxConcurrentRuns": 3 } })).await;
    assert_eq!(edited["name"], "keep", "a non-string name is ignored");
    assert_eq!(
        edited["caps"],
        json!({ "maxConcurrentRuns": 3, "dailyTokenCap": null, "dailySpendCap": null }),
        "the caps are replaced as a set"
    );
    assert_eq!(edited["endpointAgentIds"], json!(["ep"]));
    let (_, edited) = post(&r, &path, json!({ "endpointAgentIds": ["ep2", "ep"], "status": "revoked" })).await;
    assert_eq!(
        (&edited["endpointAgentIds"], &edited["status"], &edited["caps"]["maxConcurrentRuns"]),
        (&json!(["ep2", "ep"]), &json!("revoked"), &json!(3))
    );
    let (_, edited) = post(&r, &path, json!({ "caps": null, "endpointAgentIds": [] })).await;
    assert_eq!(
        (&edited["caps"], &edited["endpointAgentIds"]),
        (&json!({ "maxConcurrentRuns": null, "dailyTokenCap": null, "dailySpendCap": null }), &json!([]))
    );
    assert_eq!(post(&r, &path, json!({ "status": "active" })).await.0, StatusCode::OK);
    assert!(api_key_from_bearer(&r.state.store, Some(&plaintext)).await.is_ok(), "an edit never touches the secret");
}

#[tokio::test]
async fn a_key_that_is_not_there_is_a_404_on_a_rotate_and_a_delete_and_a_deleted_key_cannot_be_rotated() {
    let r = world().await;
    assert_eq!(post(&r, "/api/keys/ghost/rotate", json!({})).await, (StatusCode::NOT_FOUND, json!({ "error": "key not found" })));
    assert_eq!(r.call("DELETE", "/api/keys/ghost", "").await, (StatusCode::NOT_FOUND, json!({ "error": "key not found" })));
    let (id, _) = issue_key(&r, json!({})).await;
    assert_eq!(r.call("DELETE", &format!("/api/keys/{id}"), "").await.0, StatusCode::OK);
    assert_eq!(post(&r, &format!("/api/keys/{id}/rotate"), json!({})).await.0, StatusCode::NOT_FOUND);
    assert_eq!(r.call("DELETE", &format!("/api/keys/{id}"), "").await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_malformed_body_is_answered_by_the_framework_on_every_write() {
    let r = world().await;
    let (id, _) = issue_key(&r, json!({})).await;
    for (method, path) in [
        ("POST", keys_url(P)),
        ("POST", format!("/api/keys/{id}")),
        ("POST", format!("/api/keys/{id}/rotate")),
        ("DELETE", format!("/api/keys/{id}")),
    ] {
        r.refuses_a_bad_body(method, &path).await;
    }
    assert_eq!(stored(&r, &id).await.map(|k| k["rotatedAt"].clone()), Some(Value::Null), "no refused body rotated the key");
}

#[tokio::test]
async fn the_writes_need_the_loopback_secret_and_a_remote_caller_is_refused_every_key_route() {
    let r = world().await;
    let (id, _) = issue_key(&r, json!({ "name": "t" })).await;
    let writes = [
        ("POST", keys_url(P)),
        ("POST", format!("/api/keys/{id}")),
        ("POST", format!("/api/keys/{id}/rotate")),
        ("DELETE", format!("/api/keys/{id}")),
    ];
    for (method, path) in &writes {
        let json = [("content-type", "application/json")];
        let (status, _) = send(&r.router, method, path, &json, r#"{"status":"revoked"}"#, Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path} without the secret");
        let mcp = [("authorization", "Bearer an-mcp-session-token"), json[0]];
        assert_eq!(
            send(&r.router, method, path, &mcp, "{}", Some(LOOPBACK)).await.0,
            StatusCode::UNAUTHORIZED,
            "{method} {path} with another credential"
        );
        let with_secret = [("authorization", r.bearer.as_str()), json[0]];
        let (status, _) = send(&r.router, method, path, &with_secret, "{}", Some("10.0.0.5:4000")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path} from a remote peer, secret and all");
    }
    let after = stored(&r, &id).await.unwrap();
    assert_eq!(
        (&after["status"], &after["rotatedAt"], count(&r, P).await),
        (&json!("active"), &Value::Null, 1),
        "no refused write changed anything"
    );
    for method in ["GET", "HEAD"] {
        assert_eq!(send(&r.router, method, &keys_url(P), &[], "", Some(LOOPBACK)).await.0, StatusCode::OK, "{method}");
    }
}

#[tokio::test]
async fn a_remote_caller_holding_a_valid_token_is_refused_all_five_key_routes_and_the_list_is_not_on_the_remote_list() {
    use crate::bearer::fake::Records;
    use crate::rate_limit::ManualClock;
    use crate::remote_guard::{RemoteEndpoint, RemoteWall};
    use crate::remote_tier::{remote_tier, RemoteTier};
    use crate::trust::ListenerMark;
    use loom_contract::config::RemoteAccessConfig;
    use loom_contract::enums::KeyStatus;

    let r = world().await;
    let mut records = Records::default();
    let (_, token) = records.add_gateway_token(KeyStatus::Active);
    let cfg = RemoteAccessConfig { enabled: true, bind_host: "box.example.com".into(), ..Default::default() };
    let wall = std::sync::Arc::new(RemoteWall::new(
        &cfg,
        Some(RemoteEndpoint { https: true, port: 8443 }),
        std::sync::Arc::new(records),
        ManualClock::new(),
    ));
    let auth = format!("Bearer {token}");
    let headers = [("host", "box.example.com:8443"), ("authorization", auth.as_str()), ("content-type", "application/json")];
    for (method, path, pattern) in [
        ("GET", "/api/projects/x/keys", "/api/projects/{id}/keys"),
        ("POST", "/api/projects/x/keys", "/api/projects/{id}/keys"),
        ("POST", "/api/keys/x", "/api/keys/{key_id}"),
        ("POST", "/api/keys/x/rotate", "/api/keys/{key_id}/rotate"),
        ("DELETE", "/api/keys/x", "/api/keys/{key_id}"),
    ] {
        assert_eq!(remote_tier(method, pattern), RemoteTier::Zero, "{method} {pattern}");
        let wall = wall.clone();
        let (status, _, body) = send_with(&r.router, method, path, &headers, "{}", Some("203.0.113.9:50000"), move |ext| {
            ext.insert(ListenerMark::Remote);
            ext.insert(wall);
        })
        .await;
        assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, r#"{"error":"forbidden"}"#), "{method} {path}");
    }
    assert_eq!(remote_tier("HEAD", "/api/projects/{id}/keys"), RemoteTier::Zero, "a HEAD never inherits its GET's tier");
    let (status, _, _) = send_with(&r.router, "HEAD", "/api/projects/x/keys", &headers, "", Some("203.0.113.9:50000"), move |ext| {
        ext.insert(ListenerMark::Remote);
        ext.insert(wall);
    })
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "HEAD /api/projects/x/keys from a remote caller holding a valid token");
    assert_eq!(count(&r, P).await, 0, "nothing was minted");
}

/// A cap literal too large for a double (`1e400`) is `Infinity` to the reference's `JSON.parse`, which `Number.isFinite` refuses on every cap
/// field, on create and on edit; nothing is written.
#[tokio::test]
async fn a_cap_too_large_for_a_double_is_refused_on_every_field_for_create_and_edit_and_writes_nothing() {
    let r = world().await;
    let (id, _) = issue_key(&r, json!({ "caps": { "dailyTokenCap": 7 } })).await;
    let before = count(&r, P).await;
    for field in ["maxConcurrentRuns", "dailyTokenCap", "dailySpendCap"] {
        for literal in ["1e400", "-1e400"] {
            let body = format!(r#"{{"caps":{{"{field}":{literal}}}}}"#);
            let want = (StatusCode::BAD_REQUEST, json!({ "error": format!("{field} must be a non-negative number or null") }));
            assert_eq!(r.call("POST", &keys_url(P), &body).await, want, "create {field} {literal}");
            assert_eq!(r.call("POST", &format!("/api/keys/{id}"), &body).await, want, "edit {field} {literal}");
        }
    }
    assert_eq!(count(&r, P).await, before, "no key was minted");
    let (_, listed) = r.call("GET", &keys_url(P), "").await;
    let kept = listed.as_array().and_then(|keys| keys.iter().find(|k| k["id"] == json!(&id))).map(|k| k["caps"]["dailyTokenCap"].clone());
    assert_eq!(kept, Some(json!(7)), "the edit wrote nothing");
}

/// `(b.name ?? "").toString()`: an `Infinity` name is the text `Infinity`, not the empty text a `null` would give.
#[tokio::test]
async fn a_name_too_large_for_a_double_is_the_text_infinity() {
    let r = world().await;
    for (literal, text) in [("1e400", "Infinity"), ("-1e400", "-Infinity"), ("[1e400,2]", "Infinity,2"), ("null", "")] {
        let (status, made) = r.call("POST", &keys_url(P), &format!(r#"{{"name":{literal}}}"#)).await;
        assert_eq!((status, &made["key"]["name"]), (StatusCode::CREATED, &json!(text)), "name {literal}");
    }
}

#[tokio::test]
async fn a_write_the_transaction_refused_answers_the_one_400_text_and_a_vanished_key_a_404() {
    let answer = |write| async move {
        let response = super::answer_write(write, |_| unreachable!("nothing was written"));
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        (status, serde_json::from_slice::<Value>(&bytes).unwrap())
    };
    assert_eq!(
        answer(Ok(loom_store::KeyWrite::BadEndpointAgent("x".into()))).await,
        (StatusCode::BAD_REQUEST, json!({ "error": "agent x is not an endpoint agent in this project" }))
    );
    assert_eq!(answer(Ok(loom_store::KeyWrite::NotFound)).await, (StatusCode::NOT_FOUND, json!({ "error": "key not found" })));
}

#[tokio::test]
async fn the_kill_route_is_not_ported_so_it_neither_pauses_the_key_nor_answers_a_count() {
    let r = world().await;
    let (id, _) = issue_key(&r, json!({})).await;
    let (status, answer) = post(&r, &format!("/api/keys/{id}/kill"), json!({})).await;
    assert!(!status.is_success(), "{status} {answer}");
    assert!(answer.get("cancelled").is_none(), "{answer}");
    assert_eq!(stored(&r, &id).await.unwrap()["status"], "active", "the kill switch would have paused it");
}
