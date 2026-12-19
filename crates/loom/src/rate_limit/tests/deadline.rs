//! A park's give-up deadline is never before its own `until + grace`: the clamp, over the real cap handler, the real watcher and a real store, on an
//! injected clock. Ported from primary's `usage-limit-deadline-after-until.mjs` (S1, S1b, S2, S3, S3b, H, K; S3b and K's stored and pure halves are
//! the store tests in `session_limits/tests.rs`) and from the loop-breaker replay of `rate-limit-loop-breaker-e2e-replay.mjs`.
//! @decision 39df0ffa — see `docs/decisions/39df0ffa-rate-limit-deadline-floor-and-late-resume.md`.

use loom_contract::config::{resolve_config, RateLimitConfig};
use serde_json::Value;

use super::cap::{cap, handler, plant, seconds};
use super::*;

pub(super) const MIN: i64 = 60_000;
pub(super) const H: i64 = 60 * MIN;
/// 2030-01-01T00:00:00Z: the clock these tests inject, far from the real one the watcher stamps its resume with.
const T0: i64 = 1_893_456_000_000;

pub(super) fn at(ms: i64) -> i64 {
    T0 + ms
}

pub(super) fn iso(ms: i64) -> String {
    iso_from_millis(ms)
}

#[derive(Debug, PartialEq)]
pub(super) struct State {
    pub until: Option<String>,
    pub deadline: Option<String>,
    pub bailed: bool,
}

/// One session's episode, driven by hand: every cap and every tick is handed its instant.
pub(super) struct Episode {
    pub fx: Fixture,
    pub cfg: RateLimitConfig,
}

impl Episode {
    /// `rate_limit` overrides the platform's `rateLimit` block (`Null` for the defaults).
    pub async fn new(tag: &str, rate_limit: Value) -> Self {
        let fx = Fixture::new(tag).await;
        if !rate_limit.is_null() {
            fx.store
                .platform_config_replace("human".into(), move |_, _| Ok::<_, String>(json!({ "rateLimit": rate_limit })))
                .await
                .unwrap();
        }
        let (_, typed) = fx.store.platform_config_view().await.unwrap();
        let cfg = resolve_config(None, Some(&typed), &EnvLayer::default()).platform.rate_limit;
        Self { fx, cfg }
    }

    pub async fn plant(&self, id: &str) {
        plant(&self.fx, &[id]).await;
    }

    /// A cap at `now`, whose hook reported a reset at `reset_ms` (absent: none).
    pub async fn cap(&self, id: &str, reset_ms: Option<i64>, now: i64) {
        handler(&self.fx).handle(id, &cap(reset_ms.map(seconds)), now).await.unwrap();
    }

    pub async fn tick(&self, now: i64) -> TickReport {
        self.fx.watcher().tick(now as f64).await.unwrap()
    }

    /// The watcher stamps a resume with the real clock; the loop breaker reads it against the injected one.
    pub async fn stamp(&self, id: &str, now: i64) {
        self.fx.store.session_record_rate_limit_resume(id.to_owned(), iso(now)).await.unwrap();
    }

    pub async fn state(&self, id: &str) -> State {
        let session = row(&self.fx.store, id).await;
        State { until: session.rate_limited_until, deadline: session.rate_limit_deadline, bailed: session.rate_limit_bailed_at.is_some() }
    }

    pub fn resumed(&self) -> usize {
        self.fx.host.resumed.lock().unwrap().len()
    }

    /// The detail of every `rate_limit_resumed` event, oldest first.
    pub async fn resumed_details(&self, id: &str) -> Vec<Value> {
        let all = events(&self.fx.store, "rate_limit_resumed").await;
        all.into_iter().filter(|event| event.manager_session_id == id).filter_map(|event| event.detail).collect()
    }
}

pub(super) fn ms_of(iso_text: &str) -> i64 {
    loom_contract::iso_date::parse_iso_ms(iso_text).unwrap() as i64
}

/// S1: a reset buffer longer than the grace used to put the deadline before `until`.
#[tokio::test]
async fn s1_a_reset_buffer_longer_than_the_grace_resumes_the_park_and_never_bails_it() {
    let ep = Episode::new("dl-s1", json!({ "resetBufferMs": 600_000, "deadlineAfterResetMs": 60_000 })).await;
    ep.plant("s1").await;
    let reset = at(H);
    ep.cap("s1", Some(reset), at(0)).await;
    let parked = ep.state("s1").await;
    assert_eq!(parked.until, Some(iso(reset + 600_000)), "until = reset + 600s");
    assert!(
        ms_of(parked.deadline.as_deref().unwrap()) >= ms_of(parked.until.as_deref().unwrap()) + 60_000,
        "deadline >= until + grace: {parked:?}"
    );
    assert_eq!(ep.tick(reset + 61_000).await, TickReport::default(), "past the old deadline (reset + 60s), before until: nothing happens");
    let waiting = ep.state("s1").await;
    assert!(waiting.until.is_some() && !waiting.bailed && ep.resumed() == 0);
    assert_eq!(ep.tick(reset + 601_000).await.resumed, ["s1"], "at until: resumed, never bailed");
    assert!(!ep.state("s1").await.bailed);
}

/// S1b: the same inversion in the no-reset shape (a long backoff against a short no-reset horizon).
#[tokio::test]
async fn s1b_a_no_reset_backoff_longer_than_the_no_reset_horizon_resumes_the_park_and_never_bails_it() {
    let ep = Episode::new("dl-s1b", json!({ "defaultBackoffMs": 24 * H, "deadlineNoResetMs": 10 * MIN })).await;
    ep.plant("s1b").await;
    ep.cap("s1b", None, at(0)).await;
    assert_eq!(ep.tick(at(11 * MIN)).await, TickReport::default(), "past the old 10 min deadline");
    let waiting = ep.state("s1b").await;
    assert!(!waiting.bailed && waiting.until.is_some());
    assert_eq!(ep.tick(at(24 * H + 1000)).await.resumed, ["s1b"]);
    assert!(!ep.state("s1b").await.bailed);
}

/// S2: the loop breaker's backoff pushes `until` past the first cap's deadline.
#[tokio::test]
async fn s2_a_tripped_backoff_past_the_first_deadline_is_resumed_not_bailed() {
    let ep = Episode::new("dl-s2", Value::Null).await;
    ep.plant("s2").await;
    let first_reset = at(5 * MIN);
    ep.cap("s2", Some(first_reset), at(0)).await;
    let first = ep.state("s2").await;
    let grace = ep.cfg.deadline_after_reset_ms.0 as i64;
    let buffer = ep.cfg.reset_buffer_ms.0 as i64;
    assert_eq!(first.deadline, Some(iso(first_reset + buffer + grace)), "first cap: deadline = until + grace");
    let resumed_at = first_reset + buffer + 1000;
    assert_eq!(ep.tick(resumed_at).await.resumed, ["s2"]);
    ep.stamp("s2", resumed_at).await;
    let recap = resumed_at + 49_000;
    ep.cap("s2", None, recap).await;
    let backoff_park = ep.state("s2").await;
    let backoff = ep.cfg.loop_breaker_backoff_base_ms.0 as i64;
    assert_eq!(backoff_park.until, Some(iso(recap + backoff)), "a quick re-cap parks for the backoff, with no reset");
    assert!(ms_of(backoff_park.until.as_deref().unwrap()) > ms_of(first.deadline.as_deref().unwrap()), "past the first deadline");
    assert_eq!(
        ep.tick(ms_of(first.deadline.as_deref().unwrap()) + 1000).await,
        TickReport::default(),
        "just past the ORIGINAL deadline, before until"
    );
    assert!(!ep.state("s2").await.bailed);
    assert_eq!(ep.tick(ms_of(backoff_park.until.as_deref().unwrap()) + 1000).await.resumed, ["s2"]);
    assert!(!ep.state("s2").await.bailed);
}

/// S3: a re-cap with a later reset keeps the first-armed deadline only as far as `until + grace` allows; H: a resumed turn that never finishes still bails.
#[tokio::test]
async fn s3_a_re_cap_with_a_later_reset_raises_the_deadline_and_records_the_stored_one_and_h_a_hung_turn_still_bails() {
    let ep = Episode::new("dl-s3", Value::Null).await;
    ep.plant("s3").await;
    let (reset_1, reset_2) = (at(H), at(3 * H));
    ep.cap("s3", Some(reset_1), at(0)).await;
    let first_deadline = ep.state("s3").await.deadline.unwrap();
    let resumed_at = reset_1 + 11_000;
    assert_eq!(ep.tick(resumed_at).await.resumed, ["s3"]);
    ep.stamp("s3", resumed_at).await;
    ep.cap("s3", Some(reset_2), at(H + 10 * MIN)).await;
    let parked = ep.state("s3").await;
    let until = iso(reset_2 + ep.cfg.reset_buffer_ms.0 as i64);
    assert_eq!(parked.until.as_deref(), Some(until.as_str()), "the re-cap parks until the LATER reset");
    let deadline = parked.deadline.clone().unwrap();
    assert!(ms_of(&deadline) > ms_of(&first_deadline), "the earlier deadline was raised, not kept as it was");
    assert!(ms_of(&deadline) >= ms_of(&until) + ep.cfg.deadline_after_reset_ms.0 as i64);
    let limited = events(&ep.fx.store, "session_rate_limited").await;
    let recorded: Vec<_> = limited.iter().map(|event| event.detail.as_ref().unwrap()["deadline"].as_str().unwrap().to_owned()).collect();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[1], deadline, "the re-cap's event records the STORED (clamped) deadline, not the candidate");
    assert_eq!(ep.tick(ms_of(&first_deadline) + 1000).await, TickReport::default(), "past the first deadline, before the later reset");
    assert!(!ep.state("s3").await.bailed);
    assert_eq!(ep.tick(reset_2 + 11_000).await.resumed, ["s3"], "at the later reset: resumed");
    assert!(!ep.state("s3").await.bailed);

    ep.fx.host.busy(&["s3"]);
    let hung_deadline = ms_of(ep.state("s3").await.deadline.as_deref().unwrap());
    assert_eq!(ep.tick(hung_deadline - 1000).await, TickReport::default(), "H: busy before the deadline is not bailed yet");
    assert_eq!(ep.tick(hung_deadline + 1000).await.bailed, ["s3"], "H: busy past until + grace is bailed (fail closed)");
    let bailed = ep.state("s3").await;
    assert!(bailed.bailed && bailed.deadline.is_none());
}

/// S3b: the spawn-park writer shape. Rust has no such producer yet; the store writer is what one would call, so the shape is pinned there and its
/// effect on the watcher here.
#[tokio::test]
async fn s3b_a_later_resume_at_armed_through_the_store_raises_an_earlier_deadline_and_the_watcher_does_not_bail_before_it() {
    let ep = Episode::new("dl-s3b", Value::Null).await;
    ep.plant("s3b").await;
    let store = &ep.fx.store;
    let later_until = iso(at(2 * H));
    store.session_set_rate_limited_until("s3b".into(), Some(later_until.clone()), None).await.unwrap();
    let grace = 30.0 * MIN as f64;
    store.session_arm_rate_limit_deadline("s3b".into(), iso(at(30 * MIN)), None, grace).await.unwrap();
    store.session_arm_rate_limit_deadline("s3b".into(), iso(at(6 * H)), Some(later_until), grace).await.unwrap();
    assert_eq!(ep.state("s3b").await.deadline, Some(iso(at(2 * H + 30 * MIN))));
    assert_eq!(ep.tick(at(H)).await, TickReport::default());
    assert!(!ep.state("s3b").await.bailed, "not bailed before the resume-at");
}

/// The hook-reset replay: every cap reports a reset a short way out. The deadline armed by the first cap (reset + a one-minute grace) is far before the
/// escalating backoff's `until`; a tick landing between the two must not bail the park, so the loop breaker, not the watcher's deadline, ends the
/// episode, at `maxRecaps + 1` caps.
#[tokio::test]
async fn the_hook_reset_replay_is_ended_by_the_loop_breaker_at_max_recaps_plus_one_caps() {
    let ep = Episode::new("dl-replay", json!({ "deadlineAfterResetMs": 60_000 })).await;
    ep.plant("w").await;
    let max_recaps = ep.cfg.loop_breaker_max_recaps.0 as usize;
    let mut now = at(0);
    let mut caps = 0;
    while !ep.state("w").await.bailed && caps <= max_recaps + 2 {
        ep.cap("w", Some(now + MIN), now).await;
        caps += 1;
        let parked = ep.state("w").await;
        let Some(until) = parked.until.as_deref().map(ms_of) else { break };
        assert_eq!(
            ep.tick(until - 1000).await,
            TickReport::default(),
            "cap {caps}: before until the watcher's deadline must not bail the park"
        );
        now = until + 1000;
        assert_eq!(ep.tick(now).await.resumed, ["w"], "cap {caps}: resumed at until");
        ep.stamp("w", now).await;
        now += MIN;
    }
    assert_eq!(caps, max_recaps + 1, "bailed by the breaker at the cap after maxRecaps quick re-caps");
    let bailed = events(&ep.fx.store, "rate_limit_bailed").await;
    assert_eq!(bailed.len(), 1);
    assert_eq!(bailed[0].detail.as_ref().unwrap()["reason"], "loop_breaker", "not the watcher deadline");
}
