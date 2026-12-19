//! The remote-interface rate limiter: in memory (a restart resets it), consulted only for remote-class requests. Everything is driven by the
//! caller's clock, so no timer exists and a test advances time by hand. TS: gateway/remote-rate-limit.ts.
//!
//! Two kinds of control, both sliding windows: request caps (per VALID token, and per ip or one shared bucket for requests that did not
//! verify) and a failed-auth THROTTLE that answers 429, never a lock (decision 4cbbc343). A valid token meets only its own cap.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::IpAddr;
use std::time::Instant;

use loom_contract::config::RemoteRateLimit;

/// Where the limiter reads time. Milliseconds on any monotonic scale; only differences matter.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

pub struct SystemClock(Instant);

impl SystemClock {
    pub fn new() -> Self {
        Self(Instant::now())
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.0.elapsed().as_millis()).unwrap_or(u64::MAX)
    }
}

/// A hard ceiling on tracked keys per counter: a bound against an address spray, not a per-caller quota.
const DEFAULT_MAX_KEYS: usize = 10_000;
const WINDOW_MS: u64 = 60_000;
/// Failed token verifications a minute the trusted-proxy class tolerates before the failure path answers 429. A valid token is never subject to it.
const PROXY_FAILED_AUTH_PER_MIN: f64 = 30.0;

struct Entry {
    touched: u64,
    hits: VecDeque<u64>,
}

/// A per-key sliding-window counter. A hit counts while it is newer than `now - window`. Bounded by `max_keys`: a new key evicts the least
/// recently touched one, which FAILS OPEN for that key (it starts a fresh window). That is the safe direction: the alternatives are unbounded
/// memory, or refusing new keys once full, which would let a spray lock legitimate callers out.
pub struct SlidingWindow {
    window_ms: u64,
    max_keys: usize,
    touches: u64,
    entries: HashMap<String, Entry>,
    by_touch: BTreeMap<u64, String>,
}

impl SlidingWindow {
    pub fn new(window_ms: u64) -> Self {
        Self::with_max_keys(window_ms, DEFAULT_MAX_KEYS)
    }

    pub fn with_max_keys(window_ms: u64, max_keys: usize) -> Self {
        Self { window_ms, max_keys, touches: 0, entries: HashMap::new(), by_touch: BTreeMap::new() }
    }

    /// `true` = allowed and recorded; `false` = the key already has `limit` hits in the window. A refused call records nothing.
    pub fn allow(&mut self, key: &str, limit: f64, now_ms: u64) -> bool {
        let start = i128::from(now_ms) - i128::from(self.window_ms);
        let mut hits = self.entries.remove(key).map_or_else(VecDeque::new, |e| {
            self.by_touch.remove(&e.touched);
            e.hits
        });
        hits.retain(|t| i128::from(*t) > start);
        let allowed = (hits.len() as f64) < limit;
        if allowed {
            hits.push_back(now_ms);
        }
        if !hits.is_empty() {
            self.touches += 1;
            self.by_touch.insert(self.touches, key.to_owned());
            self.entries.insert(key.to_owned(), Entry { touched: self.touches, hits });
        }
        while self.entries.len() > self.max_keys {
            let Some((_, oldest)) = self.by_touch.pop_first() else { break };
            self.entries.remove(&oldest);
        }
        allowed
    }

    /// Milliseconds until the key's oldest hit leaves the window, i.e. until a refused call would next succeed. 0 for an unknown key. Read-only.
    pub fn retry_after_ms(&self, key: &str, now_ms: u64) -> u64 {
        let Some(oldest) = self.entries.get(key).and_then(|e| e.hits.front()) else { return 0 };
        self.window_ms.saturating_sub(now_ms.saturating_sub(*oldest))
    }
}

/// The rate-limit key for a peer: an IPv4-mapped IPv6 address folds to its IPv4 form and any other IPv6 address to its /64, because one
/// subscriber is normally handed a whole /64 and keying on the full address would give one party unlimited keys (and unlimited fresh windows).
/// An undeterminable peer is the empty key.
pub fn rate_limit_key_for_ip(ip: Option<IpAddr>) -> String {
    match ip {
        None => String::new(),
        Some(IpAddr::V4(a)) => a.to_string(),
        Some(IpAddr::V6(a)) => match a.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => {
                let s = a.segments();
                format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
            }
        },
    }
}

/// The bucket a refusal came from, for its `Retry-After`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bucket {
    Ip,
    Token,
    ProxyPreAuth,
    ProxyFailed,
    IpFailed,
}

pub struct RemoteRateLimiter {
    per_ip_per_min: f64,
    per_token_per_min: f64,
    fail_attempts: f64,
    ip: SlidingWindow,
    token: SlidingWindow,
    proxy_pre_auth: SlidingWindow,
    proxy_failed: SlidingWindow,
    ip_failed: SlidingWindow,
}

impl RemoteRateLimiter {
    /// `lockoutMs` is accepted in the config for compatibility and unused: no hard lock exists.
    pub fn new(policy: &RemoteRateLimit) -> Self {
        let fail_window = policy.auth_fail_lockout.window_ms.0;
        Self {
            per_ip_per_min: policy.per_ip_per_min.0,
            per_token_per_min: policy.per_token_per_min.0,
            fail_attempts: policy.auth_fail_lockout.max_attempts.0,
            ip: SlidingWindow::new(WINDOW_MS),
            token: SlidingWindow::new(WINDOW_MS),
            proxy_pre_auth: SlidingWindow::new(WINDOW_MS),
            proxy_failed: SlidingWindow::new(WINDOW_MS),
            // `as` saturates and turns a NaN into 0
            ip_failed: SlidingWindow::new(fail_window as u64),
        }
    }

    /// The per-ip cap for a request whose token did NOT verify. A valid token never touches an ip bucket (verify first), so a guesser sharing
    /// the owner's ip cannot exhaust the owner's budget.
    pub fn allow_ip_pre_auth(&mut self, ip: &str, now_ms: u64) -> bool {
        self.ip.allow(ip, self.per_ip_per_min, now_ms)
    }

    /// Throttle (429), never a lock, a PRESENTED but invalid credential per ip. A success deliberately does not reset it: on a shared ip that
    /// would let the owner's success wipe a guesser's count.
    pub fn allow_ip_failed_auth(&mut self, ip: &str, now_ms: u64) -> bool {
        self.ip_failed.allow(ip, self.fail_attempts, now_ms)
    }

    /// The per-token cap, keyed on the verified token id. Call only AFTER the token verified.
    pub fn allow_token(&mut self, token_id: &str, now_ms: u64) -> bool {
        self.token.allow(token_id, self.per_token_per_min, now_ms)
    }

    /// One shared cap over every unauthenticated request on the proxy class, whose callers all share one local socket address.
    pub fn allow_proxy_pre_auth(&mut self, now_ms: u64) -> bool {
        self.proxy_pre_auth.allow("", self.per_ip_per_min, now_ms)
    }

    pub fn allow_proxy_failed_auth(&mut self, now_ms: u64) -> bool {
        self.proxy_failed.allow("", PROXY_FAILED_AUTH_PER_MIN, now_ms)
    }

    /// Whole seconds, at least 1, until the bucket next frees a slot for `key` (ignored for the shared proxy buckets).
    pub fn retry_after_secs(&self, bucket: Bucket, key: &str, now_ms: u64) -> u64 {
        let ms = match bucket {
            Bucket::Ip => self.ip.retry_after_ms(key, now_ms),
            Bucket::Token => self.token.retry_after_ms(key, now_ms),
            Bucket::ProxyPreAuth => self.proxy_pre_auth.retry_after_ms("", now_ms),
            Bucket::ProxyFailed => self.proxy_failed.retry_after_ms("", now_ms),
            Bucket::IpFailed => self.ip_failed.retry_after_ms(key, now_ms),
        };
        ms.div_ceil(1000).max(1)
    }
}

/// A clock a test moves by hand.
#[cfg(test)]
pub(crate) struct ManualClock(std::sync::atomic::AtomicU64);

#[cfg(test)]
impl ManualClock {
    pub fn new() -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self(std::sync::atomic::AtomicU64::new(0)))
    }

    pub fn set(&self, ms: u64) {
        self.0.store(ms, std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(test)]
impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use loom_contract::config::{AuthFailLockout, RemoteRateLimit};
    use loom_contract::number::JsNumber;

    use super::*;

    fn policy(per_ip: f64, per_token: f64, attempts: f64, window_ms: f64) -> RemoteRateLimit {
        RemoteRateLimit {
            per_ip_per_min: JsNumber(per_ip),
            per_token_per_min: JsNumber(per_token),
            auth_fail_lockout: AuthFailLockout {
                max_attempts: JsNumber(attempts),
                window_ms: JsNumber(window_ms),
                lockout_ms: JsNumber(1.0),
            },
        }
    }

    #[test]
    fn a_window_refuses_past_the_limit_until_the_oldest_hit_leaves_and_the_edge_is_exact() {
        let mut w = SlidingWindow::new(60_000);
        for _ in 0..3 {
            assert!(w.allow("k", 3.0, 0));
        }
        assert!(!w.allow("k", 3.0, 0), "the fourth hit in the window");
        assert_eq!(w.retry_after_ms("k", 0), 60_000);
        assert!(!w.allow("k", 3.0, 59_999), "one millisecond before the oldest hit leaves");
        assert_eq!(w.retry_after_ms("k", 59_999), 1);
        assert!(w.allow("k", 3.0, 60_000), "a hit exactly one window old no longer counts");
        assert_eq!(w.retry_after_ms("nobody", 0), 0);
    }

    #[test]
    fn a_hit_at_time_zero_counts_while_the_clock_is_still_inside_the_first_window() {
        let mut w = SlidingWindow::new(60_000);
        assert!(w.allow("k", 1.0, 0));
        assert!(!w.allow("k", 1.0, 10), "the window start is negative here, and a hit at 0 is inside it");
    }

    #[test]
    fn a_refused_call_records_nothing_so_it_does_not_extend_the_window() {
        let mut w = SlidingWindow::new(1000);
        assert!(w.allow("k", 2.0, 0));
        assert!(w.allow("k", 2.0, 1));
        assert!(!w.allow("k", 2.0, 500));
        assert!(w.allow("k", 2.0, 1000), "the hit at 0 left; the refused one at 500 was never recorded");
    }

    #[test]
    fn a_fractional_limit_is_compared_as_a_number_like_the_reference() {
        let mut w = SlidingWindow::new(1000);
        assert!(w.allow("k", 1.5, 0) && w.allow("k", 1.5, 1));
        assert!(!w.allow("k", 1.5, 2));
        assert!(!w.allow("zero", 0.0, 0), "a limit of zero admits nothing");
    }

    #[test]
    fn the_key_cap_evicts_the_least_recently_touched_key_which_starts_a_fresh_window() {
        let mut w = SlidingWindow::with_max_keys(60_000, 2);
        assert!(w.allow("a", 1.0, 0) && w.allow("b", 1.0, 1));
        assert!(!w.allow("a", 1.0, 2), "touching a makes b the oldest");
        assert!(w.allow("c", 1.0, 3));
        assert_eq!(w.entries.len(), 2);
        assert!(w.allow("b", 1.0, 4), "b was evicted and fails open");
    }

    #[test]
    fn the_key_for_an_address_folds_mapped_ipv4_and_groups_ipv6_by_its_64() {
        let key = |s: &str| rate_limit_key_for_ip(Some(s.parse().unwrap()));
        assert_eq!(key("203.0.113.9"), "203.0.113.9");
        assert_eq!(key("::ffff:203.0.113.9"), "203.0.113.9");
        assert_eq!(key("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
        assert_eq!(key("2001:db8:1:2:ffff::1"), key("2001:db8:1:2::9"), "one /64 is one key");
        assert_ne!(key("2001:db8:1:3::1"), key("2001:db8:1:2::1"));
        assert_eq!(key("::1"), "0:0:0:0::/64");
        assert_eq!(rate_limit_key_for_ip(None), "");
    }

    #[test]
    fn each_bucket_counts_on_its_own_and_a_token_has_its_own_budget() {
        let mut l = RemoteRateLimiter::new(&policy(2.0, 3.0, 2.0, 1000.0));
        assert!(l.allow_ip_pre_auth("1.1.1.1", 0) && l.allow_ip_pre_auth("1.1.1.1", 0));
        assert!(!l.allow_ip_pre_auth("1.1.1.1", 0));
        assert!(l.allow_ip_pre_auth("2.2.2.2", 0), "another ip");
        for _ in 0..3 {
            assert!(l.allow_token("t1", 0), "a token is not counted against the ip bucket that is already full");
        }
        assert!(!l.allow_token("t1", 0));
        assert!(l.allow_token("t2", 0), "another token");
        assert!(l.allow_ip_failed_auth("1.1.1.1", 0) && l.allow_ip_failed_auth("1.1.1.1", 1));
        assert!(!l.allow_ip_failed_auth("1.1.1.1", 500));
        assert!(
            l.allow_ip_failed_auth("1.1.1.1", 1000),
            "the failure window is its own (1000 ms here), and the refused call at 500 was not recorded"
        );
        assert!(
            l.allow_ip_pre_auth("3.3.3.3", 0) && l.allow_ip_pre_auth("3.3.3.3", 0),
            "the failure counters never touched the request cap"
        );
    }

    #[test]
    fn the_proxy_class_shares_one_pre_auth_bucket_and_one_failure_bucket_of_thirty() {
        let mut l = RemoteRateLimiter::new(&policy(3.0, 3.0, 2.0, 1000.0));
        for _ in 0..3 {
            assert!(l.allow_proxy_pre_auth(0));
        }
        assert!(!l.allow_proxy_pre_auth(0));
        for _ in 0..30 {
            assert!(l.allow_proxy_failed_auth(0));
        }
        assert!(!l.allow_proxy_failed_auth(0));
        assert!(l.allow_proxy_failed_auth(60_000));
    }

    #[test]
    fn retry_after_is_whole_seconds_rounded_up_and_never_below_one() {
        let mut l = RemoteRateLimiter::new(&policy(1.0, 1.0, 1.0, 60_000.0));
        assert_eq!(l.retry_after_secs(Bucket::Token, "none", 0), 1, "no hits: the floor");
        assert!(l.allow_token("t", 0));
        assert_eq!(l.retry_after_secs(Bucket::Token, "t", 0), 60);
        assert_eq!(l.retry_after_secs(Bucket::Token, "t", 59_500), 1, "500 ms rounds up to a second");
        assert_eq!(l.retry_after_secs(Bucket::Token, "t", 58_999), 2);
        assert!(l.allow_ip_pre_auth("i", 0) && l.allow_ip_failed_auth("i", 0) && l.allow_proxy_pre_auth(0) && l.allow_proxy_failed_auth(0));
        for bucket in [Bucket::Ip, Bucket::IpFailed, Bucket::ProxyPreAuth, Bucket::ProxyFailed] {
            assert_eq!(l.retry_after_secs(bucket, "i", 0), 60, "{bucket:?}");
        }
    }

    #[test]
    fn a_manual_clock_is_read_back_as_set() {
        let c = ManualClock::new();
        assert_eq!(c.now_ms(), 0);
        c.set(42);
        assert_eq!(c.now_ms(), 42);
        assert!(SystemClock::new().now_ms() < 60_000);
    }
}
