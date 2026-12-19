//! A graceful close for every accepted connection (card `c605b94c`, docs/cutover-notes.md, "Closing with unread data"). Closing a TCP socket that still
//! holds unread data sends a reset, and on Windows the reset discards a close frame the peer has not read yet: a client that sent an oversize
//! websocket frame never sees the 1009 that was written to it. `LingerDrain` ends the write side first (a FIN queued behind what was written), then
//! reads and throws away whatever the peer still sends, until the peer closes or a bound is hit. Nothing it reads is ever parsed.

use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::serve::Listener;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle;

/// How long one connection may be drained: the same grace a revoked socket's close frame gets.
pub const DRAIN_GRACE: Duration = crate::fleet::REVOKED_CLOSE_WRITE_GRACE;
/// How much one connection may be drained: the websocket payload cap plus 1 MiB.
pub const DRAIN_BYTES: usize = crate::fleet::WS_MAX_PAYLOAD_BYTES + 1024 * 1024;
/// Connections one listener drains at once. Over it a connection is dropped at once, as before: a flood must not become a pile of lingering sockets,
/// and each listener counts its own so a flood on the remote one cannot use up the loopback one's.
pub const MAX_LINGERING_DRAINS: usize = 64;
const DRAIN_CHUNK: usize = 8 * 1024;

pub struct Drains {
    cap: usize,
    active: AtomicUsize,
}

pub static LOOPBACK_DRAINS: Drains = Drains::new(MAX_LINGERING_DRAINS);
pub static REMOTE_DRAINS: Drains = Drains::new(MAX_LINGERING_DRAINS);
pub static PROXY_DRAINS: Drains = Drains::new(MAX_LINGERING_DRAINS);

impl Drains {
    pub const fn new(cap: usize) -> Self {
        Self { cap, active: AtomicUsize::new(0) }
    }

    fn acquire(&'static self) -> Option<Slot> {
        self.active.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| (n < self.cap).then_some(n + 1)).ok().map(|_| Slot(self))
    }

    #[cfg(test)]
    fn active(&self) -> usize {
        self.active.load(Ordering::SeqCst)
    }
}

struct Slot(&'static Drains);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Ended {
    Eof,
    Bytes,
    Time,
    Error,
}

/// Ends the write side, then discards what the peer sends until it closes, `bytes` have been read or `grace` has passed, the shutdown included. One
/// small buffer, reused. A shutdown that fails (hyper may already have ended the write side) does not stop the reading: that is what keeps the reset away.
pub async fn drain<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S, bytes: usize, grace: Duration) -> Ended {
    let mut chunk = [0u8; DRAIN_CHUNK];
    let mut left = bytes;
    let discarding = async {
        let _ = stream.shutdown().await;
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) => return Ended::Eof,
                Ok(n) if n >= left => return Ended::Bytes,
                Ok(n) => left -= n,
                Err(_) => return Ended::Error,
            }
        }
    };
    tokio::time::timeout(grace, discarding).await.unwrap_or(Ended::Time)
}

/// An accepted connection that drains itself when dropped. Without a runtime, or over the cap, it is just dropped.
pub struct LingerDrain<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> {
    stream: Option<S>,
    drains: &'static Drains,
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> LingerDrain<S> {
    pub fn new(stream: S, drains: &'static Drains) -> Self {
        Self { stream: Some(stream), drains }
    }

    /// The stream is taken only on drop, so no poll can see it gone.
    fn io(self: Pin<&mut Self>) -> io::Result<Pin<&mut S>> {
        self.get_mut().stream.as_mut().map(Pin::new).ok_or_else(|| io::ErrorKind::NotConnected.into())
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> Drop for LingerDrain<S> {
    fn drop(&mut self) {
        let Some(stream) = self.stream.take() else { return };
        let (Some(slot), Ok(runtime)) = (self.drains.acquire(), Handle::try_current()) else { return };
        runtime.spawn(async move {
            let _slot = slot;
            let ended = drain(stream, DRAIN_BYTES, DRAIN_GRACE).await;
            tracing::trace!(?ended, "[gateway] connection drained");
        });
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> AsyncRead for LingerDrain<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        self.io().map_or_else(|e| Poll::Ready(Err(e)), |io| io.poll_read(cx, buf))
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> AsyncWrite for LingerDrain<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        self.io().map_or_else(|e| Poll::Ready(Err(e)), |io| io.poll_write(cx, buf))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.io().map_or_else(|e| Poll::Ready(Err(e)), |io| io.poll_flush(cx))
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.io().map_or_else(|e| Poll::Ready(Err(e)), |io| io.poll_shutdown(cx))
    }
}

/// The loopback listener: every accepted connection drains itself when it ends.
pub struct DrainingListener {
    listener: TcpListener,
    drains: &'static Drains,
}

impl DrainingListener {
    pub fn new(listener: TcpListener, drains: &'static Drains) -> Self {
        Self { listener, drains }
    }
}

impl Listener for DrainingListener {
    type Io = LingerDrain<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (stream, peer) = Listener::accept(&mut self.listener).await;
        (LingerDrain::new(stream, self.drains), peer)
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.listener.local_addr()
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use tokio::io::duplex;

    use super::*;

    fn leaked(cap: usize) -> &'static Drains {
        Box::leak(Box::new(Drains::new(cap)))
    }

    /// A check that waits for the drain to do something fails at 10 s instead of hanging when it never does.
    async fn within<T>(waited_on: impl std::future::Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(10), waited_on).await.expect("nothing happened within 10 s")
    }

    #[tokio::test]
    async fn a_peer_that_closes_ends_the_drain_at_eof() {
        let (server, peer) = duplex(1024);
        drop(peer);
        assert_eq!(drain(server, DRAIN_BYTES, DRAIN_GRACE).await, Ended::Eof);
    }

    #[tokio::test]
    async fn a_peer_that_keeps_sending_is_cut_off_at_the_byte_budget() {
        let (server, mut peer) = duplex(64 * 1024);
        let budget = 1024 * 1024;
        let writer = tokio::spawn(async move {
            let chunk = [7u8; 16 * 1024];
            let mut written = 0usize;
            while peer.write_all(&chunk).await.is_ok() {
                written += chunk.len();
            }
            written
        });
        assert_eq!(within(drain(server, budget, Duration::from_secs(60))).await, Ended::Bytes);
        let written = writer.await.unwrap();
        assert!(written <= budget + 64 * 1024 + 16 * 1024, "the drain let {written} bytes through a {budget} budget");
    }

    #[tokio::test(start_paused = true)]
    async fn a_peer_that_never_closes_is_cut_off_at_the_grace() {
        let (server, _peer) = duplex(1024);
        assert_eq!(within(drain(server, DRAIN_BYTES, DRAIN_GRACE)).await, Ended::Time);
    }

    /// A stream whose shutdown fails and whose peer sent three bytes and then closed.
    #[derive(Default)]
    struct ShutdownFails {
        read: usize,
    }

    impl AsyncRead for ShutdownFails {
        fn poll_read(mut self: Pin<&mut Self>, _: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
            if self.read == 0 {
                self.read = 3;
                buf.put_slice(b"abc");
            }
            Poll::Ready(Ok(()))
        }
    }

    impl AsyncWrite for ShutdownFails {
        fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
            Poll::Ready(Ok(buf.len()))
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()))
        }
    }

    #[tokio::test]
    async fn a_failed_shutdown_still_reads_what_the_peer_sends_until_it_closes() {
        let mut stream = ShutdownFails::default();
        assert_eq!(within(drain(&mut stream, DRAIN_BYTES, DRAIN_GRACE)).await, Ended::Eof);
        assert_eq!(stream.read, 3, "the bytes the peer sent were not read");
    }

    #[test]
    fn the_cap_refuses_a_drain_over_it_and_frees_a_slot_when_one_ends() {
        let drains = leaked(2);
        let (first, second) = (drains.acquire().unwrap(), drains.acquire().unwrap());
        assert!(drains.acquire().is_none(), "a third drain was admitted over a cap of 2");
        assert_eq!(drains.active(), 2);
        drop(first);
        let third = drains.acquire();
        assert!(third.is_some());
        drop((second, third));
        assert_eq!(drains.active(), 0);
    }

    #[tokio::test]
    async fn over_the_cap_a_dropped_connection_is_closed_at_once_without_a_drain() {
        let drains = leaked(0);
        let (server, mut peer) = duplex(1024);
        drop(LingerDrain::new(server, drains));
        assert_eq!(drains.active(), 0);
        let mut rest = Vec::new();
        within(peer.read_to_end(&mut rest)).await.unwrap();
        assert!(rest.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_dropped_connection_ends_its_write_side_then_is_let_go_at_the_grace() {
        let drains = leaked(1);
        let (server, mut peer) = duplex(1024);
        drop(LingerDrain::new(server, drains));
        let mut rest = Vec::new();
        within(peer.read_to_end(&mut rest)).await.unwrap();
        assert_eq!(drains.active(), 1, "the connection is held for the drain while the peer has not closed");
        let released = tokio::time::timeout(DRAIN_GRACE * 2, async {
            while drains.active() != 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(released.is_ok(), "the drain outlived its grace");
    }

    #[tokio::test]
    async fn dropping_a_connection_returns_at_once_and_leaves_the_drain_to_a_detached_task() {
        let drains = leaked(1);
        let (server, _peer) = duplex(1024);
        let started = Instant::now();
        drop(LingerDrain::new(server, drains));
        assert!(started.elapsed() < DRAIN_GRACE / 2, "the drop took {:?}", started.elapsed());
        assert_eq!(drains.active(), 1, "the drain was not handed to a task");
    }

    #[test]
    fn a_runtime_shutting_down_does_not_wait_for_a_drain_that_is_in_progress() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let (server, mut peer) = duplex(1024);
        let drains = leaked(1);
        runtime.block_on(async {
            drop(LingerDrain::new(server, drains));
            let mut rest = Vec::new();
            within(peer.read_to_end(&mut rest)).await.unwrap();
            assert_eq!(drains.active(), 1, "the drain was not under way when the runtime ended");
        });
        let started = Instant::now();
        drop(runtime);
        assert!(started.elapsed() < DRAIN_GRACE / 2, "the runtime waited {:?} on a lingering drain", started.elapsed());
    }

    async fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        (client, listener.accept().await.unwrap().0)
    }

    #[tokio::test]
    async fn a_real_peer_streaming_past_the_budget_is_dropped_within_the_grace() {
        let drains = leaked(1);
        let (mut client, server) = pair().await;
        drop(LingerDrain::new(server, drains));
        let started = Instant::now();
        let chunk = vec![0u8; 64 * 1024];
        let mut sent = 0usize;
        while sent < 256 * 1024 * 1024 && client.write_all(&chunk).await.is_ok() {
            sent += chunk.len();
        }
        assert!(sent < 256 * 1024 * 1024, "the peer streamed {sent} bytes into a connection that should have been dropped");
        let released = tokio::time::timeout(DRAIN_GRACE * 3, async {
            while drains.active() != 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(released.is_ok(), "the drain was still held {:?} after it began", started.elapsed());
    }

    #[tokio::test]
    async fn a_real_peer_that_never_closes_is_dropped_at_the_grace_and_not_before() {
        let drains = leaked(1);
        let (mut client, server) = pair().await;
        let started = Instant::now();
        drop(LingerDrain::new(server, drains));
        let mut rest = Vec::new();
        within(client.read_to_end(&mut rest)).await.unwrap();
        assert_eq!(drains.active(), 1);
        tokio::time::timeout(DRAIN_GRACE * 5, async {
            while drains.active() != 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the drain outlived its grace");
        assert!(started.elapsed() >= DRAIN_GRACE - Duration::from_millis(50), "the drain ended after {:?}", started.elapsed());
    }

    #[tokio::test]
    async fn an_ordinary_request_on_the_draining_loopback_listener_is_answered_in_full_and_ends_cleanly() {
        use axum::handler::HandlerWithoutStateExt;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = (|| async { "x".repeat(100_000) }).into_make_service();
        let server = tokio::spawn(async move { axum::serve(DrainingListener::new(listener, leaked(1)), app).await });
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(b"GET / HTTP/1.1\r\nHost: t\r\nConnection: close\r\n\r\n").await.unwrap();
        let mut response = Vec::new();
        within(client.read_to_end(&mut response)).await.unwrap();
        let text = String::from_utf8(response).unwrap();
        assert!(text.starts_with("HTTP/1.1 200"), "{}", &text[..40.min(text.len())]);
        assert!(text.ends_with(&"x".repeat(100_000)), "the body arrived short");
        server.abort();
    }
}
