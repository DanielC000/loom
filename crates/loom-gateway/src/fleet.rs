//! `/ws/fleet`: one socket per client tab, every client told what the daemon pushes. The hub holds the connected sockets; the route pumps one
//! socket's frames out and its subscription requests in.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Extension, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use loom_store::Store;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_util::sync::CancellationToken;

use crate::remote_guard::VerifiedGatewayToken;
use crate::token_sockets::{Refused, TokenChange, TokenSockets};
use crate::AppState;

pub const MAX_FLEET_CONNECTIONS: usize = 64;
/// Unsent bytes one socket may hold before it is closed as a slow consumer. Soft: the check runs before a frame is added, so a socket can
/// overshoot by one frame.
pub const MAX_FLEET_SOCKET_BUFFERED_BYTES: usize = 4 * 1024 * 1024;
/// The reference's per-message ceiling for every socket (`@decision d5e3fa82`): a loopback client needs no credential, so it must not be
/// able to pin memory with one frame.
pub const WS_MAX_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;
const CLOSE_TRY_AGAIN_LATER: u16 = 1013;
const CLOSE_GOING_AWAY: u16 = 1001;
const CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
const SLOW_SOCKET_TERMINATE_GRACE: Duration = Duration::from_secs(3);
use crate::trust::WS_GENERIC_SUBPROTOCOL as GENERIC_SUBPROTOCOL;

struct Client {
    frames: mpsc::UnboundedSender<Arc<str>>,
    /// Bytes handed to this socket and not yet written to it.
    unsent: Arc<AtomicUsize>,
    slow: Arc<Notify>,
}

/// What a connected socket's route holds: the frames to write, and the counters the hub uses to judge the socket slow.
pub struct Connection {
    pub(crate) id: u64,
    pub frames: mpsc::UnboundedReceiver<Arc<str>>,
    unsent: Arc<AtomicUsize>,
    slow: Arc<Notify>,
}

#[derive(Clone, Default)]
pub struct FleetHub {
    clients: Arc<Mutex<HashMap<u64, Client>>>,
    next_id: Arc<AtomicU64>,
    /// Cancelled when the daemon stops serving: every pump, idle or blocked writing to a peer that does not read, answers with a going-away close
    /// (written within `REVOKED_CLOSE_WRITE_GRACE`) and ends.
    stopped: CancellationToken,
    /// Counts every change to the registry or a handled client frame, so a test waits on an event instead of a clock.
    #[cfg(test)]
    changed: Arc<tokio::sync::watch::Sender<u64>>,
    /// How many sockets' routes have ended, so a test can tell when a connection was let go whether or not its peer ever read.
    #[cfg(test)]
    disconnects: Arc<AtomicU64>,
}

impl FleetHub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Ends every connected socket (a going-away close frame, then the socket is dropped) and every one that connects later.
    pub fn stop(&self) {
        self.stopped.cancel();
    }

    /// How many sockets the hub still holds (a socket dropped as slow is no longer one).
    pub(crate) fn client_count(&self) -> usize {
        self.clients().len()
    }

    fn clients(&self) -> MutexGuard<'_, HashMap<u64, Client>> {
        self.clients.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[cfg(test)]
    fn bump(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    #[cfg(not(test))]
    fn bump(&self) {}

    /// Resolves once exactly `n` sockets are registered (a test waits on the registry changing, never on a clock).
    #[cfg(test)]
    pub(crate) async fn wait_for_clients(&self, n: usize) {
        let mut changes = self.changed.subscribe();
        while self.clients().len() != n {
            changes.changed().await.expect("the hub outlives the wait");
        }
    }

    /// Registers a socket, or `None` when the process is at `MAX_FLEET_CONNECTIONS`. The hello frame is already queued for the new connection.
    pub fn connect(&self) -> Option<Connection> {
        let mut clients = self.clients();
        if clients.len() >= MAX_FLEET_CONNECTIONS {
            return None;
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (frames, receiver) = mpsc::unbounded_channel();
        let (unsent, slow) = (Arc::new(AtomicUsize::new(0)), Arc::new(Notify::new()));
        let hello: Arc<str> = json!({ "t": "hello", "v": 1 }).to_string().into();
        unsent.fetch_add(hello.len(), Ordering::SeqCst);
        let _ = frames.send(hello);
        clients.insert(id, Client { frames, unsent: unsent.clone(), slow: slow.clone() });
        drop(clients);
        self.bump();
        Some(Connection { id, frames: receiver, unsent, slow })
    }

    pub fn disconnect(&self, id: u64) {
        self.clients().remove(&id);
        #[cfg(test)]
        self.disconnects.fetch_add(1, Ordering::SeqCst);
        self.bump();
    }

    /// One frame to every connected socket: the reference sends every frame this way, `event` frames included. A socket whose unsent bytes are
    /// already over the ceiling is dropped from the registry and told to close, so the daemon never buffers without bound for a client that is
    /// not reading.
    pub fn broadcast(&self, message: &Value) {
        let frame: Arc<str> = message.to_string().into();
        let mut clients = self.clients();
        let mut slow = Vec::new();
        for (id, client) in clients.iter() {
            if client.unsent.load(Ordering::SeqCst) > MAX_FLEET_SOCKET_BUFFERED_BYTES {
                slow.push(*id);
            } else {
                client.unsent.fetch_add(frame.len(), Ordering::SeqCst);
                let _ = client.frames.send(frame.clone());
            }
        }
        for id in slow {
            if let Some(client) = clients.remove(&id) {
                tracing::warn!(unsent = client.unsent.load(Ordering::SeqCst), "closing a slow /ws/fleet client");
                client.slow.notify_one();
            }
        }
        drop(clients);
        self.bump();
    }

    /// A client frame was read. `sub:events` and `unsub:events` are not acted on: the reference keeps a subscription map that nothing reads, and
    /// sends every event to every socket (docs/cutover-notes.md, "Fleet subscriptions").
    fn frame_received(&self) {
        self.bump();
    }
}

/// A request that is not a WebSocket upgrade is a 404 with no body, as the reference's websocket plugin answers it. The reference answers a HEAD
/// of the route with a 500 and an empty JSON body, because its exposed HEAD route runs the socket handler as an HTTP handler; that defect is
/// imitated until a cleanup card decides otherwise (docs/cutover-notes.md).
pub async fn socket(
    State(state): State<AppState>,
    verified: Option<Extension<VerifiedGatewayToken>>,
    method: Method,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    if method == Method::HEAD {
        return (StatusCode::INTERNAL_SERVER_ERROR, [(header::CONTENT_TYPE, "application/json")]).into_response();
    }
    if let Some(refusal) = handshake_refusal(&method, &headers) {
        return refusal;
    }
    let Ok(upgrade) = upgrade else { return StatusCode::NOT_FOUND.into_response() };
    // The socket's task outlives the request and the graceful stop, so it takes only the three parts it uses: the rest of the state goes with this call.
    let AppState { fleet, token_sockets, store, .. } = state;
    upgrade
        .protocols([GENERIC_SUBPROTOCOL])
        .max_message_size(WS_MAX_PAYLOAD_BYTES)
        .max_frame_size(WS_MAX_PAYLOAD_BYTES)
        .on_upgrade(move |socket| serve_socket(fleet, token_sockets, store, verified.map(|Extension(token)| token), socket))
}

fn is_websocket_key(key: &str) -> bool {
    key.len() == 24 && key.ends_with("==") && key[..22].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

/// The answer `ws` gives a request that asks for an upgrade (`Connection: upgrade` and an `Upgrade` header) that is not a valid websocket
/// handshake: a 400 in text/html that closes the connection, for an `Upgrade` other than websocket, a missing or malformed key (checked next) or
/// an unsupported version (which also offers `Sec-WebSocket-Version: 13, 8`). Version 8 is accepted by `ws` and refused here
/// with the 404 of any other upgrade axum cannot take (docs/cutover-notes.md, "Fix round 2").
fn handshake_refusal(method: &Method, headers: &HeaderMap) -> Option<Response> {
    let wants_upgrade = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case("upgrade"));
    let value = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let upgrade = value("upgrade").filter(|_| *method == Method::GET && wants_upgrade)?;
    let (message, offered_version) = if !upgrade.eq_ignore_ascii_case("websocket") {
        ("Invalid Upgrade header", None)
    } else if !value("sec-websocket-key").is_some_and(is_websocket_key) {
        ("Missing or invalid Sec-WebSocket-Key header", None)
    } else if !value("sec-websocket-version").is_some_and(|v| matches!(v, "8" | "13")) {
        ("Missing or invalid Sec-WebSocket-Version header", Some("13, 8"))
    } else {
        return None;
    };
    let mut reply =
        (StatusCode::BAD_REQUEST, [(header::CONTENT_TYPE, "text/html"), (header::CONNECTION, "close")], message).into_response();
    if let Some(versions) = offered_version {
        reply.headers_mut().insert("sec-websocket-version", axum::http::HeaderValue::from_static(versions));
    }
    Some(reply)
}

fn close_message(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame { code, reason: reason.into() }))
}

/// How long the close frame to a revoked socket may take to write before the socket is dropped anyway.
pub(crate) const REVOKED_CLOSE_WRITE_GRACE: Duration = Duration::from_secs(1);

async fn serve_socket(
    hub: FleetHub,
    token_sockets: TokenSockets,
    store: Store,
    verified: Option<VerifiedGatewayToken>,
    mut socket: WebSocket,
) {
    let Some(mut connection) = hub.connect() else {
        let _ = socket.send(close_message(CLOSE_TRY_AGAIN_LATER, "too many fleet connections")).await;
        return;
    };
    let mut registration = None;
    if let Some(token) = verified {
        match token_sockets.admit(&store, &token.id, &token.generation).await {
            Ok(admitted) => registration = Some(admitted),
            Err(refused) => {
                hub.disconnect(connection.id);
                return close_revoked(&mut socket, refused.close_message()).await;
            }
        }
    }
    // The pump can outlive the stop; the store is only for the admission above, so it is not held across the pump.
    drop((store, token_sockets));
    pump(&hub, &mut connection, registration.as_mut().map(|r| &mut r.closed), &mut socket).await;
    hub.disconnect(connection.id);
}

/// The close frame for a token that changed, then the socket is dropped at once: `ws`'s `close()` then `terminate()`.
async fn close_revoked(socket: &mut WebSocket, close: Message) {
    let _ = tokio::time::timeout(REVOKED_CLOSE_WRITE_GRACE, socket.send(close)).await;
}

/// Resolves with the change that closed this socket's token, or never when the socket is not token-authenticated. A registry that went away
/// without telling the socket closes it: nothing is left that could still close it later.
async fn token_changed(closed: Option<&mut oneshot::Receiver<TokenChange>>) -> Message {
    match closed {
        Some(closed) => match closed.await {
            Ok(change) => change.close_message(),
            Err(_) => Refused::Unchecked.close_message(),
        },
        None => std::future::pending().await,
    }
}

/// `ws`'s answer to a frame over its payload ceiling, which tungstenite reports but does not send.
fn is_over_payload_ceiling(error: &axum::Error) -> bool {
    std::error::Error::source(error)
        .and_then(|source| source.downcast_ref::<tungstenite::Error>())
        .is_some_and(|e| matches!(e, tungstenite::Error::Capacity(_)))
}

/// A slow socket gets its already-queued frames, then a close frame, and is dropped after `SLOW_SOCKET_TERMINATE_GRACE` whether or not any of it
/// was read (`slow-socket.ts`: the close is queued behind everything already sent, so a peer that resumes inside the grace gets the whole backlog,
/// then 1013). A frame that was mid-write is not abandoned: it is already in the socket's write buffer and goes out first. A token change that
/// arrives during the grace wins at once (1008 and the reason, then the drop), as the reference's `terminate()` does.
async fn close_slow(connection: &mut Connection, closed: Option<&mut oneshot::Receiver<TokenChange>>, socket: &mut WebSocket) {
    let closing = async {
        while let Ok(frame) = connection.frames.try_recv() {
            if socket.send(Message::Text((&*frame).into())).await.is_err() {
                return;
            }
        }
        let _ = socket.send(close_message(CLOSE_TRY_AGAIN_LATER, "slow consumer")).await;
    };
    tokio::select! {
        biased;
        close = token_changed(closed) => close_revoked(socket, close).await,
        _ = tokio::time::timeout(SLOW_SOCKET_TERMINATE_GRACE, closing) => {}
    }
}

/// How a frame's write ended: so a peer that stopped reading cannot hold a revoked or stopped socket open inside the write.
enum Written {
    Done(bool),
    Slow,
    Revoked(Message),
    Stopped,
}

fn going_away() -> Message {
    close_message(CLOSE_GOING_AWAY, "server shutting down")
}

/// Writes the hub's frames to the socket and reads its requests until either side is gone.
async fn pump(
    hub: &FleetHub,
    connection: &mut Connection,
    mut closed: Option<&mut oneshot::Receiver<TokenChange>>,
    socket: &mut WebSocket,
) {
    loop {
        tokio::select! {
            biased;
            close = token_changed(closed.as_deref_mut()) => return close_revoked(socket, close).await,
            () = hub.stopped.cancelled() => return close_revoked(socket, going_away()).await,
            () = connection.slow.notified() => return close_slow(connection, closed.as_deref_mut(), socket).await,
            frame = connection.frames.recv() => {
                let Some(frame) = frame else { return };
                let written = tokio::select! {
                    biased;
                    close = token_changed(closed.as_deref_mut()) => Written::Revoked(close),
                    written = socket.send(Message::Text((&*frame).into())) => Written::Done(written.is_ok()),
                    () = hub.stopped.cancelled() => Written::Stopped,
                    () = connection.slow.notified() => Written::Slow,
                };
                connection.unsent.fetch_sub(frame.len(), Ordering::SeqCst);
                match written {
                    Written::Done(true) => {}
                    Written::Done(false) => return,
                    Written::Slow => return close_slow(connection, closed.as_deref_mut(), socket).await,
                    Written::Revoked(close) => return close_revoked(socket, close).await,
                    Written::Stopped => return close_revoked(socket, going_away()).await,
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(_) | Message::Binary(_))) => hub.frame_received(),
                Some(Ok(_)) => {}
                Some(Err(error)) => {
                    if is_over_payload_ceiling(&error) {
                        let _ = socket.send(close_message(CLOSE_MESSAGE_TOO_BIG, "Max payload size exceeded")).await;
                    }
                    return;
                }
                None => return,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;

    use futures_util::{SinkExt, StreamExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::task::JoinHandle;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::Message as Client;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

    use super::*;
    use crate::fixture::{fixture, Fixture};

    /// The reference's `ws` ceiling, written out so lowering the constant is caught (@decision d5e3fa82).
    const REFERENCE_PAYLOAD_CEILING: usize = 8 * 1024 * 1024;

    type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

    struct Server {
        _fixture: Fixture,
        addr: SocketAddr,
        hub: FleetHub,
        task: JoinHandle<std::io::Result<()>>,
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn boot() -> Server {
        let fixture = fixture(None, false);
        let hub = fixture.state.fleet.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(crate::serve(listener, fixture.state.clone()));
        Server { _fixture: fixture, addr, hub, task }
    }

    async fn connect(server: &Server) -> Ws {
        tokio_tungstenite::connect_async(format!("ws://{}/ws/fleet", server.addr)).await.unwrap().0
    }

    async fn next(ws: &mut Ws) -> Client {
        tokio::time::timeout(Duration::from_secs(30), ws.next())
            .await
            .expect("no frame arrived")
            .expect("the socket ended")
            .expect("a socket error")
    }

    async fn next_json(ws: &mut Ws) -> Value {
        match next(ws).await {
            Client::Text(text) => serde_json::from_str(text.as_str()).unwrap(),
            other => panic!("expected a text frame, got {other:?}"),
        }
    }

    async fn until(hub: &FleetHub, condition: impl Fn(&FleetHub) -> bool) {
        let mut changes = hub.changed.subscribe();
        let waiting = async {
            while !condition(hub) {
                changes.changed().await.unwrap();
            }
        };
        tokio::time::timeout(Duration::from_secs(30), waiting).await.expect("the hub never reached the expected state");
    }

    fn frames_handled(hub: &FleetHub) -> u64 {
        *hub.changed.borrow()
    }

    #[tokio::test]
    async fn a_new_socket_is_greeted_and_every_broadcast_reaches_every_socket_in_order() {
        let server = boot().await;
        let mut sockets = vec![connect(&server).await, connect(&server).await, connect(&server).await];
        for ws in &mut sockets {
            assert_eq!(next_json(ws).await, json!({ "t": "hello", "v": 1 }));
        }
        server.hub.broadcast(&json!({ "t": "questions" }));
        server.hub.broadcast(&json!({ "t": "status", "pausedScopes": [], "schedulerEnabled": true }));
        for ws in &mut sockets {
            assert_eq!(next_json(ws).await, json!({ "t": "questions" }));
            assert_eq!(next_json(ws).await["t"], "status");
        }
    }

    #[tokio::test]
    async fn an_event_frame_reaches_every_socket_whatever_it_subscribed_to() {
        let server = boot().await;
        let (mut a, mut b) = (connect(&server).await, connect(&server).await);
        next_json(&mut a).await;
        next_json(&mut b).await;
        let before = frames_handled(&server.hub);
        a.send(Client::text(r#"{"t":"sub:events","managerId":"m1","sinceSeq":0}"#)).await.unwrap();
        until(&server.hub, |hub| frames_handled(hub) > before).await;
        server.hub.broadcast(&json!({ "t": "event", "managerId": "m2" }));
        assert_eq!(next_json(&mut a).await["t"], "event");
        assert_eq!(next_json(&mut b).await["t"], "event");
    }

    #[tokio::test]
    async fn a_client_that_never_reads_is_dropped_from_the_registry_and_its_connection_ends() {
        let server = boot().await;
        let mut silent = connect(&server).await;
        let frame = json!({ "t": "bulk", "pad": "x".repeat(1024 * 1024) });
        let mut broadcasts = 0;
        for _ in 0..4000 {
            if server.hub.clients().is_empty() {
                break;
            }
            server.hub.broadcast(&frame);
            broadcasts += 1;
            tokio::task::yield_now().await;
        }
        assert!(server.hub.clients().is_empty(), "a client that never read was never dropped from the registry");
        let mut frames = 0;
        let ended = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                match silent.next().await {
                    Some(Ok(Client::Close(Some(close)))) => return Some(u16::from(close.code)),
                    None | Some(Err(_) | Ok(Client::Close(None))) => return None,
                    Some(Ok(_)) => frames += 1,
                }
            }
        })
        .await;
        let closed = ended.expect("the connection to a client that never read was left open");
        assert_eq!(closed, Some(1013), "the client reads at loopback speed, well inside the 3 s grace, so the close frame reaches it");
        assert_eq!(
            frames, broadcasts,
            "the greeting and every frame queued before the drop (the dropping broadcast is not written) come before the close"
        );
    }

    #[tokio::test]
    async fn a_client_that_is_never_read_from_is_let_go_after_the_grace_with_no_close_frame_to_show_for_it() {
        let server = boot().await;
        let mut silent = connect(&server).await;
        let frame = json!({ "t": "bulk", "pad": "x".repeat(1024 * 1024) });
        for _ in 0..4000 {
            if server.hub.clients().is_empty() {
                break;
            }
            server.hub.broadcast(&frame);
            tokio::task::yield_now().await;
        }
        assert!(server.hub.clients().is_empty(), "a client that never read was never dropped from the registry");
        let slow_at = std::time::Instant::now();
        until(&server.hub, |hub| hub.disconnects.load(Ordering::SeqCst) == 1).await;
        let held = slow_at.elapsed();
        assert!(held >= Duration::from_secs(2), "the stuck write was given up on after {held:?}, not after the 3 s grace");
        let mut closes = 0;
        let ended = tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(Ok(message)) = silent.next().await {
                closes += usize::from(matches!(message, Client::Close(_)));
            }
        })
        .await;
        ended.expect("the dropped connection was left open");
        assert_eq!(closes, 0, "the close frame could not be written to a peer that was not reading");
    }

    /// One frame larger than the kernel buffers of both ends leaves the pump inside its write to a peer that never reads; the wait for that state is on
    /// the bytes that reach the peer, never a clock. The hub's stop must still end it.
    #[tokio::test]
    async fn a_pump_blocked_writing_to_a_peer_that_never_reads_still_ends_when_the_hub_stops() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let server = boot().await;
        let mut peer = TcpStream::connect(server.addr).await.unwrap();
        let upgrade = format!(
            "GET /ws/fleet HTTP/1.1\r\nHost: {}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            server.addr
        );
        peer.write_all(upgrade.as_bytes()).await.unwrap();
        let mut seen = Vec::new();
        tokio::time::timeout(Duration::from_secs(30), async {
            while !seen.windows(7).any(|w| w == b"\"hello\"") {
                let mut chunk = [0u8; 512];
                let n = peer.read(&mut chunk).await.unwrap();
                assert!(n > 0, "the server closed before the greeting");
                seen.extend_from_slice(&chunk[..n]);
            }
        })
        .await
        .expect("the greeting never arrived");
        server.hub.broadcast(&json!({ "t": "bulk", "pad": "x".repeat(24 * 1024 * 1024) }));
        tokio::time::timeout(Duration::from_secs(30), async {
            let mut probe = [0u8; 4096];
            while peer.peek(&mut probe).await.unwrap() < probe.len() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("the frame's write never began");
        server.hub.stop();
        until(&server.hub, |hub| hub.disconnects.load(Ordering::SeqCst) == 1).await;
    }

    #[tokio::test]
    async fn client_frames_of_any_shape_are_read_and_ignored_and_the_socket_stays_open() {
        let server = boot().await;
        let mut ws = connect(&server).await;
        next_json(&mut ws).await;
        let before = frames_handled(&server.hub);
        let frames = [
            r#"{"t":"sub:events","managerId":"m1","sinceSeq":5}"#,
            r#"{"t":"unsub:events","managerId":"m1"}"#,
            r#"{"t":"sub:future"}"#,
            r#"["sub:events"]"#,
            "not json",
        ];
        for frame in frames {
            ws.send(Client::text(frame)).await.unwrap();
        }
        ws.send(Client::binary(b"{}".to_vec())).await.unwrap();
        until(&server.hub, |hub| frames_handled(hub) >= before + 6).await;
        server.hub.broadcast(&json!({ "t": "questions" }));
        assert_eq!(next_json(&mut ws).await["t"], "questions", "nothing a client sends changes what it is sent");
    }

    #[test]
    fn the_65th_connection_is_refused_until_one_disconnects() {
        let hub = FleetHub::new();
        let held: Vec<Connection> = (0..MAX_FLEET_CONNECTIONS).map(|_| hub.connect().expect("under the cap")).collect();
        assert!(hub.connect().is_none());
        hub.disconnect(held[10].id);
        assert!(hub.connect().is_some());
    }

    #[tokio::test]
    async fn a_connection_over_the_cap_is_closed_with_1013_and_is_never_greeted() {
        let server = boot().await;
        let held: Vec<Connection> = (0..MAX_FLEET_CONNECTIONS).map(|_| server.hub.connect().unwrap()).collect();
        let mut ws = connect(&server).await;
        match next(&mut ws).await {
            Client::Close(Some(frame)) => assert_eq!((u16::from(frame.code), frame.reason.as_str()), (1013, "too many fleet connections")),
            other => panic!("expected a 1013 close, got {other:?}"),
        }
        drop(held);
    }

    #[tokio::test]
    async fn a_closed_socket_leaves_the_registry() {
        let server = boot().await;
        let mut ws = connect(&server).await;
        next_json(&mut ws).await;
        assert_eq!(server.hub.clients().len(), 1);
        ws.close(None).await.unwrap();
        until(&server.hub, |hub| hub.clients().is_empty()).await;
    }

    #[test]
    fn a_socket_that_never_reads_is_dropped_once_over_the_ceiling_having_overshot_it_by_at_most_one_frame() {
        let hub = FleetHub::new();
        let mut connection = hub.connect().unwrap();
        let frame = json!({ "t": "bulk", "pad": "x".repeat(1024 * 1024) });
        let frame_len = frame.to_string().len();
        let mut sent = 0;
        while hub.clients().contains_key(&connection.id) {
            assert!(sent < 8, "the registry still holds a socket that never read");
            hub.broadcast(&frame);
            sent += 1;
        }
        let mut delivered = 0;
        while connection.frames.try_recv().is_ok() {
            delivered += 1;
        }
        assert_eq!(delivered, sent, "the dropping broadcast must not be written, and the earlier ones must have been");
        assert!((sent - 1) * frame_len <= MAX_FLEET_SOCKET_BUFFERED_BYTES + frame_len);
    }

    #[tokio::test]
    async fn the_slow_signal_is_set_when_the_socket_is_dropped_so_the_route_can_close_it() {
        let hub = FleetHub::new();
        let connection = hub.connect().unwrap();
        connection.unsent.store(MAX_FLEET_SOCKET_BUFFERED_BYTES + 1, Ordering::SeqCst);
        hub.broadcast(&json!({ "t": "questions" }));
        tokio::time::timeout(Duration::from_secs(30), connection.slow.notified()).await.expect("the slow signal never came");
    }

    #[test]
    fn the_ceiling_is_a_strict_over_so_a_socket_exactly_at_it_still_receives() {
        let hub = FleetHub::new();
        let mut connection = hub.connect().unwrap();
        connection.unsent.store(MAX_FLEET_SOCKET_BUFFERED_BYTES, Ordering::SeqCst);
        hub.broadcast(&json!({ "t": "questions" }));
        assert!(hub.clients().contains_key(&connection.id));
        assert_eq!(connection.frames.try_recv().map(|f| f.to_string()).ok().as_deref(), Some(r#"{"t":"hello","v":1}"#));
        assert_eq!(connection.frames.try_recv().map(|f| f.to_string()).ok().as_deref(), Some(r#"{"t":"questions"}"#));
    }

    #[tokio::test]
    async fn a_frame_over_the_payload_ceiling_ends_the_connection() {
        let server = boot().await;
        let mut ws = connect(&server).await;
        next_json(&mut ws).await;
        let _ = ws.send(Client::binary(vec![b' '; REFERENCE_PAYLOAD_CEILING + 1])).await;
        let closed = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                match ws.next().await {
                    Some(Ok(Client::Close(close))) => return close.map(|c| u16::from(c.code)),
                    None | Some(Err(_)) => return None,
                    Some(Ok(_)) => {}
                }
            }
        })
        .await;
        assert_eq!(closed.expect("an oversize frame left the socket open"), Some(1009));
        let ended = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                match ws.next().await {
                    None => return None,
                    Some(Err(error)) => return Some(error),
                    Some(Ok(_)) => {}
                }
            }
        })
        .await
        .expect("the connection was never ended after the 1009");
        assert!(
            !matches!(&ended, Some(tokio_tungstenite::tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::ConnectionReset),
            "the connection was reset after the 1009: {ended:?}"
        );
        until(&server.hub, |hub| hub.clients().is_empty()).await;
    }

    #[tokio::test]
    async fn a_frame_just_under_the_payload_ceiling_is_processed_and_the_socket_stays_open() {
        let server = boot().await;
        let mut ws = connect(&server).await;
        next_json(&mut ws).await;
        let before = frames_handled(&server.hub);
        ws.send(Client::text("x".repeat(REFERENCE_PAYLOAD_CEILING - 1024))).await.unwrap();
        until(&server.hub, |hub| frames_handled(hub) > before).await;
        server.hub.broadcast(&json!({ "t": "questions" }));
        assert_eq!(next_json(&mut ws).await["t"], "questions");
    }

    #[tokio::test]
    async fn a_request_that_is_not_an_upgrade_is_a_404_with_no_body_and_a_head_is_the_references_500() {
        let f = fixture(None, false);
        let router = crate::app(f.state.clone()).unwrap();
        let (status, body) = crate::fixture::send(&router, "GET", "/ws/fleet", &[], "", Some(crate::fixture::LOOPBACK)).await;
        assert_eq!((status.as_u16(), body.as_str()), (404, ""));
        let (status, headers, body) =
            crate::fixture::send_full(&router, "HEAD", "/ws/fleet", &[], "", Some(crate::fixture::LOOPBACK)).await;
        assert_eq!(status.as_u16(), 500, "the reference answers a HEAD of the websocket route with a 500");
        assert_eq!(headers.get("content-type").and_then(|v| v.to_str().ok()), Some("application/json; charset=utf-8"));
        assert_eq!(body, "");
    }

    #[tokio::test]
    async fn an_upgrade_with_a_bad_key_or_version_is_a_400_in_html_that_closes_the_connection() {
        let f = fixture(None, false);
        let router = crate::app(f.state.clone()).unwrap();
        let key = "dGhlIHNhbXBsZSBub25jZQ==";
        async fn get(router: &axum::Router, headers: &[(&str, &str)]) -> (StatusCode, HeaderMap, String) {
            crate::fixture::send_full(router, "GET", "/ws/fleet", headers, "", Some(crate::fixture::LOOPBACK)).await
        }
        async fn ask(router: &axum::Router, extra: &[(&str, &str)]) -> (StatusCode, HeaderMap, String) {
            let headers = [&[("connection", "Upgrade"), ("upgrade", "websocket")][..], extra].concat();
            get(router, &headers).await
        }
        let key_message = "Missing or invalid Sec-WebSocket-Key header";
        let version_message = "Missing or invalid Sec-WebSocket-Version header";
        for (extra, message) in [
            (vec![("sec-websocket-version", "13")], key_message),
            (vec![("sec-websocket-version", "13"), ("sec-websocket-key", "short")], key_message),
            (vec![("sec-websocket-version", "13"), ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=x")], key_message),
            (vec![("sec-websocket-key", key)], version_message),
            (vec![("sec-websocket-key", key), ("sec-websocket-version", "12")], version_message),
            (vec![], key_message),
        ] {
            let (status, headers, body) = ask(&router, &extra).await;
            assert_eq!(status.as_u16(), 400, "{extra:?}");
            assert_eq!(body, message, "{extra:?}");
            assert_eq!(headers.get("content-type").and_then(|v| v.to_str().ok()), Some("text/html"));
            assert_eq!(headers.get("connection").and_then(|v| v.to_str().ok()), Some("close"));
            let offered = headers.get("sec-websocket-version").and_then(|v| v.to_str().ok());
            assert_eq!(offered, (message == version_message).then_some("13, 8"), "{extra:?}");
        }
        let (status, _, body) =
            get(&router, &[("connection", "Upgrade"), ("upgrade", "h2c"), ("sec-websocket-key", key), ("sec-websocket-version", "13")])
                .await;
        assert_eq!((status.as_u16(), body.as_str()), (400, "Invalid Upgrade header"));
        let (_, _, body) =
            get(&router, &[("connection", "keep-alive, Upgrade"), ("upgrade", "WebSocket"), ("sec-websocket-version", "13")]).await;
        assert_eq!(body, key_message, "the Upgrade value and the Connection token are matched without regard to case");
        let (status, _, body) = ask(&router, &[("sec-websocket-key", key), ("sec-websocket-version", "13")]).await;
        assert_eq!(
            (status.as_u16(), body.as_str()),
            (404, ""),
            "a well-formed handshake is not refused here (this request cannot be upgraded)"
        );
        for (headers, expected) in [
            (vec![("connection", "close"), ("upgrade", "websocket")], 404),
            (vec![("connection", "Upgrade")], 404),
            (vec![("connection", "keep-alive, Upgrade"), ("upgrade", "WebSocket"), ("sec-websocket-version", "13")], 400),
        ] {
            let (status, _, _) = get(&router, &headers).await;
            assert_eq!(status.as_u16(), expected, "{headers:?}");
        }
    }

    #[tokio::test]
    async fn a_foreign_origin_is_refused_at_the_upgrade_and_the_generic_subprotocol_is_the_only_one_echoed() {
        let server = boot().await;
        let mut foreign = format!("ws://{}/ws/fleet", server.addr).into_client_request().unwrap();
        foreign.headers_mut().insert("origin", "http://evil.example".parse().unwrap());
        match tokio_tungstenite::connect_async(foreign).await {
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => assert_eq!(response.status().as_u16(), 403),
            other => panic!("expected a 403, got {:?}", other.map(|_| ())),
        }
        let mut offered = format!("ws://{}/ws/fleet", server.addr).into_client_request().unwrap();
        offered.headers_mut().insert("sec-websocket-protocol", "loom.v1, loom.bearer.secret".parse().unwrap());
        let (_ws, response) = tokio_tungstenite::connect_async(offered).await.unwrap();
        assert_eq!(response.headers().get("sec-websocket-protocol").and_then(|v| v.to_str().ok()), Some("loom.v1"));
    }
}
