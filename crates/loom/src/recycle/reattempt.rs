//! `recycle_reattempt`: a halted predecessor's retry, or reclaim, of its still-split handoff. TS: `reattemptManagerOwnershipTransfer`
//! (sessions/service.ts:19992-20095).
//! @decision 09b14f15 — a successor that is down with a completed turn and is durably resumable is never reclaimed (that would discard its context): the
//! refusal says whether a real recovery is expected, which is `will_recover`'s answer, never mere eligibility.
//! @decision dfc3b014 — the resolved marker is filed before the predecessor can be stopped, and the settle is never awaited: it hard-stops the CALLER.
//! @decision 1e5dd7c4 — a successor whose own stop is in flight is refused for the forward transfer, the opposite of the reclaim's answer (fcf8a0f8).
//! @decision b3635c3b — UPDATE: the handoff note is agent-written text relayed under Loom's own frame, so it goes through `neutralise_relayed` and the
//! `[loom:recycle-reattempt-resolved]` prefix stays live. The reference relays it raw.

use loom_mcp::{Reattempted, RecycleRefusal, STORE_FAULT};
use loom_session::short;
use serde_json::json;

use super::finish::{Faulted, Owed, OwedFaults};
use super::guard::{resolved_event, Handoff};
use super::settle::{Fleet, Reclaimed, Settler};
use super::text::reattempt_resolved;
use super::Recycler;
use crate::nudge::{Nudge, NudgeKind};
use crate::recover::late::shared::event;

const ALREADY_SETTLED: &str = "recycle_reattempt: this recycle was already settled by another path — read worker_list before retrying";

fn refuse(message: impl Into<String>) -> RecycleRefusal {
    RecycleRefusal { message: message.into(), barred: false }
}

/// The cause goes to the daemon log, never to the agent (this crate's rule; TS hands over the raw `e.message`).
fn store_refusal(error: &loom_store::StoreError) -> RecycleRefusal {
    tracing::error!(%error, "[recycle] recycle_reattempt could not read or write the store");
    refuse(STORE_FAULT)
}

/// The refusal for a pass in which some pair faulted: the pairs that finished in the same pass are named as such, so the caller never reads the store fault as
/// "nothing happened" (card b9cb561b). A pass in which nothing finished is the plain store fault.
fn faulted_refusal(finished: &Owed, faults: &[Faulted]) -> RecycleRefusal {
    for fault in faults {
        tracing::error!(error = %fault.error, "[recycle] recycle_reattempt could not finish an owed hand-back");
    }
    let stuck: Vec<String> = faults.iter().filter_map(|fault| fault.fresh.as_deref()).map(|id| short(id).to_owned()).collect();
    let stuck = if stuck.is_empty() { "an owed hand-back".to_owned() } else { format!("the hand-back of {}", stuck.join(", ")) };
    match finished {
        Owed::Reclaimed(done) => refuse(format!(
            "recycle_reattempt: the hand-back of your successor {} was finished (its fleet is back on you), but {stuck} failed ({STORE_FAULT}) and a background finisher is retrying it — retry shortly",
            short(done)
        )),
        Owed::Settled => refuse(format!(
            "recycle_reattempt: another path had already settled one owed hand-back, but {stuck} failed ({STORE_FAULT}) and a background finisher is retrying it — retry shortly"
        )),
        Owed::Nothing => refuse(STORE_FAULT),
    }
}

impl Recycler {
    /// Holds the predecessor's lineage from the first read to the answer, so no reclaim or forward settle moves the same fleet meanwhile.
    pub async fn reattempt(&self, predecessor_id: &str, handoff_note: &str) -> Result<Reattempted, RecycleRefusal> {
        if handoff_note.trim().is_empty() {
            return Err(refuse("handoffNote must not be blank"));
        }
        let _lineage = self.lineages.hold(predecessor_id).await;
        let predecessor = self
            .store
            .session_get(predecessor_id.to_owned())
            .await
            .map_err(|e| store_refusal(&e))?
            .filter(|s| s.role.as_deref() == Some("manager"))
            .ok_or_else(|| refuse("not a manager session"))?;
        if predecessor.process_state != "live" {
            return Err(refuse("recycle_reattempt: this session is not live"));
        }
        let halted = self.store.session_halted_successor(predecessor.id.clone()).await.map_err(|e| store_refusal(&e))?;
        let Some(successor) = halted else {
            // @decision b9cb561b — a retired successor whose hand-back never finished is finished here, under this lock, and answered like a reclaim.
            let owed =
                self.finish_owed(&predecessor.id).await.map_err(|OwedFaults { finished, faults }| faulted_refusal(&finished, &faults))?;
            return match owed {
                Owed::Reclaimed(successor_id) => Ok(Reattempted::Reclaimed { successor_id }),
                Owed::Settled => Err(refuse(ALREADY_SETTLED)),
                Owed::Nothing => {
                    Err(refuse("recycle_reattempt: you are not a halted recycle predecessor with an unresolved ownership-transfer handoff"))
                }
            };
        };
        let settler = self.settler();
        if !settler.alive_now(&successor.id) {
            return self.down_successor(&settler, &predecessor.id, &successor).await;
        }
        if !settler.ready(&successor.id).await {
            return Err(refuse("recycle_reattempt: your successor hasn't reached SessionStart yet — try again shortly"));
        }
        if self.start.registry().get(&successor.id).is_some_and(|handle| handle.snapshot().stopping) {
            return Err(refuse("recycle_reattempt: your successor is currently stopping — wait for it to settle, then retry"));
        }
        self.forward(&predecessor.id, &successor, handoff_note).await
    }

    /// The successor is down: reclaim, unless it holds real context a recovery is expected to bring back.
    async fn down_successor(
        &self,
        settler: &Settler<'_>,
        predecessor: &str,
        successor: &loom_contract::session::Session,
    ) -> Result<Reattempted, RecycleRefusal> {
        if successor.turn_seq > 0 && self.resume.durably_resumable(successor).await {
            let recovering = self.recovery.will_recover(successor, false).await.map_err(|e| store_refusal(&e))?;
            return Err(refuse(if recovering {
                "recycle_reattempt: your successor is down but resumable — wait for its automatic recovery, then retry".to_owned()
            } else {
                format!("recycle_reattempt: your successor is down and resumable, but nothing will recover it automatically — escalate: a human must resume successor {}, then retry", short(&successor.id))
            }));
        }
        let reclaimed = settler.reclaim(predecessor, &successor.id).await.map_err(|error| {
            // @decision b9cb561b — the claim may have committed before the fault: nobody else would finish the hand-back, so a finisher takes it over.
            self.spawn_finisher(predecessor.to_owned(), successor.id.clone());
            store_refusal(&error)
        })?;
        match reclaimed {
            Reclaimed::Done | Reclaimed::PredecessorGone => Ok(Reattempted::Reclaimed { successor_id: successor.id.clone() }),
            Reclaimed::Settled => Err(refuse(ALREADY_SETTLED)),
        }
    }

    /// The successor is ready: retry the failed steps, and once clean resolve the lineage, hand it the note and retire the caller.
    async fn forward(
        &self,
        predecessor: &str,
        successor: &loom_contract::session::Session,
        note: &str,
    ) -> Result<Reattempted, RecycleRefusal> {
        let handoff = self.retry_handoff(predecessor, &successor.id).await;
        if !handoff.is_clean() {
            let Handoff { steps, refs, .. } = handoff;
            let detail = json!({ "successorId": successor.id, "gen": successor.gen, "failedSteps": steps, "failedMessageRefs": refs });
            let failed = loom_store::EventInput {
                worker_session_id: Some(predecessor.to_owned()),
                ..event(&successor.id, "recycle_reattempt_failed", detail)
            };
            if let Err(error) = self.store.event_append(failed).await {
                tracing::error!(%error, "[recycle] the reattempt failure of {} could not be filed", short(&successor.id));
            }
            return Ok(Reattempted::StillSplit { failed_steps: steps, successor_id: successor.id.clone() });
        }
        let filed = self
            .store
            .recycle_file_resolved_if_halted(predecessor.to_owned(), successor.id.clone(), resolved_event(predecessor, successor))
            .await;
        match filed {
            Ok(true) => {}
            Ok(false) => return Err(refuse(ALREADY_SETTLED)),
            Err(error) => {
                tracing::error!(%error, "[recycle] recycle_reattempt could not record the resolution of {}", short(&successor.id));
                return Err(refuse(format!("recycle_reattempt: ownership transfer succeeded but recording the resolution failed ({STORE_FAULT}) — you were NOT stopped; retry")));
            }
        }
        self.hand_note(predecessor, successor, note);
        self.spawn_settle(predecessor.to_owned(), successor.id.clone());
        Ok(Reattempted::Resolved { reparented_workers: handoff.reparented_workers, successor_id: successor.id.clone() })
    }

    /// The handoff reaches the successor before the predecessor can be stopped: the nudge sink queues it on the successor's live queue and records it.
    /// The answer is not waited for (TS fires and forgets, service.ts:20065-20084): a successor whose MCP is not seen yet would hold the caller's call
    /// for the sink's whole wait. A tracked task reads it, so a daemon stop awaits it before the store closes (and the draining token ends its wait). A
    /// note that landed nowhere, not even in the durable record, is filed, so it is not lost without a trace; a `Recorded` one is the sink's now.
    fn hand_note(&self, predecessor: &str, successor: &loom_contract::session::Session, note: &str) {
        let nudge = Nudge {
            session_id: successor.id.clone(),
            role: Some("manager".to_owned()),
            text: reattempt_resolved(predecessor, note),
            task_id: None,
            kind: NudgeKind::Warning,
        };
        let receipt = self.nudges.send(nudge);
        let (store, shutdown) = (self.store.clone(), self.shutdown.clone());
        let (predecessor, successor_id, note) = (predecessor.to_owned(), successor.id.clone(), note.to_owned());
        self.settles.spawn(async move {
            let dispatch = tokio::select! {
                () = shutdown.cancelled() => return,
                dispatch = receipt.dispatched() => dispatch,
            };
            if dispatch.taken_over() {
                return;
            }
            tracing::error!("[recycle] the reattempt's handoff to {} was neither queued nor recorded", short(&successor_id));
            let detail = json!({ "successorId": successor_id, "handoffNote": note });
            let undelivered = loom_store::EventInput {
                worker_session_id: Some(predecessor),
                ..event(&successor_id, "recycle_reattempt_handoff_undelivered", detail)
            };
            if let Err(error) = store.event_append(undelivered).await {
                tracing::error!(%error, "[recycle] the undelivered handoff of {} could not be filed either", short(&successor_id));
            }
        });
    }
}
