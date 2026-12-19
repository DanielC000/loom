//! The refusal of a recycle by a halted successor. TS: the guard in `recycleManager` (sessions/service.ts:19556-19624) and
//! `notifyPredecessorOfBlockedSelfRecycle` (:19919).
//! @decision 8d8a3647 — a session that is itself the current halted successor of its predecessor never recycles: its own successor would leave the
//! predecessor's halt event naming a dead, superseded partner. A DEAD predecessor cannot call `recycle_reattempt`, so the handoff is settled forward from
//! the successor's own side first; only a clean settle lets the recycle go on.

use loom_contract::session::Session;
use loom_mcp::STORE_FAULT;
use loom_store::banner_on_record;
use serde_json::json;

use super::text::{blocked_nudge, forward_refusal, live_refusal, orphan_banner};
use super::{ownership_transfer, pending_queue_carry, RecycleError, Recycler, Step};
use crate::recover::late::shared::event;

impl Recycler {
    /// Ok when `old_id` is not a halted successor, or its dead predecessor's handoff settled cleanly; the refusal otherwise.
    pub(super) async fn guard_halted_successor(&self, old_id: &str, handoff: &str) -> Result<(), RecycleError> {
        let Some(old) = self.store.session_get(old_id.to_owned()).await? else { return Ok(()) };
        let Some(link) = old.recycled_from.clone() else { return Ok(()) };
        // The checks that come first in the reference answer first: a blank handoff and a second recycle are refused by the start itself.
        if old.role.as_deref() != Some("manager") || handoff.trim().is_empty() || self.store.session_has_successor(old.id.clone()).await? {
            return Ok(());
        }
        let Some(predecessor) = self.store.session_get(link).await? else { return Ok(()) };
        let halted = self.store.session_halted_successor(predecessor.id.clone()).await?;
        if halted.is_none_or(|fresh| fresh.id != old.id) {
            return Ok(());
        }
        if self.settler().alive_now(&predecessor.id) {
            self.notify_blocked(&predecessor, &old, true).await;
            return Err(RecycleError::Refused(live_refusal(&predecessor.id)));
        }
        self.settle_forward(&predecessor, &old).await
    }

    /// Settles a dead predecessor's split handoff from the successor's side, holding the lineage so no reclaim or reattempt moves the fleet meanwhile.
    async fn settle_forward(&self, predecessor: &Session, old: &Session) -> Result<(), RecycleError> {
        let _lineage = self.lineages.hold(&predecessor.id).await;
        let handoff = self.retry_handoff(&predecessor.id, &old.id).await;
        if handoff.is_clean() {
            let resolved = resolved_event(&predecessor.id, old);
            // A false answer is a lineage another path already settled: the recycle may go on.
            return match self.store.recycle_file_resolved_if_halted(predecessor.id.clone(), old.id.clone(), resolved).await {
                Ok(_) => Ok(()),
                Err(error) => {
                    tracing::error!(%error, "[recycle] the forward settle could not record the resolution on {}", loom_session::short(&predecessor.id));
                    Err(RecycleError::Refused(format!(
                        "cannot recycle: settling your dead predecessor {}'s unresolved handoff forward succeeded, but recording the resolution failed ({STORE_FAULT}) — you were NOT recycled; retry.",
                        loom_session::short(&predecessor.id)
                    )))
                }
            };
        }
        let Handoff { steps, refs, .. } = handoff;
        let detail =
            json!({ "successorId": old.id, "gen": old.gen, "failedSteps": steps, "failedMessageRefs": refs, "source": "forward-settle" });
        let failed = loom_store::EventInput {
            worker_session_id: Some(predecessor.id.clone()),
            ..event(&old.id, "recycle_reattempt_failed", detail)
        };
        if let Err(error) = self.store.event_append(failed).await {
            tracing::error!(%error, "[recycle] the forward-settle failure of {} could not be filed", loom_session::short(&old.id));
        }
        let banner = self.notify_blocked(predecessor, old, false).await;
        Err(RecycleError::Refused(forward_refusal(&predecessor.id, &steps, banner)))
    }

    /// The ownership transfer and the pending-queue carry of `from` onto `to`, with their one retry: the failed step names and the messages that did not move.
    pub(super) async fn retry_handoff(&self, from: &str, to: &str) -> Handoff {
        let transfer = ownership_transfer(&self.store, &self.cap_queue, from, to).await;
        let registry = self.start.registry();
        let (from_box, to_box) = (registry.get(from), registry.get(to));
        let carried = pending_queue_carry(&self.store, &from_box, &to_box, from, to, transfer.failed.contains(&Step::Workers)).await;
        let mut steps: Vec<String> = transfer.failed.iter().map(|step| step.name().to_owned()).collect();
        if carried.failed {
            steps.push("pendingQueueCarry".to_owned());
        }
        Handoff { steps, refs: carried.failed_refs, reparented_workers: transfer.reparented_workers }
    }

    /// TS `notifyPredecessorOfBlockedSelfRecycle`: whether the orphaned-fleet banner is confirmed (meaningful on the dead channel). A failure is logged
    /// and never softens the caller's refusal; the banner is then whatever the prior events already confirm (TS returns its value read before the failure).
    async fn notify_blocked(&self, predecessor: &Session, blocked: &Session, live: bool) -> bool {
        let text = live.then(|| blocked_nudge(&blocked.id));
        let banner = orphan_banner(&predecessor.id, &blocked.id);
        match self.store.recycle_note_blocked(predecessor.id.clone(), blocked.id.clone(), blocked.gen, text, banner).await {
            Ok(note) => note.banner_confirmed,
            Err(error) => {
                tracing::error!(%error, "[recycle] noting the blocked self-recycle of {} on {} failed", loom_session::short(&blocked.id), loom_session::short(&predecessor.id));
                let prior = self.store.events_for_session(predecessor.id.clone()).await.unwrap_or_else(|error| {
                    tracing::error!(%error, "[recycle] re-reading the log of {} failed; no banner is assumed", loom_session::short(&predecessor.id));
                    Vec::new()
                });
                banner_on_record(&prior, &blocked.id)
            }
        }
    }
}

/// What one more try of a handoff left undone: the failed step names (the pending-queue carry among them), the messages that did not move, and the
/// workers the last run of the `workers` step moved.
pub(super) struct Handoff {
    pub steps: Vec<String>,
    pub refs: Vec<String>,
    pub reparented_workers: usize,
}

impl Handoff {
    pub fn is_clean(&self) -> bool {
        self.steps.is_empty() && self.refs.is_empty()
    }
}

/// The marker that settles `predecessor`'s halted handoff to `successor` (TS `recycle_ownership_transfer_resolved`).
pub(super) fn resolved_event(predecessor: &str, successor: &Session) -> loom_store::EventInput {
    let detail = json!({ "successorId": successor.id, "gen": successor.gen });
    loom_store::EventInput { worker_session_id: Some(predecessor.to_owned()), ..event(&successor.id, loom_store::RESOLVED_KIND, detail) }
}
