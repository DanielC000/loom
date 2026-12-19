//! `POST /internal/hook`: the engine's hook relay posts here on every hook. The handler never waits for what consumes a hook: it checks the
//! caller and the session's token, puts the hook on a bounded queue and answers at once. The reference delivers inline; the queue is a Rust
//! design (docs/cutover-notes.md, "Hook ingress queue").

use std::net::SocketAddr;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::guard::LogGate;
use crate::hook_queue::{logged_session, Admission, HookQueue};
pub use crate::hook_queue::{HookEvent, Limits, HOOK_QUEUE_CAPACITY};
use crate::{api, AppState};

const REJECTION_LOG_WINDOW: Duration = Duration::from_secs(60);
const REJECTION_LOG_KEY: &str = "hook-rejected";

/// Compares a presented token with the one a session holds, in constant time and without revealing either length (both are hashed first, as the
/// reference does). An empty token on either side never matches. Every `HookTokens` implementation must compare through this.
pub fn tokens_match(presented: &str, expected: &str) -> bool {
    if presented.is_empty() || expected.is_empty() {
        return false;
    }
    let (presented, expected) = (Sha256::digest(presented.as_bytes()), Sha256::digest(expected.as_bytes()));
    presented.ct_eq(&expected).into()
}

/// Checks the per-session token the relay presents. A session with no token, or an empty one, never verifies. Implementations MUST compare with
/// `tokens_match`, never `==`: the token is the only thing that stops a co-resident process forging a hook for any session.
pub trait HookTokens: Send + Sync {
    fn verify(&self, session_id: &str, token: &str) -> bool;
}

/// Where queued hooks are handed off, in arrival order, one at a time.
///
/// Both methods run on the drain task, which serves every session: they must return at once and never wait on a session actor. The session
/// registry's implementation hands a hook to its session with `SessionRegistry::deliver_hook`, an unbounded send into that session's own queue, so
/// it neither waits nor refuses a hook that must be kept, and a stalled session delays nobody else's hooks. This queue's per-session share is
/// released at the hand-off, so it does not bound what a stalled session holds: the session's own lag cap does (a droppable hook is refused past it,
/// and a session behind by a great deal is flagged unhealthy). A never-dropped hook is outside this queue's count limits for the same reason.
/// @decision 4e4df2a2 — never couple this share to the actor's progress.
pub trait HookConsumer: Send + Sync {
    fn handle(&self, event: HookEvent);

    /// `session_id` may have lost state, so it should be reconciled from its transcript: a never-dropped hook was cut to the fields the consumer
    /// reads (the queue's byte budgets were full of never-dropped bodies), the session's own hook backlog overflowed, or an effect of a hook
    /// failed. A never-dropped hook is never refused. Called on the request path and from the consumer, so it must not block.
    fn unhealthy(&self, session_id: &str);
}

/// What shutdown threw away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Discarded {
    pub hooks: usize,
    pub never_dropped: usize,
}

/// The hook route's whole state, cheap to clone.
#[derive(Clone)]
pub struct HookIngress {
    queue: Arc<HookQueue>,
    tokens: Arc<dyn HookTokens>,
    consumer: Arc<dyn HookConsumer>,
    rejection_log: Arc<LogGate>,
    panics: Arc<AtomicU64>,
}

impl HookIngress {
    pub fn new(tokens: Arc<dyn HookTokens>, consumer: Arc<dyn HookConsumer>) -> Self {
        Self::with_limits(tokens, consumer, Limits::default())
    }

    pub fn with_limits(tokens: Arc<dyn HookTokens>, consumer: Arc<dyn HookConsumer>, limits: Limits) -> Self {
        Self {
            queue: Arc::new(HookQueue::new(limits)),
            tokens,
            consumer,
            rejection_log: Arc::new(LogGate::new(REJECTION_LOG_WINDOW)),
            panics: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Queues `event` without waiting, and tells the consumer when it had to cut a hook it may not drop down to what it reads.
    pub fn submit(&self, event: HookEvent) -> Admission {
        let session_id = event.session_id.clone();
        let admission = self.queue.push(event);
        if admission == Admission::Shrunk {
            self.consumer.unhealthy(&session_id);
        }
        admission
    }

    /// How many droppable hooks the queue has dropped since it was made.
    pub fn dropped(&self) -> u64 {
        self.queue.dropped()
    }

    /// How many hand-offs panicked. A panic loses that one hook and nothing else.
    pub fn panics(&self) -> u64 {
        self.panics.load(Ordering::SeqCst)
    }

    /// Hands queued hooks to the consumer one at a time, in order, for as long as it is polled. `serve` runs it beside the listener.
    pub async fn drain(&self) {
        loop {
            match self.queue.pop() {
                Some(event) => {
                    self.hand_off(event);
                    tokio::task::yield_now().await;
                }
                None => self.queue.ready.notified().await,
            }
        }
    }

    fn hand_off(&self, event: HookEvent) {
        let session = logged_session(&event.session_id);
        if catch_unwind(AssertUnwindSafe(|| self.consumer.handle(event))).is_err() {
            self.panics.fetch_add(1, Ordering::SeqCst);
            tracing::error!(%session, "the hook consumer panicked: that hook is lost, the queue keeps draining");
        }
    }

    /// Empties the queue at shutdown and says how much it lost.
    pub fn discard(&self) -> Discarded {
        let (hooks, never_dropped) = self.queue.discard_all();
        if hooks > 0 {
            tracing::warn!(hooks, never_dropped, "shutting down with queued hooks that were never handed off");
        }
        Discarded { hooks, never_dropped }
    }

    fn rejection_may_be_logged(&self, now: Instant) -> bool {
        self.rejection_log.allow_key(REJECTION_LOG_KEY, now)
    }
}

/// JavaScript truthiness for the two body fields the reference tests with `&&`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(_) => true,
    }
}

/// The tier's guard: a peer that is not loopback, or has no address, is refused before anything reads the body.
pub async fn loopback_only(req: Request, next: Next) -> Response {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    if peer.is_some_and(crate::trust::is_loopback_peer) {
        next.run(req).await
    } else {
        (StatusCode::FORBIDDEN, "forbidden").into_response()
    }
}

fn forbidden(state: &AppState, session: &str) -> Response {
    if state.hooks.rejection_may_be_logged(Instant::now()) {
        tracing::warn!(session = %logged_session(session), "rejected a hook POST: missing or mismatched token (the presented token is never logged)");
    }
    (StatusCode::FORBIDDEN, "forbidden").into_response()
}

pub async fn hook(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (body, infinities, bytes) = match api::request_body_with_infinities(&headers, body).await {
        Ok((api::Body::Json(body), infinities, bytes)) => (body, infinities, bytes),
        Ok(_) => return Json(json!({ "ok": true })).into_response(),
        Err(refusal) => return *refusal,
    };
    let (session_id, hook) = (body.get("sessionId"), body.get("hook"));
    let is_truthy = |key: &str, value: Option<&Value>| infinities.at(&[key]).is_some() || truthy(value);
    let Some(hook) = hook.filter(|_| is_truthy("hook", hook) && is_truthy("sessionId", session_id)) else {
        return Json(json!({ "ok": true })).into_response();
    };
    let session = session_id.and_then(Value::as_str);
    let token = body.get("token").and_then(Value::as_str);
    match (session, token) {
        (Some(session), Some(token)) if state.hooks.tokens.verify(session, token) => {
            state.hooks.submit(HookEvent::new(session.to_owned(), hook.clone(), bytes));
            Json(json!({ "ok": true })).into_response()
        }
        _ => forbidden(&state, &session_id.map(Value::to_string).unwrap_or_default()),
    }
}

/// The hook tokens and consumer of a daemon with no session registry yet: every token is refused and nothing consumes.
pub struct NoSessions;

impl HookTokens for NoSessions {
    fn verify(&self, _session_id: &str, _token: &str) -> bool {
        false
    }
}

impl HookConsumer for NoSessions {
    fn handle(&self, _event: HookEvent) {}

    fn unhealthy(&self, _session_id: &str) {}
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::{Mutex, MutexGuard};

    use axum::Router;
    use tokio::sync::Notify;

    use super::*;
    use crate::fixture::{fixture, send, Fixture, LOOPBACK};

    struct Tokens {
        by_session: HashMap<&'static str, &'static str>,
        asked: AtomicU64,
    }

    impl HookTokens for Tokens {
        fn verify(&self, session_id: &str, token: &str) -> bool {
            self.asked.fetch_add(1, Ordering::SeqCst);
            self.by_session.get(session_id).is_some_and(|expected| tokens_match(token, expected))
        }
    }

    /// Records every hook it is handed. It refuses (does not record) a hook of `refused`, and panics on one of `panics_on`.
    #[derive(Default)]
    struct Recorder {
        seen: Mutex<Vec<String>>,
        unhealthy: Mutex<Vec<String>>,
        refused: AtomicU64,
        refuse: Option<&'static str>,
        panics_on: Option<&'static str>,
        handed: Notify,
    }

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|p| p.into_inner())
    }

    impl Recorder {
        fn new() -> Arc<Self> {
            Arc::default()
        }

        fn seen(&self) -> Vec<String> {
            lock(&self.seen).clone()
        }

        async fn wait_for(&self, n: usize) {
            let waiting = async {
                while lock(&self.seen).len() < n {
                    self.handed.notified().await;
                }
            };
            tokio::time::timeout(Duration::from_secs(30), waiting).await.expect("the consumer was never handed the expected hooks");
        }
    }

    impl HookConsumer for Recorder {
        fn handle(&self, event: HookEvent) {
            if self.panics_on == Some(event.session_id.as_str()) {
                panic!("the consumer fails for this session");
            }
            if self.refuse == Some(event.session_id.as_str()) {
                self.refused.fetch_add(1, Ordering::SeqCst);
            } else {
                let name = event.hook.get("hook_event_name").and_then(Value::as_str).unwrap_or("?").to_owned();
                lock(&self.seen).push(format!("{}:{name}", event.session_id));
            }
            self.handed.notify_one();
        }

        fn unhealthy(&self, session_id: &str) {
            lock(&self.unhealthy).push(session_id.to_owned());
        }
    }

    fn tokens() -> Arc<Tokens> {
        Arc::new(Tokens { by_session: HashMap::from([("s1", "tok1"), ("s2", "tok2"), ("a", "ta"), ("b", "tb")]), asked: AtomicU64::new(0) })
    }

    fn ingress(consumer: &Arc<Recorder>, limits: Limits) -> HookIngress {
        HookIngress::with_limits(tokens(), consumer.clone(), limits)
    }

    fn small(capacity: usize, per_session: usize) -> Limits {
        Limits { capacity, per_session, ..Limits::default() }
    }

    fn event(session: &str, name: &str) -> HookEvent {
        HookEvent::new(session.to_owned(), json!({ "hook_event_name": name }), 10)
    }

    fn router(ingress: &HookIngress) -> (Fixture, Router) {
        let mut f = fixture(None, false);
        f.state.hooks = ingress.clone();
        let router = crate::app(f.state.clone()).unwrap();
        (f, router)
    }

    const JSON: [(&str, &str); 1] = [("content-type", "application/json")];

    async fn post(router: &Router, body: &str, peer: Option<&str>) -> (StatusCode, String) {
        send(router, "POST", "/internal/hook", &JSON, body, peer).await
    }

    fn hook_body(session: &str, token: &str, name: &str) -> String {
        json!({ "sessionId": session, "token": token, "hook": { "hook_event_name": name } }).to_string()
    }

    const OK: &str = r#"{"ok":true}"#;
    /// Fastify's default, written out so raising the constant is caught.
    const REFERENCE_BODY_LIMIT: usize = 1024 * 1024;

    #[tokio::test]
    async fn the_handler_answers_without_handing_anything_to_the_consumer_and_the_drain_hands_off_in_arrival_order() {
        let recorder = Recorder::new();
        let ingress = ingress(&recorder, Limits::default());
        let (_fixture, router) = router(&ingress);
        for name in ["SessionStart", "PreToolUse", "UserPromptSubmit"] {
            assert_eq!(post(&router, &hook_body("s1", "tok1", name), Some(LOOPBACK)).await.1, OK);
        }
        assert!(recorder.seen().is_empty(), "the consumer was handed a hook on the request path");
        let drain = tokio::spawn({
            let ingress = ingress.clone();
            async move { ingress.drain().await }
        });
        recorder.wait_for(3).await;
        assert_eq!(recorder.seen(), ["s1:SessionStart", "s1:PreToolUse", "s1:UserPromptSubmit"]);
        drain.abort();
    }

    /// `hook-relay.mjs` re-stringifies the engine's input, and `JSON.stringify` emits a lone surrogate as an escape that `serde_json` refuses. The
    /// hook route reads its body through the shared JS reader, so such a hook is accepted (the unit becomes U+FFFD, a recorded deviation) and
    /// handed on, never answered 400 and lost; a valid pair next to it is untouched. The escapes are built from parts so no editor rewrites them.
    #[tokio::test]
    async fn a_hook_whose_payload_holds_a_lone_surrogate_escape_is_accepted_and_handed_on() {
        let (lone, pair) = (format!("{}u{}", '\\', "d800"), format!("{0}u{1}{0}u{2}", '\\', "d83d", "de00"));
        let body = format!(
            r#"{{"sessionId":"s1","token":"tok1","hook":{{"hook_event_name":"Stop","last_assistant_message":"a{lone}b{pair}c"}}}}"#
        );
        let recorder = Recorder::new();
        let ingress = ingress(&recorder, Limits::default());
        let (_fixture, router) = router(&ingress);
        assert_eq!(post(&router, &body, Some(LOOPBACK)).await, (StatusCode::OK, OK.to_owned()));
        let drain = tokio::spawn({
            let ingress = ingress.clone();
            async move { ingress.drain().await }
        });
        recorder.wait_for(1).await;
        assert_eq!(recorder.seen(), ["s1:Stop"]);
        drain.abort();
    }

    #[tokio::test]
    async fn a_consumer_that_refuses_one_session_never_delays_the_hand_off_of_another() {
        let recorder = Arc::new(Recorder { refuse: Some("a"), ..Recorder::default() });
        let ingress = ingress(&recorder, Limits::default());
        for (session, name) in [("a", "Stop"), ("b", "SessionStart"), ("a", "Stop"), ("b", "Stop")] {
            ingress.submit(event(session, name));
        }
        let drain = tokio::spawn({
            let ingress = ingress.clone();
            async move { ingress.drain().await }
        });
        recorder.wait_for(2).await;
        assert_eq!(recorder.seen(), ["b:SessionStart", "b:Stop"]);
        assert_eq!(recorder.refused.load(Ordering::SeqCst), 2);
        drain.abort();
    }

    #[tokio::test]
    async fn a_consumer_that_panics_loses_that_hook_and_the_queue_keeps_draining() {
        let recorder = Arc::new(Recorder { panics_on: Some("bad"), ..Recorder::default() });
        let ingress = ingress(&recorder, Limits::default());
        for (session, name) in [("bad", "Stop"), ("good", "SessionStart"), ("bad", "Stop"), ("good", "Stop")] {
            ingress.submit(event(session, name));
        }
        let drain = tokio::spawn({
            let ingress = ingress.clone();
            async move { ingress.drain().await }
        });
        recorder.wait_for(2).await;
        assert_eq!(recorder.seen(), ["good:SessionStart", "good:Stop"]);
        assert_eq!(ingress.panics(), 2);
        drain.abort();
    }

    #[test]
    fn a_session_that_floods_never_dropped_hooks_loses_none_and_is_not_flagged_for_their_count() {
        let recorder = Recorder::new();
        let ingress = ingress(&recorder, small(8, 2));
        for _ in 0..4 {
            assert_eq!(ingress.submit(event("a", "Stop")), Admission::Queued);
        }
        assert_eq!(ingress.submit(event("b", "Stop")), Admission::Queued);
        assert!(lock(&recorder.unhealthy).is_empty());
        assert_eq!(ingress.dropped(), 0);
    }

    #[test]
    fn a_never_dropped_hook_cut_to_fit_the_byte_budget_flags_only_its_own_session() {
        let recorder = Recorder::new();
        let limits = Limits { session_bytes: 2000, ..Limits::default() };
        let ingress = ingress(&recorder, limits);
        let big = |session: &str| HookEvent::new(session.to_owned(), json!({ "hook_event_name": "Stop", "pad": "x".repeat(5000) }), 5000);
        assert_eq!(ingress.submit(big("a")), Admission::Shrunk);
        assert_eq!(ingress.submit(event("b", "Stop")), Admission::Queued);
        assert_eq!(*lock(&recorder.unhealthy), ["a"]);
        assert_eq!(ingress.dropped(), 0, "a shrunk hook is kept, not dropped");
    }

    #[test]
    fn a_flood_of_tiny_never_dropped_hooks_past_the_charged_budget_is_all_admitted_and_flags_each_session() {
        let recorder = Recorder::new();
        let limits = Limits { global_bytes: 2 * crate::hook_queue::ENTRY_FLOOR, ..Limits::default() };
        let ingress = ingress(&recorder, limits);
        assert_eq!(ingress.submit(event("a", "Stop")), Admission::Queued);
        assert_eq!(ingress.submit(event("b", "Stop")), Admission::Queued);
        assert_eq!(ingress.submit(event("s1", "Stop")), Admission::Shrunk, "two floors fill the budget though each body is 10 bytes");
        assert_eq!(*lock(&recorder.unhealthy), ["s1"]);
        assert_eq!(ingress.dropped(), 0);
    }

    #[test]
    fn discarding_at_shutdown_says_how_many_hooks_and_never_dropped_hooks_were_lost() {
        let ingress = ingress(&Recorder::new(), Limits::default());
        for name in ["PreToolUse", "Stop", "SessionStart"] {
            ingress.submit(event("s", name));
        }
        assert_eq!(ingress.discard(), Discarded { hooks: 3, never_dropped: 2 });
        assert_eq!(ingress.discard(), Discarded { hooks: 0, never_dropped: 0 });
    }

    #[test]
    fn the_rejection_log_passes_once_a_minute() {
        let ingress = ingress(&Recorder::new(), Limits::default());
        let start = Instant::now();
        assert!(ingress.rejection_may_be_logged(start));
        assert!(!ingress.rejection_may_be_logged(start + Duration::from_secs(1)));
        assert!(ingress.rejection_may_be_logged(start + REJECTION_LOG_WINDOW));
    }

    #[test]
    fn tokens_match_only_an_equal_non_empty_pair() {
        assert!(tokens_match("abc", "abc"));
        assert!(!tokens_match("abc", "abd"));
        assert!(!tokens_match("abc", "abcd"));
        assert!(!tokens_match("", ""));
        assert!(!tokens_match("abc", ""));
        assert!(!tokens_match("", "abc"));
    }

    #[test]
    fn the_token_comparison_goes_through_ct_eq_and_never_through_an_equality_operator() {
        let source = include_str!("hook.rs");
        let body = source.split("pub fn tokens_match").nth(1).and_then(|rest| rest.split("\n}").next()).unwrap_or_default();
        assert!(body.contains(".ct_eq("), "{body}");
        for banned in ["presented ==", "== expected", "presented.eq(", "expected.eq("] {
            assert!(!body.contains(banned), "{banned}");
        }
    }

    #[tokio::test]
    async fn a_peer_that_is_not_loopback_is_refused_before_the_token_is_read_and_queues_nothing() {
        let tokens = tokens();
        let ingress = HookIngress::new(tokens.clone(), Recorder::new());
        let (_fixture, router) = router(&ingress);
        let valid = hook_body("s1", "tok1", "Stop");
        // a peer the request guard classes as remote is refused there with the reference's JSON body (server.ts 646); an undeterminable one reaches this route's own refusal
        let guard_body = r#"{"error":"forbidden"}"#;
        for (peer, expected) in [
            (Some("10.0.0.5:4000"), guard_body),
            (Some("[2001:db8::1]:4000"), guard_body),
            (Some("127.0.0.2:4000"), guard_body),
            (None, "forbidden"),
        ] {
            let (status, body) = post(&router, &valid, peer).await;
            assert_eq!((status.as_u16(), body.as_str()), (403, expected), "{peer:?}");
        }
        assert_eq!(tokens.asked.load(Ordering::SeqCst), 0);
        assert_eq!(ingress.discard().hooks, 0);
        for peer in ["127.0.0.1:4000", "[::1]:4000", "[::ffff:127.0.0.1]:4000"] {
            assert_eq!(post(&router, &valid, Some(peer)).await.0.as_u16(), 200, "{peer}");
        }
        assert_eq!(ingress.discard().hooks, 3);
    }

    #[tokio::test]
    async fn a_missing_wrong_or_malformed_token_is_refused_and_queues_nothing() {
        let ingress = HookIngress::new(tokens(), Recorder::new());
        let (_fixture, router) = router(&ingress);
        let hook = json!({ "hook_event_name": "Stop" });
        let bodies = [
            json!({ "sessionId": "s1", "hook": hook }),
            json!({ "sessionId": "s1", "hook": hook, "token": "" }),
            json!({ "sessionId": "s1", "hook": hook, "token": "tok2" }),
            json!({ "sessionId": "s1", "hook": hook, "token": 7 }),
            json!({ "sessionId": "unknown", "hook": hook, "token": "tok1" }),
            json!({ "sessionId": 5, "hook": hook, "token": "tok1" }),
        ];
        for body in bodies {
            let (status, text) = post(&router, &body.to_string(), Some(LOOPBACK)).await;
            assert_eq!((status.as_u16(), text.as_str()), (403, "forbidden"), "{body}");
        }
        assert_eq!(ingress.discard().hooks, 0);
    }

    #[tokio::test]
    async fn a_body_without_a_session_or_a_hook_is_answered_ok_and_queues_nothing() {
        let tokens = tokens();
        let ingress = HookIngress::new(tokens.clone(), Recorder::new());
        let (_fixture, router) = router(&ingress);
        let bodies = [
            "null",
            "[]",
            "{}",
            r#"{"sessionId":"s1"}"#,
            r#"{"hook":{"hook_event_name":"Stop"}}"#,
            r#"{"sessionId":"","hook":{"x":1},"token":"tok1"}"#,
            r#"{"sessionId":"s1","hook":null,"token":"tok1"}"#,
            r#"{"sessionId":"s1","hook":0,"token":"tok1"}"#,
        ];
        for body in bodies {
            assert_eq!(post(&router, body, Some(LOOPBACK)).await, (StatusCode::OK, OK.to_owned()), "{body}");
        }
        assert_eq!(send(&router, "POST", "/internal/hook", &[], "", Some(LOOPBACK)).await.1, OK);
        assert_eq!(tokens.asked.load(Ordering::SeqCst), 0);
        assert_eq!(ingress.discard().hooks, 0);
    }

    #[tokio::test]
    async fn the_body_is_read_the_way_fastify_reads_it() {
        let tokens = tokens();
        let ingress = HookIngress::new(tokens.clone(), Recorder::new());
        let (_fixture, router) = router(&ingress);
        let valid = hook_body("s1", "tok1", "Stop");
        let on = |headers: &[(&str, &str)], body: &str| {
            let router = router.clone();
            let (mut headers, body) =
                (headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect::<Vec<_>>(), body.to_owned());
            if !body.is_empty() && !headers.iter().any(|(k, _)| k == "content-length") {
                headers.push(("content-length".to_owned(), body.len().to_string()));
            }
            async move {
                let pairs: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                send(&router, "POST", "/internal/hook", &pairs, &body, Some(LOOPBACK)).await
            }
        };
        let (status, text) = on(&JSON, "{not json").await;
        assert_eq!(status.as_u16(), 400);
        assert!(text.contains("FST_ERR_CTP_INVALID_JSON_BODY"), "{text}");
        for poisoned in [r#"{"__proto__":{"x":1}}"#, r#"{"a":{"__proto__":1}}"#] {
            let (status, text) = on(&JSON, poisoned).await;
            assert_eq!(status.as_u16(), 400, "{poisoned}");
            assert!(text.contains("FST_ERR_CTP_INVALID_JSON_BODY"), "{text}");
        }
        let (status, text) = on(&JSON, "").await;
        assert_eq!(status.as_u16(), 400);
        assert!(text.contains("FST_ERR_CTP_EMPTY_JSON_BODY"), "{text}");
        let (status, text) = on(&[("content-type", "application/json; charset=utf-8")], &valid).await;
        assert_eq!((status.as_u16(), text.as_str()), (200, OK), "a charset parameter is ignored");
        assert_eq!(on(&[("content-type", "text/plain")], &valid).await, (StatusCode::OK, OK.to_owned()), "a string body is no hook");
        for headers in [&[][..], &[("content-type", "application/xml")][..], &[("content-type", "not a type")][..]] {
            let (status, text) = on(headers, &valid).await;
            assert_eq!(status.as_u16(), 415, "{headers:?}");
            assert!(text.contains("FST_ERR_CTP_INVALID_MEDIA_TYPE"), "{text}");
        }
        let huge = format!(r#"{{"pad":"{}"}}"#, "x".repeat(REFERENCE_BODY_LIMIT));
        let (status, text) = on(&JSON, &huge).await;
        assert_eq!(status.as_u16(), 413);
        assert!(text.contains(r#""code":"FST_ERR_CTP_BODY_TOO_LARGE""#) && text.contains(r#""error":"Payload Too Large""#), "{text}");
        let (status, _) =
            on(&[("content-type", "application/json"), ("content-length", &(REFERENCE_BODY_LIMIT + 1).to_string())], "{}").await;
        assert_eq!(status.as_u16(), 413, "a declared length over the limit is refused before the body is read");
        let (status, _) = on(
            &JSON,
            &format!(
                r#"{{"sessionId":"s1","token":"tok1","hook":{{"hook_event_name":"Stop"}},"pad":"{}"}}"#,
                "x".repeat(REFERENCE_BODY_LIMIT - 200)
            ),
        )
        .await;
        assert_eq!(status.as_u16(), 200, "a body just under the limit is read");
        assert_eq!(tokens.asked.load(Ordering::SeqCst), 2, "only the two well-formed hooks reached the token check");
    }

    #[tokio::test]
    async fn a_real_hook_is_queued_whatever_its_text_spells_and_only_a_poisoned_key_is_refused() {
        let tokens = tokens();
        let ingress = HookIngress::new(tokens.clone(), Recorder::new());
        let (_fixture, router) = router(&ingress);
        let wrap = |hook: &str| format!(r#"{{"sessionId":"s1","token":"tok1","hook":{hook}}}"#);
        let accepted = [
            r#"{"hook_event_name":"UserPromptSubmit","prompt":"__proto__"}"#,
            r#"{"hook_event_name":"PreToolUse","tool_name":"Grep","tool_input":{"pattern":"__proto__"}}"#,
            r#"{"hook_event_name":"UserPromptSubmit","prompt":"half a pair \ud83d"}"#,
            r#"{"hook_event_name":"PostToolUse","tool_response":{"n":1e400}}"#,
        ];
        for hook in accepted {
            assert_eq!(post(&router, &wrap(hook), Some(LOOPBACK)).await, (StatusCode::OK, OK.to_owned()), "{hook}");
        }
        let (status, text) = post(&router, &format!("\u{feff}{}", wrap(r#"{"hook_event_name":"Stop"}"#)), Some(LOOPBACK)).await;
        assert_eq!((status, text.as_str()), (StatusCode::OK, OK), "a byte order mark is skipped");
        let queued: Vec<Value> = std::iter::from_fn(|| ingress.queue.pop()).map(|e| e.hook).collect();
        assert_eq!(queued.len(), 5);
        assert_eq!(queued[0]["prompt"], "__proto__");
        assert_eq!(queued[1]["tool_input"]["pattern"], "__proto__");
        assert_eq!(queued[2]["prompt"], "half a pair \u{fffd}");
        assert_eq!(queued[3]["tool_response"]["n"], Value::Null);
        assert_eq!(tokens.asked.load(Ordering::SeqCst), 5);

        for poisoned in [
            r#"{"hook_event_name":"PreToolUse","tool_input":{"constructor":{"prototype":1}}}"#,
            r#"{"hook_event_name":"Stop","__proto__":1}"#,
        ] {
            let (status, text) = post(&router, &wrap(poisoned), Some(LOOPBACK)).await;
            assert_eq!(status.as_u16(), 400, "{poisoned}");
            assert!(text.contains("FST_ERR_CTP_INVALID_JSON_BODY"), "{text}");
        }
        assert_eq!(tokens.asked.load(Ordering::SeqCst), 5, "a refused body never reaches the token check");
    }

    /// `Infinity` is truthy in the reference's `body.sessionId && body.hook`, so a `sessionId` of `1e400` reaches the token check and is refused
    /// as no session; a `0` is falsy and answered ok without one. An overflowing `hook` is still delivered, as the `null` `JSON.stringify` yields.
    #[tokio::test]
    async fn a_number_too_large_for_a_double_is_truthy_so_a_session_id_of_one_is_forbidden_not_ignored() {
        let tokens = tokens();
        let ingress = HookIngress::new(tokens.clone(), Recorder::new());
        let (_fixture, router) = router(&ingress);
        let forbidden = (StatusCode::FORBIDDEN, "forbidden".to_owned());
        for body in [
            r#"{"sessionId":1e400,"token":"tok1","hook":{"hook_event_name":"Stop"}}"#,
            r#"{"sessionId":-1e400,"token":"tok1","hook":{"hook_event_name":"Stop"}}"#,
            r#"{"sessionId":"s1","token":1e400,"hook":{"hook_event_name":"Stop"}}"#,
            r#"{"sessionId":5,"token":"tok1","hook":{"hook_event_name":"Stop"}}"#,
        ] {
            assert_eq!(post(&router, body, Some(LOOPBACK)).await, forbidden, "{body}");
        }
        for body in [r#"{"sessionId":0,"token":"tok1","hook":{"hook_event_name":"Stop"}}"#, r#"{"sessionId":"s1","token":"tok1","hook":0}"#]
        {
            assert_eq!(post(&router, body, Some(LOOPBACK)).await, (StatusCode::OK, OK.to_owned()), "{body}");
        }
        assert_eq!(tokens.asked.load(Ordering::SeqCst), 0, "none of those named a string session and token");
        let body = r#"{"sessionId":"s1","token":"tok1","hook":1e400}"#;
        assert_eq!(post(&router, body, Some(LOOPBACK)).await, (StatusCode::OK, OK.to_owned()));
        assert_eq!(tokens.asked.load(Ordering::SeqCst), 1);
        let queued: Vec<Value> = std::iter::from_fn(|| ingress.queue.pop()).map(|e| e.hook).collect();
        assert_eq!(queued, vec![Value::Null], "the hook is delivered, as the null a stringify yields");
    }

    #[tokio::test]
    async fn the_hook_route_needs_no_loopback_secret_and_takes_a_valid_hook_without_one() {
        let ingress = ingress(&Recorder::new(), Limits::default());
        let (_fixture, router) = router(&ingress);
        let (status, _) = send(&router, "POST", "/internal/hook", &JSON, &hook_body("s2", "tok2", "SubagentStart"), Some(LOOPBACK)).await;
        assert_eq!(status.as_u16(), 200);
        assert_eq!(ingress.discard(), Discarded { hooks: 1, never_dropped: 1 });
    }
}
