use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use axum::http::StatusCode;
use loom_contract::enums::ConnectionAuthScheme;
use loom_store::NewConnection;
use serde_json::{json, Value};
use tracing_subscriber::fmt::MakeWriter;

use crate::fixture::{rig, send_with, Rig};

const P: &str = "conn-project-p";
const BASE: [&str; 6] = ["id", "name", "host", "authScheme", "projectId", "createdAt"];
const SECRET: &str = "PLAINTEXT-SECRET-5320";

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Captured {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl MakeWriter<'_> for Captured {
    type Writer = Captured;

    fn make_writer(&self) -> Captured {
        self.clone()
    }
}

/// Everything any thread logs from here on, shared by the tests of this module; the probe line proves the capture is live.
fn logs() -> String {
    static LOG: OnceLock<Captured> = OnceLock::new();
    let log = LOG.get_or_init(|| {
        let log = Captured::default();
        let subscriber = tracing_subscriber::fmt().with_writer(log.clone()).with_ansi(false).finish();
        tracing::subscriber::set_global_default(subscriber).expect("no other test installs a global subscriber");
        log
    });
    tracing::error!("connection-log-probe");
    let text = String::from_utf8_lossy(&log.0.lock().unwrap_or_else(PoisonError::into_inner)).into_owned();
    assert!(text.contains("connection-log-probe"), "the log capture is not live");
    text
}

async fn world() -> Rig {
    logs();
    let r = rig().await;
    r.add_project(P, "p", "/v/p").await;
    r
}

fn names(value: &Value) -> Vec<&str> {
    value.as_object().unwrap().keys().map(String::as_str).collect()
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

async fn post(r: &Rig, body: Value) -> (StatusCode, Value) {
    r.call("POST", "/api/connections", &body.to_string()).await
}

async fn patch(r: &Rig, id: &str, body: Value) -> (StatusCode, Value) {
    r.call("PATCH", &format!("/api/connections/{id}"), &body.to_string()).await
}

fn good(name: &str) -> Value {
    json!({ "name": name, "host": "api.example.com", "authScheme": "bearer", "secret": SECRET })
}

async fn made(r: &Rig, name: &str) -> String {
    let (status, view) = post(r, good(name)).await;
    assert_eq!(status, StatusCode::CREATED, "{view}");
    view["id"].as_str().unwrap().to_owned()
}

async fn stored(r: &Rig, id: &str) -> loom_contract::connection::ConnectionRow {
    r.state.store.connection_get(id.to_owned()).await.unwrap().unwrap()
}

async fn events(r: &Rig) -> Vec<Value> {
    let sql = "SELECT detail_json FROM orchestration_events WHERE kind = 'connection_updated' ORDER BY seq";
    r.state
        .store
        .call(move |c| {
            let mut stmt = c.prepare(sql)?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows.iter().map(|text| serde_json::from_str(text).unwrap()).collect())
        })
        .await
        .unwrap()
}

/// No stored secret, plaintext or ciphertext, in any of the texts.
fn assert_no_secret(texts: &[String], stored_blob: &str) {
    for text in texts {
        assert!(!text.contains(SECRET), "the plaintext leaked into {text}");
        assert!(!stored_blob.is_empty() && !text.contains(stored_blob), "the ciphertext leaked into {text}");
    }
}

#[tokio::test]
async fn a_connection_is_created_listed_edited_and_deleted_and_no_answer_carries_the_secret() {
    let r = world().await;
    let (status, created) = post(&r, json!({ "name": "  gh ", "host": " api.example.com ", "authScheme": "api-key", "secret": format!(" {SECRET}\n"), "projectId": P, "apiKeyHeader": " X-Token " })).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(names(&created), [&BASE[..], &["apiKeyHeader"]].concat(), "{created}");
    let id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(
        created,
        json!({ "id": id, "name": "gh", "host": "api.example.com", "authScheme": "api-key", "projectId": P, "createdAt": created["createdAt"], "apiKeyHeader": "X-Token" })
    );
    let row = stored(&r, &id).await;
    assert!(row.secret_blob.as_str().starts_with("v1:"), "the secret is stored as an envelope");
    let opened = loom_keys::decrypt_secret(row.secret_blob.as_str(), &r.state.projects.dirs.home.join("secret.key")).unwrap();
    assert_eq!(opened.as_str(), SECRET, "the stored secret is the trimmed plaintext");

    let (status, listed) = r.call("GET", "/api/connections", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(names(&listed[0]), [&BASE[..], &["apiKeyHeader", "autoProvisioned"]].concat());
    assert_eq!(listed[0]["autoProvisioned"], false);

    let (status, edited) = patch(&r, &id, json!({ "name": "renamed", "secret": "ROTATED-SECRET-5320" })).await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    assert_eq!(names(&edited), [&BASE[..], &["apiKeyHeader", "autoProvisioned"]].concat());
    assert_eq!((edited["name"].clone(), edited["autoProvisioned"].clone()), (json!("renamed"), json!(false)));
    let rotated = stored(&r, &id).await;
    assert_ne!(rotated.secret_blob, row.secret_blob);
    let opened = loom_keys::decrypt_secret(rotated.secret_blob.as_str(), &r.state.projects.dirs.home.join("secret.key")).unwrap();
    assert_eq!(opened.as_str(), "ROTATED-SECRET-5320");

    let (_, again) = r.call("GET", "/api/connections", "").await;
    let texts = [created.to_string(), listed.to_string(), edited.to_string(), again.to_string(), logs()];
    assert_no_secret(&texts, row.secret_blob.as_str());
    assert_no_secret(&texts, rotated.secret_blob.as_str());
    assert!(texts.iter().all(|t| !t.contains("ROTATED-SECRET-5320")));

    assert_eq!(r.call("DELETE", &format!("/api/connections/{id}"), "").await, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(
        r.call("DELETE", &format!("/api/connections/{id}"), "").await,
        (StatusCode::OK, json!({ "ok": true })),
        "a delete is idempotent"
    );
    assert_eq!(r.call("GET", "/api/connections", "").await.1, json!([]));
}

#[tokio::test]
async fn a_create_has_no_auto_provisioned_member_and_a_list_row_is_flagged_by_a_provisioning_question() {
    let r = world().await;
    let (_, created) = post(&r, good("a")).await;
    assert!(created.get("autoProvisioned").is_none());
    let id = created["id"].as_str().unwrap().to_owned();
    let (_, before) = r.call("GET", "/api/connections", "").await;
    assert_eq!(before[0]["autoProvisioned"], false);
    let sql = format!(
        "PRAGMA foreign_keys = OFF; INSERT INTO questions (id, session_id, project_id, type, title, provision_connection_id, created_at) \
         VALUES ('q1', 's', '{P}', 'credential', 't', '{id}', '2026-01-01T00:00:00.000Z'); PRAGMA foreign_keys = ON;"
    );
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    let (_, after) = r.call("GET", "/api/connections", "").await;
    assert_eq!(after[0]["autoProvisioned"], true);
    let (_, edited) = patch(&r, &id, json!({ "name": "b" })).await;
    assert_eq!(edited["autoProvisioned"], true);
}

#[tokio::test]
async fn a_create_is_refused_in_the_reference_order_with_the_reference_text() {
    let r = world().await;
    let cases = [
        (json!({ "name": "a", "host": "h.example.com" }), "name, host, and secret must be strings"),
        (json!({ "name": 1, "host": "h", "secret": "s", "authScheme": "bearer" }), "name, host, and secret must be strings"),
        (json!({ "name": "a", "host": "h.example.com", "secret": "s", "authScheme": "oauth2" }), "authScheme must be 'api-key' or 'bearer'"),
        (json!({ "name": "a", "host": "h.example.com", "secret": "s" }), "authScheme must be 'api-key' or 'bearer'"),
        (json!({ "name": "a", "host": "h.example.com", "secret": "s", "authScheme": "bearer", "projectId": "ghost" }), "projectId, when given, must be an existing project's id"),
        (json!({ "name": "a", "host": "h.example.com", "secret": "s", "authScheme": "bearer", "projectId": 7 }), "projectId, when given, must be an existing project's id"),
        (json!({ "name": " ", "host": "h.example.com", "secret": "s", "authScheme": "bearer", "projectId": "ghost" }), "projectId, when given, must be an existing project's id"),
        (json!({ "name": " ", "host": "h", "secret": "s", "authScheme": "bearer" }), "name must be a non-empty string of at most 200 characters"),
        (json!({ "name": "a", "host": "h.example.com", "secret": "s", "authScheme": "bearer", "apiKeyHeader": "X-Token" }), "apiKeyHeader applies to an api-key connection only"),
        (json!({ "name": "a", "host": "h.example.com", "secret": "s", "authScheme": "bearer", "allowPlainHttp": "yes" }), "allowPlainHttp, when given, must be a boolean"),
        (json!({ "name": "a", "host": "https://h.example.com", "secret": "s", "authScheme": "bearer" }), "host must be host[:port], not a URL — remove the scheme (e.g. 'https://'). Requests use HTTPS by default; tick 'Allow plain HTTP' on the connection to use http"),
        (json!({ "name": "a", "host": "h.example.com", "secret": "  ", "authScheme": "bearer" }), "secret must be a non-empty string of at most 8192 characters"),
    ];
    for (body, want) in cases {
        let (status, got) = post(&r, body.clone()).await;
        assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, want), "{body}");
    }
    assert_eq!(r.call("GET", "/api/connections", "").await.1, json!([]), "a refusal stores nothing");
}

#[tokio::test]
async fn a_plain_http_connection_is_judged_by_the_lan_rules_and_the_daemons_own_port() {
    let r = world().await;
    let plain = |host: &str| post(&r, json!({ "name": host, "host": host, "authScheme": "bearer", "secret": "s", "allowPlainHttp": true }));
    let (status, got) = plain("8.8.8.8").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&got).starts_with("plain http is only allowed"), "{got}");
    let port = r.state.config.validator_env.daemon_port;
    let (status, got) = plain(&format!("127.0.0.1:{port}")).await;
    assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, "refused: the host points at this daemon's own port"));
    let (status, got) = plain("192.168.1.5:8080").await;
    assert_eq!((status, got["allowPlainHttp"].clone()), (StatusCode::CREATED, json!(true)));
}

#[tokio::test]
async fn a_duplicate_name_is_a_409_on_create_and_on_rename() {
    let r = world().await;
    let first = made(&r, "taken").await;
    let (status, got) = post(&r, good("taken")).await;
    assert_eq!((status, error(&got)), (StatusCode::CONFLICT, "a connection with that name already exists"));
    let other = made(&r, "other").await;
    let (status, got) = patch(&r, &other, json!({ "name": "taken" })).await;
    assert_eq!((status, error(&got)), (StatusCode::CONFLICT, "a connection with that name already exists"));
    assert_eq!(patch(&r, &first, json!({ "name": "taken" })).await.0, StatusCode::OK, "a name it already holds is no change");
    assert_eq!(events(&r).await.len(), 0, "a refused or unchanged edit files no event");
}

#[tokio::test]
async fn an_edit_is_refused_in_the_reference_order_and_a_missing_connection_is_a_404() {
    let r = world().await;
    let id = made(&r, "a").await;
    assert_eq!(patch(&r, "ghost", json!({})).await, (StatusCode::NOT_FOUND, json!({ "error": "no connection with that id" })));
    let (status, got) = patch(&r, &id, json!({ "projectId": "other" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&got).starts_with("projectId cannot be changed on a bearer connection (immutable;"), "{got}");
    assert_eq!(patch(&r, &id, json!({ "authScheme": "ssh" })).await.1, json!({ "error": "authScheme must be 'api-key' or 'bearer'" }));
    assert_eq!(patch(&r, &id, json!({ "secret": 5 })).await.1, json!({ "error": "secret, when given, must be a string" }));
    let (status, got) = patch(&r, &id, json!({ "apiKeyHeader": "X-Token" })).await;
    assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, "apiKeyHeader applies to an api-key connection only"));
    r.state.store.connection_create(NewConnection::new("box", "10.0.0.1", ConnectionAuthScheme::Ssh, "k")).await.unwrap();
    let ssh = r.state.store.connections_list().await.unwrap().into_iter().find(|c| c.name == "box").unwrap().id;
    let (status, got) = patch(&r, &ssh, json!({ "name": "x" })).await;
    assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, "an ssh connection is edited through PUT /api/connections/:id/ssh"));
}

#[tokio::test]
async fn an_edit_and_its_audit_event_commit_together_and_the_event_names_fields_only() {
    let r = world().await;
    let id = made(&r, "a").await;
    let (status, _) = patch(&r, &id, json!({ "name": "b", "host": "new.example.com", "secret": "ROTATED-SECRET-5320" })).await;
    assert_eq!(status, StatusCode::OK);
    let filed = events(&r).await;
    assert_eq!(filed.len(), 1);
    assert_eq!(
        (filed[0]["connectionId"].clone(), filed[0]["fields"].clone(), filed[0]["secretRotated"].clone()),
        (json!(id), json!(["name", "host"]), json!(true))
    );
    assert!(!filed[0].to_string().contains("ROTATED") && !filed[0].to_string().contains(SECRET));
    let (_, same) = patch(&r, &id, json!({ "name": "b", "secret": " " })).await;
    assert_eq!(same["name"], "b");
    assert_eq!(events(&r).await.len(), 1, "an edit that changes nothing files no event");
}

#[tokio::test]
async fn a_failed_audit_append_saves_nothing_and_answers_the_fixed_500() {
    let r = world().await;
    let id = made(&r, "a").await;
    r.state.store.call(|c| Ok(c.execute_batch("DROP TABLE orchestration_events")?)).await.unwrap();
    let (status, got) = patch(&r, &id, json!({ "name": "b" })).await;
    assert_eq!((status, got), (StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "could not save the connection" })));
    assert_eq!(stored(&r, &id).await.name, "a", "the update rolled back with its event");
}

#[tokio::test]
async fn a_key_file_that_cannot_be_read_is_a_409_unreadable_and_neither_the_answer_nor_the_log_names_its_path() {
    let r = world().await;
    let id = made(&r, "a").await;
    let key = r.state.projects.dirs.home.join("secret.key");
    std::fs::remove_file(&key).unwrap();
    std::fs::create_dir(&key).unwrap();
    let real = std::fs::read(&key).unwrap_err();
    let want = format!("The secret key file could not be read: {} (os error {})", real.kind(), real.raw_os_error().unwrap());
    let created = post(&r, good("b")).await;
    let edited = patch(&r, &id, json!({ "secret": "x" })).await;
    for (status, body) in [&created, &edited] {
        assert_eq!(*status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "SECRET_KEY_UNREADABLE");
        assert_eq!(body["error"], format!("{want}."), "the text names the kind and the OS code, never the path");
    }
    let home = r.state.projects.dirs.home.to_string_lossy().into_owned();
    let leaf = r.state.projects.dirs.home.file_name().unwrap().to_string_lossy().into_owned();
    for text in [created.1.to_string(), edited.1.to_string(), logs()] {
        assert!(!text.contains(&home) && !text.contains(&leaf), "a body or log line names the key file's location: {text}");
    }
    assert_eq!(r.state.store.connections_list().await.unwrap().len(), 1, "a refused create stores nothing");
}

#[tokio::test]
async fn a_missing_key_while_secrets_are_stored_refuses_every_save_with_409_and_mints_nothing() {
    let r = world().await;
    let id = made(&r, "a").await;
    let blob = stored(&r, &id).await.secret_blob;
    let key = r.state.projects.dirs.home.join("secret.key");
    let original = std::fs::read(&key).unwrap();
    std::fs::remove_file(&key).unwrap();
    let want_error = "secret key file is missing — Loom won't save new secrets until the original secret.key is restored (a new key would strand the secrets already stored)";
    let created = post(&r, good("b")).await;
    let rotated = patch(&r, &id, json!({ "secret": "x" })).await;
    for (status, body) in [&created, &rotated] {
        assert_eq!((*status, body), (StatusCode::CONFLICT, &json!({ "error": want_error, "code": "SECRET_KEY_MISSING" })));
    }
    assert!(!key.exists(), "no key was minted over the stored secrets");
    assert_eq!(r.state.store.connections_list().await.unwrap().len(), 1, "the refused create stored nothing");
    assert_eq!(stored(&r, &id).await.secret_blob, blob, "the refused rotation left the sealed row as it was");
    assert_eq!(patch(&r, &id, json!({ "name": "renamed" })).await.0, StatusCode::OK, "an edit that seals nothing still works");
    std::fs::write(&key, original).unwrap();
    assert_eq!(post(&r, good("c")).await.0, StatusCode::CREATED, "with the original key back the save works");
}

#[tokio::test]
async fn a_wrong_length_key_is_a_409_unreadable_that_says_so_and_a_missing_key_with_nothing_stored_is_created() {
    let r = world().await;
    let key = r.state.projects.dirs.home.join("secret.key");
    std::fs::create_dir_all(key.parent().unwrap()).unwrap();
    std::fs::write(&key, [1u8; 5]).unwrap();
    let (status, body) = post(&r, good("a")).await;
    let want = "The secret key file is the wrong length (expected 32 bytes). It may be cut short or not Loom's key; put the original secret.key back.";
    assert_eq!((status, body), (StatusCode::CONFLICT, json!({ "error": want, "code": "SECRET_KEY_UNREADABLE" })));
    std::fs::remove_file(&key).unwrap();
    assert_eq!(post(&r, good("a")).await.0, StatusCode::CREATED, "no sealed rows: the key is created as before");
    assert_eq!(std::fs::read(&key).unwrap().len(), 32);
}

#[tokio::test]
async fn the_list_shows_every_stored_scheme_with_its_non_secret_state_and_never_a_secret() {
    let r = world().await;
    made(&r, "k").await; // first, while no row is sealed: with the planted rows below and no key, a save is refused (primary 6ad95cfe)
    let mut oauth = NewConnection::new("g", "oauth.example.com", ConnectionAuthScheme::Oauth2, "CIPHER-OAUTH");
    oauth.provider = Some("google".into());
    oauth.client_id = Some("CLIENT-ID-5320".into());
    oauth.scopes = Some("a b".into());
    r.state.store.connection_create(oauth).await.unwrap();
    let mut ssh = NewConnection::new("box", "10.0.0.1", ConnectionAuthScheme::Ssh, "CIPHER-SSH");
    ssh.ssh_port = Some(2222);
    ssh.ssh_user = Some("deploy".into());
    r.state.store.connection_create(ssh).await.unwrap();
    let (_, listed) = r.call("GET", "/api/connections", "").await;
    let text = listed.to_string();
    for hidden in ["CIPHER-OAUTH", "CIPHER-SSH", "CLIENT-ID-5320", SECRET, "secretBlob", "secret_blob"] {
        assert!(!text.contains(hidden), "{hidden} leaked into {text}");
    }
    let by = |name: &str| listed.as_array().unwrap().iter().find(|c| c["name"] == name).unwrap().clone();
    assert_eq!(names(&by("g"))[6..], ["provider", "scopes", "connected", "tokenExpiresAt", "needsReauth", "autoProvisioned"]);
    assert_eq!(
        names(&by("box"))[6..],
        ["port", "user", "readOnly", "shellSyntax", "commandAllowlist", "riskyCommandPatterns", "autoProvisioned"]
    );
    assert_eq!(names(&by("k")), [&BASE[..], &["autoProvisioned"]].concat());
}

#[tokio::test]
async fn a_stored_host_the_validator_now_refuses_is_flagged_on_the_list_and_never_fixed() {
    let r = world().await;
    r.state.store.connection_create(NewConnection::new("old", "https://legacy.example", ConnectionAuthScheme::Bearer, "c")).await.unwrap();
    let (_, listed) = r.call("GET", "/api/connections", "").await;
    assert_eq!(listed[0]["invalidHost"], true);
    assert!(listed[0]["invalidHostReason"].as_str().unwrap().starts_with("host must be host[:port]"));
    assert_eq!(listed[0]["host"], "https://legacy.example");
}

/// `1e400` is `Infinity` to the reference, a number and so neither absent nor null: a non-string `projectId` is refused, and so is a non-string
/// `apiKeyHeader`, on create and on edit, where a `null` would have meant "none" and "clear".
#[tokio::test]
async fn a_number_too_large_for_a_double_is_a_number_not_a_null_for_project_id_and_api_key_header() {
    let r = world().await;
    for literal in ["1e400", "-1e400"] {
        let create = |extra: &str| format!(r#"{{"name":"a","host":"api.example.com","authScheme":"api-key","secret":"s",{extra}}}"#);
        let refused = |text: &str| (StatusCode::BAD_REQUEST, json!({ "error": text }));
        assert_eq!(
            r.call("POST", "/api/connections", &create(&format!(r#""projectId":{literal}"#))).await,
            refused("projectId, when given, must be an existing project's id"),
            "create projectId {literal}"
        );
        assert_eq!(
            r.call("POST", "/api/connections", &create(&format!(r#""apiKeyHeader":{literal}"#))).await,
            refused("apiKeyHeader, when given, must be a string"),
            "create apiKeyHeader {literal}"
        );
    }
    let id = made(&r, "b").await;
    let (status, got) = r.call("PATCH", &format!("/api/connections/{id}"), r#"{"apiKeyHeader":1e400}"#).await;
    assert_eq!((status, got), (StatusCode::BAD_REQUEST, json!({ "error": "apiKeyHeader, when given, must be a string" })));
}

#[tokio::test]
async fn a_bad_body_is_the_frameworks_answer_on_every_write() {
    let r = world().await;
    let id = made(&r, "a").await;
    r.refuses_a_bad_body("POST", "/api/connections").await;
    r.refuses_a_bad_body("PATCH", &format!("/api/connections/{id}")).await;
    r.refuses_a_bad_body("DELETE", &format!("/api/connections/{id}")).await;
    let (status, got) = r.call("POST", "/api/connections", "[1]").await;
    assert_eq!(
        (status, error(&got)),
        (StatusCode::BAD_REQUEST, "name, host, and secret must be strings"),
        "a non-object body reads as {{}}"
    );
}

#[tokio::test]
async fn a_remote_caller_holding_a_valid_token_is_refused_all_four_routes_and_the_head_of_the_list() {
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
    let wall = Arc::new(RemoteWall::new(&cfg, Some(RemoteEndpoint { https: true, port: 8443 }), Arc::new(records), ManualClock::new()));
    let auth = format!("Bearer {token}");
    let headers = [("host", "box.example.com:8443"), ("authorization", auth.as_str()), ("content-type", "application/json")];
    for (method, path, pattern) in [
        ("GET", "/api/connections", "/api/connections"),
        ("HEAD", "/api/connections", "/api/connections"),
        ("POST", "/api/connections", "/api/connections"),
        ("PATCH", "/api/connections/x", "/api/connections/{id}"),
        ("DELETE", "/api/connections/x", "/api/connections/{id}"),
    ] {
        assert_eq!(remote_tier(method, pattern), RemoteTier::Zero, "{method} {pattern}");
        let wall = wall.clone();
        let (status, _, body) = send_with(&r.router, method, path, &headers, "{}", Some("203.0.113.9:50000"), move |ext| {
            ext.insert(ListenerMark::Remote);
            ext.insert(wall);
        })
        .await;
        let want = if method == "HEAD" { "" } else { r#"{"error":"forbidden"}"# };
        assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, want), "{method} {path}");
    }
}

#[tokio::test]
async fn a_plain_http_host_on_the_remote_access_proxy_port_is_refused_like_the_daemons_own() {
    let r = world().await;
    r.state
        .store
        .platform_config_replace("human".into(), |_, _| Ok::<_, String>(json!({ "remoteAccess": { "proxyPort": 9443 } })))
        .await
        .unwrap();
    let (status, got) =
        post(&r, json!({ "name": "p", "host": "127.0.0.1:9443", "authScheme": "bearer", "secret": "s", "allowPlainHttp": true })).await;
    assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, "refused: the host points at this daemon's own port"));
}

#[tokio::test]
async fn an_array_or_text_body_has_the_own_key_zero_which_no_edit_may_name() {
    let r = world().await;
    let id = made(&r, "gh").await;
    let want = "0 cannot be changed on a bearer connection (unsupported; editable: name, host, authScheme, secret, allowPlainHttp, apiKeyHeader) \u{2014} delete and re-create the connection to change it";
    for body in [json!([1]), json!([null, 2]), json!("abc")] {
        let (status, got) = patch(&r, &id, body.clone()).await;
        assert_eq!((status, error(&got)), (StatusCode::BAD_REQUEST, want), "{body}");
    }
    for body in [json!([]), json!(""), json!(null), json!(5)] {
        let (status, got) = patch(&r, &id, body.clone()).await;
        assert_eq!((status, got["name"].clone()), (StatusCode::OK, json!("gh")), "{body}");
    }
}

#[tokio::test]
async fn a_host_change_that_would_break_a_profiles_codex_provider_is_a_409_and_changes_nothing() {
    let r = world().await;
    let (status, conn) = post(&r, json!({ "name": "acme", "host": "api.acme.test", "authScheme": "bearer", "secret": "s" })).await;
    assert_eq!(status, StatusCode::CREATED, "{conn}");
    let id = conn["id"].as_str().unwrap().to_owned();
    let body = json!({ "name": "Bound", "harness": "codex", "codexProvider": { "id": "acme", "baseUrl": "https://api.acme.test/v1", "connectionId": id } });
    let (status, profile) = r.call("POST", "/api/profiles", &body.to_string()).await;
    assert_eq!(status, StatusCode::CREATED, "{profile}");
    let before = events(&r).await.len();
    let (status, got) = patch(&r, &id, json!({ "host": "other.acme.test" })).await;
    assert_eq!(
        (status, error(&got)),
        (
            StatusCode::CONFLICT,
            "host change refused: profile(s) \"Bound\" use this connection as their codexProvider and the new host no longer matches the provider's baseUrl host \u{2014} update or retire those first"
        )
    );
    assert_eq!(stored(&r, &id).await.host, "api.acme.test");
    assert_eq!(events(&r).await.len(), before, "a refused edit writes no audit event");
    let (status, got) = patch(&r, &id, json!({ "name": "acme2", "host": "api.acme.test" })).await;
    assert_eq!((status, got["host"].clone()), (StatusCode::OK, json!("api.acme.test")));
}
