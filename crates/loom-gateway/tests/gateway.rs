//! The gateway over a real socket, on a copy of the committed fixture database: what each trust tier lets through and refuses.
#![allow(clippy::unwrap_used, clippy::disallowed_methods)]

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use loom_gateway::{
    serve, AppState, ClearGateOwed, ConfigContext, FleetHub, HookIngress, LoopbackSecret, NoGates, NoSessions, NoVaultRescan,
    ProjectContext, ProjectDirs, Stop, TokenSockets, WebDist,
};
use loom_mcp::StaticTokens;
use loom_store::Store;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const MCP_TOKEN: &str = "test-token";

/// A test-only home guard (never wired in production): every assertion passes, and a claim is a dummy share.
struct AnyHome;

impl loom_store::HomeAssert for AnyHome {
    fn claim(&self) -> Option<loom_store::HomeClaim> {
        Some(Box::new(()))
    }

    fn assert(&self, _stage: &'static str) -> Result<(), loom_store::GuardRefused> {
        Ok(())
    }

    fn assert_opened(&self, _stage: &'static str, _opened: &loom_store::OpenedDb<'_>) -> Result<(), loom_store::GuardRefused> {
        Ok(())
    }
}

struct Server {
    addr: SocketAddr,
    secret: String,
    ids: Value,
    stopped: tokio::task::JoinHandle<std::io::Result<()>>,
}

struct Reply {
    status: u16,
    body: String,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap()
    }
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../judge/fixtures/slice")
}

/// Boots the gateway on a private copy of the fixture DB. The MCP token is valid for the fixture's alpha session and for a session id that does not exist.
async fn boot() -> Server {
    boot_with(Arc::new(loom_mcp::AlwaysReachable)).await
}

async fn boot_with(liveness: Arc<dyn loom_mcp::SessionLiveness>) -> Server {
    let dir = std::env::temp_dir().join(format!("loom-gw-{}-{}", std::process::id(), rand_suffix()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::copy(fixture_dir().join("loom.db"), dir.join("loom.db")).unwrap();
    let ids: Value = serde_json::from_str(&std::fs::read_to_string(fixture_dir().join("ids.json")).unwrap()).unwrap();
    let alpha_session = ids["alphaSessionId"].as_str().unwrap().to_owned();

    let secret =
        LoopbackSecret::load_or_create(&dir.join("gateway-loopback.key"), loom_contract::atomic_write::DEFAULT_RETRY_LIMIT).unwrap();
    let state = AppState {
        store: Store::boot(&dir).await.unwrap(),
        tokens: Arc::new(StaticTokens::new(HashMap::from([
            (alpha_session, MCP_TOKEN.to_owned()),
            ("ghost-session".to_owned(), MCP_TOKEN.to_owned()),
        ]))),
        liveness,
        mcp_seen: Arc::new(loom_mcp::NoMcpSeen),
        secret,
        stop: Stop::default(),
        version: "0.0.0".into(),
        web: WebDist { serve: false, root: dir.join("web") },
        test_routes: false,
        started: std::time::Instant::now(),
        hooks: HookIngress::new(Arc::new(NoSessions), Arc::new(NoSessions)),
        fleet: FleetHub::new(),
        token_sockets: TokenSockets::new(),
        config: ConfigContext {
            validator_env: loom_contract::config::schema::Env { daemon_port: 4317, home: "/home/u".into(), windows: false },
            layer: loom_contract::config::EnvLayer::default(),
            vault_roots: Arc::new(NoVaultRescan),
            gate_owed: Arc::new(ClearGateOwed),
        },
        projects: ProjectContext::new(ProjectDirs::under(&dir, &dir.join("work")), Arc::new(NoGates)),
        skills: loom_gateway::SkillsContext::new(
            loom_skills::SkillStore::new(dir.join("home"), dir.join("assets")),
            true,
            dir.join("worktrees"),
        ),
        sessions: Arc::new(loom_gateway::NoSessionControl),
        usage: Arc::new(loom_gateway::NoUsageControl),
        recycler: Arc::new(loom_mcp::NoRecycler),
        supervised: false,
        orchestration: loom_gateway::OrchestrationContext { pause: Arc::new(loom_gateway::PauseLatch::new()), scheduler_enabled: false },
        home: Arc::new(AnyHome),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let secret = std::fs::read_to_string(dir.join("gateway-loopback.key")).unwrap();
    Server { addr, secret, ids, stopped: tokio::spawn(serve(listener, state)) }
}

fn rand_suffix() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
}

async fn request(s: &Server, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&str>) -> Reply {
    let mut head = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\n");
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        head.push_str(&format!("Host: {}\r\n", s.addr));
    }
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some(b) = body {
        head.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", b.len()));
    }
    head.push_str("\r\n");
    head.push_str(body.unwrap_or_default());

    let mut stream = TcpStream::connect(s.addr).await.unwrap();
    stream.write_all(head.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let raw = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = raw.split_once("\r\n\r\n").unwrap();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    Reply { status, body: body.to_owned() }
}

async fn get(s: &Server, path: &str) -> Reply {
    request(s, "GET", path, &[], None).await
}

fn rpc(id: u32, method: &str, params: &str) -> String {
    format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"{method}","params":{params}}}"#)
}

async fn mcp(s: &Server, session: &str, token: Option<&str>, body: &str) -> Reply {
    let auth = token.map(|t| format!("Bearer {t}"));
    let mut headers = vec![("Accept", "application/json, text/event-stream")];
    if let Some(a) = &auth {
        headers.push(("Authorization", a));
    }
    request(s, "POST", &format!("/mcp/{session}"), &headers, Some(body)).await
}

fn session_list_rows(reply: &Reply) -> Vec<serde_json::Value> {
    reply.json().as_array().unwrap().clone()
}

#[tokio::test]
async fn every_session_row_carries_a_present_null_modal_hold() {
    let s = boot().await;
    let rows = session_list_rows(&get(&s, "/api/sessions").await);
    assert!(!rows.is_empty());
    for row in &rows {
        assert_eq!(row.get("modalHold"), Some(&serde_json::Value::Null));
    }
}

#[tokio::test]
async fn every_session_row_carries_a_present_null_drain_block() {
    let s = boot().await;
    let rows = session_list_rows(&get(&s, "/api/sessions").await);
    assert!(!rows.is_empty());
    for row in &rows {
        assert_eq!(row.get("drainBlock"), Some(&serde_json::Value::Null));
    }
}

#[tokio::test]
async fn the_session_row_ends_with_pending_merge_modal_hold_drain_block_in_that_order() {
    let s = boot().await;
    for row in session_list_rows(&get(&s, "/api/sessions").await) {
        let keys: Vec<&str> = row.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys[keys.len() - 3..], ["pendingMerge", "modalHold", "drainBlock"]);
    }
}

#[tokio::test]
async fn the_public_reads_answer_from_the_fixture() {
    let s = boot().await;
    assert_eq!(get(&s, "/api/version").await.status, 200);

    let sessions = get(&s, "/api/sessions").await;
    assert_eq!(sessions.status, 200);
    let rows = sessions.json();
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert!(rows.as_array().unwrap().iter().all(|r| r["pendingMerge"].is_null() && r["archivedAt"].is_null()));

    let board = get(&s, &format!("/api/projects/{}/board", s.ids["alphaProjectId"].as_str().unwrap())).await;
    assert_eq!(board.status, 200);
    let board = board.json();
    assert_eq!(board["columns"].as_array().unwrap().len(), 7);
    assert_eq!(board["tasks"].as_array().unwrap().len(), 7);
}

/// The fixture is the reference daemon's older database; booting upgrades it, and every board row then carries the marker as `null`.
#[tokio::test]
async fn a_board_row_of_the_upgraded_fixture_carries_the_stamp_source_right_after_the_verification() {
    let s = boot().await;
    let board = get(&s, &format!("/api/projects/{}/board", s.ids["alphaProjectId"].as_str().unwrap())).await.json();
    for row in board["tasks"].as_array().unwrap() {
        let keys: Vec<&String> = row.as_object().unwrap().keys().collect();
        let at = keys.iter().position(|k| *k == "mergedVerification").unwrap();
        assert_eq!(keys[at + 1], "mergedStampSource");
        assert!(row["mergedStampSource"].is_null());
    }
}

#[tokio::test]
async fn a_board_read_that_needs_an_unbuilt_feature_is_refused_not_guessed() {
    let s = boot().await;
    let alpha = s.ids["alphaProjectId"].as_str().unwrap();
    assert_eq!(get(&s, &format!("/api/projects/{alpha}/board?doneLimit=1")).await.status, 501);
    let unknown = get(&s, "/api/projects/no-such-project/board").await;
    assert_eq!((unknown.status, unknown.json()["error"].clone()), (404, "project not found".into()));
    assert_eq!(get(&s, "/api/no-such-route").await.status, 404);
}

const FORWARDED_HINT: &str = "This request reached the daemon's own port carrying a proxy-shaped header, so it is treated as remote, not local. If a reverse proxy is in front of Loom, point it at remoteAccess.proxyPort. If a local HTTP proxy (HTTP_PROXY/HTTPS_PROXY: Fiddler, Charles, mitmproxy, a corporate agent) is relaying a local client, exclude 127.0.0.1 and localhost via NO_PROXY.";

fn forwarded_body(header: &str) -> Value {
    serde_json::json!({ "error": "forbidden", "code": "proxy-shaped-header", "header": header, "hint": FORWARDED_HINT })
}

#[tokio::test]
async fn a_proxy_shaped_header_makes_a_loopback_request_remote_and_it_is_refused_with_the_reference_body() {
    let s = boot().await;
    for header in [
        "Forwarded",
        "Via",
        "X-Real-IP",
        "X-Forwarded-For",
        "X-Forwarded-Host",
        "X-Forwarded-Proto",
        "Tailscale-User-Login",
        "Tailscale-Funnel-Request",
    ] {
        let r = request(&s, "GET", "/api/sessions", &[(header, "1.2.3.4")], None).await;
        assert_eq!((r.status, r.json()), (403, forwarded_body(&header.to_lowercase())), "{header}");
    }
    // every route is behind it, including the ones with a valid credential
    let auth = format!("Bearer {}", s.secret);
    let shutdown = request(&s, "POST", "/internal/shutdown", &[("Authorization", &auth), ("X-Forwarded-For", "1.2.3.4")], Some("{}")).await;
    assert_eq!(shutdown.status, 403);
    assert!(!s.stopped.is_finished());
    let alpha = s.ids["alphaSessionId"].as_str().unwrap();
    let mcp = request(
        &s,
        "POST",
        &format!("/mcp/{alpha}"),
        &[("Authorization", &format!("Bearer {MCP_TOKEN}")), ("Via", "1.1 proxy")],
        Some("{}"),
    )
    .await;
    assert_eq!(mcp.status, 403);
    assert_eq!(request(&s, "GET", "/api/no-such-route", &[("X-Real-IP", "1.2.3.4")], None).await.status, 403);
    // it comes before the Host and Origin checks, as in the reference
    let both = request(
        &s,
        "GET",
        "/api/sessions",
        &[("Host", "evil.example"), ("Origin", "https://evil.example"), ("Forwarded", "for=1.2.3.4")],
        None,
    )
    .await;
    assert_eq!(both.json(), forwarded_body("forwarded"));
}

#[tokio::test]
async fn a_cross_site_fetch_without_an_origin_is_refused_on_api_routes_only() {
    let s = boot().await;
    let refused = request(&s, "GET", "/api/sessions", &[("Sec-Fetch-Site", "cross-site")], None).await;
    assert_eq!((refused.status, refused.json()["error"].clone()), (403, "cross-origin request refused".into()));
    for site in ["same-origin", "same-site", "none", "garbage"] {
        assert_eq!(request(&s, "GET", "/api/sessions", &[("Sec-Fetch-Site", site)], None).await.status, 200, "{site}");
    }
    // the cross-site check comes before the Host check, as in the reference
    let before_host = request(&s, "GET", "/api/sessions", &[("Sec-Fetch-Site", "cross-site"), ("Host", "evil.example")], None).await;
    assert_eq!(before_host.json()["error"], "cross-origin request refused");
    // a present loopback Origin is the other check's business, and an unmatched route has no /api/ pattern to guard
    let with_origin =
        request(&s, "GET", "/api/sessions", &[("Sec-Fetch-Site", "cross-site"), ("Origin", "http://localhost:5317")], None).await;
    assert_eq!(with_origin.status, 200);
    assert_eq!(request(&s, "GET", "/api/no-such-route", &[("Sec-Fetch-Site", "cross-site")], None).await.status, 404);
}

#[tokio::test]
async fn a_foreign_host_or_origin_is_refused_before_any_route_and_the_origin_check_comes_first() {
    let s = boot().await;
    let rebind = request(&s, "GET", "/api/sessions", &[("Host", "evil.example:80")], None).await;
    assert_eq!((rebind.status, rebind.json()["error"].clone()), (403, "host header not allowed".into()));
    let csrf = request(&s, "GET", "/api/sessions", &[("Origin", "https://evil.example")], None).await;
    assert_eq!((csrf.status, csrf.json()["error"].clone()), (403, "cross-origin request refused".into()));
    let both = request(&s, "GET", "/api/sessions", &[("Host", "evil.example"), ("Origin", "https://evil.example")], None).await;
    assert_eq!(both.json()["error"], "cross-origin request refused");
    assert_eq!(request(&s, "GET", "/api/sessions", &[("Origin", "http://localhost:5317")], None).await.status, 200);
}

#[tokio::test]
async fn host_and_origin_are_parsed_as_the_reference_parses_them() {
    let s = boot().await;
    // accepted: shorthand IPv4 loopback, an empty Origin (treated as absent)
    assert_eq!(request(&s, "GET", "/api/sessions", &[("Host", "127.1")], None).await.status, 200);
    assert_eq!(request(&s, "GET", "/api/sessions", &[("Origin", "")], None).await.status, 200);
    // refused: a bracketed IPv6 host, and origins that only look like loopback
    assert_eq!(request(&s, "GET", "/api/sessions", &[("Host", "[::1]")], None).await.status, 403);
    for origin in ["http://evil.com#@localhost", "localhost", "null", "http://localhost@evil.com"] {
        assert_eq!(request(&s, "GET", "/api/sessions", &[("Origin", origin)], None).await.status, 403, "{origin}");
    }
}

#[tokio::test]
async fn shutdown_needs_the_loopback_secret_and_then_stops_the_server() {
    let s = boot().await;
    assert_eq!(request(&s, "POST", "/internal/shutdown", &[], Some("{}")).await.status, 401);
    assert_eq!(request(&s, "POST", "/internal/shutdown", &[("Authorization", "Bearer wrong")], Some("{}")).await.status, 401);
    assert_eq!(
        request(&s, "POST", "/internal/shutdown", &[("Authorization", &format!("Basic {}", s.secret))], Some("{}")).await.status,
        401
    );
    assert!(!s.stopped.is_finished(), "a refused request must not stop the server");

    let auth = format!("Bearer {}", s.secret);
    let ok = request(&s, "POST", "/internal/shutdown", &[("Authorization", &auth)], Some("{}")).await;
    assert_eq!(ok.status, 202);
    s.stopped.await.unwrap().unwrap();
}

#[tokio::test]
async fn an_mcp_call_needs_the_sessions_own_token_on_a_known_session() {
    let s = boot().await;
    let alpha = s.ids["alphaSessionId"].as_str().unwrap();
    let init = rpc(1, "initialize", r#"{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}"#);

    let none = mcp(&s, alpha, None, &init).await;
    assert_eq!((none.status, none.json()["error"].clone()), (401, "unauthorized".into()));
    assert_eq!(mcp(&s, alpha, Some("wrong"), &init).await.status, 401);
    assert_eq!(mcp(&s, "another-session", Some(MCP_TOKEN), &init).await.status, 401, "the token belongs to one session");
    let ghost = mcp(&s, "ghost-session", Some(MCP_TOKEN), &init).await;
    assert_eq!((ghost.status, ghost.json()["error"].clone()), (404, "unknown or expired session".into()));

    let ok = mcp(&s, alpha, Some(MCP_TOKEN), &init).await;
    assert_eq!(ok.status, 200);
    assert!(ok.body.contains("loom-tasks"), "{}", ok.body);
}

/// A token that still verifies is not enough: the reference's `/mcp*` hook also asks `isMcpReachable` and answers the same 401 body for either
/// refusal (`gateway/server.ts` 932-947), so an exited session's stale token gets nothing and the refusal does not say which check failed.
#[tokio::test]
async fn an_mcp_call_to_a_session_with_no_live_process_is_refused_like_a_bad_token() {
    let reachable = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let flag = Arc::clone(&reachable);
    let s = boot_with(Arc::new(move |_session: &str| flag.load(std::sync::atomic::Ordering::SeqCst))).await;
    let alpha = s.ids["alphaSessionId"].as_str().unwrap();
    let init = rpc(1, "initialize", r#"{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}"#);
    assert_eq!(mcp(&s, alpha, Some(MCP_TOKEN), &init).await.status, 200, "live: served");
    reachable.store(false, std::sync::atomic::Ordering::SeqCst);
    let gone = mcp(&s, alpha, Some(MCP_TOKEN), &init).await;
    let bad_token = mcp(&s, alpha, Some("wrong"), &init).await;
    assert_eq!((gone.status, gone.json()["error"].clone()), (401, "unauthorized".into()));
    assert_eq!((bad_token.status, bad_token.json()), (gone.status, gone.json()), "one refusal for both checks");
    reachable.store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(mcp(&s, alpha, Some(MCP_TOKEN), &init).await.status, 200, "reachable again: served");
}

#[tokio::test]
async fn an_mcp_session_reads_only_its_own_projects_cards() {
    let s = boot().await;
    let alpha = s.ids["alphaSessionId"].as_str().unwrap();
    let epic = s.ids["epicTaskId"].as_str().unwrap();

    let listed = mcp(&s, alpha, Some(MCP_TOKEN), &rpc(2, "tools/list", "{}")).await;
    assert!(listed.body.contains("tasks_get") && listed.body.contains("tasks_list"));
    assert!(!listed.body.contains("tasks_create"), "write tools are not served");

    let got =
        mcp(&s, alpha, Some(MCP_TOKEN), &rpc(3, "tools/call", &format!(r#"{{"name":"tasks_get","arguments":{{"id":"{epic}"}}}}"#))).await;
    assert_eq!(got.status, 200);
    assert!(got.body.contains("feat(slice): epic card"), "{}", got.body);

    // the same scan finds an own card (so a miss below means something) and misses the other project's
    let own =
        mcp(&s, alpha, Some(MCP_TOKEN), &rpc(4, "tools/call", r#"{"name":"tasks_list","arguments":{"titleContains":"child one"}}"#)).await;
    assert!(own.body.contains("feat(slice): child one"), "{}", own.body);
    let other =
        mcp(&s, alpha, Some(MCP_TOKEN), &rpc(5, "tools/call", r#"{"name":"tasks_list","arguments":{"titleContains":"beta card"}}"#)).await;
    assert!(other.body.contains("\"total\":0") || other.body.contains("\\\"total\\\":0"), "{}", other.body);
    assert!(!other.body.contains("feat(slice): beta card"), "{}", other.body);
}

#[tokio::test]
async fn completion_complete_answers_method_not_found_as_the_reference_sdk_does() {
    let s = boot().await;
    let alpha = s.ids["alphaSessionId"].as_str().unwrap();
    let params = r#"{"ref":{"type":"ref/prompt","name":"p"},"argument":{"name":"a","value":""}}"#;
    let reply = mcp(&s, alpha, Some(MCP_TOKEN), &rpc(7, "completion/complete", params)).await;
    let body = reply.json();
    assert_eq!(body["error"]["code"], -32601, "{}", reply.body);
    assert_eq!(body["error"]["message"], "Method not found", "{}", reply.body);
    assert!(body.get("result").is_none(), "{}", reply.body);
}

#[tokio::test]
async fn a_project_id_the_caller_supplies_is_ignored_in_favour_of_the_sessions_own_project() {
    let s = boot().await;
    let alpha = s.ids["alphaSessionId"].as_str().unwrap();
    let epic = s.ids["epicTaskId"].as_str().unwrap();
    let beta = s.ids["betaProjectId"].as_str().unwrap();
    let call = rpc(6, "tools/call", &format!(r#"{{"name":"tasks_get","arguments":{{"id":"{epic}","projectId":"{beta}"}}}}"#));
    let got = mcp(&s, alpha, Some(MCP_TOKEN), &call).await;
    assert!(got.body.contains("feat(slice): epic card"), "{}", got.body);
}

#[tokio::test]
async fn a_tool_call_answers_plain_json_and_a_success_carries_no_is_error_key() {
    let s = boot().await;
    let alpha = s.ids["alphaSessionId"].as_str().unwrap();
    let ok = mcp(&s, alpha, Some(MCP_TOKEN), &rpc(7, "tools/call", r#"{"name":"tasks_list","arguments":{"countsOnly":true}}"#)).await;
    let body = ok.json();
    assert!(body["result"].get("isError").is_none(), "{body}");
    assert_eq!(body["result"]["content"][0]["type"], "text");
}
