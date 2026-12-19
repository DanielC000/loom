//! The two human clears: `POST /api/usage/clear-hold` and `POST /api/sessions/:id/rate-limit/clear`. TS: `gateway/server.ts` (both routes).
//!
//! The account's usage record is dropped FIRST, and a record that cannot be dropped ends the call before anything else is touched: a session resumed
//! into a gate that is still held would spend into the cap, and a half-cleared state would hide the refusal from the human. The reference clears the
//! session's own park first on the per-session route and swallows nothing on the record; the order here is the deliberate deviation.
//! @decision 4deac1f1 — fail closed before the cascade.

use std::sync::Arc;

use loom_engine::{is_home_refusal, ClaudeUsageFile};
use loom_gateway::{ControlFuture, HoldCleared, UsageControl};
use loom_store::{iso_now, EventInput, Store, StoreError};
use serde_json::json;

use super::RateLimitHost;

/// What the human is told when the home check refused the clear: the refusal's own text names the home, and this route is on the remote tier.
const HOME_REFUSED_TEXT: &str = "the usage record was not cleared: this daemon's home is no longer the one it started in";

pub struct UsageClear<H: RateLimitHost> {
    inner: Arc<Inner<H>>,
}

struct Inner<H: RateLimitHost> {
    store: Store,
    host: H,
    usage: Arc<ClaudeUsageFile>,
}

impl<H: RateLimitHost + 'static> UsageClear<H> {
    pub fn new(store: Store, host: H, usage: Arc<ClaudeUsageFile>) -> Self {
        Self { inner: Arc::new(Inner { store, host, usage }) }
    }
}

impl<H: RateLimitHost + 'static> UsageControl for UsageClear<H> {
    fn clear_hold(&self) -> ControlFuture<Result<HoldCleared, String>> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move { inner.clear_hold().await })
    }

    fn clear_session(&self, session_id: String) -> ControlFuture<Result<(), String>> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move { inner.clear_session(&session_id).await })
    }
}

impl<H: RateLimitHost + 'static> Inner<H> {
    /// Whether the record carries a hit, read before the clear (a read after it is always false). A held record counts.
    async fn had_hit(&self) -> bool {
        let usage = Arc::clone(&self.usage);
        tokio::task::spawn_blocking(move || usage.read().has_hit()).await.unwrap_or(false)
    }

    /// The failure's text goes to the human who pressed the button, over a route a remote client can reach: it names no path (an OS error's own text
    /// never does, and the engine's refusal says what is in the way, not where). A home refusal names the home, so the human gets a fixed text for it
    /// and the log keeps the refusal's own. The full picture, the record's path included, is the log's.
    async fn drop_record(&self) -> Result<(), String> {
        let usage = Arc::clone(&self.usage);
        let (logged, shown) = match tokio::task::spawn_blocking(move || usage.clear()).await {
            Ok(Ok(())) => return Ok(()),
            Ok(Err(error)) if is_home_refusal(&error) => (error.to_string(), HOME_REFUSED_TEXT.to_owned()),
            Ok(Err(error)) => (error.to_string(), error.to_string()),
            Err(error) => {
                let text = format!("the usage record clear did not finish: {error}");
                (text.clone(), text)
            }
        };
        tracing::error!(record = %self.usage.path().display(), message = %logged, "[usage] the usage record could not be cleared");
        Err(shown)
    }

    async fn lift_park(&self, id: &str) -> Result<(), StoreError> {
        self.store.session_set_rate_limited_until(id.to_owned(), None, None).await?;
        self.store.session_clear_rate_limit_deadline(id.to_owned()).await?;
        self.store.session_clear_loop_breaker_state(id.to_owned()).await?;
        self.store.session_set_rate_limit_bailed_at(id.to_owned(), None).await?;
        Ok(())
    }

    /// Re-submits the held turn and stamps the resume AFTER the loop-breaker clear, so a re-cap of the fresh episode is measured against this resume.
    /// A live manager drains its own cap-queue whether or not the lift found a hold: a park whose hold is already gone still leaves a queued spawn
    /// that nothing else would wake. A session that was not held records no resume (@decision 9a9e6249).
    async fn resume(&self, id: &str, role: Option<&str>) -> Result<bool, StoreError> {
        if !self.host.resume_after_rate_limit(id).await {
            if role == Some("manager") && self.host.is_alive(id) {
                self.host.drain_cap_queue(id);
            }
            return Ok(false);
        }
        self.store.session_record_rate_limit_resume(id.to_owned(), iso_now()).await?;
        if role == Some("manager") {
            self.host.drain_cap_queue(id);
        }
        Ok(true)
    }

    /// A best-effort audit event: a logging fault never changes a clear's answer.
    async fn note(&self, session_id: &str, kind: &str, actor: &str) {
        let event = EventInput {
            manager_session_id: session_id.to_owned(),
            kind: kind.to_owned(),
            detail: json!({ "actor": actor }),
            ..EventInput::default()
        };
        if let Err(error) = self.store.event_append(event).await {
            tracing::warn!(%error, kind, "[usage] an audit event of a manual clear was not filed");
        }
    }

    async fn clear_hold(&self) -> Result<HoldCleared, String> {
        let had_latch = self.had_hit().await;
        if let Err(message) = self.drop_record().await {
            tracing::error!(%message, "[usage] clear-hold refused: the usage record could not be cleared, so no session was touched");
            return Err(message);
        }
        let rows = self.store.session_rate_limited().await.map_err(|error| error.to_string())?;
        let mut resumed = 0;
        let mut failed = Vec::new();
        for row in rows {
            let live = row.process_state == "live";
            match self.clear_row(&row.id, row.role.as_deref(), live).await {
                Ok(was_resumed) => {
                    resumed += usize::from(was_resumed);
                    self.note(&row.id, "rate_limit_recovered", "manual_global_clear").await;
                }
                Err(error) => {
                    tracing::error!(session = %row.id, %error, "[usage] a parked session was not fully cleared; the others still are");
                    failed.push(row.id);
                }
            }
        }
        if had_latch {
            self.note("", "usage_latch_cleared", "manual_clear_hold").await;
        }
        if failed.is_empty() {
            Ok(HoldCleared { resumed })
        } else {
            Err(format!("the usage record was cleared, but {} session(s) could not be fully cleared: {}", failed.len(), failed.join(", ")))
        }
    }

    async fn clear_row(&self, id: &str, role: Option<&str>, live: bool) -> Result<bool, StoreError> {
        self.lift_park(id).await?;
        if live {
            self.resume(id, role).await
        } else {
            Ok(false)
        }
    }

    async fn clear_session(&self, id: &str) -> Result<(), String> {
        let Some(session) = self.store.session_get(id.to_owned()).await.map_err(|error| error.to_string())? else { return Ok(()) };
        let was_parked =
            session.rate_limited_until.is_some() || session.rate_limit_deadline.is_some() || session.rate_limit_bailed_at.is_some();
        let had_latch = self.had_hit().await;
        if let Err(message) = self.drop_record().await {
            tracing::error!(session = id, %message, "[usage] the session's clear refused: the usage record could not be cleared, so its park was left as it was");
            return Err(message);
        }
        self.lift_park(id).await.map_err(|error| error.to_string())?;
        self.resume(id, session.role.as_deref()).await.map_err(|error| error.to_string())?;
        if was_parked {
            self.note(id, "rate_limit_recovered", "manual_session_clear").await;
        }
        if had_latch {
            self.note(id, "usage_latch_cleared", "manual_session_clear").await;
        }
        Ok(())
    }
}
