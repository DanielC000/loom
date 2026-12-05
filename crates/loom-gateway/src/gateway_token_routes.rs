//! `/api/gateway-tokens`: mint, list, edit (pause and revoke live here), rotate and delete a gateway token. TS: `gateway/server.ts` 6546-6592.
//!
//! The writes are `Tier::Human`. None of these routes is on the remote Tier-1 list, so a remote caller, even one holding a valid token, is
//! refused by the wall: only the human at the loopback UI can mint, rotate or revoke. No MCP tool reaches them. The plaintext is returned once
//! (mint and rotate) and never read back. Every write that kills a secret or a status closes that token's open sockets before it answers.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::enums::KeyStatus;
use loom_contract::error::{Classify, ErrorKind};
use loom_keys::{mint_credential, TokenKind};
use serde_json::{json, Value};

use crate::api::object_body;
use crate::error::ApiError;
use crate::token_sockets::TokenChange;
use crate::AppState;

fn invalid(message: &str) -> Response {
    ApiError::new(ErrorKind::Invalid, message).into_response()
}

fn not_found() -> Response {
    ApiError::not_found("gateway token not found").into_response()
}

fn failed<E: Classify + std::fmt::Display>(error: &E) -> Response {
    ApiError::from_error(error).into_response()
}

fn mint_failed(error: &loom_keys::KeysError) -> Response {
    tracing::error!(%error, "minting a gateway token failed");
    ApiError::new(ErrorKind::Fault, "internal error").into_response()
}

pub async fn list(State(state): State<AppState>) -> Response {
    match state.store.gateway_tokens_list().await {
        Ok(tokens) => Json(tokens).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn create(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    let name = match input.get("name") {
        None => String::new(),
        Some(Value::String(name)) => name.clone(),
        Some(_) => return invalid("name must be a string"),
    };
    let minted = match mint_credential(TokenKind::Gateway, None) {
        Ok(minted) => minted,
        Err(e) => return mint_failed(&e),
    };
    let created = state.store.gateway_token_create(minted.id, minted.salt.as_str().to_owned(), minted.hash, name).await;
    match created {
        Ok(token) => (StatusCode::CREATED, Json(json!({ "token": token, "plaintext": minted.plaintext.as_str() }))).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn edit(State(state): State<AppState>, Path(token_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    match state.store.gateway_token_get(token_id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return not_found(),
        Err(e) => return failed(&e),
    }
    let name = input.get("name").and_then(Value::as_str).map(str::to_owned);
    let status = match input.get("status") {
        None => None,
        Some(Value::String(status)) => match KeyStatus::from(status.as_str()) {
            KeyStatus::Other(_) => return invalid("status must be active|paused|revoked"),
            known => Some(known),
        },
        Some(_) => return invalid("status must be active|paused|revoked"),
    };
    if let Err(e) = state.store.gateway_token_update(token_id.clone(), name, status.clone()).await {
        return failed(&e);
    }
    match status {
        Some(KeyStatus::Paused) => state.token_sockets.close_all(&token_id, TokenChange::Paused),
        Some(KeyStatus::Revoked) => state.token_sockets.close_all(&token_id, TokenChange::Revoked),
        _ => 0,
    };
    match state.store.gateway_token_get(token_id).await {
        Ok(Some(token)) => Json(token).into_response(),
        Ok(None) => not_found(),
        Err(e) => failed(&e),
    }
}

pub async fn rotate(State(state): State<AppState>, Path(token_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(reply) = object_body(&headers, body).await {
        return *reply;
    }
    let minted = match mint_credential(TokenKind::Gateway, Some(&token_id)) {
        Ok(minted) => minted,
        Err(e) => return mint_failed(&e),
    };
    match state.store.gateway_token_rotate(token_id.clone(), minted.salt.as_str().to_owned(), minted.hash).await {
        Ok(Some(token)) => {
            state.token_sockets.close_all(&token_id, TokenChange::Rotated);
            Json(json!({ "token": token, "plaintext": minted.plaintext.as_str() })).into_response()
        }
        Ok(None) => not_found(),
        Err(e) => failed(&e),
    }
}

pub async fn delete(State(state): State<AppState>, Path(token_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(reply) = object_body(&headers, body).await {
        return *reply;
    }
    match state.store.gateway_token_get(token_id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return not_found(),
        Err(e) => return failed(&e),
    }
    if let Err(e) = state.store.gateway_token_delete(token_id.clone()).await {
        return failed(&e);
    }
    state.token_sockets.close_all(&token_id, TokenChange::Deleted);
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::net::SocketAddr;
    use std::time::Duration;

    use axum::extract::Request;
    use axum::middleware::Next;
    use axum::Router;
    use futures_util::StreamExt;
    use tokio::net::TcpListener;
    use tokio::task::JoinHandle;
    use tokio_tungstenite::tungstenite::Message as Client;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

    use super::*;
    use crate::bearer::{gateway_token_from_bearer, AuthError};
    use crate::fixture::{fixture, send, send_with, Fixture, LOOPBACK};
    use crate::remote_guard::VerifiedGatewayToken;
    use crate::trust::ListenerMark;

    /// Bounds every wait for a frame; no test sleeps for a fixed time.
    const WAIT: Duration = Duration::from_secs(10);
    const UNKNOWN: &str = "no-such-token";
    type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    struct Rig {
        router: Router,
        bearer: String,
        state: AppState,
        _f: Fixture,
    }

    /// The fixture opens its database read-only; the routes write, so the same copy is booted.
    async fn rig() -> Rig {
        let mut f = fixture(None, false);
        f.state.store = loom_store::Store::boot(&f.dir).await.unwrap();
        let router = crate::app(f.state.clone()).unwrap();
        let secret = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim().to_owned();
        Rig { router, bearer: format!("Bearer {secret}"), state: f.state.clone(), _f: f }
    }

    impl Rig {
        async fn call(&self, method: &str, path: &str, body: &str) -> (StatusCode, Value) {
            let mut headers = vec![("authorization", self.bearer.as_str())];
            if !body.is_empty() {
                headers.push(("content-type", "application/json"));
            }
            let (status, text) = send(&self.router, method, path, &headers, body, Some(LOOPBACK)).await;
            (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
        }

        async fn issue(&self, name: &str) -> (String, String) {
            let (status, made) = self.call("POST", "/api/gateway-tokens", &json!({ "name": name }).to_string()).await;
            assert_eq!(status, StatusCode::CREATED, "{made}");
            (made["token"]["id"].as_str().unwrap().to_owned(), made["plaintext"].as_str().unwrap().to_owned())
        }

        async fn listed(&self) -> Vec<Value> {
            self.call("GET", "/api/gateway-tokens", "").await.1.as_array().unwrap().clone()
        }

        async fn verifies(&self, plaintext: &str) -> bool {
            gateway_token_from_bearer(&self.state.store, Some(plaintext)).await.is_ok()
        }
    }

    #[tokio::test]
    async fn a_token_is_minted_listed_without_its_secret_edited_rotated_and_deleted() {
        let r = rig().await;
        let (status, body) = r.call("POST", "/api/gateway-tokens", r#"{"name":5}"#).await;
        assert_eq!((status, body), (StatusCode::BAD_REQUEST, json!({ "error": "name must be a string" })));

        let (status, made) = r.call("POST", "/api/gateway-tokens", r#"{"name":"judge-token"}"#).await;
        assert_eq!(status, StatusCode::CREATED);
        let id = made["token"]["id"].as_str().unwrap().to_owned();
        let plaintext = made["plaintext"].as_str().unwrap().to_owned();
        assert_eq!(
            (&made["token"]["name"], &made["token"]["status"], &made["token"]["rotatedAt"]),
            (&json!("judge-token"), &json!("active"), &Value::Null)
        );
        assert!(plaintext.starts_with(&format!("lgw_{id}.")), "{plaintext}");
        assert!(r.verifies(&plaintext).await);

        let listed = r.listed().await.into_iter().find(|t| t["id"] == id).unwrap();
        let mut keys: Vec<_> = listed.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["createdAt", "id", "name", "rotatedAt", "status"]);
        assert!(!listed.to_string().contains(plaintext.split('.').nth(1).unwrap()), "the list never shows the secret");

        let (status, paused) = r.call("POST", &format!("/api/gateway-tokens/{id}"), r#"{"status":"paused","name":"renamed-token"}"#).await;
        assert_eq!((status, &paused["status"], &paused["name"]), (StatusCode::OK, &json!("paused"), &json!("renamed-token")));
        assert!(!r.verifies(&plaintext).await, "a paused token no longer authenticates");
        let (status, body) = r.call("POST", &format!("/api/gateway-tokens/{id}"), r#"{"status":"weird"}"#).await;
        assert_eq!((status, body), (StatusCode::BAD_REQUEST, json!({ "error": "status must be active|paused|revoked" })));
        let (status, body) = r.call("POST", &format!("/api/gateway-tokens/{UNKNOWN}"), "{}").await;
        assert_eq!((status, body), (StatusCode::NOT_FOUND, json!({ "error": "gateway token not found" })));

        let (status, rotated) = r.call("POST", &format!("/api/gateway-tokens/{id}/rotate"), "{}").await;
        assert_eq!(status, StatusCode::OK);
        let new_plaintext = rotated["plaintext"].as_str().unwrap().to_owned();
        assert_ne!(new_plaintext, plaintext);
        assert!(rotated["token"]["rotatedAt"].is_string());
        assert_eq!(rotated["token"]["status"], "paused", "a rotation keeps the status");
        let (status, _) = r.call("POST", &format!("/api/gateway-tokens/{id}"), r#"{"status":"active"}"#).await;
        assert_eq!(status, StatusCode::OK);
        assert!(!r.verifies(&plaintext).await, "the old secret is dead the moment the token is rotated");
        assert!(r.verifies(&new_plaintext).await, "the new one works once the token is active");
        let (status, _) = r.call("POST", &format!("/api/gateway-tokens/{UNKNOWN}/rotate"), "{}").await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        assert_eq!(r.call("DELETE", &format!("/api/gateway-tokens/{id}"), "").await, (StatusCode::OK, json!({ "ok": true })));
        assert!(!r.listed().await.iter().any(|t| t["id"] == id));
        assert!(matches!(gateway_token_from_bearer(&r.state.store, Some(&new_plaintext)).await, Err(AuthError::Invalid)));
        assert_eq!(r.call("DELETE", &format!("/api/gateway-tokens/{id}"), "").await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_member_of_the_wrong_type_is_read_as_the_reference_reads_it() {
        let r = rig().await;
        let (id, _) = r.issue("keep").await;
        for body in [r#"{"name":null}"#, r#"{"name":["x"]}"#] {
            assert_eq!(r.call("POST", "/api/gateway-tokens", body).await.0, StatusCode::BAD_REQUEST, "{body}");
        }
        for body in [r#"{"status":null}"#, r#"{"status":5}"#, r#"{"status":"Active"}"#] {
            assert_eq!(r.call("POST", &format!("/api/gateway-tokens/{id}"), body).await.0, StatusCode::BAD_REQUEST, "{body}");
        }
        let (status, edited) = r.call("POST", &format!("/api/gateway-tokens/{id}"), r#"{"name":5}"#).await;
        assert_eq!((status, &edited["name"]), (StatusCode::OK, &json!("keep")), "a non-string name on an edit is ignored");
        let (status, edited) = r.call("POST", &format!("/api/gateway-tokens/{id}"), "[1]").await;
        assert_eq!((status, &edited["status"]), (StatusCode::OK, &json!("active")), "an array body has no members");
        let (status, made) = r.call("POST", "/api/gateway-tokens", "").await;
        assert_eq!((status, &made["token"]["name"]), (StatusCode::CREATED, &json!("")), "no body mints an unnamed token");
        let unknown_and_bad = r.call("POST", &format!("/api/gateway-tokens/{UNKNOWN}"), r#"{"status":"weird"}"#).await;
        assert_eq!(unknown_and_bad.0, StatusCode::NOT_FOUND, "the lookup is checked before the status");
    }

    #[tokio::test]
    async fn the_writes_need_the_loopback_secret_and_the_list_needs_none() {
        let r = rig().await;
        let (id, _) = r.issue("t").await;
        let writes = [
            ("POST", "/api/gateway-tokens".to_owned()),
            ("POST", format!("/api/gateway-tokens/{id}")),
            ("POST", format!("/api/gateway-tokens/{id}/rotate")),
            ("DELETE", format!("/api/gateway-tokens/{id}")),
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
        let after = r.listed().await;
        assert_eq!(
            (after.len(), &after[0]["status"], &after[0]["rotatedAt"]),
            (1, &json!("active"), &Value::Null),
            "no refused write changed anything"
        );
        for method in ["GET", "HEAD"] {
            assert_eq!(send(&r.router, method, "/api/gateway-tokens", &[], "", Some(LOOPBACK)).await.0, StatusCode::OK, "{method}");
        }
    }

    #[tokio::test]
    async fn a_remote_caller_holding_a_valid_token_is_refused_every_gateway_token_route() {
        use crate::bearer::fake::Records;
        use crate::rate_limit::ManualClock;
        use crate::remote_guard::{RemoteEndpoint, RemoteWall};
        use loom_contract::config::RemoteAccessConfig;
        use loom_contract::enums::KeyStatus;

        let r = rig().await;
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
        for (method, path) in [
            ("GET", "/api/gateway-tokens"),
            ("POST", "/api/gateway-tokens"),
            ("POST", "/api/gateway-tokens/x"),
            ("POST", "/api/gateway-tokens/x/rotate"),
            ("DELETE", "/api/gateway-tokens/x"),
        ] {
            let wall = wall.clone();
            let (status, _, body) = send_with(&r.router, method, path, &headers, "{}", Some("203.0.113.9:50000"), move |ext| {
                ext.insert(ListenerMark::Remote);
                ext.insert(wall);
            })
            .await;
            assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, r#"{"error":"forbidden"}"#), "{method} {path}");
        }
        assert!(r.listed().await.is_empty(), "nothing was minted");
    }

    /// Stands in for the remote wall on a real socket: a request carrying `?t=<token id>` reaches the route with the `VerifiedGatewayToken` the
    /// wall would have attached, its generation the token's stored hash now, or the one in `&g=<hash>` so a test chooses exactly which
    /// generation the socket "verified" at.
    async fn emulate_wall(State(store): State<loom_store::Store>, mut req: Request, next: Next) -> axum::response::Response {
        let pairs: HashMap<String, String> =
            url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes()).into_owned().collect();
        if let Some(id) = pairs.get("t") {
            let generation = match pairs.get("g") {
                Some(hash) => hash.as_str().into(),
                None => store.gateway_token_record(id.clone()).await.ok().flatten().map(|r| r.hash).unwrap_or_default(),
            };
            req.extensions_mut().insert(VerifiedGatewayToken { id: id.clone(), generation });
        }
        next.run(req).await
    }

    /// The stored hash of the token's record now: the generation a wall verifying it at this moment would carry.
    async fn hash_of(r: &Rig, id: &str) -> String {
        r.state.store.gateway_token_record(id.to_owned()).await.unwrap().unwrap().hash.as_str().to_owned()
    }

    struct Live {
        addr: SocketAddr,
        task: JoinHandle<std::io::Result<()>>,
    }

    impl Drop for Live {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn live(r: &Rig) -> Live {
        let app = crate::app(r.state.clone()).unwrap().layer(axum::middleware::from_fn_with_state(r.state.store.clone(), emulate_wall));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await });
        Live { addr, task }
    }

    async fn connect(live: &Live, query: &str) -> Ws {
        tokio_tungstenite::connect_async(format!("ws://{}/ws/fleet{query}", live.addr)).await.unwrap().0
    }

    async fn next(ws: &mut Ws) -> Option<Client> {
        tokio::time::timeout(WAIT, ws.next()).await.expect("no frame arrived").map(|m| m.expect("a socket error"))
    }

    async fn next_json(ws: &mut Ws) -> Value {
        match next(ws).await {
            Some(Client::Text(text)) => serde_json::from_str(text.as_str()).unwrap(),
            other => panic!("expected a text frame, got {other:?}"),
        }
    }

    /// The close the peer received: its code and reason, and that the stream then ends.
    async fn close_of(ws: &mut Ws) -> (u16, String) {
        let Some(Client::Close(Some(frame))) = next(ws).await else { panic!("expected a close frame first") };
        (frame.code.into(), frame.reason.to_string())
    }

    /// The stream is over: nothing more than the end (or the reset a peer that never read the close echo may see) follows the close frame.
    async fn ends(ws: &mut Ws) {
        match tokio::time::timeout(WAIT, ws.next()).await.expect("the socket never ended") {
            None | Some(Err(_)) => {}
            Some(Ok(frame)) => panic!("expected the end of the stream, got {frame:?}"),
        }
    }

    /// A socket that registered: its hello frame, which is written only after the registration.
    async fn attached(live: &Live, query: &str) -> Ws {
        let mut ws = connect(live, query).await;
        assert_eq!(next_json(&mut ws).await, json!({ "t": "hello", "v": 1 }));
        ws
    }

    async fn witness(r: &Rig, n: u64, sockets: &mut [&mut Ws]) {
        r.state.fleet.broadcast(&json!({ "t": "witness", "n": n }));
        for ws in sockets {
            assert_eq!(next_json(ws).await, json!({ "t": "witness", "n": n }), "the next frame is the witness, so nothing closed it");
        }
    }

    #[tokio::test]
    async fn every_socket_of_a_token_is_closed_with_1008_and_its_reason_when_it_is_revoked_paused_rotated_or_deleted_and_no_other_socket_is(
    ) {
        type Change = fn(&str) -> (&'static str, String, &'static str);
        let changes: [(&str, Change); 4] = [
            ("revoked", |id| ("POST", format!("/api/gateway-tokens/{id}"), r#"{"status":"revoked"}"#)),
            ("paused", |id| ("POST", format!("/api/gateway-tokens/{id}"), r#"{"status":"paused"}"#)),
            ("rotated", |id| ("POST", format!("/api/gateway-tokens/{id}/rotate"), "{}")),
            ("deleted", |id| ("DELETE", format!("/api/gateway-tokens/{id}"), "")),
        ];
        for (name, change) in changes {
            let r = rig().await;
            let live = live(&r).await;
            let (victim, _) = r.issue("victim").await;
            let (bystander, _) = r.issue("bystander").await;
            let mut first = attached(&live, &format!("?t={victim}")).await;
            let mut second = attached(&live, &format!("?t={victim}")).await;
            let mut other = attached(&live, &format!("?t={bystander}")).await;
            let mut loopback = attached(&live, "").await;
            assert_eq!(
                (r.state.token_sockets.count_for(&victim), r.state.token_sockets.count_for(&bystander)),
                (2, 1),
                "{name}: registered"
            );

            let (method, path, body) = change(&victim);
            let (status, response) = r.call(method, &path, body).await;
            assert_eq!(status, StatusCode::OK, "{name}: {response}");
            for ws in [&mut first, &mut second] {
                assert_eq!(close_of(ws).await, (1008, format!("gateway token {name}")), "{name}");
                ends(ws).await;
            }
            assert_eq!(
                (r.state.token_sockets.count_for(&victim), r.state.token_sockets.count_for(&bystander)),
                (0, 1),
                "{name}: unregistered"
            );
            witness(&r, 1, &mut [&mut other, &mut loopback]).await;
        }
    }

    /// A client that never reads fills the socket until the server is blocked inside a frame's write; revoking the token must still end that
    /// socket (the hub drops it) without the client reading a byte.
    #[tokio::test]
    async fn a_client_that_never_reads_cannot_keep_a_revoked_socket_open() {
        let r = rig().await;
        let live = live(&r).await;
        let (id, _) = r.issue("t").await;
        let tcp = tokio::net::TcpSocket::new_v4().unwrap();
        tcp.set_recv_buffer_size(4096).unwrap();
        let stream = tcp.connect(live.addr).await.unwrap();
        let (mut ws, _) =
            tokio_tungstenite::client_async(format!("ws://{}/ws/fleet?t={id}", live.addr), MaybeTlsStream::Plain(stream)).await.unwrap();
        assert_eq!(next_json(&mut ws).await, json!({ "t": "hello", "v": 1 }));
        tokio::time::timeout(WAIT, r.state.fleet.wait_for_clients(1)).await.expect("the socket is registered");
        for size in [3_900_000, 7_900_000] {
            r.state.fleet.broadcast(&json!({ "t": "fill", "pad": "x".repeat(size) }));
        }
        assert_eq!(r.call("POST", &format!("/api/gateway-tokens/{id}"), r#"{"status":"revoked"}"#).await.0, StatusCode::OK);
        tokio::time::timeout(WAIT, r.state.fleet.wait_for_clients(0))
            .await
            .expect("the revoked socket was dropped though its client never read");
    }

    #[tokio::test]
    async fn an_edit_that_leaves_the_token_usable_closes_nothing() {
        let r = rig().await;
        let live = live(&r).await;
        let (id, _) = r.issue("t").await;
        let mut ws = attached(&live, &format!("?t={id}")).await;
        for (n, body) in [(1, r#"{"name":"renamed"}"#), (2, r#"{"status":"active"}"#), (3, "{}")] {
            assert_eq!(r.call("POST", &format!("/api/gateway-tokens/{id}"), body).await.0, StatusCode::OK);
            witness(&r, n, &mut [&mut ws]).await;
        }
        assert_eq!(r.state.token_sockets.count_for(&id), 1);
    }

    #[tokio::test]
    async fn a_socket_whose_token_changed_after_the_wall_verified_it_is_closed_before_it_is_greeted() {
        let r = rig().await;
        let live = live(&r).await;

        let (rotated, _) = r.issue("rotated").await;
        let before = hash_of(&r, &rotated).await;
        r.call("POST", &format!("/api/gateway-tokens/{rotated}/rotate"), "{}").await;
        let mut stale = connect(&live, &format!("?t={rotated}&g={before}")).await;
        assert_eq!(
            close_of(&mut stale).await,
            (1008, "gateway token rotated".into()),
            "verified before the rotation, the token is now at another secret"
        );
        tokio::time::timeout(WAIT, r.state.fleet.wait_for_clients(0)).await.expect("a refused socket gave its fleet slot back");
        let mut fresh = attached(&live, &format!("?t={rotated}")).await;
        witness(&r, 1, &mut [&mut fresh]).await;

        for (status, reason) in [("paused", "gateway token paused"), ("revoked", "gateway token revoked")] {
            let (id, _) = r.issue(status).await;
            r.call("POST", &format!("/api/gateway-tokens/{id}"), &json!({ "status": status }).to_string()).await;
            let mut ws = connect(&live, &format!("?t={id}")).await;
            assert_eq!(close_of(&mut ws).await, (1008, reason.into()), "{status}");
            assert_eq!(r.state.token_sockets.count_for(&id), 0, "{status}: a refused socket is not left registered");
        }

        let (gone, _) = r.issue("gone").await;
        r.call("DELETE", &format!("/api/gateway-tokens/{gone}"), "").await;
        let mut ws = connect(&live, &format!("?t={gone}")).await;
        assert_eq!(close_of(&mut ws).await, (1008, "gateway token deleted".into()));
    }
}
