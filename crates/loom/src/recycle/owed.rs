//! A recycle over a hand-back the predecessor still owes (card b9cb561b): finish what is owed first, and refuse while a pair's finish faults.
//! TS has no owed pair, so nothing here exists there.
//! @decision b9cb561b — never silent, never stuck: a refusal is counted durably before it is worded, the recycle after the bound proceeds only once its
//! alert and its episode boundary are durable, and a state or a count that cannot be read still reaches an alert.

use loom_contract::event::OrchestrationEvent;
use loom_session::short;
use loom_store::open_alert_with_reason;
use serde_json::{json, Value};

use super::finish::{Faulted, OwedFaults};
use super::{RecycleError, Recycler};
use crate::recover::late::shared::event;

/// The registered kind a refused recycle over an owed hand-back is recorded with (`detail.owedSuccessorId` names the pair): no kind of its own exists. The
/// consumers of `recycle_self_recycle_blocked` key on `detail.blockedSuccessorId` (TS `notifyPredecessorOfBlockedSelfRecycle`, service.ts:19915-19935; the
/// store's `recycle_guard`), which these events never carry.
pub(super) const OWED_REFUSED: &str = "recycle_self_recycle_blocked";
/// How many recycles, in a row per episode, an owed hand-back whose finish keeps faulting refuses before the next one proceeds.
pub(super) const MAX_OWED_REFUSALS: usize = 3;
/// The `reason` of the alert filed for a pair whose finish never succeeded.
pub(super) const STRANDED: &str = "hand-back-stranded";

const UNRESOLVED: &str = "recycle_fleet_unresolved";
/// The `detail` flag of the [`OWED_REFUSED`] event that marks a recycle proceeding past a pair's bound: the only boundary of an episode.
const PROCEEDED: &str = "proceeded";

/// Where one faulting pair stands: the refusals counted since its latest proceed-past-bound marker (an episode), and whether its stranded alert still stands.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Episode {
    pub refusals: usize,
    pub alert_open: bool,
}

fn text<'a>(e: &'a OrchestrationEvent, key: &str) -> Option<&'a str> {
    e.detail.as_ref().and_then(|d| d.get(key)).and_then(Value::as_str)
}

fn proceeded(e: &OrchestrationEvent) -> bool {
    e.detail.as_ref().and_then(|d| d.get(PROCEEDED)).and_then(Value::as_bool) == Some(true)
}

/// The episode of `fresh` over a predecessor's events, in the order they were appended. The boundary is the pair's latest proceed-past-bound marker and
/// nothing else: the stranded alert is filed once per pair (it is deduped while it stands), so it cannot bound the second episode on, and an alert filed
/// while another pair refuses must not reset a count (a recycle that did not proceed).
pub(super) fn episode(events: &[OrchestrationEvent], fresh: &str) -> Episode {
    let named = |e: &OrchestrationEvent| e.kind == OWED_REFUSED && text(e, "owedSuccessorId") == Some(fresh);
    let since = events.iter().rposition(|e| named(e) && proceeded(e)).map_or(0, |at| at + 1);
    let refusals = events[since..].iter().filter(|e| named(e) && !proceeded(e)).count();
    Episode { refusals, alert_open: open_alert_with_reason(events, fresh, STRANDED).is_some() }
}

/// The refusal of a recycle whose episode boundary could not be written: it proceeds only once the boundary is durable.
fn unrecorded(pair: &str) -> RecycleError {
    RecycleError::Refused(format!(
        "cannot recycle: the hand-back of your dead successor {} is stranded and the record that ends its refusals could not be written; try again shortly.",
        short(pair)
    ))
}

/// What one faulting pair makes of a recycle.
enum Bound {
    /// The pair refuses this recycle (the text is the refusal).
    Refused(String),
    /// The pair is past its bound and its alert stands: the recycle may proceed once the boundary of its episode (named when the pair is known) is durable.
    Over(Option<String>),
}

impl Recycler {
    /// Finishes what the manager's earlier reclaims left owed, and refuses while a pair is still owed (a faulted step): a second successor would otherwise
    /// be started over a fleet half moved onto the retired one.
    /// Only a pair whose finish faulted blocks: a live successor, a dead predecessor's wait and a closed pair never do. Each faulting pair is counted on its
    /// own. A pair refuses at most [`MAX_OWED_REFUSALS`] recycles per episode (each refusal is a durable event naming it, worded only once it is appended);
    /// the next recycle proceeds once the alert naming the stranded pair is durable, or already stands, AND the marker that ends the episode is durable. A
    /// state or a count that cannot be read goes the same way. It refuses when either write fails, and a recycle that refuses for another pair writes no
    /// marker: the pair did not proceed.
    pub(super) async fn refuse_while_owed(&self, old_id: &str) -> Result<(), RecycleError> {
        let Err(OwedFaults { faults, .. }) = self.finish_owed(old_id).await else { return Ok(()) };
        let events = self.store.events_for_session(old_id.to_owned()).await;
        if let Err(error) = &events {
            tracing::error!(%error, session = %short(old_id), "[recycle] the events of a recycle over an owed hand-back could not be read");
        }
        let mut refusal = None;
        let mut over = Vec::new();
        for Faulted { error, fresh } in &faults {
            tracing::warn!(%error, session = %short(old_id), "[recycle] finishing an owed hand-back before a recycle failed");
            let known = fresh.as_deref().zip(events.as_ref().ok()).map(|(fresh, events)| (fresh, episode(events, fresh)));
            match self.bound_pair(old_id, fresh.as_deref(), known).await {
                Bound::Refused(text) => {
                    refusal.get_or_insert(text);
                }
                Bound::Over(pair) => over.extend(pair),
            }
        }
        if let Some(text) = refusal {
            return Err(RecycleError::Refused(text));
        }
        let Some(first) = over.first() else { return Ok(()) };
        // One transaction: a marker that failed for one pair must not leave another pair's episode ended by a recycle that then refused.
        let markers = over
            .iter()
            .map(|pair| {
                let mut detail = json!({ "owedSuccessorId": pair });
                detail[PROCEEDED] = json!(true);
                event(old_id, OWED_REFUSED, detail)
            })
            .collect();
        if let Err(error) = self.store.event_append_all(markers).await {
            tracing::error!(%error, session = %short(old_id), "[recycle] the end of an owed hand-back's episode could not be recorded");
            return Err(unrecorded(first));
        }
        Ok(())
    }

    /// One faulting pair: its refusal while it is inside its bound, or [`Bound::Over`] once the recycle may proceed over it.
    async fn bound_pair(&self, old_id: &str, fresh: Option<&str>, known: Option<(&str, Episode)>) -> Bound {
        match known {
            Some((fresh, Episode { refusals, .. })) if refusals < MAX_OWED_REFUSALS => {
                let noted = event(old_id, OWED_REFUSED, json!({ "owedSuccessorId": fresh, "refusal": refusals + 1 }));
                let counted = self.store.event_append(noted).await;
                if let Err(error) = &counted {
                    tracing::error!(%error, session = %short(old_id), "[recycle] the refusal over an owed hand-back could not be recorded");
                }
                let n = refusals + 1;
                Bound::Refused(match counted {
                    Ok(_) => format!(
                        "cannot recycle: the hand-back of your dead successor {} is not finished — a background finisher is retrying it (refusal {n} of {MAX_OWED_REFUSALS}); try again shortly.",
                        short(fresh)
                    ),
                    Err(_) => format!(
                        "cannot recycle: the hand-back of your dead successor {} is not finished — a background finisher is retrying it, but this refusal could not be counted; try again shortly.",
                        short(fresh)
                    ),
                })
            }
            Some((fresh, Episode { alert_open: true, .. })) => Bound::Over(Some(fresh.to_owned())),
            known => {
                // The pair is named only when it is known: `null` would read as a string to a consumer that checks for one, and no pair is true of an
                // alert for a state that could not be read.
                let mut detail = json!({ "oldStillLive": true, "reason": STRANDED, "stateReadable": known.is_some() });
                if let Some(fresh) = fresh {
                    detail["deadSuccessorId"] = json!(fresh);
                }
                match self.store.event_append(event(old_id, UNRESOLVED, detail)).await {
                    Ok(_) => Bound::Over(fresh.map(str::to_owned)),
                    Err(error) => {
                        tracing::error!(%error, session = %short(old_id), "[recycle] the stranded hand-back alert could not be filed");
                        Bound::Refused(if known.is_some() {
                            "cannot recycle: the hand-back of your dead successor is stranded and the alert that would tell a human could not be filed; try again shortly.".to_owned()
                        } else {
                            "cannot recycle: the state of your owed hand-back and the alert that would tell a human are both unwritable; try again shortly.".to_owned()
                        })
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
