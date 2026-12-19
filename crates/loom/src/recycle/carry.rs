//! The pending-queue carry of a manager recycle: what was queued for the predecessor (in memory and in the durable inbox) moves to its successor.
//! TS: `attemptPendingQueueCarry` and `carryPendingToSuccessor` (sessions/service.ts:19467, :15350).
//! @decision f1969787 — the carry is skipped while the `workers` step failed (the predecessor still owns the workers its queue concerns), the durable read
//! and the destructive flush are retried independently, and the flush is never run again once it has succeeded: a second flush drains an empty queue
//! and would look like a complete carry that carried nothing.
//! @decision 1c47454b — a carried message keeps its wall-clock mint time and drops the generation it was minted at: the successor's counter restarts at 0.

use std::future::Future;

use loom_contract::event::OrchestrationEvent;
use loom_session::text::strip_possible_duplicate_frame;
use loom_session::{EnqueueOutcome, Queued, SessionError, SessionHandle};
use loom_store::{Resolution, Store, StoreError};
use serde_json::Value;

use crate::queue_gate;
use crate::recover::late::shared::{carry_records, record_ref, record_root};

/// `CONTEXT_RECYCLE_NUDGE_PREFIX` and `CONTEXT_EMERGENCY_REDIRECT_TAG` (orchestration/context-watcher.ts:100, :119).
const CONTEXT_NUDGE_PREFIX: &str = "[loom:context]";
const CONTEXT_EMERGENCY_REDIRECT: &str = "[loom:context-emergency:redirect]";

/// What a session did with a message it was given. A hand-off never fires the message's `on_deliver` (decision 2ca18433), so the caller resolves a
/// durable record itself (TS `rRearm.delivered`, service.ts:15470, card 0075e20b).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Put {
    Refused,
    HandedOff,
    Queued,
}

/// What the carry reads from the predecessor's queue and writes onto either manager's.
pub trait Mailbox {
    /// Takes the whole in-memory queue out (destructive).
    fn flush(&self) -> impl Future<Output = Result<Vec<Queued>, SessionError>> + Send;
    /// Queues one message.
    fn put(&self, message: Queued) -> impl Future<Output = Put> + Send;
}

impl Mailbox for SessionHandle {
    async fn flush(&self) -> Result<Vec<Queued>, SessionError> {
        self.flush_pending().await
    }

    async fn put(&self, message: Queued) -> Put {
        match self.enqueue(message, false).await {
            Ok(EnqueueOutcome::HandedOff) => Put::HandedOff,
            Ok(EnqueueOutcome::Queued { .. }) => Put::Queued,
            Ok(EnqueueOutcome::Dropped(_)) | Err(_) => Put::Refused,
        }
    }
}

/// A manager that is not in the registry (not started yet, or gone): it has nothing queued and takes nothing.
impl Mailbox for Option<SessionHandle> {
    async fn flush(&self) -> Result<Vec<Queued>, SessionError> {
        match self {
            Some(handle) => handle.flush_pending().await,
            None => Ok(Vec::new()),
        }
    }

    async fn put(&self, message: Queued) -> Put {
        match self {
            Some(handle) => handle.put(message).await,
            None => Put::Refused,
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct PendingCarry {
    /// The messages that did not transfer, by id.
    pub failed_refs: Vec<String>,
    /// The step itself failed (a read or the flush failed twice) or a message did not move: `pendingQueueCarry` is named among the failed steps.
    pub failed: bool,
}

/// A stale context-recycle nudge or emergency redirect addressed to the predecessor: misleading on a successor whose own occupancy starts near zero.
/// A leading possible-duplicate tag is stripped first, or a re-minted redirect would escape the purge (decision 248abf9b).
pub fn is_stale_context_nudge(text: &str) -> bool {
    let stripped = strip_possible_duplicate_frame(text);
    stripped.starts_with(CONTEXT_NUDGE_PREFIX) || stripped.starts_with(CONTEXT_EMERGENCY_REDIRECT)
}

fn record_text(record: &OrchestrationEvent) -> Option<&str> {
    record.detail.as_ref().and_then(|detail| detail.get("text")).and_then(Value::as_str)
}

/// The same message, rebuilt from its public fields (a delivery marker and a resolved tail do not travel): what is queued back on the predecessor when
/// the successor did not take it.
fn rebuilt(message: &Queued) -> Queued {
    let mut copy = Queued::new(message.text.clone(), message.kind);
    copy.sender.clone_from(&message.sender);
    copy.route.clone_from(&message.route);
    copy.proactive = message.proactive;
    copy.logical_id.clone_from(&message.logical_id);
    copy.minted_at_wall_ms = message.minted_at_wall_ms;
    copy.from_human = message.from_human;
    copy
}

async fn read_durable(store: &Store, old: &str) -> Option<Vec<OrchestrationEvent>> {
    for _ in 0..2 {
        match store.queued_messages_unresolved_for_worker(old.to_owned()).await {
            Ok(rows) => return Some(rows),
            Err(error) => tracing::error!("[recycle] reading the predecessor's unresolved durable queue failed for {old}: {error}"),
        }
    }
    None
}

async fn flush_once_succeeded<O: Mailbox>(old_box: &O, old: &str) -> Option<Vec<Queued>> {
    for _ in 0..2 {
        match old_box.flush().await {
            Ok(flushed) => return Some(flushed),
            Err(error) => tracing::error!("[recycle] flushing the predecessor's pending stdin queue failed for {old}: {error}"),
        }
    }
    None
}

/// Resolves a durable record held for `old`, so it never dangles unresolved there: `superseded` for a stale one, or (no reason) handed off.
async fn resolve_record(store: &Store, old: &str, record: &OrchestrationEvent, reason: Option<&str>) -> Result<(), StoreError> {
    let detail = record.detail.as_ref();
    let Some(msg_id) = detail.and_then(|d| d.get("msgId")).and_then(Value::as_str) else { return Ok(()) };
    let sender =
        detail.and_then(|d| d.get("sender")).and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(&record.manager_session_id);
    let resolution = Resolution { sender: sender.to_owned(), recipient: Some(old.to_owned()), reason: reason.map(str::to_owned) };
    store.queued_message_resolve(msg_id.to_owned(), resolution).await.map(|_| ())
}

/// The non-durable half: each flushed message goes to the successor, and back onto the predecessor when the successor did not take it.
async fn carry_flushed<O: Mailbox, F: Mailbox>(old_box: &O, fresh_box: &F, flushed: Vec<Queued>, failed: &mut Vec<String>) {
    for (index, mut message) in flushed.into_iter().enumerate() {
        message.minted_at_gen = None;
        let reference = if message.logical_id.is_empty() { format!("queued:{index}") } else { message.logical_id.clone() };
        let backup = rebuilt(&message);
        if fresh_box.put(message).await != Put::Refused {
            continue;
        }
        tracing::error!(
            "[recycle] carrying a non-durable pending entry onto the successor failed — re-arming it on the predecessor instead"
        );
        if old_box.put(backup).await == Put::Refused {
            tracing::error!(
                "[recycle] re-arming the failed non-durable carry back onto the predecessor ALSO failed — this entry is now lost"
            );
        }
        failed.push(reference);
    }
}

/// The record a flushed durable entry belongs to: a durable message is queued under its chain root (`logicalId`).
fn record_of<'a>(records: &'a [OrchestrationEvent], root: &str) -> Option<&'a OrchestrationEvent> {
    records.iter().find(|record| record_root(record) == Some(root))
}

fn has_entry_without_record(flushed: &[Queued], records: &[OrchestrationEvent]) -> bool {
    flushed.iter().any(|message| message.is_durable() && record_of(records, &message.logical_id).is_none())
}

/// Records the inbox gained between the read and the flush: the flushed queue holds their entries, the first read does not. Read again, so they carry
/// (or, for a stale one, are superseded). A read that fails leaves the records as they were: the entry without a record is then re-armed.
async fn add_late_records(store: &Store, from: &str, records: &mut Vec<OrchestrationEvent>) {
    let Some(again) = read_durable(store, from).await else { return };
    let new: Vec<_> = again.into_iter().filter(|record| !records.iter().any(|known| known.id == record.id)).collect();
    records.extend(new);
}

/// Moves the flushed queue and the unresolved records of `from` onto `to`. A durable entry whose record failed to re-mint (or that has no record at all)
/// goes back onto `from` with its delivery marker, so something still drives its delivery (decision f1969787, TS `carryPendingToSuccessor`).
async fn carry_between<O: Mailbox, F: Mailbox>(
    store: &Store,
    from_box: &O,
    to_box: &F,
    from: &str,
    to: &str,
    flushed: Vec<Queued>,
    records: Vec<OrchestrationEvent>,
) -> Vec<String> {
    let (durable, plain): (Vec<_>, Vec<_>) = flushed.into_iter().partition(Queued::is_durable);
    let mut failed = Vec::new();
    carry_flushed(from_box, to_box, plain, &mut failed).await;
    let mut held = Vec::new();
    for (index, entry) in durable.into_iter().enumerate() {
        if record_of(&records, &entry.logical_id).is_some() {
            held.push(entry);
            continue;
        }
        tracing::error!("[recycle] a flushed durable entry has no record to carry — re-arming it on the predecessor");
        failed.push(if entry.logical_id.is_empty() { format!("durable:{index}") } else { entry.logical_id.clone() });
        if from_box.put(entry).await == Put::Refused {
            tracing::error!("[recycle] re-arming a durable entry without a record ALSO failed — this entry is now lost");
        }
    }
    let originals = records.clone();
    for reference in carry_records(store, records, from, to).await {
        let record = originals.iter().find(|record| record_ref(record) == reference);
        let position = record.and_then(record_root).and_then(|root| held.iter().position(|entry| entry.logical_id == root));
        if let (Some(record), Some(position)) = (record, position) {
            match from_box.put(held.remove(position)).await {
                Put::Refused => {
                    tracing::error!("[recycle] re-arming a durable entry whose re-mint failed ALSO failed — its record stays unresolved")
                }
                Put::HandedOff => {
                    if let Err(error) = resolve_record(store, from, record, None).await {
                        tracing::error!("[recycle] resolving the handed-off record {reference} of {from} failed: {error}");
                    }
                }
                Put::Queued => {}
            }
        }
        failed.push(reference);
    }
    failed
}

/// The carry of a dead successor's queue back onto its predecessor: the whole flushed queue and every unresolved record, with no stale purge and no
/// retries (TS `recoverFleetAfterFailedRecycleSuccessor` calls `carryPendingToSuccessor` directly, service.ts:18794). Returns what did not move.
/// A failed durable read is an error and nothing is carried: TS's read throws there, before the recovered event and the nudge, and the settle's
/// `finally` still clears the marker. A failed flush stays an empty queue (a dead successor's actor may be gone, where TS's flush is a plain read).
pub async fn carry_back<O: Mailbox, F: Mailbox>(
    store: &Store,
    from_box: &O,
    to_box: &F,
    from: &str,
    to: &str,
) -> Result<Vec<String>, StoreError> {
    let _carrying = queue_gate::carry().await;
    let flushed = from_box.flush().await.unwrap_or_else(|error| {
        tracing::error!("[recycle] flushing the dead successor's queue failed for {from}: {error}");
        Vec::new()
    });
    let records = store.queued_messages_unresolved_for_worker(from.to_owned()).await?;
    Ok(carry_between(store, from_box, to_box, from, to, flushed, records).await)
}

/// The carry step. Never fails: every fault is logged and reported through [`PendingCarry`].
pub async fn pending_queue_carry<O: Mailbox, F: Mailbox>(
    store: &Store,
    old_box: &O,
    fresh_box: &F,
    old: &str,
    fresh: &str,
    workers_failed: bool,
) -> PendingCarry {
    if workers_failed {
        return PendingCarry::default();
    }
    // No nudge is between its record and its entry while the queue is read and flushed (decision 8d661ee4, cards 1a3ce834 obligations 4 and 6).
    let _carrying = queue_gate::carry().await;
    let Some(mut durable) = read_durable(store, old).await else { return PendingCarry { failed_refs: Vec::new(), failed: true } };
    let Some(flushed) = flush_once_succeeded(old_box, old).await else { return PendingCarry { failed_refs: Vec::new(), failed: true } };
    if has_entry_without_record(&flushed, &durable) {
        add_late_records(store, old, &mut durable).await;
    }
    let (stale, carried): (Vec<_>, Vec<_>) =
        durable.into_iter().partition(|record| record_text(record).is_some_and(is_stale_context_nudge));
    let mut kept = Vec::new();
    for message in flushed {
        if !is_stale_context_nudge(&message.text) {
            kept.push(message);
            continue;
        }
        // A stale record with no flushed entry is only left out of the carry: it stays unresolved (TS ~19505-19508).
        if let Some(record) = message.is_durable().then(|| record_of(&stale, &message.logical_id)).flatten() {
            if let Err(error) = resolve_record(store, old, record, Some("superseded")).await {
                tracing::error!("[recycle] resolving a stale context nudge of {old} failed: {error}");
            }
        }
    }
    let failed_refs = carry_between(store, old_box, fresh_box, old, fresh, kept, carried).await;
    let failed = !failed_refs.is_empty();
    PendingCarry { failed_refs, failed }
}
