//! The jittered pause before the one whole-call retry of the trust-config write. TS: `ENSURE_TRUSTED_RETRY_MIN_MS` / `_MAX_MS` and the
//! `jitterMs` computed in `ensureTrustedResilient` (pty/claude-config.ts:647-678). The TS draws a real number in [150, 400); this is whole
//! milliseconds in [150, 400], both ends reachable, so the bound is the same to a millisecond.

use std::time::Duration;

pub const TRUST_RETRY_MIN_MS: u64 = 150;
pub const TRUST_RETRY_MAX_MS: u64 = 400;

/// Maps any `entropy` onto the pause range. The caller supplies the randomness, so the range is testable and this stays pure.
pub fn trust_retry_pause_ms(entropy: u64) -> u64 {
    TRUST_RETRY_MIN_MS + entropy % (TRUST_RETRY_MAX_MS - TRUST_RETRY_MIN_MS + 1)
}

/// Where the pause's randomness and its sleep come from. The sleep runs on the prepare step's blocking thread, never on the async runtime.
pub struct TrustPause {
    pub entropy: Box<dyn Fn() -> u64 + Send + Sync>,
    pub sleep: Box<dyn Fn(Duration) + Send + Sync>,
}

impl TrustPause {
    pub fn system() -> Self {
        TrustPause { entropy: Box::new(|| uuid::Uuid::new_v4().as_u64_pair().0), sleep: Box::new(sleep_blocking) }
    }

    pub fn pause(&self) {
        (self.sleep)(Duration::from_millis(trust_retry_pause_ms((self.entropy)())));
    }
}

#[expect(clippy::disallowed_methods, reason = "the pause runs on the prepare step's blocking thread")]
fn sleep_blocking(duration: Duration) {
    std::thread::sleep(duration);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pause_reaches_both_bounds_and_never_leaves_them() {
        assert_eq!(trust_retry_pause_ms(0), 150);
        assert_eq!(trust_retry_pause_ms(250), 400);
        assert_eq!(trust_retry_pause_ms(251), 150, "wraps to the low bound");
        for entropy in (0..10_000).chain([u64::MAX - 1, u64::MAX]) {
            assert!((150..=400).contains(&trust_retry_pause_ms(entropy)), "{entropy}");
        }
    }

    #[test]
    fn every_pause_in_the_range_is_reachable() {
        let seen: std::collections::BTreeSet<u64> = (0..251).map(trust_retry_pause_ms).collect();
        assert_eq!((seen.len(), seen.first().copied(), seen.last().copied()), (251, Some(150), Some(400)));
    }
}
