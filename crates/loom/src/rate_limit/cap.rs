//! What one usage-limit cap does: decide, persist the loop breaker, arm the account record, then park the session or bail its episode. TS:
//! `handleRateLimitedCap` (`orchestration/rate-limit-cap.ts`) and the `onRateLimited` wiring in `index.ts`.

use std::io;
use std::sync::Arc;

use loom_contract::config::{resolve_config, EnvLayer};
use loom_contract::number::js_json_round_trip;
use loom_engine::{ClaudeUsageFile, RecordError};
use loom_store::{EventInput, Store, StoreError};
use serde_json::{Map, Value};

use super::decide::{decide_rate_limit_park, ParkDecision, UsageStatusSource};
use super::{bail_episode, rate_limit_config, RateLimitHost};

/// What the hook said about the cap, and which detector saw it.
#[derive(Clone, Debug, PartialEq)]
pub struct CapDetail {
    pub resets_at_seconds: Option<f64>,
    pub kind: Option<String>,
    pub detector: &'static str,
}

pub struct CapHandler<H: RateLimitHost> {
    store: Store,
    host: H,
    usage: Arc<ClaudeUsageFile>,
    status: Arc<dyn UsageStatusSource>,
    layer: EnvLayer,
}

/// One retry of a failed write or of a record that could not be read just now (a transient sharing violation clears, and giving up on the first would
/// lose the hit; a directory or oversize block whose replacement fails is classed `Unreadable` and so retried too), never of a link, which stays a link, nor of a refused home, which stays swapped, and never a second retry. A record that still cannot be read holds the account.
fn record_with_one_retry(mut attempt: impl FnMut() -> Result<Option<i64>, RecordError>) -> Result<Option<i64>, RecordError> {
    match attempt() {
        Err(RecordError::Write(_) | RecordError::Unreadable(_)) => attempt(),
        other => other,
    }
}

/// Arms the account record on the blocking pool.
async fn arm_record(usage: &Arc<ClaudeUsageFile>, now_ms: i64, reset: Option<f64>) -> Result<Option<i64>, RecordError> {
    let file = Arc::clone(usage);
    tokio::task::spawn_blocking(move || record_with_one_retry(|| file.record(now_ms, reset)))
        .await
        .unwrap_or_else(|error| Err(RecordError::Write(io::Error::other(error))))
}

/// `usage_latch_armed`'s detail. An absent member is omitted, never `null`; a reset serialises as a JS number (an integer when whole). A failed
/// record names its bounded class (`recordFailed`) and carries no merged reset: the record holds whatever it held.
fn armed_detail(global_resets_at_seconds: Option<f64>, armed: &Result<Option<i64>, RecordError>) -> Value {
    let mut detail = Map::new();
    if let Some(seconds) = global_resets_at_seconds {
        detail.insert("resetsAtSeconds".to_owned(), js_json_round_trip(&Value::from(seconds)));
    }
    match armed {
        Ok(Some(merged)) => {
            detail.insert("mergedResetsAtSeconds".to_owned(), Value::from(*merged));
        }
        Ok(None) => {}
        Err(error) => {
            detail.insert("recordFailed".to_owned(), Value::from(error.label()));
        }
    }
    Value::Object(detail)
}

fn event(session_id: &str, kind: &str, detail: Value) -> EventInput {
    EventInput { manager_session_id: session_id.to_owned(), kind: kind.to_owned(), detail, ..EventInput::default() }
}

#[cfg(test)]
mod tests;

impl<H: RateLimitHost> CapHandler<H> {
    /// The decision for one cap, and the loop breaker's streak written for it: every store step the park needs before it can be written. The grace is
    /// the resolved `deadlineAfterResetMs`, which the park's deadline floor needs.
    async fn decide(&self, session_id: &str, detail: &CapDetail, now_ms: i64) -> Result<(ParkDecision, f64), StoreError> {
        let rl = rate_limit_config(&self.store, &self.layer).await?;
        let prev = self.store.session_loop_breaker_state(session_id.to_owned()).await?;
        let decision = decide_rate_limit_park(
            detail.resets_at_seconds,
            detail.kind.as_deref(),
            self.status.status().as_ref(),
            prev.as_ref().map_or(0, |state| state.recap_count),
            prev.as_ref().and_then(|state| state.last_resumed_at.as_deref()),
            now_ms as f64,
            &rl,
        );
        self.store.session_set_loop_breaker_state(session_id.to_owned(), Some(decision.last_cap_at.clone()), decision.recap_count).await?;
        Ok((decision, rl.deadline_after_reset_ms.0))
    }

    /// A store that cannot be read or written must not leave the spawn gate blind to a capped account: the record is armed from the hook's own reset and
    /// the platform defaults, with no breaker state. The audit event is filed if the store lets it be.
    async fn arm_without_the_store(&self, session_id: &str, detail: &CapDetail, now_ms: i64) {
        let defaults = resolve_config(None, None, &self.layer).platform.rate_limit;
        let fallback = decide_rate_limit_park(detail.resets_at_seconds, detail.kind.as_deref(), None, 0, None, now_ms as f64, &defaults);
        let armed = arm_record(&self.usage, now_ms, fallback.global_resets_at_seconds).await;
        if let Err(error) = &armed {
            tracing::error!(session = session_id, class = error.label(), %error, "[rate-limit] the usage record could not be armed after a store failure");
        }
        let filed =
            self.store.event_append(event(session_id, "usage_latch_armed", armed_detail(fallback.global_resets_at_seconds, &armed))).await;
        if let Err(error) = filed {
            tracing::error!(session = session_id, %error, "[rate-limit] the armed record's event was not filed after a store failure");
        }
    }

    pub fn new(store: Store, host: H, usage: Arc<ClaudeUsageFile>, status: Arc<dyn UsageStatusSource>, layer: EnvLayer) -> Self {
        Self { store, host, usage, status, layer }
    }

    /// `now_ms` is read once by the caller: the account record's hit and the session's own cap instant come from this one instant, which the
    /// compare-and-clear's own-hit rule depends on. The record is armed on EVERY cap, a bail included, before the bail returns: a bailed episode must
    /// not leave the spawn gate blind to a capped account. A failed record never skips the park.
    pub async fn handle(&self, session_id: &str, detail: &CapDetail, now_ms: i64) -> Result<(), StoreError> {
        let (decision, grace_ms) = match self.decide(session_id, detail, now_ms).await {
            Ok(decided) => decided,
            Err(error) => {
                self.arm_without_the_store(session_id, detail, now_ms).await;
                return Err(error);
            }
        };

        let armed = arm_record(&self.usage, now_ms, decision.global_resets_at_seconds).await;
        if let Err(error) = &armed {
            tracing::error!(session = session_id, class = error.label(), kind = ?error.kind(), %error, "[rate-limit] the usage record could not be armed; the session is parked all the same");
        }
        self.store.event_append(event(session_id, "usage_latch_armed", armed_detail(decision.global_resets_at_seconds, &armed))).await?;

        let resets = decision.resolved_resets_at_seconds.map_or_else(|| "none".to_owned(), |seconds| seconds.to_string());
        let (source, type_label) = (decision.source.as_str(), &decision.type_label);
        if decision.bail {
            let message = format!("usage-limit loop breaker: {} consecutive quick re-caps — auto-resume abandoned", decision.recap_count);
            let reason = Map::from_iter([("reason".to_owned(), Value::from("loop_breaker"))]);
            bail_episode(&self.store, &self.host, session_id, &message, reason).await?;
            tracing::info!(
                "[rate-limit] {session_id} resetsAtSeconds={resets} source={source} type={type_label} loopBreaker=bail recapCount={}",
                decision.recap_count
            );
            return Ok(());
        }

        let (Some(until), Some(candidate)) = (decision.until.clone(), decision.deadline.clone()) else {
            return Ok(());
        };
        let last_error = format!("usage limit — resumes {until}");
        self.store.session_set_rate_limited_until(session_id.to_owned(), Some(until.clone()), Some(last_error)).await?;
        let deadline = self
            .store
            .session_arm_rate_limit_deadline(session_id.to_owned(), candidate.clone(), Some(until.clone()), grace_ms)
            .await?
            .unwrap_or(candidate);
        let tripped = decision
            .backoff_ms
            .map(|backoff| format!(" loopBreaker=tripped recapCount={} backoffMs={backoff}", decision.recap_count))
            .unwrap_or_default();
        tracing::info!("[rate-limit] {session_id} resetsAtSeconds={resets} source={source} type={type_label}{tripped}");
        let parked = Map::from_iter([
            ("until".to_owned(), Value::from(until)),
            ("deadline".to_owned(), Value::from(deadline)),
            ("detector".to_owned(), Value::from(detail.detector)),
        ]);
        self.store.event_append(event(session_id, "session_rate_limited", Value::Object(parked))).await?;
        Ok(())
    }
}
