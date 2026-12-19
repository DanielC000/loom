//! The slow-loris limits of the remote and proxy listeners (`REMOTE_SERVER_TIMEOUTS`, `remote-listener.ts:49`), which are not Node's: hyper has
//! no `keepAliveTimeout`, `requestTimeout` or socket `timeout`, so the connection's IO enforces them from a phase the service reports.
//! Deviations (recorded in docs/cutover-notes.md): the limits are exact (Node checks every 5 s). The IO also fails once the listener is closed, so a
//! connection that has been upgraded (a live WebSocket, which has no deadline) cannot outlive `Listener::close`.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use http_body::{Body as HttpBody, Frame, SizeHint};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::time::{Instant, Sleep};
use tokio_util::sync::{CancellationToken, WaitForCancellationFutureOwned};

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub headers: Duration,
    pub request: Duration,
    pub keep_alive: Duration,
    pub inactivity: Duration,
    /// Not in Node, which has no TLS-handshake bound of its own.
    pub handshake: Duration,
}

impl Limits {
    pub const REMOTE: Self = Self {
        headers: Duration::from_secs(10),
        request: Duration::from_secs(30),
        keep_alive: Duration::from_secs(5),
        inactivity: Duration::from_secs(60),
        handshake: Duration::from_secs(10),
    };
}

#[derive(Default)]
struct State {
    /// A response has finished and no request has started since: the keep-alive limit applies instead of the inactivity limit.
    kept_alive: bool,
    /// When the first byte of the request in flight was read: the request limit counts from here, as Node's does.
    first_byte: Option<Instant>,
    /// While a request body is still arriving: the instant it must be complete by.
    body_deadline: Option<Instant>,
    /// An upgraded socket (a live WebSocket) has no deadline.
    upgraded: bool,
}

/// What the service tells the connection's IO about the request in flight.
#[derive(Clone, Default)]
pub struct Phase(Arc<Mutex<State>>);

impl Phase {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn request_started(&self, limits: &Limits, has_body: bool) {
        let mut state = self.lock();
        state.kept_alive = false;
        let started = state.first_byte.take().unwrap_or_else(Instant::now);
        state.body_deadline = has_body.then(|| started + limits.request);
    }

    pub fn body_complete(&self) {
        self.lock().body_deadline = None;
    }

    pub fn response_finished(&self) {
        let mut state = self.lock();
        state.kept_alive = true;
        state.first_byte = None;
    }

    pub fn upgraded(&self) {
        self.lock().upgraded = true;
    }

    fn byte_read(&self) {
        self.lock().first_byte.get_or_insert_with(Instant::now);
    }
}

pub struct IdleIo<T> {
    inner: T,
    phase: Phase,
    limits: Limits,
    last_io: Instant,
    sleep: Pin<Box<Sleep>>,
    closed: Pin<Box<WaitForCancellationFutureOwned>>,
}

impl<T> IdleIo<T> {
    pub fn new(inner: T, phase: Phase, limits: Limits, stop: CancellationToken) -> Self {
        let now = Instant::now();
        Self {
            inner,
            phase,
            limits,
            last_io: now,
            sleep: Box::pin(tokio::time::sleep_until(now + limits.inactivity)),
            closed: Box::pin(stop.cancelled_owned()),
        }
    }

    /// Called when the inner IO is pending: arms the deadline for the phase the connection is in and fails the IO once it has passed.
    fn check(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if self.closed.as_mut().poll(cx).is_ready() {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        let (kept_alive, body_deadline, upgraded) = {
            let state = self.phase.lock();
            (state.kept_alive, state.body_deadline, state.upgraded)
        };
        if upgraded {
            return Ok(());
        }
        let mut deadline = self.last_io + if kept_alive { self.limits.keep_alive } else { self.limits.inactivity };
        if let Some(body) = body_deadline {
            deadline = deadline.min(body);
        }
        if self.sleep.deadline() != deadline {
            self.sleep.as_mut().reset(deadline);
        }
        match self.sleep.as_mut().poll(cx) {
            Poll::Ready(()) => Err(io::ErrorKind::TimedOut.into()),
            Poll::Pending => Ok(()),
        }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for IdleIo<T> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        let before = buf.filled().len();
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Pending => this.check(cx).map_or_else(|e| Poll::Ready(Err(e)), |()| Poll::Pending),
            ready => {
                this.last_io = Instant::now();
                if buf.filled().len() > before {
                    this.phase.byte_read();
                }
                ready
            }
        }
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for IdleIo<T> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let this = &mut *self;
        match Pin::new(&mut this.inner).poll_write(cx, buf) {
            Poll::Pending => this.check(cx).map_or_else(|e| Poll::Ready(Err(e)), |()| Poll::Pending),
            ready => {
                this.last_io = Instant::now();
                ready
            }
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// A body that runs `on_end` once, when its last frame has been read or when it is dropped. A request body dropped unread ends too: hyper closes
/// the connection of a handler that answered without reading it (pinned by `a_request_body_the_handler_never_read_closes_the_connection_at_once`),
/// so the peer is never left holding a socket with no deadline.
pub struct Tracked<B> {
    inner: B,
    on_end: Option<Box<dyn FnOnce() + Send>>,
}

impl<B> Tracked<B> {
    pub fn new(inner: B, on_end: impl FnOnce() + Send + 'static) -> Self {
        Self { inner, on_end: Some(Box::new(on_end)) }
    }

    fn end(&mut self) {
        if let Some(on_end) = self.on_end.take() {
            on_end();
        }
    }
}

impl<B> Drop for Tracked<B> {
    fn drop(&mut self) {
        self.end();
    }
}

impl<B: HttpBody + Unpin> HttpBody for Tracked<B> {
    type Data = B::Data;
    type Error = B::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let polled = Pin::new(&mut self.inner).poll_frame(cx);
        if matches!(polled, Poll::Ready(None)) {
            self.end();
        }
        polled
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}
