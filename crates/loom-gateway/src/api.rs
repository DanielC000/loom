//! The slice's REST handlers.

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::number::Infinities;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::fastify_json;
use crate::{web, AppState};

type ApiResult = Result<Json<Value>, ApiError>;

pub async fn version(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "version": &*state.version }))
}

pub async fn web_bundle(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "webBundle": web::current_bundle(&state.web.root).await }))
}

/// What this daemon is serving. Only the fields whose owners are built are answered; the deploy-staleness, skill-store, scratch and worktree
/// fields join as their subsystems land.
pub async fn deploy_status(State(state): State<AppState>) -> ApiResult {
    let live = state
        .store
        .list_sessions()
        .await
        .map_err(|e| ApiError::from_error(&e))?
        .iter()
        .filter(|s| s.session.process_state == "live")
        .count();
    Ok(Json(json!({
        "version": &*state.version,
        "webBundle": web::current_bundle(&state.web.root).await,
        "uptimeSeconds": u64::try_from((state.started.elapsed().as_millis() + 500) / 1000).unwrap_or(u64::MAX),
        "liveSessionCount": live,
    })))
}

/// The request keys the reference's seed route reads. A kind with a non-empty value is refused until its owner builds it.
const SEED_KINDS: [&str; 24] = [
    "usageSamples",
    "runs",
    "liveSessions",
    "wakes",
    "respawnPty",
    "exitSessions",
    "enqueue",
    "archiveSessions",
    "companionSessions",
    "companionConfigs",
    "companionTurns",
    "companionReplyDelivered",
    "companionHomes",
    "companionMemories",
    "companionReminders",
    "companionMessages",
    "companionNewConversation",
    "orchestrationEvents",
    "questions",
    "projectMemory",
    "scheduleDeferrals",
    "rawProjectConfig",
    "mainlineWatermarks",
    "sshExecCalls",
];

/// The reference's answer: `ok` and one empty list per kind of id it would have seeded, in its key order.
fn seed_answer() -> Value {
    let mut out = json!({ "ok": true });
    for key in [
        "usageSampleIds",
        "runIds",
        "companionSessionIds",
        "companionConfigSessionIds",
        "companionMemoryNames",
        "companionReminderIds",
        "companionTurnsRun",
        "companionMessageIds",
        "liveSessionIds",
        "wakeIds",
        "enqueued",
        "respawnedSessionIds",
        "archivedSessionIds",
        "orchestrationEventIds",
        "questionIds",
        "projectMemoryIds",
        "scheduleDeferralIds",
        "rawProjectConfigIds",
        "mainlineWatermarkIds",
        "sshExecResults",
    ] {
        out[key] = json!([]);
    }
    out["companionTurnsRun"] = json!(0);
    out
}

/// Fastify's default body limit, which the reference runs with on every route.
pub(crate) const BODY_LIMIT: usize = 1024 * 1024;

/// What a request carried, as the reference's Fastify parses it.
pub(crate) enum Body {
    Empty,
    Text(String),
    Json(Value),
}

impl Body {
    /// `req.body`: `None` is `undefined` (no body), a `text/plain` body is a string, a JSON body is its value (`null` included).
    pub(crate) fn into_value(self) -> Option<Value> {
        match self {
            Body::Empty => None,
            Body::Text(text) => Some(Value::String(text)),
            Body::Json(value) => Some(value),
        }
    }
}

fn fastify_error(status: StatusCode, code: &str, message: &str) -> Box<Response> {
    let error = status.canonical_reason().unwrap_or_default();
    let reply = json!({ "statusCode": status.as_u16(), "code": code, "error": error, "message": message });
    Box::new((status, Json(reply)).into_response())
}

/// A refusal raised while the body is read or parsed. The reference also closes the connection on these; a content-type refusal does not.
fn body_error(status: StatusCode, code: &str, message: &str) -> Box<Response> {
    let mut reply = fastify_error(status, code, message);
    reply.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("close"));
    reply
}

fn media_type(content_type: &str) -> Option<String> {
    let essence = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    let token = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&b));
    let (kind, subtype) = essence.split_once('/')?;
    (token(kind) && token(subtype)).then_some(essence)
}

/// The request body the way the reference's Fastify reads it (`handle-request.js`, `content-type-parser.js`): no body and no content type is
/// empty; `application/json` is parsed (an empty or malformed one is a 400); `text/plain` is a string; any other or invalid content type is a
/// 415; a body over `BODY_LIMIT` is a 413. Also returns the body's size.
pub(crate) async fn request_body(headers: &HeaderMap, body: axum::body::Body) -> Result<(Body, usize), Box<Response>> {
    request_body_with_infinities(headers, body).await.map(|(body, _, size)| (body, size))
}

/// `request_body`, and where a JSON body held a number too large for a double (`null` in the value).
pub(crate) async fn request_body_with_infinities(
    headers: &HeaderMap,
    body: axum::body::Body,
) -> Result<(Body, Infinities, usize), Box<Response>> {
    let none = Infinities::default;
    let too_large = || body_error(StatusCode::PAYLOAD_TOO_LARGE, "FST_ERR_CTP_BODY_TOO_LARGE", "Request body is too large");
    let unsupported = || fastify_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "FST_ERR_CTP_INVALID_MEDIA_TYPE", "Unsupported Media Type");
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let Some(content_type) = headers.get(header::CONTENT_TYPE) else {
        let empty = !headers.contains_key(header::TRANSFER_ENCODING) && text("content-length").is_none_or(|v| v == "0");
        return if empty { Ok((Body::Empty, none(), 0)) } else { Err(unsupported()) };
    };
    let media = content_type.to_str().ok().and_then(media_type).ok_or_else(unsupported)?;
    if !matches!(media.as_str(), "application/json" | "text/plain") {
        return Err(unsupported());
    }
    if text("content-length").and_then(|v| v.parse::<usize>().ok()).is_some_and(|n| n > BODY_LIMIT) {
        return Err(too_large());
    }
    let bytes = axum::body::to_bytes(body, BODY_LIMIT).await.map_err(|_| too_large())?;
    // The reference decodes the body to a string and compares that string's byte length with the declared one, so a body that is not valid
    // UTF-8 (each bad sequence decodes to U+FFFD, three bytes) is refused unless the decoding happens to keep the length.
    let declared = text("content-length").is_some();
    if declared && std::str::from_utf8(&bytes).is_err() && String::from_utf8_lossy(&bytes).len() != bytes.len() {
        return Err(body_error(
            StatusCode::BAD_REQUEST,
            "FST_ERR_CTP_INVALID_CONTENT_LENGTH",
            "Request body size did not match Content-Length",
        ));
    }
    if media == "text/plain" {
        return Ok((Body::Text(String::from_utf8_lossy(&bytes).into_owned()), none(), bytes.len()));
    }
    if bytes.is_empty() {
        return Err(body_error(
            StatusCode::BAD_REQUEST,
            "FST_ERR_CTP_EMPTY_JSON_BODY",
            "Body cannot be empty when content-type is set to 'application/json'",
        ));
    }
    let parsed = fastify_json::parse_with_infinities(&bytes).ok_or_else(|| {
        body_error(
            StatusCode::BAD_REQUEST,
            "FST_ERR_CTP_INVALID_JSON_BODY",
            "Body is not valid JSON but content-type is set to 'application/json'",
        )
    })?;
    Ok((Body::Json(parsed.value), parsed.infinities, bytes.len()))
}

/// `(req.body ?? {})`: only an object has members to read, any other body reads as one with none. A number too large for a double reads as the
/// stand-in of `typed_body`, so a route that STORES or ECHOES caller JSON (as agent edit does for `ioSchema`) must use
/// `object_body_with_infinities` and `Infinities::null_out` that member first.
pub(crate) async fn object_body(headers: &HeaderMap, body: axum::body::Body) -> Result<serde_json::Map<String, Value>, Box<Response>> {
    object_body_with_infinities(headers, body).await.map(|(members, _)| members)
}

/// `req.body` as a validator reads it: a number too large for a double stands in as the finite number of the largest magnitude (see
/// `Infinities::stand_in`), so `typeof`, truthiness and `?? default` read it as the reference's `Infinity`; the returned `Infinities` says where
/// those are, for a check that must tell one from a finite number. The rule for any passthrough route: the stand-in must never reach storage or a
/// response, so null the recorded paths (`Infinities::null_out`) in whatever JSON is kept as sent.
pub(crate) async fn typed_body(headers: &HeaderMap, body: axum::body::Body) -> Result<(Option<Value>, Infinities), Box<Response>> {
    let (body, infinities, _) = request_body_with_infinities(headers, body).await?;
    let mut value = body.into_value();
    if let Some(value) = value.as_mut() {
        infinities.stand_in(value);
    }
    Ok((value, infinities))
}

/// `object_body`, and where a member held a number too large for a double. A body that is not an object has no members and no infinities.
pub(crate) async fn object_body_with_infinities(
    headers: &HeaderMap,
    body: axum::body::Body,
) -> Result<(serde_json::Map<String, Value>, Infinities), Box<Response>> {
    Ok(match typed_body(headers, body).await? {
        (Some(Value::Object(members)), infinities) => (members, infinities),
        _ => (serde_json::Map::new(), Infinities::default()),
    })
}

/// The e2e seed route. No seed kind is built yet: an unknown key is ignored and a known kind with an empty value seeds nothing, but a known kind
/// with a value is refused rather than answered as if it had been seeded.
pub async fn test_seed(headers: HeaderMap, body: axum::body::Body) -> Response {
    let requested = match request_body(&headers, body).await {
        Ok((Body::Json(value), _)) => value,
        Ok(_) => Value::Null,
        Err(refusal) => return *refusal,
    };
    let none = serde_json::Map::new();
    let object = requested.as_object().unwrap_or(&none);
    let empty = |v: &Value| v.as_array().is_some_and(Vec::is_empty) || v.is_null();
    match SEED_KINDS.iter().find(|kind| object.get(**kind).is_some_and(|v| !empty(v))) {
        Some(kind) => ApiError::new(ErrorKind::Unsupported, format!("not supported by this build yet: seed kind {kind}")).into_response(),
        None => (StatusCode::CREATED, Json(seed_answer())).into_response(),
    }
}

/// Every live session, each as `session_feed::session_row` sends it (`pendingMerge`, `modalHold` and `drainBlock` always `null`).
pub async fn sessions(State(state): State<AppState>) -> ApiResult {
    let rows = state.store.list_sessions().await.map_err(|e| ApiError::from_error(&e))?;
    let rows = rows
        .iter()
        .map(|s| crate::session_feed::session_row(s).map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string())))
        .collect::<Result<Vec<_>, ApiError>>()?;
    Ok(Json(Value::Array(rows)))
}

pub async fn board(State(state): State<AppState>, Path(id): Path<String>, Query(query): Query<HashMap<String, String>>) -> ApiResult {
    if query.contains_key("doneLimit") {
        return Err(ApiError::new(ErrorKind::Unsupported, "not supported by this build yet: the doneLimit window"));
    }
    let ctx = state.store.task_context(id).await.map_err(|e| ApiError::from_error(&e))?;
    let ctx = ctx.ok_or_else(|| ApiError::not_found("project not found"))?;
    Ok(Json(json!({ "columns": ctx.columns, "tasks": ctx.graph.board_rows() })))
}

/// Why the daemon records it stopped when this route asked.
const STOP_REASON: &str = "POST /internal/shutdown";

/// Stops the daemon shortly after answering.
pub async fn shutdown(State(state): State<AppState>) -> impl IntoResponse {
    let stop = state.stop.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        stop.request(STOP_REASON);
    });
    (StatusCode::ACCEPTED, Json(json!({ "ok": true, "stopping": true })))
}

#[cfg(test)]
mod tests {
    use crate::fixture::{fixture, send, LOOPBACK};
    use axum::http::StatusCode;
    use serde_json::Value;

    #[tokio::test]
    async fn the_shutdown_route_records_why_the_daemon_is_stopping_and_a_refused_call_records_nothing() {
        let mut f = fixture(None, false);
        let (stop, mut requests) = crate::Stop::channel();
        f.state.stop = stop;
        let router = crate::app(f.state.clone()).unwrap();
        let secret = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap();
        let auth = format!("Bearer {}", secret.trim());
        let (status, _) = send(&router, "POST", "/internal/shutdown", &[], "{}", Some(LOOPBACK)).await;
        assert_eq!((status, requests.try_recv().is_err()), (StatusCode::UNAUTHORIZED, true));
        let (status, _) = send(&router, "POST", "/internal/shutdown", &[("authorization", &auth)], "{}", Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let reason = tokio::time::timeout(std::time::Duration::from_secs(30), requests.recv()).await.unwrap();
        assert_eq!(reason.as_deref(), Some("POST /internal/shutdown"));
    }

    #[tokio::test]
    async fn version_and_deploy_status_report_the_state_the_boot_gave() {
        let f = fixture(Some(&[("index.html", br#"<script type="module" src="/assets/index-Z.js"></script>"#)]), false);
        let router = crate::app(f.state.clone()).unwrap();
        let (status, body) = send(&router, "GET", "/api/version", &[], "", Some(LOOPBACK)).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, r#"{"version":"9.8.7"}"#));
        let (status, body) = send(&router, "GET", "/api/web-bundle", &[], "", Some(LOOPBACK)).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, r#"{"webBundle":"index-Z.js"}"#));
        let (status, body) = send(&router, "GET", "/api/deploy-status", &[], "", Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::OK);
        let v: Value = serde_json::from_str(&body).unwrap();
        let keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, ["version", "webBundle", "uptimeSeconds", "liveSessionCount"]);
        assert_eq!((v["version"].as_str(), v["webBundle"].as_str()), (Some("9.8.7"), Some("index-Z.js")));
        assert!(v["uptimeSeconds"].is_u64() && v["liveSessionCount"].is_u64(), "integers, not 5.0: {body}");
    }

    #[tokio::test]
    async fn a_body_that_cannot_be_read_closes_the_connection_and_a_content_type_refusal_does_not() {
        let refuse = |content_type: &'static str, body: &'static str| async move {
            let mut headers = axum::http::HeaderMap::new();
            headers.insert("content-type", content_type.parse().unwrap());
            let Err(reply) = super::request_body(&headers, axum::body::Body::from(body)).await else {
                panic!("{body} was accepted");
            };
            let closes = reply.headers().get("connection").map(|v| v.to_str().unwrap().to_owned());
            let reply = axum::body::to_bytes(reply.into_body(), usize::MAX).await.unwrap();
            (serde_json::from_slice::<Value>(&reply).unwrap()["code"].as_str().unwrap().to_owned(), closes)
        };
        for (body, code) in [
            (r#"{"__proto__":1}"#, "FST_ERR_CTP_INVALID_JSON_BODY"),
            ("{nope", "FST_ERR_CTP_INVALID_JSON_BODY"),
            ("", "FST_ERR_CTP_EMPTY_JSON_BODY"),
        ] {
            assert_eq!(refuse("application/json", body).await, (code.to_owned(), Some("close".to_owned())), "{body}");
        }
        assert_eq!(refuse("application/xml", "<a/>").await, ("FST_ERR_CTP_INVALID_MEDIA_TYPE".to_owned(), None));
    }

    #[tokio::test]
    async fn a_body_that_is_not_utf8_is_refused_when_decoding_changes_its_length_and_read_lossily_otherwise() {
        let invalid = b"{\"a\":\"\xff\"}".to_vec();
        let headers = |length: Option<usize>| {
            let mut headers = axum::http::HeaderMap::new();
            headers.insert("content-type", "application/json".parse().unwrap());
            if let Some(length) = length {
                headers.insert("content-length", length.to_string().parse().unwrap());
            }
            headers
        };
        let Err(reply) = super::request_body(&headers(Some(invalid.len())), axum::body::Body::from(invalid.clone())).await else {
            panic!("an invalid body with a declared length was accepted");
        };
        assert_eq!(reply.status().as_u16(), 400);
        assert_eq!(reply.headers().get("connection").map(|v| v.to_str().unwrap()), Some("close"));
        let body = axum::body::to_bytes(reply.into_body(), usize::MAX).await.unwrap();
        assert!(String::from_utf8_lossy(&body).contains("FST_ERR_CTP_INVALID_CONTENT_LENGTH"));
        let Ok((super::Body::Json(value), _)) = super::request_body(&headers(None), axum::body::Body::from(invalid)).await else {
            panic!("an undeclared length is read lossily");
        };
        assert_eq!(value["a"], "\u{fffd}");
        let kept = b"{\"a\":\"\xf0\x90\x80\"}".to_vec();
        let Ok((super::Body::Json(value), _)) = super::request_body(&headers(Some(kept.len())), axum::body::Body::from(kept)).await else {
            panic!("a truncated sequence decodes to three bytes, the length it had");
        };
        assert_eq!(value["a"], "\u{fffd}");
    }

    #[tokio::test]
    async fn the_test_seed_route_exists_only_in_test_mode_needs_the_secret_and_refuses_what_it_cannot_seed() {
        let off = fixture(None, false);
        let router = crate::app(off.state.clone()).unwrap();
        assert_eq!(send(&router, "POST", "/internal/test/seed", &[], "{}", Some(LOOPBACK)).await.0, StatusCode::NOT_FOUND);

        let on = fixture(None, true);
        let router = crate::app(on.state.clone()).unwrap();
        let secret = std::fs::read_to_string(on.dir.join("gateway-loopback.key")).unwrap();
        let auth = format!("Bearer {}", secret.trim());
        let bearer = [("authorization", auth.as_str())];
        let json = [("authorization", auth.as_str()), ("content-type", "application/json")];
        assert_eq!(send(&router, "POST", "/internal/test/seed", &[], "{}", Some(LOOPBACK)).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(send(&router, "POST", "/internal/test/seed", &bearer, "{}", Some("10.0.0.5:1")).await.0, StatusCode::FORBIDDEN);
        let (status, body) = send(&router, "POST", "/internal/test/seed", &json, "{}", Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::CREATED);
        let answer: Value = serde_json::from_str(&body).unwrap();
        let keys: Vec<&str> = answer.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys.len(), 21, "ok and twenty id lists: {keys:?}");
        assert_eq!((keys[0], keys[1], keys[20]), ("ok", "usageSampleIds", "sshExecResults"));
        assert!(keys[1..].iter().all(|k| answer[*k] == serde_json::json!([]) || *k == "companionTurnsRun"), "{body}");
        assert_eq!(answer["companionTurnsRun"], 0);
        assert_eq!(send(&router, "POST", "/internal/test/seed", &bearer, "", Some(LOOPBACK)).await.0, StatusCode::CREATED);
        let ignored = r#"{"usageSamples":[],"nonsense":[1]}"#;
        assert_eq!(send(&router, "POST", "/internal/test/seed", &json, ignored, Some(LOOPBACK)).await.0, StatusCode::CREATED);
        let (status, body) = send(&router, "POST", "/internal/test/seed", &json, "", Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body.contains("FST_ERR_CTP_EMPTY_JSON_BODY"), "{body}");
        let (status, body) = send(&router, "POST", "/internal/test/seed", &json, r#"{"usageSamples":[{"id":"x"}]}"#, Some(LOOPBACK)).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
        assert!(body.contains("usageSamples"), "{body}");
        let plain = [("authorization", auth.as_str()), ("content-type", "text/plain")];
        for (headers, body) in [(&plain, r#"{"usageSamples":[{"id":"x"}]}"#), (&json, "[1]"), (&json, "null"), (&json, "7")] {
            let (status, body) = send(&router, "POST", "/internal/test/seed", headers, body, Some(LOOPBACK)).await;
            assert_eq!(status, StatusCode::CREATED, "a body that is no object seeds nothing, like `req.body ?? {{}}`: {body}");
        }
    }
}
