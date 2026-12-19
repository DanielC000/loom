//! The one "abandon auto-resume" routine both bail sites share: the watcher's deadline give-up and, in card 4deac1f1, the loop breaker's trip.
//! TS: `bailRateLimitEpisode` (`orchestration/rate-limit-bail.ts`).
//!
//! It clears the park and the loop-breaker counters, marks the session bailed (the durable "needs a human" marker: the clear drops `rate_limited_until`,
//! so without it a bailed live session is unreachable from the UI and skipped by the clear-usage-hold cascade), records `rate_limit_bailed` and nudges
//! the owning parent. It deliberately never touches the host's in-memory rate-limited flag. @decision sha:6198ae6a — touching it was the critical bug
//! this routine's first version had.

use loom_store::{iso_now, EventInput, Store, StoreError};
use serde_json::{Map, Value};

use super::RateLimitHost;

/// `detail` is the event's detail; its `reason` (`"loop_breaker"`, else the watcher's deadline) names which mechanism bailed.
pub async fn bail_episode(
    store: &Store,
    host: &impl RateLimitHost,
    session_id: &str,
    last_error: &str,
    detail: Map<String, Value>,
) -> Result<(), StoreError> {
    store.session_set_rate_limited_until(session_id.to_owned(), None, Some(last_error.to_owned())).await?;
    store.session_clear_rate_limit_deadline(session_id.to_owned()).await?;
    store.session_clear_loop_breaker_state(session_id.to_owned()).await?;
    store.session_set_rate_limit_bailed_at(session_id.to_owned(), Some(iso_now())).await?;
    let loop_breaker = detail.get("reason").and_then(Value::as_str) == Some("loop_breaker");
    let event = EventInput {
        manager_session_id: session_id.to_owned(),
        kind: "rate_limit_bailed".to_owned(),
        detail: Value::Object(detail),
        ..EventInput::default()
    };
    store.event_append(event).await?;
    let (tag, mechanism) = if loop_breaker {
        ("rate-limit-loop-breaker", "the usage-limit loop breaker")
    } else {
        ("rate-limit-watcher-deadline", "the usage-limit watcher's give-up deadline")
    };
    let parent = store.session_get(session_id.to_owned()).await?.and_then(|session| session.parent_session_id);
    if let Some(parent) = parent {
        host.enqueue_stdin(
            &parent,
            &format!("[loom:{tag}] session {session_id} hit {mechanism} — auto-resume has been abandoned; see its lastError."),
        );
    }
    Ok(())
}
