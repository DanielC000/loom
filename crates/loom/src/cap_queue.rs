//! The record of worker spawns refused only because a manager's worker cap was full (TS `orchestration/cap-queue.ts`).
//!
//! It counts no seat: the one count is the registry's (`ClaimKey::with_cap`), which a drained entry passes through again like any spawn, so a
//! recycle's Starting successor and its live predecessor stay one seat there and nowhere else. This queue only remembers the refused intent, bounded
//! and aged, and hands it back oldest first (decisions c20b7820, e3c6ec8a, beb6f2b5).

use std::collections::VecDeque;
use std::sync::Arc;

use loom_session::{utf16_len, Clock};
use uuid::Uuid;

/// A queued intent is dropped once it has waited this long; every read and write reaps (there is no timer).
pub const CAP_QUEUE_TTL_MS: u64 = 30 * 60_000;
/// The bound on queued intents: the oldest is evicted on overflow.
pub const CAP_QUEUE_MAX: usize = 200;
const KICKOFF_LABEL_UNITS: usize = 120;
/// The shortest prefix of an op id that resolves (`MIN_ID_PREFIX_LEN`); an exact id always resolves.
const MIN_OP_ID_PREFIX_UNITS: usize = 8;

/// What a caller may see of a queued spawn: never the full kickoff prompt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapQueued {
    pub op_id: String,
    pub manager_id: String,
    pub agent_id: String,
    pub task_id: Option<String>,
    pub kickoff_label: String,
    pub queued_at_ms: u64,
    pub review_of_worker_session_id: Option<String>,
    pub review_of_task_id: Option<String>,
}

/// What the drain replays: the public projection plus the whole prompt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapQueueEntry {
    pub queued: CapQueued,
    pub kickoff_prompt: String,
}

/// The review target of a review spawn; both absent for a plain one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReviewTarget {
    pub worker_session_id: Option<String>,
    pub task_id: Option<String>,
}

/// A spawn refused only for the cap (TS `CapQueueRejectedError`). `queued` is absent when the drain itself hit the cap again: it re-queues the
/// entry it already holds, so it never records a new one.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("concurrency cap reached ({cap})")]
pub struct CapQueueRejected {
    pub cap: usize,
    pub queued: Option<CapQueued>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Gone {
    NotFound,
    AlreadyFired,
    Reaped,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CancelResult {
    Cancelled,
    Ambiguous(Vec<String>),
    NotCancelled(Gone),
}

/// Told, from whichever call reaped them, which entries aged out. Must not call back into the queue.
pub type ReapNotifier = Box<dyn Fn(&[CapQueued]) + Send + Sync>;

/// A tasked intent is keyed by its task, so a second one for the task replaces the first in place; a taskless one has no stable identity and
/// gets a key of its own.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Key {
    Task(String),
    Taskless(u64),
}

struct Removed {
    op_id: String,
    manager_id: String,
    reason: Gone,
}

pub struct CapQueue {
    entries: Vec<(Key, CapQueueEntry)>,
    removed: VecDeque<Removed>,
    next_taskless: u64,
    clock: Arc<dyn Clock>,
    on_reap: Option<ReapNotifier>,
}

impl CapQueue {
    pub fn new(clock: Arc<dyn Clock>, on_reap: Option<ReapNotifier>) -> Self {
        Self { entries: Vec::new(), removed: VecDeque::new(), next_taskless: 0, clock, on_reap }
    }

    fn taskless_key(&mut self) -> Key {
        self.next_taskless += 1;
        Key::Taskless(self.next_taskless)
    }

    fn mark_removed(&mut self, entry: &CapQueueEntry, reason: Gone) {
        let op_id = &entry.queued.op_id;
        if self.removed.len() >= CAP_QUEUE_MAX {
            self.removed.pop_front();
        }
        let now_removed = Removed { op_id: op_id.clone(), manager_id: entry.queued.manager_id.clone(), reason };
        match self.removed.iter_mut().find(|r| &r.op_id == op_id) {
            Some(known) => *known = now_removed,
            None => self.removed.push_back(now_removed),
        }
    }

    /// Removes every entry past its TTL, tells the notifier about them, and returns them.
    fn prune(&mut self) -> Vec<CapQueueEntry> {
        let now = self.clock.now_ms();
        let (reaped, kept): (Vec<_>, Vec<_>) =
            std::mem::take(&mut self.entries).into_iter().partition(|(_, e)| now.saturating_sub(e.queued.queued_at_ms) >= CAP_QUEUE_TTL_MS);
        self.entries = kept;
        let reaped: Vec<CapQueueEntry> = reaped.into_iter().map(|(_, e)| e).collect();
        for entry in &reaped {
            self.mark_removed(entry, Gone::Reaped);
        }
        if let (false, Some(notify)) = (reaped.is_empty(), &self.on_reap) {
            let public: Vec<CapQueued> = reaped.iter().map(|e| e.queued.clone()).collect();
            notify(&public);
        }
        reaped
    }

    /// Records a refused spawn and returns what the caller may echo. A tasked intent already queued for the task is replaced where it stands.
    pub fn record(
        &mut self,
        manager_id: &str,
        agent_id: &str,
        task_id: Option<&str>,
        kickoff_prompt: &str,
        review: ReviewTarget,
    ) -> CapQueued {
        self.prune();
        if self.entries.len() >= CAP_QUEUE_MAX {
            self.entries.remove(0);
        }
        let queued = CapQueued {
            op_id: Uuid::new_v4().to_string(),
            manager_id: manager_id.to_owned(),
            agent_id: agent_id.to_owned(),
            task_id: task_id.map(str::to_owned),
            kickoff_label: kickoff_label(kickoff_prompt),
            queued_at_ms: self.clock.now_ms(),
            review_of_worker_session_id: review.worker_session_id.filter(|id| !id.is_empty()),
            review_of_task_id: review.task_id.filter(|id| !id.is_empty()),
        };
        let entry = CapQueueEntry { queued: queued.clone(), kickoff_prompt: kickoff_prompt.to_owned() };
        let key = task_id.map_or_else(|| self.taskless_key(), |task| Key::Task(task.to_owned()));
        match self.entries.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = entry,
            None => self.entries.push((key, entry)),
        }
        queued
    }

    /// `record`, as the refusal a spawn throws.
    pub fn reject(
        &mut self,
        cap: usize,
        manager_id: &str,
        agent_id: &str,
        task_id: Option<&str>,
        kickoff_prompt: &str,
        review: ReviewTarget,
    ) -> CapQueueRejected {
        CapQueueRejected { cap, queued: Some(self.record(manager_id, agent_id, task_id, kickoff_prompt, review)) }
    }

    /// A spawn for the task succeeded: its marker is the "I re-drove it" signal. Nothing queued is the common case.
    pub fn clear_for_task(&mut self, task_id: &str) {
        self.entries.retain(|(key, _)| !matches!(key, Key::Task(task) if task == task_id));
    }

    /// A taskless spawn for the same review target succeeded: the OLDEST matching entry goes, never every sibling (decisions beb6f2b5, e3c6ec8a).
    pub fn clear_taskless_for_agent(&mut self, manager_id: &str, agent_id: &str, review: &ReviewTarget) {
        let position = self.entries.iter().position(|(_, e)| {
            let q = &e.queued;
            q.task_id.is_none()
                && q.manager_id == manager_id
                && q.agent_id == agent_id
                && q.review_of_worker_session_id == review.worker_session_id
                && q.review_of_task_id == review.task_id
        });
        if let Some(position) = position {
            self.entries.remove(position);
        }
    }

    /// Clears the entry with exactly this op id, whoever's key it sits under; nothing happens when it is already gone.
    pub fn clear_by_op_id(&mut self, manager_id: &str, op_id: &str) {
        self.entries.retain(|(_, e)| !(e.queued.op_id == op_id && e.queued.manager_id == manager_id));
    }

    pub fn list_by_manager(&mut self, manager_id: &str) -> Vec<CapQueued> {
        self.prune();
        self.entries.iter().filter(|(_, e)| e.queued.manager_id == manager_id).map(|(_, e)| e.queued.clone()).collect()
    }

    /// Pops the oldest live entry of the manager, first in first out by its original place.
    pub fn take_oldest(&mut self, manager_id: &str) -> Option<CapQueueEntry> {
        self.prune();
        let position = self.entries.iter().position(|(_, e)| e.queued.manager_id == manager_id)?;
        let (_, entry) = self.entries.remove(position);
        self.mark_removed(&entry, Gone::AlreadyFired);
        Some(entry)
    }

    /// Puts a popped entry back at the front, keeping its op id and its place, for a drain that hit a condition of the moment and not a fault of
    /// the entry. A tasked entry re-recorded meanwhile keeps the front place with its own value, as the reference's map does.
    pub fn requeue_front(&mut self, entry: CapQueueEntry) {
        self.removed.retain(|r| r.op_id != entry.queued.op_id);
        let key = entry.queued.task_id.clone().map_or_else(|| self.taskless_key(), Key::Task);
        let mut rebuilt = vec![(key, entry)];
        for (key, entry) in std::mem::take(&mut self.entries) {
            match rebuilt.iter_mut().find(|(k, _)| *k == key) {
                Some(slot) => slot.1 = entry,
                None => rebuilt.push((key, entry)),
            }
        }
        self.entries = rebuilt;
    }

    /// A manager recycle moves its queued intents onto its successor, which is where every future slot-free is reported. Returns how many moved.
    pub fn reparent(&mut self, old_manager_id: &str, new_manager_id: &str) -> usize {
        let mut moved = 0;
        for (_, entry) in &mut self.entries {
            if entry.queued.manager_id == old_manager_id {
                entry.queued.manager_id = new_manager_id.to_owned();
                moved += 1;
            }
        }
        moved
    }

    /// Cancels one entry of this manager by its op id or an unambiguous prefix of it. A manager learns nothing of another's entries.
    pub fn cancel(&mut self, manager_id: &str, op_id: &str) -> CancelResult {
        self.prune();
        let own: Vec<(usize, &str)> = self
            .entries
            .iter()
            .enumerate()
            .filter(|(_, (_, e))| e.queued.manager_id == manager_id)
            .map(|(i, (_, e))| (i, e.queued.op_id.as_str()))
            .collect();
        let exact = own.iter().find(|(_, id)| *id == op_id);
        let matches: Vec<&(usize, &str)> = match exact {
            Some(found) => vec![found],
            None if utf16_len(op_id) >= MIN_OP_ID_PREFIX_UNITS => own.iter().filter(|(_, id)| id.starts_with(op_id)).collect(),
            None => Vec::new(),
        };
        match matches.as_slice() {
            [(position, _)] => {
                let position = *position;
                self.entries.remove(position);
                CancelResult::Cancelled
            }
            [] => {
                let gone = self.removed.iter().find(|r| r.op_id == op_id && r.manager_id == manager_id).map(|r| r.reason);
                CancelResult::NotCancelled(gone.unwrap_or(Gone::NotFound))
            }
            many => CancelResult::Ambiguous(many.iter().map(|(_, id)| (*id).to_owned()).collect()),
        }
    }
}

/// The first 120 UTF-16 units of the prompt, then an ellipsis when it is longer. A pair is never cut in two (the reference's `slice` could leave
/// half of one).
fn kickoff_label(prompt: &str) -> String {
    if utf16_len(prompt) <= KICKOFF_LABEL_UNITS {
        return prompt.to_owned();
    }
    let mut label = String::new();
    let mut units = 0;
    for ch in prompt.chars() {
        units += ch.len_utf16();
        if units > KICKOFF_LABEL_UNITS {
            break;
        }
        label.push(ch);
    }
    label.push('…');
    label
}

#[cfg(test)]
mod tests;
