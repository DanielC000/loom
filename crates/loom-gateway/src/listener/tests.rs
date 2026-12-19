//! The listeners over real sockets and in-memory pipes. Waits are bounded by `WAIT` or by paused time: nothing sleeps for a fixed real duration.
//! Not covered: a real bind to a `.ts.net` name (no DNS in a test), a client certificate, the kernel's own TCP timers.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message as ServerMessage, WebSocketUpgrade};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use loom_contract::config::{RemoteAccessConfig, Tls};
use loom_contract::number::JsNumber;
use loom_keys::{mint_credential, TokenKind};
use loom_store::Store;
use rustls::pki_types::{CertificateDer, ServerName};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;
use tracing_subscriber::fmt::MakeWriter;

use super::*;
use crate::fixture::{fixture, send, Fixture, LOOPBACK};
use crate::tier::{TieredRouter, Verb};
use loom_authz::Tier;

const WAIT: Duration = Duration::from_secs(30);
const HOST: &str = "127.0.0.2";

// ---- the refusal reasons ------------------------------------------------------------------------------------------------

/// A private key and certificate on disk for as long as the value lives.
struct TlsFiles(std::path::PathBuf);

impl Drop for TlsFiles {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn tls_material(host: &str) -> (Tls, CertificateDer<'static>, TlsFiles) {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir =
        std::env::temp_dir().join(format!("loom-lst-{}-{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let files = TlsFiles(dir.clone());
    let certified = rcgen::generate_simple_self_signed(vec![host.to_owned()]).unwrap();
    let (cert_path, key_path) = (dir.join("cert.pem"), dir.join("key.pem"));
    std::fs::write(&cert_path, certified.cert.pem()).unwrap();
    std::fs::write(&key_path, certified.signing_key.serialize_pem()).unwrap();
    (
        Tls { cert_path: cert_path.to_string_lossy().into_owned(), key_path: key_path.to_string_lossy().into_owned() },
        certified.cert.der().clone(),
        files,
    )
}

fn cfg(host: &str, tls: Option<Tls>) -> RemoteAccessConfig {
    RemoteAccessConfig { enabled: true, bind_host: host.into(), port: Some(JsNumber(0.0)), tls, ..Default::default() }
}

async fn refused(cfg: &RemoteAccessConfig, token: bool, loopback_port: u16) -> Refusal {
    match bind_remote(cfg, token, loopback_port).await {
        Err(refusal) => refusal,
        Ok(_) => panic!("the listener opened"),
    }
}

const NO_TLS: &str = "TLS is required for a non-tailnet remote bind but remoteAccess.tls is not configured";
const BAD_TLS: &str = "the configured TLS cert/key did not load (see the earlier [gateway] warning for why)";

#[tokio::test]
async fn a_remote_bind_that_cannot_be_served_is_refused_with_its_reasons_and_never_opened_as_plain_http() {
    let (log, _guard) = capture();
    let (tls, _, files) = tls_material(HOST);
    let (other, _, _other_files) = tls_material(HOST);
    let dir = &files.0;
    let mismatched = Tls { cert_path: tls.cert_path.clone(), key_path: other.key_path.clone() };
    let missing_path = dir.join("none.pem");
    let missing = Tls { cert_path: missing_path.to_string_lossy().into_owned(), key_path: tls.key_path.clone() };
    std::fs::write(dir.join("garbage.pem"), "not pem").unwrap();
    let garbage = Tls { cert_path: dir.join("garbage.pem").to_string_lossy().into_owned(), key_path: tls.key_path.clone() };

    let no_tls = refused(&cfg(HOST, None), true, 4317).await;
    assert_eq!((no_tls.reasons, no_tls.https_active), (vec![NO_TLS.to_owned()], false));
    for (material, why) in [(missing, "missing file"), (garbage, "not PEM"), (mismatched, "key of another certificate")] {
        let r = refused(&cfg(HOST, Some(material)), true, 4317).await;
        assert_eq!((r.reasons, r.https_active), (vec![BAD_TLS.to_owned()], false), "{why}");
    }
    assert!(log.text().contains(&format!("failed to read remoteAccess.tls cert/key ({}:", missing_path.display())), "{}", log.text());
    let r = refused(&cfg(HOST, Some(tls.clone())), false, 4317).await;
    assert_eq!((r.reasons, r.https_active), (vec!["no gateway token exists yet".to_owned()], true));
    let mut collide = cfg(HOST, Some(tls.clone()));
    collide.port = Some(JsNumber(4317.0));
    let r = refused(&collide, true, 4317).await;
    assert_eq!(
        r.reasons,
        vec!["remoteAccess.port (4317) equals the loopback listener's port — the remote listener needs its own port".to_owned()]
    );
    let r = refused(&cfg("0.0.0.0", Some(tls)), true, 4317).await;
    assert_eq!(r.reasons.len(), 1);
    assert!(r.reasons[0].starts_with("a wildcard bindHost needs remoteAccess.allowedHosts"), "{:?}", r.reasons);
    for quiet in [cfg("127.0.0.1", None), RemoteAccessConfig { enabled: false, ..cfg(HOST, None) }] {
        assert_eq!(refused(&quiet, true, 4317).await, Refusal { reasons: vec![], https_active: false });
    }
    let tailnet = cfg("box.ts.net", None);
    assert!(remote_listener_refusal_reasons(&tailnet, true, false).is_empty(), "a tailnet bind needs no TLS");
    assert_eq!(remote_listener_refusal_reasons(&tailnet, false, false), vec!["no gateway token exists yet".to_owned()]);
}

#[tokio::test]
async fn a_bind_failure_is_a_refusal_naming_the_address() {
    let taken = TcpListener::bind((HOST, 0)).await.unwrap();
    let (tls, _, _files) = tls_material(HOST);
    let mut busy = cfg(HOST, Some(tls));
    busy.port = Some(JsNumber(f64::from(taken.local_addr().unwrap().port())));
    let r = refused(&busy, true, 4317).await;
    assert_eq!(r.reasons.len(), 1);
    assert!(r.reasons[0].starts_with(&format!("could not listen on {HOST}:{} (", taken.local_addr().unwrap().port())), "{:?}", r.reasons);
    assert!(r.https_active);
}

// ---- the timeouts, under paused time ------------------------------------------------------------------------------------

async fn ok() -> &'static str {
    "ok"
}

async fn echo(body: Bytes) -> Bytes {
    body
}

async fn slow() -> &'static str {
    tokio::time::sleep(Duration::from_secs(300)).await;
    "late"
}

async fn ws_echo(upgrade: WebSocketUpgrade) -> axum::response::Response {
    upgrade.on_upgrade(|mut socket| async move {
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, ServerMessage::Text(_)) && socket.send(message).await.is_err() {
                break;
            }
        }
    })
}

/// Four small routes through the tier table, as every route is registered.
fn test_router(state: &crate::AppState) -> Router {
    TieredRouter::new(state.clone())
        .route(Tier::Public, Verb::Get, "/", ok)
        .route(Tier::Human, Verb::Post, "/echo", echo)
        .route(Tier::Public, Verb::Get, "/slow", slow)
        .route(Tier::Public, Verb::Get, "/ws", ws_echo)
        .finish(crate::web::fallback)
        .router
}

/// The peer is on loopback and the Host is loopback, so the loopback guard answers (a human route needs the loopback secret).
fn pipe(f: &Fixture) -> (DuplexStream, JoinHandle<()>) {
    let (client, server) = tokio::io::duplex(64 * 1024);
    (
        client,
        tokio::spawn(serve_connection(server, LOOPBACK.parse().unwrap(), test_router(&f.state), Limits::REMOTE, CancellationToken::new())),
    )
}

fn secret(f: &Fixture) -> String {
    std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim().to_owned()
}

/// Reads until the server has closed the connection, and says how much virtual time that took.
async fn closed_after<S: AsyncReadExt + Unpin>(client: &mut S) -> Duration {
    let start = Instant::now();
    let mut buf = [0u8; 4096];
    loop {
        match tokio::time::timeout(Duration::from_secs(200), client.read(&mut buf)).await {
            Ok(Ok(0) | Err(_)) => return start.elapsed(),
            Ok(Ok(_)) => {}
            Err(_) => panic!("the connection was still open after 200 s"),
        }
    }
}

fn within(elapsed: Duration, limit: Duration) {
    assert!(elapsed >= limit && elapsed < limit + Duration::from_secs(1), "closed after {elapsed:?}, expected {limit:?}");
}

/// One whole HTTP/1.1 response (head and a Content-Length body), and its status.
async fn read_response<S: AsyncReadExt + Unpin>(client: &mut S) -> u16 {
    let mut seen = Vec::new();
    let mut buf = [0u8; 1024];
    loop {
        if let Some(end) = seen.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&seen[..end]).to_lowercase();
            let length = head
                .split("content-length: ")
                .nth(1)
                .and_then(|r| r.split("\r\n").next())
                .and_then(|n| n.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if seen.len() >= end + 4 + length {
                return head.split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
            }
        }
        let n = tokio::time::timeout(WAIT, client.read(&mut buf)).await.unwrap().unwrap();
        assert!(n > 0, "the connection closed before a whole response: {}", String::from_utf8_lossy(&seen));
        seen.extend_from_slice(&buf[..n]);
    }
}

#[tokio::test(start_paused = true)]
async fn a_header_block_that_is_not_finished_in_10_seconds_is_cut() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    client.write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n").await.unwrap();
    within(closed_after(&mut client).await, Duration::from_secs(10));
}

#[tokio::test(start_paused = true)]
async fn a_header_block_finished_in_time_is_served_and_the_connection_then_idles_out_after_5_seconds() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    client.write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n").await.unwrap();
    tokio::time::sleep(Duration::from_secs(9)).await;
    client.write_all(b"\r\n").await.unwrap();
    assert_eq!(read_response(&mut client).await, 200);
    within(closed_after(&mut client).await, Duration::from_secs(5));
}

#[tokio::test(start_paused = true)]
async fn an_announced_body_that_never_arrives_is_cut_at_30_seconds() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    let head = format!("POST /echo HTTP/1.1\r\nHost: 127.0.0.1:4317\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\nabc", secret(&f));
    client.write_all(head.as_bytes()).await.unwrap();
    within(closed_after(&mut client).await, Duration::from_secs(30));
}

#[tokio::test(start_paused = true)]
async fn a_request_body_the_handler_never_read_closes_the_connection_at_once() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    client
        .write_all(b"POST /echo HTTP/1.1\r\nHost: 127.0.0.1:4317\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\nabc")
        .await
        .unwrap();
    assert_eq!(read_response(&mut client).await, 401, "a human route without the loopback secret answers before reading the body");
    assert!(closed_after(&mut client).await < Duration::from_secs(1), "hyper kept a connection open with an unread request body");
}

#[tokio::test(start_paused = true)]
async fn a_request_that_goes_quiet_in_flight_is_cut_after_60_seconds() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    client.write_all(b"GET /slow HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n\r\n").await.unwrap();
    within(closed_after(&mut client).await, Duration::from_secs(60));
}

#[tokio::test(start_paused = true)]
async fn an_idle_upgraded_websocket_is_not_cut_at_60_seconds() {
    let f = fixture(None, false);
    let (client, _task) = pipe(&f);
    let request = "ws://127.0.0.1:4317/ws".into_client_request().unwrap();
    let (mut ws, _) = tokio_tungstenite::client_async(request, client).await.unwrap();
    tokio::time::sleep(Duration::from_secs(120)).await;
    ws.send(Message::text("still here")).await.unwrap();
    let echoed = tokio::time::timeout(WAIT, ws.next()).await.unwrap().unwrap().unwrap();
    assert_eq!(echoed, Message::text("still here"));
}

// ---- real sockets -------------------------------------------------------------------------------------------------------

fn connector(cert: &CertificateDer<'static>) -> TlsConnector {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert.clone()).unwrap();
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    TlsConnector::from(Arc::new(config))
}

#[tokio::test(start_paused = true)]
async fn a_peer_that_never_finishes_the_tls_handshake_is_dropped_after_10_seconds() {
    let f = fixture(None, false);
    let (tls, _, _files) = tls_material(HOST);
    let bound = bind_remote(&cfg(HOST, Some(tls)), true, 4317).await.unwrap_or_else(|r| panic!("{r:?}"));
    let port = bound.endpoint.port;
    let _listener = bound.serve(test_router(&f.state), Limits::REMOTE);
    let mut silent = TcpStream::connect((HOST, port)).await.unwrap();
    within(closed_after(&mut silent).await, Duration::from_secs(10));
}

#[tokio::test]
async fn a_stalled_handshake_does_not_hold_up_the_next_connection() {
    let f = fixture(None, false);
    let (tls, cert, _files) = tls_material(HOST);
    let bound = bind_remote(&cfg(HOST, Some(tls)), true, 4317).await.unwrap_or_else(|r| panic!("{r:?}"));
    let port = bound.endpoint.port;
    let _listener = bound.serve(test_router(&f.state), Limits::REMOTE);
    let _silent = TcpStream::connect((HOST, port)).await.unwrap();
    let second = async {
        let tcp = TcpStream::connect((HOST, port)).await.unwrap();
        let mut tls = connector(&cert).connect(ServerName::try_from(HOST).unwrap(), tcp).await.unwrap();
        tls.write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n\r\n").await.unwrap();
        read_response(&mut tls).await;
    };
    tokio::time::timeout(Duration::from_secs(5), second).await.expect("the second connection waited behind the first");
}

#[tokio::test]
async fn close_ends_every_connection_and_frees_the_port() {
    let f = fixture(None, false);
    let (tls, cert, _files) = tls_material(HOST);
    let bound = bind_remote(&cfg(HOST, Some(tls)), true, 4317).await.unwrap_or_else(|r| panic!("{r:?}"));
    let port = bound.endpoint.port;
    let listener = bound.serve(test_router(&f.state), Limits::REMOTE);
    let mut silent = TcpStream::connect((HOST, port)).await.unwrap();
    let tcp = TcpStream::connect((HOST, port)).await.unwrap();
    let mut idle = connector(&cert).connect(ServerName::try_from(HOST).unwrap(), tcp).await.unwrap();
    idle.write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n\r\n").await.unwrap();
    read_response(&mut idle).await;
    tokio::time::timeout(WAIT, listener.close()).await.expect("close never settled");
    tokio::time::timeout(WAIT, listener.close()).await.expect("a second close never settled");
    let mut rest = Vec::new();
    let _ = tokio::time::timeout(WAIT, silent.read_to_end(&mut rest)).await.expect("the silent socket was left open");
    let _ = tokio::time::timeout(WAIT, idle.read_to_end(&mut rest)).await.expect("the idle keep-alive socket was left open");
    TcpListener::bind((HOST, port)).await.expect("the port was not freed");
}

struct Live {
    f: Fixture,
    loopback_port: u16,
    remote: RemoteEndpoint,
    proxy_port: Option<u16>,
    token: String,
    token_id: String,
    cert: CertificateDer<'static>,
    _files: TlsFiles,
    router: Router,
    bearer: String,
    task: JoinHandle<std::io::Result<()>>,
}

impl Drop for Live {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn live(extra: impl FnOnce(&mut RemoteAccessConfig)) -> Live {
    let mut f = fixture(None, false);
    f.state.store = Store::boot(&f.dir).await.unwrap();
    let minted = mint_credential(TokenKind::Gateway, None).unwrap();
    f.state.store.gateway_token_create(minted.id.clone(), minted.salt.as_str().to_owned(), minted.hash.clone(), "t".into()).await.unwrap();
    let (tls, cert, files) = tls_material(HOST);
    let mut remote = cfg(HOST, Some(tls));
    extra(&mut remote);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let loopback_port = listener.local_addr().unwrap().port();
    let (ready, opened) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(serve_listening(listener, f.state.clone(), remote, Some(ready)));
    let opened = tokio::time::timeout(WAIT, opened).await.unwrap().unwrap();
    let secret = std::fs::read_to_string(f.dir.join("gateway-loopback.key")).unwrap().trim().to_owned();
    let router = crate::app(f.state.clone()).unwrap();
    Live {
        f,
        loopback_port,
        remote: opened.remote.expect("the remote listener did not open"),
        proxy_port: opened.proxy_port,
        token: minted.plaintext.as_str().to_owned(),
        token_id: minted.id,
        cert,
        _files: files,
        router,
        bearer: format!("Bearer {secret}"),
        task,
    }
}

type Wss = WebSocketStream<TlsStream<TcpStream>>;

impl Live {
    async fn tls(&self) -> TlsStream<TcpStream> {
        let tcp = TcpStream::connect((HOST, self.remote.port)).await.unwrap();
        connector(&self.cert).connect(ServerName::try_from(HOST).unwrap(), tcp).await.unwrap()
    }

    async fn ws(&self, token: &str) -> Result<Wss, tokio_tungstenite::tungstenite::Error> {
        let mut request = format!("wss://{HOST}:{}/ws/fleet", self.remote.port).into_client_request().unwrap();
        request.headers_mut().insert("sec-websocket-protocol", format!("loom.v1, loom.bearer.{token}").parse().unwrap());
        tokio_tungstenite::client_async(request, self.tls().await).await.map(|(ws, _)| ws)
    }

    /// One request over TLS, as the remote peer; the answer's status and body.
    async fn get(&self, path: &str, headers: &[(&str, &str)]) -> (u16, String) {
        let mut tls = self.tls().await;
        let mut request = format!("GET {path} HTTP/1.1\r\nConnection: close\r\n");
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        tls.write_all(format!("{request}\r\n").as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        let _ = tokio::time::timeout(WAIT, tls.read_to_end(&mut raw)).await.expect("no answer");
        let text = String::from_utf8_lossy(&raw).into_owned();
        let status = text.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        (status, text.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default())
    }

    /// A human's call on the loopback listener, in process.
    async fn human(&self, method: &str, path: &str, body: &str) -> (axum::http::StatusCode, String) {
        let mut headers = vec![("authorization", self.bearer.as_str())];
        if !body.is_empty() {
            headers.push(("content-type", "application/json"));
        }
        send(&self.router, method, path, &headers, body, Some(LOOPBACK)).await
    }

    fn host(&self) -> String {
        format!("{HOST}:{}", self.remote.port)
    }
}

async fn ask(live: &Live, bearer: &str, origin: Option<String>, host: String) -> (u16, String) {
    let mut headers = vec![("Host".to_owned(), host), ("Authorization".to_owned(), bearer.to_owned())];
    headers.extend(origin.map(|o| ("Origin".to_owned(), o)));
    let pairs: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    live.get("/api/version", &pairs).await
}

async fn next_text(ws: &mut Wss) -> Value {
    match tokio::time::timeout(WAIT, ws.next()).await.expect("no frame").expect("ended").expect("error") {
        Message::Text(text) => serde_json::from_str(text.as_str()).unwrap(),
        other => panic!("expected text, got {other:?}"),
    }
}

async fn close_of(ws: &mut Wss) -> (u16, String) {
    tokio::time::timeout(WAIT, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(Some(frame)))) => return (u16::from(frame.code), frame.reason.to_string()),
                Some(Ok(_)) => {}
                other => panic!("the socket ended without a close frame: {other:?}"),
            }
        }
    })
    .await
    .expect("the socket was never closed")
}

#[tokio::test]
async fn each_token_change_closes_a_remote_tls_socket_with_1008_and_its_reason_and_an_edit_that_keeps_it_usable_closes_nothing() {
    for (change, expected) in [
        ("pause", "gateway token paused"),
        ("revoke", "gateway token revoked"),
        ("rotate", "gateway token rotated"),
        ("delete", "gateway token deleted"),
    ] {
        let live = live(|_| {}).await;
        let mut ws = live.ws(&live.token).await.unwrap_or_else(|e| panic!("{change}: {e}"));
        assert_eq!(next_text(&mut ws).await, json!({ "t": "hello", "v": 1 }), "{change}");
        let path = format!("/api/gateway-tokens/{}", live.token_id);
        let (status, _) = live.human("POST", &path, r#"{"name":"renamed"}"#).await;
        assert_eq!(status, 200);
        live.f.state.fleet.broadcast(&json!({ "t": "questions" }));
        assert_eq!(next_text(&mut ws).await["t"], "questions", "{change}: a rename left the socket open");
        let (status, _) = match change {
            "pause" => live.human("POST", &path, r#"{"status":"paused"}"#).await,
            "revoke" => live.human("POST", &path, r#"{"status":"revoked"}"#).await,
            "rotate" => live.human("POST", &format!("{path}/rotate"), "").await,
            _ => live.human("DELETE", &path, "").await,
        };
        assert!(status.is_success(), "{change}: {status}");
        assert_eq!(close_of(&mut ws).await, (1008, expected.to_owned()), "{change}");
    }
}

#[tokio::test]
async fn the_wall_reads_the_same_store_as_the_sockets_so_a_rotated_secret_opens_and_the_old_one_does_not() {
    let live = live(|_| {}).await;
    drop(live.ws(&live.token).await.expect("the minted secret was refused"));
    let (status, rotated) = live.human("POST", &format!("/api/gateway-tokens/{}/rotate", live.token_id), "").await;
    assert!(status.is_success(), "{rotated}");
    let fresh = serde_json::from_str::<Value>(&rotated).unwrap()["plaintext"].as_str().unwrap().to_owned();
    assert!(live.ws(&live.token).await.is_err(), "the old secret opened a socket");
    let mut ws = live.ws(&fresh).await.expect("the rotated secret was refused");
    assert_eq!(next_text(&mut ws).await["t"], "hello");
}

#[tokio::test]
async fn the_remote_origin_and_host_rules_hold_over_a_real_remote_socket() {
    let live = live(|_| {}).await;
    let bearer = format!("Bearer {}", live.token);
    let own = live.host();
    assert_eq!(ask(&live, &bearer, None, own.clone()).await.0, 200, "no Origin (the CLI) is allowed");
    assert_eq!(ask(&live, &bearer, Some(format!("https://{own}")), own.clone()).await.0, 200);
    for (origin, why) in [
        (format!("http://{own}"), "wrong scheme"),
        (format!("https://{HOST}:{}", live.remote.port + 1), "wrong port"),
        ("https://evil.example".to_owned(), "another host"),
        ("http://127.0.0.1:4317".to_owned(), "a loopback origin on a remote peer"),
        ("null".to_owned(), "the null origin"),
    ] {
        let (status, body) = ask(&live, &bearer, Some(origin), own.clone()).await;
        assert_eq!((status, body.as_str()), (403, r#"{"error":"cross-origin request refused"}"#), "{why}");
    }
    let (status, body) = ask(&live, &bearer, None, "evil.example".to_owned()).await;
    assert_eq!((status, body.as_str()), (403, r#"{"error":"host header not allowed"}"#));
}

#[tokio::test]
async fn every_request_on_the_remote_listener_is_remote_class_even_from_a_loopback_peer() {
    let live = live(|_| {}).await;
    let from = live.tls().await.get_ref().0.local_addr().unwrap();
    if from.ip() != std::net::Ipv4Addr::LOCALHOST {
        eprintln!("skipped: the client connects from {from}, so the peer is not a loopback 127.0.0.1 one");
        return;
    }
    let host = live.host();
    let (status, body) = live.get("/api/version", &[("Host", host.as_str())]).await;
    assert_eq!(status, 401, "{body}");
    assert!(body.contains("gateway-token-required"), "{body}");
    let (status, _) =
        live.get("/internal/shutdown", &[("Host", host.as_str()), ("Authorization", &format!("Bearer {}", live.token))]).await;
    assert_eq!(status, 403, "a Tier-0 route is refused to a valid token");
}

#[tokio::test]
async fn the_proxy_listener_binds_127_0_0_1_only_and_marks_its_requests() {
    let live = live(|c| {
        c.proxy_port = Some(JsNumber(0.0));
        c.trusted_proxy_origins = Some(vec!["https://box.ts.net".into()]);
    })
    .await;
    let port = live.proxy_port.expect("the proxy listener did not open");
    assert!(TcpStream::connect((HOST, port)).await.is_err(), "the proxy listener answered on the bind host");
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = |token: Option<&str>| {
        let auth = token.map(|t| format!("Authorization: Bearer {t}\r\n")).unwrap_or_default();
        format!("GET /api/version HTTP/1.1\r\nHost: box.ts.net\r\nConnection: close\r\n{auth}\r\n")
    };
    stream.write_all(request(None).as_bytes()).await.unwrap();
    let mut raw = String::new();
    stream.read_to_string(&mut raw).await.unwrap();
    assert!(raw.starts_with("HTTP/1.1 401"), "a proxied request without a token was not remote-class: {raw}");
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(request(Some(&live.token)).as_bytes()).await.unwrap();
    let mut raw = String::new();
    stream.read_to_string(&mut raw).await.unwrap();
    assert!(raw.starts_with("HTTP/1.1 200"), "{raw}");
}

/// Over an already upgraded `/ws/fleet` socket: a masked frame header that announces one byte over the 8 MiB ceiling, followed by 256 KiB of its
/// payload, written whole before anything is read. The route ends at the header with that payload unread, so a close without a drain is reset by the
/// kernel on Linux as well (card `c605b94c`). The 1009 close frame must arrive and the read must end without a reset; a TLS peer that is not sent a
/// `close_notify` sees an unexpected EOF, which is not one. Nothing is written after the frame, so no write can take the reset's error away.
async fn oversize_frame_gets_its_1009_and_ends_without_a_reset<S>(ws: &mut WebSocketStream<S>)
where
    S: AsyncReadExt + AsyncWriteExt + Unpin,
{
    let mut frame = vec![0x82, 0x80 | 127];
    frame.extend_from_slice(&(crate::fleet::WS_MAX_PAYLOAD_BYTES as u64 + 1).to_be_bytes());
    frame.extend_from_slice(&[1, 2, 3, 4]);
    frame.resize(frame.len() + 256 * 1024, 0);
    let socket = ws.get_mut();
    tokio::time::timeout(WAIT, socket.write_all(&frame)).await.expect("the frame was never taken").expect("the frame write failed");
    let mut seen = Vec::new();
    let ended = tokio::time::timeout(WAIT, socket.read_to_end(&mut seen)).await.expect("the connection was never ended");
    if let Err(error) = ended {
        assert_eq!(error.kind(), std::io::ErrorKind::UnexpectedEof, "the connection ended with {error:?}, not a clean end");
    }
    let close_1009 = [0x88, 2 + "Max payload size exceeded".len() as u8, 0x03, 0xF1];
    assert!(seen.windows(4).any(|w| w == close_1009), "no 1009 close frame arrived: {seen:?}");
}

#[tokio::test]
async fn an_oversize_frame_on_the_loopback_listener_gets_its_1009_and_ends_without_a_reset() {
    let live = live(|_| {}).await;
    let tcp = TcpStream::connect(("127.0.0.1", live.loopback_port)).await.unwrap();
    let request = format!("ws://127.0.0.1:{}/ws/fleet", live.loopback_port).into_client_request().unwrap();
    let (mut ws, _) = tokio_tungstenite::client_async(request, tcp).await.unwrap();
    oversize_frame_gets_its_1009_and_ends_without_a_reset(&mut ws).await;
}

#[tokio::test]
async fn an_oversize_frame_on_the_proxy_listener_gets_its_1009_and_ends_without_a_reset() {
    let live = live(|c| {
        c.proxy_port = Some(JsNumber(0.0));
        c.trusted_proxy_origins = Some(vec!["https://box.ts.net".into()]);
    })
    .await;
    let port = live.proxy_port.expect("the proxy listener did not open");
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut request = format!("ws://box.ts.net:{port}/ws/fleet").into_client_request().unwrap();
    request.headers_mut().insert("sec-websocket-protocol", format!("loom.v1, loom.bearer.{}", live.token).parse().unwrap());
    request.headers_mut().insert("origin", "https://box.ts.net".parse().unwrap());
    request.headers_mut().insert("host", "box.ts.net".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::client_async(request, tcp).await.unwrap();
    oversize_frame_gets_its_1009_and_ends_without_a_reset(&mut ws).await;
}

#[tokio::test]
async fn an_oversize_frame_on_the_remote_tls_listener_gets_its_1009_and_ends_without_a_reset() {
    let live = live(|_| {}).await;
    let mut ws = live.ws(&live.token).await.unwrap();
    oversize_frame_gets_its_1009_and_ends_without_a_reset(&mut ws).await;
}

/// With a channel, a stop request is only handed to the channel's owner: the loopback port keeps accepting until the owner calls `drain`.
#[tokio::test]
async fn a_stop_request_with_a_channel_leaves_the_port_open_until_the_owner_drains() {
    let mut f = fixture(None, false);
    let (stop, mut requests) = crate::Stop::channel();
    f.state.stop = stop.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (ready, opened) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(serve_listening(listener, f.state.clone(), cfg(HOST, None), Some(ready)));
    tokio::time::timeout(WAIT, opened).await.unwrap().unwrap();
    stop.request("SIGTERM");
    assert_eq!(requests.recv().await.as_deref(), Some("SIGTERM"));
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_ok(), "the request alone closed the port");
    assert!(!task.is_finished());
    stop.drain();
    tokio::time::timeout(WAIT, task).await.expect("serving never stopped").unwrap().unwrap();
}

#[tokio::test]
async fn shutting_down_closes_a_live_remote_websocket_and_frees_the_port() {
    let mut live = live(|_| {}).await;
    let mut ws = live.ws(&live.token).await.unwrap();
    assert_eq!(next_text(&mut ws).await["t"], "hello");
    live.f.state.stop.drain();
    tokio::time::timeout(WAIT, &mut live.task).await.expect("serving never stopped").unwrap().unwrap();
    let ended = tokio::time::timeout(WAIT, ws.next()).await.expect("the upgraded WebSocket outlived close");
    assert!(!matches!(ended, Some(Ok(Message::Text(_) | Message::Binary(_)))), "{ended:?}");
    assert!(TcpStream::connect((HOST, live.remote.port)).await.is_err(), "the remote port was left open");
}

#[tokio::test]
async fn a_revoked_socket_already_in_the_slow_consumer_path_gets_1008_not_1013() {
    let live = live(|_| {}).await;
    let mut ws = live.ws(&live.token).await.unwrap();
    assert_eq!(next_text(&mut ws).await["t"], "hello");
    let frame = json!({ "t": "bulk", "pad": "x".repeat(1024 * 1024) });
    for _ in 0..4000 {
        if live.f.state.fleet.client_count() == 0 {
            break;
        }
        live.f.state.fleet.broadcast(&frame);
        tokio::task::yield_now().await;
    }
    assert_eq!(live.f.state.fleet.client_count(), 0, "the socket was never dropped as slow");
    let (status, _) = live.human("POST", &format!("/api/gateway-tokens/{}", live.token_id), r#"{"status":"revoked"}"#).await;
    assert_eq!(status, 200);
    assert_eq!(close_of(&mut ws).await, (1008, "gateway token revoked".to_owned()));
}

#[tokio::test]
async fn a_refused_remote_listener_only_warns_and_the_daemon_stays_loopback_only() {
    let (log, _guard) = capture();
    let mut f = fixture(None, false);
    f.state.store = Store::boot(&f.dir).await.unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (ready, opened) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(serve_listening(listener, f.state.clone(), cfg(HOST, None), Some(ready)));
    let opened = tokio::time::timeout(WAIT, opened).await.unwrap().expect("serving stopped instead of staying loopback-only");
    assert!(opened.remote.is_none() && opened.proxy_port.is_none(), "{opened:?}");
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(format!("GET /api/version HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    assert_eq!(read_response(&mut stream).await, 200);
    task.abort();
    let expected = format!(
        "remoteAccess.enabled with bindHost={HOST} but no gateway token exists yet; {NO_TLS} — NOT opening a remote listener. The daemon is loopback-only: plain HTTP on 127.0.0.1:{}.",
        addr.port()
    );
    assert!(log.text().contains(&expected), "{}", log.text());
}

#[tokio::test]
async fn the_proxy_refusal_is_logged_before_the_remote_refusal_as_in_ts() {
    let (log, _guard) = capture();
    let mut f = fixture(None, false);
    f.state.store = Store::boot(&f.dir).await.unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut both = cfg(HOST, None);
    both.proxy_port = Some(JsNumber(0.0));
    both.trusted_proxy_origins = Some(vec!["https://box.ts.net".into()]);
    let (ready, opened) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(serve_listening(listener, f.state.clone(), both, Some(ready)));
    tokio::time::timeout(WAIT, opened).await.unwrap().unwrap();
    task.abort();
    let text = log.text();
    let (proxy, remote) = (text.find("NOT opening the proxy listener"), text.find("NOT opening a remote listener"));
    assert!(proxy.is_some() && remote.is_some() && proxy < remote, "{text}");
}

#[test]
fn the_remote_port_defaults_to_the_loopback_port_plus_one() {
    let mut c = RemoteAccessConfig::default();
    assert_eq!(resolve_remote_port(&c, 4317), Some(4318));
    c.port = Some(JsNumber(9000.0));
    assert_eq!(resolve_remote_port(&c, 4317), Some(9000));
    c.port = Some(JsNumber(70000.0));
    assert_eq!(resolve_remote_port(&c, 4317), None);
}

// ---- the wire behaviour a hyper connection has instead of Fastify's ----------------------------------------------------

/// Everything the server sends until it closes the connection.
async fn raw_until_closed<S: AsyncReadExt + Unpin>(client: &mut S) -> String {
    let mut raw = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(200), client.read_to_end(&mut raw))
        .await
        .expect("the connection was still open after 200 s");
    String::from_utf8_lossy(&raw).into_owned()
}

#[tokio::test(start_paused = true)]
async fn a_head_over_16_kb_is_refused_with_431_and_one_under_it_is_served() {
    let f = fixture(None, false);
    let head = |pad: usize| format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:4317\r\nX-Pad: {}\r\n\r\n", "a".repeat(pad));
    let (mut client, _task) = pipe(&f);
    client.write_all(head(10_000).as_bytes()).await.unwrap();
    assert_eq!(read_response(&mut client).await, 200);
    let (mut client, _task) = pipe(&f);
    client.write_all(head(20_000).as_bytes()).await.unwrap();
    assert_eq!(read_response(&mut client).await, 431);
}

/// Fastify answers these with JSON bodies (408, 400, 431); hyper's bare status, or nothing, is the recorded difference (docs/cutover-notes.md).
#[tokio::test(start_paused = true)]
async fn a_client_error_is_a_bare_status_and_a_header_timeout_sends_nothing() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    client.write_all(b"NOT A REQUEST\r\n\r\n").await.unwrap();
    let raw = raw_until_closed(&mut client).await;
    assert!(raw.starts_with("HTTP/1.1 400 Bad Request\r\n"), "{raw}");
    assert!(raw.ends_with("\r\n\r\n") && !raw.contains('{'), "a body was sent: {raw}");
    let (mut client, _task) = pipe(&f);
    client.write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n").await.unwrap();
    assert_eq!(raw_until_closed(&mut client).await, "");
}

#[tokio::test(start_paused = true)]
async fn the_request_limit_counts_from_the_first_byte_not_from_the_end_of_the_headers() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    let start = Instant::now();
    client.write_all(b"POST /echo HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n").await.unwrap();
    tokio::time::sleep(Duration::from_secs(9)).await;
    let rest = format!("Authorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\nabc", secret(&f));
    client.write_all(rest.as_bytes()).await.unwrap();
    closed_after(&mut client).await;
    within(start.elapsed(), Duration::from_secs(30));
}

// ---- dual-stack and the startup warnings --------------------------------------------------------------------------------

async fn ipv6_available() -> bool {
    let up = TcpListener::bind(("::1", 0)).await.is_ok();
    if !up {
        eprintln!("skipped: this host has no IPv6 loopback");
    }
    up
}

/// On Linux the OS default is dual-stack whatever the code does, so the option itself is read back too; the Windows default (v6-only) is what the
/// connect proves there.
#[tokio::test]
async fn an_ipv6_bind_host_is_dual_stack_so_an_ipv4_client_reaches_it() {
    if !ipv6_available().await {
        return;
    }
    let (tls, _, _files) = tls_material(HOST);
    let mut any = cfg("::", Some(tls));
    any.allowed_hosts = Some(vec![HOST.into()]);
    let bound = bind_remote(&any, true, 4317).await.unwrap_or_else(|r| panic!("{r:?}"));
    assert!(!socket2::SockRef::from(&bound.listener).only_v6().unwrap(), "IPV6_V6ONLY is set");
    let port = bound.endpoint.port;
    TcpStream::connect(("127.0.0.1", port)).await.expect("an IPv4 client was refused by the `::` listener");
}

#[tokio::test]
async fn a_wildcard_bind_warns_that_it_is_reachable_from_the_network_and_a_specific_one_does_not() {
    let (log, _guard) = capture();
    let mut hosts = vec!["0.0.0.0"];
    if ipv6_available().await {
        hosts.push("::");
    }
    for host in hosts {
        let _live = live(|c| {
            c.bind_host = host.into();
            c.allowed_hosts = Some(vec![HOST.into()]);
        })
        .await;
        let warning = format!("remote listener bound to all interfaces ({host}) — reachable from your local network");
        assert!(log.text().contains(&warning), "no warning for {host}: {}", log.text());
    }
    let (log, _guard) = capture();
    let _live = live(|_| {}).await;
    assert!(!log.text().contains("all interfaces"), "{}", log.text());
}

#[derive(Clone, Default)]
struct Captured(Arc<std::sync::Mutex<Vec<u8>>>);

impl Captured {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)).into_owned()
    }
}

impl std::io::Write for Captured {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend_from_slice(bytes);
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

/// Captures what this thread logs; every test here runs its listeners on the test's own current-thread runtime.
fn capture() -> (Captured, tracing::subscriber::DefaultGuard) {
    let log = Captured::default();
    let subscriber = tracing_subscriber::fmt().with_writer(log.clone()).with_ansi(false).finish();
    (log, tracing::subscriber::set_default(subscriber))
}

#[tokio::test]
async fn a_fractional_or_out_of_range_proxy_port_is_refused_not_truncated() {
    let mut c = RemoteAccessConfig { enabled: true, trusted_proxy_origins: Some(vec!["https://box.ts.net".into()]), ..Default::default() };
    for bad in [8080.5, 70000.0, -1.0] {
        c.proxy_port = Some(JsNumber(bad));
        let reasons = bind_proxy(&c, true, 4317, None).await.err().unwrap_or_default();
        assert!(reasons.contains(&"remoteAccess.proxyPort is not a valid port".to_owned()), "{bad}: {reasons:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn more_than_100_headers_are_served() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    let headers: String = (0..150).map(|i| format!("X-H{i}: v\r\n")).collect();
    client.write_all(format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n{headers}\r\n").as_bytes()).await.unwrap();
    assert_eq!(read_response(&mut client).await, 200);
}

#[tokio::test(start_paused = true)]
async fn a_second_request_on_a_kept_alive_connection_gets_its_own_30_seconds() {
    let f = fixture(None, false);
    let (mut client, _task) = pipe(&f);
    let start = Instant::now();
    let head = |length: usize| {
        format!(
            "POST /echo HTTP/1.1\r\nHost: 127.0.0.1:4317\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {length}\r\n\r\n",
            secret(&f)
        )
    };
    client.write_all(format!("{}a", head(10)).as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_secs(28)).await;
    client.write_all(b"bcdefghij").await.unwrap();
    assert_eq!(read_response(&mut client).await, 200);
    tokio::time::sleep_until(start + Duration::from_secs(32)).await;
    client.write_all(format!("{}abc", head(10)).as_bytes()).await.unwrap();
    closed_after(&mut client).await;
    within(start.elapsed(), Duration::from_secs(62));
}
