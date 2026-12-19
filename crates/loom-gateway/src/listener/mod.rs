//! The remote and proxy listeners (card `a1cbff43`). TS: `gateway/remote-listener.ts` (decision 23496950: a separate server; loopback stays plain
//! HTTP). Each listener is its own accept loop: the TLS handshake runs in the connection's task under a deadline, never in `accept`, so one slow
//! peer cannot hold up the next. Close cancels a token and waits for the tracker, which ends every connection task; each connection's socket is then
//! handed to a detached, bounded drain (`drain.rs`) that is not awaited.

mod bind;
mod drain;
mod idle;
#[cfg(test)]
mod tests;
mod tls;

use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::{Extension, Router};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Request, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use loom_contract::config::RemoteAccessConfig;
use loom_contract::number::JsNumber;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use tower::ServiceExt;

use axum::serve::ListenerExt;
use drain::{DrainingListener, Drains, LingerDrain, LOOPBACK_DRAINS, PROXY_DRAINS, REMOTE_DRAINS};
pub use idle::Limits;
use idle::{IdleIo, Phase, Tracked};

use crate::remote_guard::{RemoteEndpoint, RemoteWall};
use crate::trust::{
    is_all_interfaces_bind_host, is_loopback_bind_host, is_trust_tier_hook_active, proxy_listener_refusal_reasons,
    remote_listener_refusal_reasons, resolve_remote_trust, ListenerMark,
};
use crate::{AppState, SystemClock};

/// Why a listener did not open. `reasons` is empty when nothing was configured to open.
#[derive(Debug, PartialEq, Eq)]
pub struct Refusal {
    pub reasons: Vec<String>,
    pub https_active: bool,
}

/// A bound listener that is not accepting yet: its address is known (the wall needs the real endpoint) before the first connection is.
pub struct BoundRemote {
    listener: TcpListener,
    acceptor: Option<TlsAcceptor>,
    pub endpoint: RemoteEndpoint,
}

pub struct BoundProxy {
    listener: TcpListener,
    pub port: u16,
}

/// A running listener. `close` is idempotent and returns once every connection task has ended; a socket that was upgraded to a WebSocket is
/// failed by its IO at the same instant and dropped by the task that owns it, which is not awaited; a dropped socket then lingers for at most the drain's
/// 1 s, also unawaited.
pub struct Listener {
    tracker: TaskTracker,
    cancel: CancellationToken,
}

impl Listener {
    pub async fn close(&self) {
        self.cancel.cancel();
        self.tracker.close();
        self.tracker.wait().await;
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// The remote port: `remoteAccess.port`, else the loopback port + 1.
pub fn resolve_remote_port(cfg: &RemoteAccessConfig, loopback_port: u16) -> Option<u16> {
    match cfg.port {
        Some(port) => port_of(port),
        None => loopback_port.checked_add(1),
    }
}

/// A configured port: an integer in `0..=65535`. A fractional or out-of-range number is not a port.
fn port_of(number: JsNumber) -> Option<u16> {
    u16::try_from(number.0 as i64).ok().filter(|p| f64::from(*p) == number.0)
}

/// Tries to bind the remote listener. Never panics: every refusal comes back as a `Refusal`.
pub async fn bind_remote(cfg: &RemoteAccessConfig, token_exists: bool, loopback_port: u16) -> Result<BoundRemote, Refusal> {
    if !cfg.enabled || is_loopback_bind_host(&cfg.bind_host) {
        return Err(Refusal { reasons: Vec::new(), https_active: false });
    }
    let acceptor = match &cfg.tls {
        Some(material) => tls::load(material).await,
        None => None,
    };
    let https_active = acceptor.is_some();
    let mut reasons = remote_listener_refusal_reasons(cfg, token_exists, https_active);
    let port = resolve_remote_port(cfg, loopback_port);
    match port {
        Some(port) if port == loopback_port => {
            reasons.push(format!("remoteAccess.port ({port}) equals the loopback listener's port — the remote listener needs its own port"))
        }
        None => reasons.push("remoteAccess.port is not a valid port".to_owned()),
        Some(_) => {}
    }
    let Some(port) = port.filter(|_| reasons.is_empty()) else { return Err(Refusal { reasons, https_active }) };
    let listener = bind::listen(&cfg.bind_host, port)
        .await
        .map_err(|e| Refusal { reasons: vec![format!("could not listen on {}:{port} ({e})", cfg.bind_host)], https_active })?;
    let bound =
        listener.local_addr().map_err(|e| Refusal { reasons: vec![format!("could not read the bound address ({e})")], https_active })?;
    Ok(BoundRemote { listener, acceptor, endpoint: RemoteEndpoint { https: https_active, port: bound.port() } })
}

/// Tries to bind the trusted-proxy listener: plain HTTP on 127.0.0.1 only, never `bindHost`.
pub async fn bind_proxy(
    cfg: &RemoteAccessConfig,
    token_exists: bool,
    loopback_port: u16,
    remote_port: Option<u16>,
) -> Result<BoundProxy, Vec<String>> {
    let reasons = proxy_listener_refusal_reasons(cfg, token_exists, loopback_port, remote_port);
    let Some(port) = cfg.proxy_port.filter(|_| reasons.is_empty()) else { return Err(reasons) };
    let port = port_of(port).ok_or_else(|| vec!["remoteAccess.proxyPort is not a valid port".to_owned()])?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
        .await
        .map_err(|e| vec![format!("could not listen on 127.0.0.1:{port} ({e})")])?;
    let port = listener.local_addr().map_err(|e| vec![format!("could not read the bound address ({e})")])?.port();
    Ok(BoundProxy { listener, port })
}

impl BoundRemote {
    pub fn serve(self, router: Router, limits: Limits) -> Listener {
        accept_loop(self.listener, self.acceptor, router.layer(Extension(ListenerMark::Remote)), limits, &REMOTE_DRAINS)
    }
}

impl BoundProxy {
    pub fn serve(self, router: Router, limits: Limits) -> Listener {
        accept_loop(self.listener, None, router.layer(Extension(ListenerMark::Proxy)), limits, &PROXY_DRAINS)
    }
}

fn accept_loop(listener: TcpListener, acceptor: Option<TlsAcceptor>, router: Router, limits: Limits, drains: &'static Drains) -> Listener {
    let tracker = TaskTracker::new();
    let cancel = CancellationToken::new();
    let (connections, stop) = (tracker.clone(), cancel.clone());
    tracker.spawn(async move {
        loop {
            let accepted = tokio::select! {
                () = stop.cancelled() => break,
                accepted = listener.accept() => accepted,
            };
            match accepted {
                Ok((stream, peer)) => {
                    connections.spawn(connection(stream, peer, acceptor.clone(), router.clone(), limits, stop.clone(), drains));
                }
                Err(error) => {
                    tracing::warn!(%error, "[gateway] accepting a connection failed");
                    tokio::select! {
                        () = stop.cancelled() => break,
                        () = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
                    }
                }
            }
        }
    });
    Listener { tracker, cancel }
}

async fn connection(
    stream: TcpStream,
    peer: SocketAddr,
    acceptor: Option<TlsAcceptor>,
    router: Router,
    limits: Limits,
    stop: CancellationToken,
    drains: &'static Drains,
) {
    let _ = stream.set_nodelay(true);
    let stream = LingerDrain::new(stream, drains);
    let work = async {
        match acceptor {
            Some(acceptor) => match tokio::time::timeout(limits.handshake, acceptor.accept(stream)).await {
                Ok(Ok(tls)) => serve_connection(tls, peer, router, limits, stop.clone()).await,
                Ok(Err(error)) => tracing::debug!(%error, "[gateway] TLS handshake failed"),
                Err(_) => tracing::debug!("[gateway] TLS handshake timed out"),
            },
            None => serve_connection(stream, peer, router, limits, stop.clone()).await,
        }
    };
    tokio::select! {
        () = stop.cancelled() => {}
        () = work => {}
    }
}

/// Node's `maxHeaderSize` (16 KB): a head over it is refused with 431, as in Node. hyper counts the request line and header bytes, as Node does, and
/// also bounds chunked trailers with it.
const MAX_HEADER_BYTES: usize = 16 * 1024;

/// Node's `maxHeadersCount`; hyper's default is 100.
const MAX_HEADERS: usize = 2000;

/// One connection, HTTP/1 only, upgrades allowed. Generic over the IO so a test can drive it over an in-memory pipe.
pub(crate) async fn serve_connection<S>(io: S, peer: SocketAddr, router: Router, limits: Limits, stop: CancellationToken)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let phase = Phase::default();
    let io = TokioIo::new(IdleIo::new(io, phase.clone(), limits, stop));
    let service = service_fn({
        let phase = phase.clone();
        move |request| handle(router.clone(), peer, phase.clone(), limits, request)
    });
    let served = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(limits.headers)
        .max_header_size(MAX_HEADER_BYTES)
        .max_headers(MAX_HEADERS)
        .serve_connection(io, service)
        .with_upgrades()
        .await;
    if let Err(error) = served {
        tracing::debug!(%error, "[gateway] connection ended");
    }
}

async fn handle(
    router: Router,
    peer: SocketAddr,
    phase: Phase,
    limits: Limits,
    request: Request<Incoming>,
) -> Result<hyper::Response<Body>, Infallible> {
    use http_body::Body as _;
    phase.request_started(&limits, !request.body().is_end_stream());
    let on_body = phase.clone();
    let mut request = request.map(|body| Body::new(Tracked::new(body, move || on_body.body_complete())));
    request.extensions_mut().insert(ConnectInfo(peer));
    let response = match router.oneshot(request).await {
        Ok(response) => response,
        Err(never) => match never {},
    };
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        phase.upgraded();
    }
    Ok(response.map(|body| Body::new(Tracked::new(body, move || phase.response_finished()))))
}

/// Serves the loopback listener and, when `remoteAccess` asks for them, the remote and proxy listeners, from ONE router. Loopback binds first (the
/// caller bound it) and its failure is fatal; a remote or proxy refusal only warns and leaves the daemon loopback-only. Returns when the loopback
/// server stops, after closing the other two.
pub async fn serve_with_remote(listener: TcpListener, state: AppState, cfg: RemoteAccessConfig) -> io::Result<()> {
    serve_listening(listener, state, cfg, None).await
}

/// What `serve_listening` opened: the ports that were configured as 0 are known here.
#[derive(Debug)]
pub struct Opened {
    pub remote: Option<RemoteEndpoint>,
    pub proxy_port: Option<u16>,
}

/// `serve_with_remote`, telling `ready` what was opened once the listeners are accepting.
pub async fn serve_listening(
    listener: TcpListener,
    state: AppState,
    cfg: RemoteAccessConfig,
    ready: Option<tokio::sync::oneshot::Sender<Opened>>,
) -> io::Result<()> {
    let stop = state.stop.clone();
    let hooks = state.hooks.clone();
    let fleet = state.fleet.clone();
    let store = state.store.clone();
    let loopback_port = listener.local_addr()?.port();
    let router = crate::app(state).map_err(io::Error::other)?;
    let trust = resolve_remote_trust(&cfg);
    let hook_active = is_trust_tier_hook_active(&cfg);
    let token_exists = if hook_active || trust.proxy_mode {
        match store.gateway_tokens_list().await {
            Ok(tokens) => !tokens.is_empty(),
            Err(error) => {
                tracing::warn!(%error, "[gateway] reading the gateway tokens failed; the remote listeners stay closed");
                false
            }
        }
    } else {
        false
    };

    let mut remote = None;
    let mut remote_refusal = None;
    if hook_active {
        match bind_remote(&cfg, token_exists, loopback_port).await {
            Ok(bound) => remote = Some(bound),
            Err(refusal) => remote_refusal = Some(refusal),
        }
    }
    let endpoint = remote.as_ref().map(|r| r.endpoint);
    let wall = Arc::new(RemoteWall::new(&cfg, endpoint, Arc::new(store), Arc::new(SystemClock::new())));
    let router = router.layer(Extension(wall));

    let mut proxy = None;
    if trust.proxy_mode {
        let remote_port = endpoint.map(|e| e.port).or_else(|| hook_active.then(|| resolve_remote_port(&cfg, loopback_port)).flatten());
        match bind_proxy(&cfg, token_exists, loopback_port, remote_port).await {
            Ok(bound) => {
                tracing::info!(
                    "[gateway] trusted-proxy listener: http://127.0.0.1:{} (every request on it is remote-class: token-gated, Tier-1 only; trusted origins: {}).",
                    bound.port,
                    trust.trusted_origins.join(", ")
                );
                proxy = Some(bound);
            }
            Err(reasons) => tracing::warn!(
                "[gateway] remoteAccess trusted-proxy mode is configured but {} — NOT opening the proxy listener.",
                reasons.join("; ")
            ),
        }
    }
    if let Some(refusal) = remote_refusal {
        tracing::warn!(
            "[gateway] remoteAccess.enabled with bindHost={} but {} — NOT opening a remote listener. The daemon is loopback-only: plain HTTP on 127.0.0.1:{loopback_port}.",
            cfg.bind_host,
            refusal.reasons.join("; ")
        );
    }
    let remote = remote.map(|bound| {
        tracing::info!(
            "[gateway] remote listener: {}://{}:{} (loopback stays plain HTTP on 127.0.0.1:{loopback_port}).",
            if bound.endpoint.https { "https" } else { "http" },
            cfg.bind_host,
            bound.endpoint.port
        );
        if is_all_interfaces_bind_host(&cfg.bind_host) {
            tracing::warn!(
                "[gateway] Loom gateway remote listener bound to all interfaces ({}) — reachable from your local network (still gated by the access token + TLS + the remoteAccess.allowedHosts Host allowlist).",
                cfg.bind_host
            );
        }
        bound.serve(router.clone(), Limits::REMOTE)
    });
    let proxy_port = proxy.as_ref().map(|bound| bound.port);
    let proxy = proxy.map(|bound| bound.serve(router.clone(), Limits::REMOTE));
    let opened = Opened { remote: endpoint, proxy_port };
    tracing::debug!(remote = ?opened.remote, proxy_port = ?opened.proxy_port, "[gateway] listeners open");
    if let Some(ready) = ready {
        let _ = ready.send(opened);
    }

    // `tap_io` only so axum's connect-info impl for a wrapped listener applies; the tap itself does nothing.
    let listener = DrainingListener::new(listener, &LOOPBACK_DRAINS).tap_io(|_| {});
    let serving = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move { stop.drained().await });
    let served = tokio::select! {
        served = std::future::IntoFuture::into_future(serving) => served,
        () = hooks.drain() => Ok(()),
    };
    hooks.discard();
    fleet.stop();
    if let Some(proxy) = &proxy {
        proxy.close().await;
    }
    if let Some(remote) = &remote {
        remote.close().await;
    }
    served
}
