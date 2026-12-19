//! The platform and project config routes. The reads are Public like every other GET (TS guards only non-GET `/api/*`, decision 214caa53:
//! a remote caller is refused by the remote tier wall, not here); the two PATCHes are human-only: a config can carry a gate command, an
//! alert webhook and delivered secrets.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::config::merge_gate::merge_gate_cadence;
use loom_contract::config::patch::merge_platform_patch;
use loom_contract::config::platform_schema::{validate_platform_config_override, validate_platform_config_patch_with};
use loom_contract::config::schema::Env;
use loom_contract::config::{resolve_config, EnvLayer};
use loom_contract::error::ErrorKind;
use loom_contract::number::Infinities;
use loom_contract::project::Project;
use loom_store::mask::{redact_alert_webhook_in_config, redact_session_env_in_config};
use loom_store::{ConfigHistoryEntry, ConfigReplace, SafeRefusal, StoreError, Transaction, HISTORY_LIMIT};
use serde_json::{json, Value};

use crate::api::request_body_with_infinities;
use crate::error::ApiError;
use crate::project_patch::{plan, Plan};
use crate::AppState;

type ApiResult = Result<Json<Value>, ApiError>;

/// Rescans the vaults a changed `sharedVaultRoots` list may now recognise.
pub trait SharedVaultRoots: Send + Sync {
    fn changed(&self) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>>;
}

/// The default until the vault routes (cards be6d735f and P8-9) own a rescan.
pub struct NoVaultRescan;

impl SharedVaultRoots for NoVaultRescan {
    fn changed(&self) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
}

/// Told, inside the write's own transaction, that a human PATCH changed a project's effective merge-gate cadence, so the project's
/// `gateOwed` flag can be cleared atomically with the config write. It runs on the database thread and must not call back into the `Store`.
/// TS clears after the replace, outside it; doing it in the transaction is a deliberate atomicity improvement.
pub trait MergeGateCadenceSink: Send + Sync {
    fn cadence_changed(&self, tx: &Transaction<'_>, project_id: &str) -> Result<(), StoreError>;
}

/// The sink the daemon runs: clears `gateOwed` on every repo of the project that owes a gate and writes the `cleared` ring row.
pub struct ClearGateOwed;

impl MergeGateCadenceSink for ClearGateOwed {
    fn cadence_changed(&self, tx: &Transaction<'_>, project_id: &str) -> Result<(), StoreError> {
        loom_store::clear_owed_on_cadence_change(tx, project_id).map(drop)
    }
}

/// What the config routes need beyond the store: the validators' environment, the env layer the resolved view reads, and the rescan hook.
#[derive(Clone)]
pub struct ConfigContext {
    pub validator_env: Env,
    pub layer: EnvLayer,
    pub vault_roots: Arc<dyn SharedVaultRoots>,
    pub gate_owed: Arc<dyn MergeGateCadenceSink>,
}

fn fault(e: &impl std::fmt::Display) -> ApiError {
    tracing::error!(error = %e, "config route failed");
    ApiError::new(ErrorKind::Fault, "internal error")
}

/// `req.body`, or the reply the shared extractor already chose for a refused body.
async fn req_body(headers: &HeaderMap, body: axum::body::Body) -> Result<(Option<Value>, Infinities), Box<Response>> {
    request_body_with_infinities(headers, body).await.map(|(body, infinities, _)| (body.into_value(), infinities))
}

/// `(req.body)?.config ?? req.body`: a `config` member that is present and not null (a number too large for a double is not) wins, anything
/// else is the whole body. The infinities are relative to the value returned.
fn platform_patch_input(body: Option<Value>, infinities: Infinities) -> (Value, Infinities) {
    let Some(body) = body else { return (Value::Null, Infinities::default()) };
    match body.get("config") {
        Some(config) if !config.is_null() || infinities.at(&["config"]).is_some() => (config.clone(), infinities.under("config")),
        _ => (body, infinities),
    }
}

/// Why a project PATCH did not store anything: the caller's mistake, or a failure reading the cards.
enum Refusal {
    Invalid(String),
    Fault(String),
}

/// `redactSessionEnvForRead`: the project as the live response sends it, with the delivered secrets masked.
pub(crate) fn project_response(project: &Project, warning: Option<String>) -> Result<Value, serde_json::Error> {
    let mut value = serde_json::to_value(project)?;
    value["config"] = redact_session_env_in_config(&project.config);
    if let Some(warning) = warning {
        value["warning"] = Value::String(warning);
    }
    Ok(value)
}

/// What the write's own transaction hands back: the response body, built from the config as stored, and whether to log the codescape note.
struct ProjectReply {
    body: Value,
    codescape_newly_enabled: bool,
}

pub async fn project_patch(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (body, infinities) = match req_body(&headers, body).await {
        Ok(read) => read,
        Err(reply) => return *reply,
    };
    let env = state.config.validator_env.clone();
    let cadence = state.config.gate_owed.clone();
    let (card_project, reply_project) = (id.clone(), id.clone());
    let replaced = state
        .store
        .project_config_set_safe(
            id.clone(),
            "human".into(),
            move |tx, before| -> Result<_, Refusal> {
                let task_ids = loom_store::project_task_ids(tx, &card_project).map_err(|e| Refusal::Fault(e.to_string()))?;
                let Plan { next, advisory } =
                    plan(body.as_ref(), &infinities, &before.config, &task_ids, &env).map_err(Refusal::Invalid)?;
                Ok((next, advisory))
            },
            move |tx, before, next, advisory| -> Result<ProjectReply, StoreError> {
                if merge_gate_cadence(&before.config) != merge_gate_cadence(next) {
                    cadence.cadence_changed(tx, &reply_project)?;
                }
                let project = loom_store::project_in_tx(tx, &reply_project)?
                    .ok_or(StoreError::Invariant("the project vanished inside its own write"))?;
                Ok(ProjectReply {
                    body: project_response(&project, advisory.warning)?,
                    codescape_newly_enabled: advisory.codescape_newly_enabled,
                })
            },
        )
        .await;
    match replaced {
        Ok(ConfigReplace::Replaced { out, .. }) => {
            if out.codescape_newly_enabled {
                tracing::info!(project = %id, "[codescape] codescape.enabled set — a daemon restart is required to ingest this project (v1)");
            }
            Json(out.body).into_response()
        }
        Ok(ConfigReplace::Refused(SafeRefusal::Invalid(message) | SafeRefusal::Caller(Refusal::Invalid(message)))) => {
            ApiError::new(ErrorKind::Invalid, message).into_response()
        }
        Ok(ConfigReplace::Refused(SafeRefusal::Caller(Refusal::Fault(message)))) => fault(&message).into_response(),
        Ok(ConfigReplace::NotFound) => ApiError::not_found("project not found").into_response(),
        Ok(ConfigReplace::Corrupt) => fault(&"the stored project config is not a JSON object").into_response(),
        Err(e) => fault(&e).into_response(),
    }
}

/// The history entry as the response sends it: the delivered secrets and the webhook URL are masked on both sides, however old the row.
fn masked_entry(entry: &ConfigHistoryEntry) -> Result<Value, serde_json::Error> {
    let mut value = serde_json::to_value(entry)?;
    value["prior"] = redact_alert_webhook_in_config(&redact_session_env_in_config(&entry.prior));
    value["next"] = redact_alert_webhook_in_config(&redact_session_env_in_config(&entry.next));
    Ok(value)
}

pub async fn project_history(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    if state.store.project_get(id.clone()).await.map_err(|e| fault(&e))?.is_none() {
        return Err(ApiError::not_found("project not found"));
    }
    let entries = state.store.project_config_history(id, HISTORY_LIMIT).await.map_err(|e| fault(&e))?;
    let entries = entries.iter().map(masked_entry).collect::<Result<Vec<_>, _>>().map_err(|e| fault(&e))?;
    Ok(Json(json!({ "entries": entries })))
}

pub async fn platform_get(State(state): State<AppState>) -> ApiResult {
    let (stored, typed) = state.store.platform_config_view().await.map_err(|e| fault(&e))?;
    let resolved = resolve_config(None, Some(&typed), &state.config.layer);
    let mut platform = serde_json::to_value(&resolved.platform).map_err(|e| fault(&e))?;
    platform["remoteAccess"] = serde_json::to_value(&resolved.remote_access).map_err(|e| fault(&e))?;
    Ok(Json(json!({ "override": stored, "resolved": platform })))
}

pub async fn platform_patch(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (input, infinities) = match req_body(&headers, body).await {
        Ok((body, infinities)) => platform_patch_input(body, infinities),
        Err(reply) => return *reply,
    };
    let env = state.config.validator_env.clone();
    let patch = match validate_platform_config_patch_with(&input, &env, &infinities) {
        Ok(patch) => patch,
        Err(e) => return ApiError::new(ErrorKind::Invalid, format!("invalid platform config: {e}")).into_response(),
    };
    let replaced = state
        .store
        .platform_config_replace("human".into(), move |_, before| -> Result<Value, String> {
            let merged = merge_platform_patch(&before.config, &patch);
            validate_platform_config_override(&merged, &env).map_err(|e| format!("invalid platform config: {e}"))
        })
        .await;
    match replaced {
        Ok(ConfigReplace::Replaced { before, after, .. }) => {
            let roots = |config: &Value| config.get("sharedVaultRoots").cloned().unwrap_or_else(|| json!([]));
            if roots(&before) != roots(&after) {
                if let Err(e) = state.config.vault_roots.changed().await {
                    tracing::warn!(error = %e, "vault rescan after a sharedVaultRoots change failed");
                }
            }
            Json(json!({ "ok": true, "override": after })).into_response()
        }
        Ok(ConfigReplace::Refused(message)) => ApiError::new(ErrorKind::Invalid, message).into_response(),
        // The store's own refusal (`config_read::replace_in_tx`, a blob `stored_object` cannot read as an object): replacing it would silently reset
        // every field. TS has no such refusal for the platform row and would overwrite it.
        Ok(ConfigReplace::Corrupt) => {
            ApiError::new(ErrorKind::Conflict, "the stored platform config is not a JSON object; repair or remove it before writing")
                .into_response()
        }
        Ok(ConfigReplace::NotFound) => ApiError::not_found("platform config not found").into_response(),
        Err(e) => fault(&e).into_response(),
    }
}

pub async fn platform_history(State(state): State<AppState>) -> ApiResult {
    let entries = state.store.platform_config_history(loom_store::HISTORY_LIMIT).await.map_err(|e| fault(&e))?;
    Ok(Json(json!({ "entries": entries })))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    use axum::http::StatusCode;
    use axum::Router;

    use loom_contract::config::merge_gate_state::MergeGateState;

    use super::*;
    use crate::fixture::{fixture, send, Fixture, LOOPBACK};

    /// Every wait in a test is bounded by this.
    const WAIT: Duration = Duration::from_secs(10);

    struct Counting(Arc<AtomicUsize>);

    impl SharedVaultRoots for Counting {
        fn changed(&self) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
    }

    struct Rig {
        router: Router,
        bearer: String,
        rescans: Arc<AtomicUsize>,
        cadence_changes: Arc<Mutex<Vec<String>>>,
        store: loom_store::Store,
        _f: Fixture,
    }

    struct Recording(Arc<Mutex<Vec<String>>>);

    impl MergeGateCadenceSink for Recording {
        fn cadence_changed(&self, _tx: &Transaction<'_>, project_id: &str) -> Result<(), StoreError> {
            self.0.lock().unwrap().push(project_id.to_owned());
            Ok(())
        }
    }

    /// A seam that fails, to show the write rolls back with it.
    struct Failing;

    impl MergeGateCadenceSink for Failing {
        fn cadence_changed(&self, _tx: &Transaction<'_>, _project_id: &str) -> Result<(), StoreError> {
            Err(StoreError::Invariant("the gateOwed clear failed"))
        }
    }

    /// The fixture opens its database read-only; a config write needs the real, writable boot of the same copy.
    async fn rig() -> Rig {
        rig_with(None).await
    }

    /// `rig`, with the daemon's own gate-owed sink in place of the recording one.
    async fn rig_with(sink: Option<Arc<dyn MergeGateCadenceSink>>) -> Rig {
        let mut f = fixture(None, false);
        f.state.store = loom_store::Store::boot(&f.dir).await.unwrap();
        let rescans = Arc::new(AtomicUsize::new(0));
        f.state.config.vault_roots = Arc::new(Counting(rescans.clone()));
        let cadence_changes = Arc::new(Mutex::new(Vec::new()));
        f.state.config.gate_owed = sink.unwrap_or_else(|| Arc::new(Recording(cadence_changes.clone())));
        let router = crate::app(f.state.clone()).unwrap();
        let secret = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim().to_owned();
        Rig { router, bearer: format!("Bearer {secret}"), rescans, cadence_changes, store: f.state.store.clone(), _f: f }
    }

    impl Rig {
        async fn call(&self, method: &str, path: &str, content_type: Option<&str>, body: &str) -> (StatusCode, Value) {
            let mut headers = vec![("authorization", self.bearer.as_str())];
            headers.extend(content_type.map(|c| ("content-type", c)));
            let (status, text) = send(&self.router, method, path, &headers, body, Some(LOOPBACK)).await;
            (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
        }

        async fn patch(&self, body: &str) -> (StatusCode, Value) {
            self.call("PATCH", "/api/platform/config", Some("application/json"), body).await
        }

        async fn add_project(&self, id: &str, config: Value) {
            let project = Project {
                id: id.into(),
                name: id.into(),
                repo_path: "/r".into(),
                vault_path: "/v".into(),
                config,
                created_at: "2026-01-01T00:00:00.000Z".into(),
                archived_at: None,
                reserved: false,
                reference_repos: vec![],
                no_gate_by_design: false,
                deny_globs: vec![],
                repos: vec![],
                vault_only: false,
            };
            self.store.project_insert(project, loom_store::Walks::new()).await.unwrap();
        }

        async fn add_card(&self, id: &'static str, project: &'static str, column: &'static str) {
            self.store
                .call(move |conn| {
                    conn.execute(
                        "INSERT INTO tasks (id, project_id, title, body, column_key, position, created_at, updated_at) VALUES (?1, ?2, 't', '', ?3, 1, 't', 't')",
                        [id, project, column],
                    )?;
                    Ok(())
                })
                .await
                .unwrap();
        }

        async fn project_config(&self, id: &str) -> Value {
            self.store.project_get(id.into()).await.unwrap().unwrap().config
        }

        async fn project_patch(&self, id: &str, body: &str) -> (StatusCode, Value) {
            self.call("PATCH", &format!("/api/projects/{id}/config"), Some("application/json"), body).await
        }

        async fn project_history(&self, id: &str) -> Vec<Value> {
            let (_, body) = self.call("GET", &format!("/api/projects/{id}/config/history"), None, "").await;
            body["entries"].as_array().cloned().unwrap_or_default()
        }

        async fn stored(&self) -> Value {
            self.call("GET", "/api/platform/config", None, "").await.1["override"].clone()
        }
    }

    fn text(v: &Value) -> String {
        serde_json::to_string(v).unwrap()
    }

    const BAD_JSON: &str = r#"{"statusCode":400,"code":"FST_ERR_CTP_INVALID_JSON_BODY","error":"Bad Request","message":"Body is not valid JSON but content-type is set to 'application/json'"}"#;

    #[tokio::test]
    async fn the_body_is_read_as_the_reference_reads_it() {
        let r = rig().await;
        let (status, body) = r.call("PATCH", "/api/platform/config", None, "").await;
        assert_eq!((status, text(&body)), (StatusCode::OK, r#"{"ok":true,"override":{}}"#.into()), "no body, no content type");
        let (status, body) = r.call("PATCH", "/api/platform/config", Some("text/plain"), "schedulerEnabled").await;
        assert!(status == StatusCode::BAD_REQUEST && body["error"].as_str().unwrap().starts_with("invalid platform config: "), "{body}");
        let (_, body) = r.patch(r#"{"config":{"schedulerEnabled":false}}"#).await;
        assert_eq!(text(&body), r#"{"ok":true,"override":{"schedulerEnabled":false}}"#, "wrapped");
        let (_, body) = r.patch(r#"{"schedulerEnabled":true}"#).await;
        assert_eq!(text(&body), r#"{"ok":true,"override":{"schedulerEnabled":true}}"#, "bare");
        let (status, body) = r.patch(r#"{"config":null,"schedulerEnabled":false}"#).await;
        assert!(
            status == StatusCode::BAD_REQUEST && body["error"].as_str().unwrap().contains("config"),
            "a null config is the whole body: {body}"
        );
        let (status, _) = r.patch("null").await;
        assert_eq!(status, StatusCode::OK, "a JSON null body is an empty patch");
        assert_eq!(text(&r.stored().await), r#"{"schedulerEnabled":true}"#);
    }

    #[tokio::test]
    async fn a_malformed_json_body_is_the_fastify_400_for_both_patches() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        for path in ["/api/platform/config", "/api/projects/p1/config"] {
            let (status, body) = r.call("PATCH", path, Some("application/json"), "{nope").await;
            assert_eq!((status, text(&body)), (StatusCode::BAD_REQUEST, BAD_JSON.into()), "{path}");
        }
        assert_eq!(text(&r.stored().await), "{}");
        assert_eq!(r.project_config("p1").await, json!({}));
    }

    #[tokio::test]
    async fn a_null_deletes_a_key_and_a_group_merges_field_by_field() {
        let r = rig().await;
        r.patch(r#"{"backup":{"keep":3,"intervalMinutes":5},"schedulerEnabled":true}"#).await;
        r.patch(r#"{"backup":{"keep":4,"intervalMinutes":null},"schedulerEnabled":null}"#).await;
        assert_eq!(text(&r.stored().await), r#"{"backup":{"keep":4}}"#);
        r.patch(r#"{"backup":null}"#).await;
        assert_eq!(text(&r.stored().await), "{}");
    }

    #[tokio::test]
    async fn an_invalid_patch_is_refused_and_writes_nothing() {
        let r = rig().await;
        let (status, body) = r.patch(r#"{"backup":{"keep":0}}"#).await;
        assert!(status == StatusCode::BAD_REQUEST && body["error"].as_str().unwrap().starts_with("invalid platform config: "), "{body}");
        assert_eq!(text(&r.stored().await), "{}");
        assert_eq!(r.call("GET", "/api/platform/config/history", None, "").await.1["entries"].as_array().map(Vec::len), Some(0));
    }

    /// `1e400` is `Infinity` to the reference's `JSON.parse`, which zod refuses as `expected number, received number` wherever a number or
    /// anything else is expected, and a nullable member does not take it for the `null` that deletes the key.
    #[tokio::test]
    async fn a_number_too_large_for_a_double_is_refused_by_both_patches_and_never_taken_for_a_null() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        let stored = r#"{"backup":{"intervalMinutes":5,"keep":3}}"#;
        r.patch(r#"{"backup":{"keep":3,"intervalMinutes":5}}"#).await;
        let refused = |text: &str| (StatusCode::BAD_REQUEST, json!(text));
        for literal in ["1e400", "-1e400"] {
            for (body, path) in [
                (format!(r#"{{"backup":{{"keep":{literal}}}}}"#), "backup.keep"),
                (format!(r#"{{"config":{{"backup":{{"keep":{literal}}}}}}}"#), "backup.keep"),
                (format!(r#"{{"backup":{{"intervalMinutes":{literal}}}}}"#), "backup.intervalMinutes"),
                (format!(r#"{{"schedulerEnabled":{literal}}}"#), "schedulerEnabled"),
            ] {
                let (status, got) = r.patch(&body).await;
                let want = if path == "schedulerEnabled" { "expected boolean" } else { "expected number" };
                assert_eq!(
                    (status, got["error"].clone()),
                    refused(&format!("invalid platform config: {path}: Invalid input: {want}, received number")),
                    "{body}"
                );
            }
            let (status, got) = r.patch(literal).await;
            assert_eq!(
                (status, got["error"].clone()),
                refused("invalid platform config: (root): Invalid input: expected object, received number"),
                "{literal}"
            );
        }
        assert_eq!(text(&r.stored().await), stored, "nothing was written");
        for literal in ["1e400", "-1e400"] {
            for body in [format!(r#"{{"pty":{{"cols":{literal}}}}}"#), format!(r#"{{"config":{{"pty":{{"cols":{literal}}}}}}}"#)] {
                let (status, got) = r.call("PATCH", "/api/projects/p1/config", Some("application/json"), &body).await;
                assert_eq!(
                    (status, got["error"].clone()),
                    refused("invalid config: pty.cols: Invalid input: expected number, received number"),
                    "{body}"
                );
            }
        }
        assert_eq!(r.project_config("p1").await, json!({}));
    }

    #[tokio::test]
    async fn history_lists_each_change_newest_first_and_a_no_op_records_nothing() {
        let r = rig().await;
        r.patch(r#"{"schedulerEnabled":true}"#).await;
        r.patch(r#"{"schedulerEnabled":true}"#).await;
        r.patch(r#"{"schedulerEnabled":false}"#).await;
        let entries = r.call("GET", "/api/platform/config/history", None, "").await.1["entries"].clone();
        let entries = entries.as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!((text(&entries[0]["next"]), entries[0]["actor"].as_str()), (r#"{"schedulerEnabled":false}"#.into(), Some("human")));
    }

    #[tokio::test]
    async fn the_vault_rescan_runs_only_when_shared_vault_roots_changed() {
        let r = rig().await;
        r.patch(r#"{"schedulerEnabled":true}"#).await;
        assert_eq!(r.rescans.load(Ordering::SeqCst), 0);
        r.patch(r#"{"sharedVaultRoots":["/a"]}"#).await;
        r.patch(r#"{"sharedVaultRoots":["/a"]}"#).await;
        assert_eq!(r.rescans.load(Ordering::SeqCst), 1);
        r.patch(r#"{"sharedVaultRoots":null}"#).await;
        assert_eq!(r.rescans.load(Ordering::SeqCst), 2);
    }

    /// The resolved view's key order is what a client sees; it is TS's (`config.ts` resolvePlatformConfig, then `remoteAccess` appended).
    #[tokio::test]
    async fn the_resolved_view_has_the_reference_key_order() {
        let r = rig().await;
        let (_, body) = r.call("GET", "/api/platform/config", None, "").await;
        let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        assert_eq!(keys(&body), ["override", "resolved"]);
        assert_eq!(
            keys(&body["resolved"]),
            [
                "rateLimit",
                "watchers",
                "timeouts",
                "connections",
                "coalesceAgentMessages",
                "companionVoiceEnabled",
                "mutedBrowserNotifications",
                "sharedVaultRoots",
                "attachmentRetentionDays",
                "remoteAccess"
            ]
        );
        assert_eq!(keys(&body["resolved"]["remoteAccess"]), ["enabled", "bindHost", "rateLimit"]);
    }

    #[tokio::test]
    async fn the_override_and_the_resolved_view_come_from_one_read() {
        let r = rig().await;
        r.patch(r#"{"coalesceAgentMessages":true}"#).await;
        let (_, body) = r.call("GET", "/api/platform/config", None, "").await;
        assert_eq!(
            (text(&body["override"]), &body["resolved"]["coalesceAgentMessages"]),
            (r#"{"coalesceAgentMessages":true}"#.into(), &json!(true))
        );
    }

    #[tokio::test]
    async fn the_reads_need_no_credential_and_the_writes_need_the_secret_on_loopback() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        for path in ["/api/platform/config", "/api/platform/config/history", "/api/projects/p1/config/history"] {
            for method in ["GET", "HEAD"] {
                let (status, _) = send(&r.router, method, path, &[], "", Some(LOOPBACK)).await;
                assert_eq!(status, StatusCode::OK, "{method} {path}");
            }
        }
        for path in ["/api/platform/config", "/api/projects/p1/config"] {
            for headers in [vec![], vec![("authorization", "Bearer an-mcp-session-token")]] {
                let headers: Vec<(&str, &str)> = headers.into_iter().chain([("content-type", "application/json")]).collect();
                let (status, _) = send(&r.router, "PATCH", path, &headers, r#"{"docLint":true}"#, Some(LOOPBACK)).await;
                assert_eq!(status, StatusCode::UNAUTHORIZED, "PATCH {path}");
            }
            let (status, _) = send(&r.router, "PATCH", path, &[("authorization", r.bearer.as_str())], "{}", Some("10.0.0.5:4000")).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "PATCH {path}: a remote peer");
        }
        assert_eq!(text(&r.stored().await), "{}");
        assert_eq!(r.project_config("p1").await, json!({}));
    }

    type Arrival = tokio::sync::oneshot::Receiver<()>;

    /// Two requests, each writing a different key, arranged so that code which reads the stored config OUTSIDE the transaction loses one
    /// of them. The hook on the database thread holds the end of the FIRST job after it is installed (before that job's caller is answered)
    /// while the second request queues behind it. Correct code: that first job is the whole transaction, so the second runs after it commits
    /// and merges over it. A write that read first and wrote in a second job: the held job is only the read, the second request's read queues
    /// ahead of the first's write, and one write is lost. No route edit can move the hold point. Every wait is bounded.
    /// Assumes the rig has no background database callers and that a PATCH makes no store call before its write: the hook holds the first
    /// job of ANY caller, so such a caller would take the hold instead.
    async fn two_writers_forced_to_overlap(
        path: &'static str,
        a: &'static str,
        b: &'static str,
        with_project: bool,
    ) -> (Rig, [StatusCode; 2]) {
        let rig = rig().await;
        if with_project {
            rig.add_project("p1", json!({})).await;
        }
        let (held_tx, held): (_, Arrival) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let (held_tx, release_rx, calls) = (Mutex::new(Some(held_tx)), Mutex::new(release_rx), AtomicUsize::new(0));
        rig.store.set_job_hook(move || {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                if let Some(tx) = held_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = release_rx.lock().unwrap().recv_timeout(WAIT);
            }
        });
        let rig = Arc::new(rig);
        let send_patch = |body: &'static str| {
            let rig = rig.clone();
            tokio::spawn(async move { rig.call("PATCH", path, Some("application/json"), body).await.0 })
        };
        let first = send_patch(a);
        tokio::time::timeout(WAIT, held).await.expect("the first request never finished a database job").unwrap();
        let second = send_patch(b);
        tokio::time::timeout(WAIT, async {
            while rig.store.pending_jobs() < 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the second request never queued a job behind the held one");
        release_tx.send(()).unwrap();
        let statuses = [
            tokio::time::timeout(WAIT, first).await.expect("the first request never answered").unwrap(),
            tokio::time::timeout(WAIT, second).await.expect("the second request never answered").unwrap(),
        ];
        (Arc::into_inner(rig).unwrap(), statuses)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn two_platform_patches_of_different_keys_both_survive() {
        let (r, statuses) = two_writers_forced_to_overlap(
            "/api/platform/config",
            r#"{"schedulerEnabled":true}"#,
            r#"{"coalesceAgentMessages":true}"#,
            false,
        )
        .await;
        assert_eq!(statuses, [StatusCode::OK, StatusCode::OK]);
        let stored = r.stored().await;
        assert!(stored["schedulerEnabled"] == true && stored["coalesceAgentMessages"] == true, "a lost update: {stored}");
        let history = r.call("GET", "/api/platform/config/history", None, "").await.1;
        assert_eq!(history["entries"].as_array().map(Vec::len), Some(2));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn two_project_patches_of_different_keys_both_survive() {
        let (r, statuses) = two_writers_forced_to_overlap(
            "/api/projects/p1/config",
            r#"{"docLint":true}"#,
            r#"{"orchestration":{"mergeGate":"off"}}"#,
            true,
        )
        .await;
        assert_eq!(statuses, [StatusCode::OK, StatusCode::OK]);
        let config = r.project_config("p1").await;
        assert!(config["docLint"] == true && config["orchestration"]["mergeGate"] == "off", "a lost update: {config}");
        assert_eq!(r.project_history("p1").await.len(), 2);
    }

    #[tokio::test]
    async fn an_unknown_project_is_a_404_for_the_patch_and_the_history() {
        let r = rig().await;
        let (status, body) = r.project_patch("nope", r#"{"docLint":true}"#).await;
        assert_eq!((status, text(&body)), (StatusCode::NOT_FOUND, r#"{"error":"project not found"}"#.into()));
        let (status, body) = r.call("GET", "/api/projects/nope/config/history", None, "").await;
        assert_eq!((status, text(&body)), (StatusCode::NOT_FOUND, r#"{"error":"project not found"}"#.into()));
        let (status, body) = r.call("PATCH", "/api/projects/nope/config", Some("application/json"), "not json").await;
        assert_eq!((status, text(&body)), (StatusCode::BAD_REQUEST, BAD_JSON.into()), "the body is read before the project is looked up");
    }

    #[tokio::test]
    async fn the_response_masks_session_env_and_a_masked_echo_is_refused_without_touching_the_secret() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        let (status, body) = r.project_patch("p1", r#"{"sessionEnv":{"TOKEN":"s3cr3t"}}"#).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["config"]["sessionEnv"]["TOKEN"], "••••••");
        let (status, body) = r.project_patch("p1", r#"{"sessionEnv":{"TOKEN":"••••••"}}"#).await;
        assert!(
            status == StatusCode::BAD_REQUEST && body["error"].as_str().unwrap().starts_with("sessionEnv write rejected: TOKEN"),
            "{body}"
        );
        assert_eq!(r.project_config("p1").await["sessionEnv"]["TOKEN"], "s3cr3t");
        assert_eq!(r.project_history("p1").await.len(), 1, "a refused write records nothing");
    }

    /// The echo check sees the config as it will be stored, after the unset: a stored value that is itself filler can be removed.
    #[tokio::test]
    async fn the_echo_check_runs_on_the_config_after_the_unset() {
        let r = rig().await;
        r.add_project("p1", json!({"sessionEnv": {"TOKEN": "••••••"}})).await;
        let (status, body) = r.project_patch("p1", r#"{"unset":["sessionEnv.TOKEN"]}"#).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(r.project_config("p1").await.get("sessionEnv").and_then(|e| e.get("TOKEN")), None);
    }

    #[tokio::test]
    async fn history_masks_both_secrets_while_the_live_response_keeps_the_webhook_url() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        let url = "https://hooks.example.com/services/abc/def";
        let body = format!(r#"{{"sessionEnv":{{"TOKEN":"s3cr3t"}},"orchestration":{{"alertWebhook":{{"url":"{url}","events":["x"]}}}}}}"#);
        let (status, live) = r.project_patch("p1", &body).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(live["config"]["orchestration"]["alertWebhook"]["url"], url, "the live response is unmasked for the Settings editor");
        let history = text(&Value::Array(r.project_history("p1").await));
        assert!(!history.contains("s3cr3t") && !history.contains("abc/def"), "{history}");
        let masked = r.project_history("p1").await[0]["next"]["orchestration"]["alertWebhook"]["url"].as_str().unwrap().to_owned();
        let echo = format!(r#"{{"orchestration":{{"alertWebhook":{{"url":"{masked}","events":["x"]}}}}}}"#);
        let (status, body) = r.project_patch("p1", &echo).await;
        assert!(
            status == StatusCode::BAD_REQUEST
                && body["error"].as_str().unwrap().starts_with("orchestration.alertWebhook.url write rejected"),
            "{body}"
        );
    }

    #[tokio::test]
    async fn a_legacy_history_row_with_raw_secrets_is_masked_on_the_way_out() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        r.store
            .call(|conn| {
                conn.execute(
                    "INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at) VALUES ('h1', 'p1', '[\"sessionEnv\",\"orchestration\"]', ?1, ?2, 'human', '2026-01-01T00:00:00.000Z')",
                    [
                        r#"{"sessionEnv":{"TOKEN":"old-s3cr3t"}}"#,
                        r#"{"sessionEnv":{"TOKEN":"new-s3cr3t"},"orchestration":{"alertWebhook":{"url":"https://hooks.example.com/services/abc/def","events":["x"]}}}"#,
                    ],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let history = text(&Value::Array(r.project_history("p1").await));
        assert!(!history.contains("s3cr3t") && !history.contains("abc/def"), "{history}");
        assert!(history.contains("TOKEN"), "the key survives, only the value is masked: {history}");
    }

    #[tokio::test]
    async fn dropping_a_column_re_keys_its_cards_to_the_landing_lane_in_the_same_write() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        r.add_card("c1", "p1", "todo").await;
        r.add_card("c2", "p1", "review").await;
        let board = r#"{"kanbanColumns":[{"key":"backlog","label":"Backlog","role":"defaultLanding"},{"key":"done","label":"Done","role":"terminal"}]}"#;
        let (status, body) = r.project_patch("p1", board).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let columns: Vec<String> = r
            .store
            .call(|conn| {
                Ok(conn
                    .prepare("SELECT column_key FROM tasks WHERE project_id = 'p1' ORDER BY id")?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<_, _>>()?)
            })
            .await
            .unwrap();
        assert_eq!(columns, ["backlog", "backlog"]);
        assert_eq!(
            text(&r.project_config("p1").await),
            r#"{"kanbanColumns":[{"key":"backlog","label":"Backlog","role":"defaultLanding"},{"key":"done","label":"Done","role":"terminal"}]}"#
        );
        assert_eq!(
            text(&body["config"]["kanbanColumns"]),
            text(&r.project_config("p1").await["kanbanColumns"]),
            "the response is read after the re-key"
        );
        assert_eq!(r.project_history("p1").await.len(), 1);
    }

    #[tokio::test]
    async fn a_card_policy_written_with_card_ids_is_stored_with_the_full_ids() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        let full = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        r.store
            .call(move |conn| {
                conn.execute(
                    "INSERT INTO tasks (id, project_id, title, body, column_key, position, created_at, updated_at) VALUES (?1, 'p1', 't', '', 'todo', 1, 't', 't')",
                    [full],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let body =
            r#"{"orchestration":{"cardPolicies":[{"id":"p","match":{"cardIds":["11111111"]},"require":[{"kind":"code-review-report"}]}]}}"#;
        let (status, reply) = r.project_patch("p1", body).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        assert_eq!(r.project_config("p1").await["orchestration"]["cardPolicies"][0]["match"]["cardIds"], json!([full]));
        let (status, reply) = r.project_patch("p1", &body.replace("11111111", "33333333")).await;
        assert!(
            status == StatusCode::BAD_REQUEST && reply["error"].as_str().unwrap().contains("matches no card on this project"),
            "{reply}"
        );
    }

    #[tokio::test]
    async fn a_cadence_change_reaches_the_gate_owed_seam_and_an_unrelated_write_does_not() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        r.project_patch("p1", r#"{"orchestration":{"mergeGate":"off"}}"#).await;
        r.project_patch("p1", r#"{"docLint":true}"#).await;
        assert_eq!(*r.cadence_changes.lock().unwrap(), ["p1"]);
        r.project_patch("p1", r#"{"orchestration":{"mergeGateInterval":5}}"#).await;
        assert_eq!(r.cadence_changes.lock().unwrap().len(), 2);
    }

    async fn owed_state(r: &Rig, project: &str, repo: &str, ungated: i64, owed: bool) {
        let st = MergeGateState { ungated_since_last_pass: ungated, gate_owed: owed, ..MergeGateState::default() };
        r.store.merge_gate_state_put(project.into(), repo.into(), st).await.unwrap();
    }

    async fn gate_state(r: &Rig, project: &str, repo: &str) -> MergeGateState {
        r.store.merge_gate_state_get(project.into(), repo.into()).await.unwrap()
    }

    #[tokio::test]
    async fn a_cadence_patch_clears_gate_owed_on_every_owing_repo_and_a_non_cadence_patch_does_not() {
        let r = rig_with(Some(Arc::new(ClearGateOwed))).await;
        r.add_project("p1", json!({})).await;
        r.add_project("p2", json!({})).await;
        owed_state(&r, "p1", "primary", 3, true).await;
        owed_state(&r, "p1", "docs", 1, true).await;
        owed_state(&r, "p1", "quiet", 2, false).await;
        owed_state(&r, "p2", "primary", 7, true).await;

        r.project_patch("p1", r#"{"docLint":true}"#).await;
        r.project_patch("p1", r#"{"orchestration":{"mergeGateInterval":5}}"#).await;
        assert!(
            gate_state(&r, "p1", "primary").await.gate_owed,
            "an unrelated key and an interval edit while the gate is on are no cadence change"
        );

        let (status, _) = r.project_patch("p1", r#"{"orchestration":{"mergeGate":"off","mergeGateInterval":5}}"#).await;
        assert_eq!(status, StatusCode::OK);
        let primary = gate_state(&r, "p1", "primary").await;
        let docs = gate_state(&r, "p1", "docs").await;
        assert_eq!((primary.gate_owed, primary.ungated_since_last_pass), (false, 3), "cleared, counter kept");
        assert_eq!((docs.gate_owed, docs.ungated_since_last_pass), (false, 1));
        assert_eq!(primary.recent.len(), 1);
        assert_eq!(primary.recent[0]["result"], "cleared");
        assert_eq!(primary.recent[0]["reason"], "cadence-changed");
        assert_eq!(primary.recent[0]["at"], docs.recent[0]["at"], "one `at` for the whole PATCH");
        assert!(gate_state(&r, "p1", "quiet").await.recent.is_empty(), "a repo that owed nothing gets no row");
        assert!(gate_state(&r, "p2", "primary").await.gate_owed, "another project is untouched");
    }

    #[tokio::test]
    async fn a_failing_gate_owed_seam_rolls_the_config_write_back() {
        let mut f = fixture(None, false);
        f.state.store = loom_store::Store::boot(&f.dir).await.unwrap();
        f.state.config.gate_owed = Arc::new(Failing);
        let router = crate::app(f.state.clone()).unwrap();
        let secret = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim().to_owned();
        let rig = Rig {
            router,
            bearer: format!("Bearer {secret}"),
            rescans: Arc::default(),
            cadence_changes: Arc::default(),
            store: f.state.store.clone(),
            _f: f,
        };
        rig.add_project("p1", json!({})).await;
        let (status, _) = rig.project_patch("p1", r#"{"orchestration":{"mergeGate":"off"}}"#).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(rig.project_config("p1").await, json!({}), "the config write rolled back with the seam");
        assert!(rig.project_history("p1").await.is_empty());
    }

    #[tokio::test]
    async fn the_response_carries_the_gate_command_warning_for_what_this_patch_wrote() {
        let r = rig().await;
        r.add_project("p1", json!({})).await;
        let (_, body) = r.project_patch("p1", r#"{"orchestration":{"gateCommand":"cd web && npm test"}}"#).await;
        assert!(body["warning"].as_str().unwrap().starts_with("gateCommand: gate step(s) \"cd web\""), "{body}");
        let (_, body) = r.project_patch("p1", r#"{"docLint":true}"#).await;
        assert!(body.get("warning").is_none(), "{body}");
    }

    #[tokio::test]
    async fn a_corrupt_stored_platform_config_is_a_409_and_nothing_is_written() {
        let r = rig().await;
        r.store
            .call(|conn| {
                conn.execute("INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, '[1]', 'x')", [])?;
                Ok(())
            })
            .await
            .unwrap();
        let (status, body) = r.patch(r#"{"schedulerEnabled":true}"#).await;
        assert_eq!(
            (status, text(&body)),
            (
                StatusCode::CONFLICT,
                r#"{"error":"the stored platform config is not a JSON object; repair or remove it before writing"}"#.into()
            )
        );
    }
}
