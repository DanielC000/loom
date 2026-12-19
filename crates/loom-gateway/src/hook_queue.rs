//! The bounded queue behind `POST /internal/hook` and its overflow policy. A flooding session pays for its own flood: its quota and byte budget
//! are enforced against its own entries first, and only a full queue takes from the busiest session.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Instant;

use loom_contract::capability::{ORCHESTRATION_SERVER_ID, TASKS_SERVER_ID};
use loom_engine::is_engine_session_id;
use serde_json::Value;
use tokio::sync::Notify;

use crate::guard::LogGate;

pub const HOOK_QUEUE_CAPACITY: usize = 1024;
pub const PER_SESSION_QUOTA: usize = 256;
pub const PER_SESSION_BYTES: usize = 8 * 1024 * 1024;
pub const GLOBAL_BYTES: usize = 32 * 1024 * 1024;
const LOGGED_SESSION_CHARS: usize = 64;
/// The most a shrunk hook can weigh (its JSON): the longest never-dropped name, a qualified tool name, a 128-character engine id and three
/// 64-byte attribution tokens, with their keys. The worst case is about 420 bytes.
pub const MAX_SHRUNK_BYTES: usize = 512;
/// What every queued hook is charged at least, so the byte budgets also bound how many entries the queue holds. Sized by arithmetic, not
/// measured: a `HookEvent` is about 100 bytes inline, its session id owns a heap block, and even a one-field hook owns a map node. The workspace
/// enables serde_json `preserve_order`, so that map is an `IndexMap`, whose per-node size has not been derived here.
pub const ENTRY_FLOOR: usize = 1024;
/// The fields the reference reads off a hook to attribute it to a sub-agent or a tool call; a shrunk hook keeps each that is a short plain token.
const ATTRIBUTION_FIELDS: [&str; 3] = ["agent_id", "agent_type", "tool_use_id"];
const ATTRIBUTION_FIELD_BYTES: usize = 64;

fn is_attribution_token(value: &str) -> bool {
    value.len() <= ATTRIBUTION_FIELD_BYTES && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

/// Hooks whose loss loses session state, so they are never dropped. Every other name, and a hook with no name, is telemetry and may be.
/// Why each is here: docs/cutover-notes.md, "Hook ingress queue".
const NEVER_DROPPED: [&str; 6] = ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "SubagentStart", "SubagentStop"];

/// The write/action tools whose `PreToolUse` the reference correlates with the MCP call that follows (`WATCHED_TOOLS`, tool-attribution.ts).
/// Dropping one of two concurrent hooks for the same tool would turn an honest "ambiguous" attribution into a confident wrong one.
/// Each entry is `(server, tool)`, in the reference's order: a session's `PreToolUse` matcher is built from this same table.
pub const WATCHED_TOOLS: [(&str, &str); 11] = [
    (ORCHESTRATION_SERVER_ID, "worker_report"),
    (ORCHESTRATION_SERVER_ID, "run_gate"),
    (ORCHESTRATION_SERVER_ID, "gate_cancel"),
    (TASKS_SERVER_ID, "memory_write"),
    (TASKS_SERVER_ID, "memory_forget"),
    (TASKS_SERVER_ID, "tasks_create"),
    (TASKS_SERVER_ID, "tasks_update"),
    (TASKS_SERVER_ID, "tasks_defer_item"),
    (TASKS_SERVER_ID, "tasks_defer_item_ack"),
    (TASKS_SERVER_ID, "wake_me"),
    (TASKS_SERVER_ID, "wake_cancel"),
];

const OVERFLOW_LOG_WINDOW: std::time::Duration = std::time::Duration::from_secs(60);
const OVERFLOW_LOG_KEY: &str = "hook-queue-overflow";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub capacity: usize,
    pub per_session: usize,
    pub session_bytes: usize,
    pub global_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self { capacity: HOOK_QUEUE_CAPACITY, per_session: PER_SESSION_QUOTA, session_bytes: PER_SESSION_BYTES, global_bytes: GLOBAL_BYTES }
    }
}

pub struct HookEvent {
    pub session_id: String,
    pub hook: Value,
    /// What the hook is charged against the byte budgets: the request body it arrived in, but at least `ENTRY_FLOOR`.
    pub bytes: usize,
    never_dropped: bool,
}

impl HookEvent {
    pub fn new(session_id: String, hook: Value, bytes: usize) -> Self {
        let never_dropped = Self::classify(&hook);
        Self { session_id, hook, bytes: Self::charged(bytes), never_dropped }
    }

    pub fn never_dropped(&self) -> bool {
        self.never_dropped
    }

    fn classify(hook: &Value) -> bool {
        match hook.get("hook_event_name").and_then(Value::as_str) {
            Some("PreToolUse") => Self::watched_tool(hook),
            Some(name) => NEVER_DROPPED.contains(&name),
            None => false,
        }
    }

    /// Whether the hook's `tool_name` (`mcp__<server>__<tool>` or a bare name) is a watched tool, mapped the way the reference maps it.
    pub fn watched_tool(hook: &Value) -> bool {
        let Some(tool) = hook.get("tool_name").and_then(Value::as_str) else {
            return false;
        };
        let parts: Vec<&str> = tool.split("__").collect();
        let bare = if parts.len() >= 3 { parts[2..].join("__") } else { tool.to_owned() };
        WATCHED_TOOLS.iter().any(|(_, watched)| *watched == bare)
    }

    /// The table's own `mcp__<server>__<tool>` string when the hook's `tool_name` equals it, never the hook's text. The reference keys tool
    /// attribution on the qualified name (a tool of one name exists on two servers), so a bare or foreign-server name matches nothing here.
    fn qualified_watched(hook: &Value) -> Option<String> {
        let tool = hook.get("tool_name").and_then(Value::as_str)?;
        WATCHED_TOOLS.iter().map(|(server, name)| format!("mcp__{server}__{name}")).find(|qualified| qualified == tool)
    }

    /// What a hook costs the byte budgets: its body, but never less than a queued entry occupies.
    fn charged(body_bytes: usize) -> usize {
        body_bytes.max(ENTRY_FLOOR)
    }

    fn name(&self) -> &str {
        self.hook.get("hook_event_name").and_then(Value::as_str).unwrap_or("?")
    }

    /// Cuts a never-dropped hook to the fields the consumer reads, each of a fixed or bounded size: the hook's name (one of the never-dropped
    /// names), a watched `PreToolUse`'s qualified tool name from the table, a `SessionStart`'s engine id when it is one the daemon would keep, and
    /// the attribution fields (`agent_id`, `agent_type`, `tool_use_id`) when each is a short plain token. The result is at most `MAX_SHRUNK_BYTES`.
    /// A slice that starts reading another hook field must widen this in lockstep (7c7a46e5, 07e6caaa, d9b9f570), or the field is lost exactly
    /// when the queue is under pressure. When 7c7a46e5 records attribution, a dropped-but-present `agent_id` (too long or not a plain token) must
    /// read as ambiguous/unknown, never as the main agent: the reference's consume returns confirmed-main on the ABSENCE of `agentId`
    /// (tool-attribution.ts:184-186), so a dropped field must not look absent.
    fn shrink(&mut self) {
        let mut kept = serde_json::Map::new();
        let given = self.hook.get("hook_event_name").and_then(Value::as_str);
        let name = ["PreToolUse"].into_iter().chain(NEVER_DROPPED).find(|known| Some(*known) == given);
        if let Some(name) = name {
            kept.insert("hook_event_name".to_owned(), Value::from(name));
            match name {
                "PreToolUse" => {
                    if let Some(tool) = Self::qualified_watched(&self.hook) {
                        kept.insert("tool_name".to_owned(), Value::from(tool));
                    }
                }
                "SessionStart" => {
                    if let Some(id) = self.hook.get("session_id").filter(|v| v.as_str().is_some_and(is_engine_session_id)) {
                        kept.insert("session_id".to_owned(), id.clone());
                    }
                }
                _ => {}
            }
            for field in ATTRIBUTION_FIELDS {
                if let Some(value) = self.hook.get(field).filter(|v| v.as_str().is_some_and(is_attribution_token)) {
                    kept.insert(field.to_owned(), value.clone());
                }
            }
        }
        self.hook = Value::Object(kept);
        self.bytes = Self::charged(self.hook.to_string().len());
    }
}

/// A session id as a log line may carry it: it comes from an untrusted body.
pub fn logged_session(session_id: &str) -> String {
    session_id.chars().take(LOGGED_SESSION_CHARS).collect()
}

/// What the queue did with one hook. `Evicted` and `DroppedNew` count as drops.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    Queued,
    /// The hook was queued after dropping at least one older droppable hook to make room.
    Evicted,
    /// No room, nothing of its own to drop, and this hook is droppable.
    DroppedNew,
    /// A never-dropped hook that no eviction could fit within the byte budgets: it was queued with only the fields the consumer reads.
    Shrunk,
}

#[derive(Default, Clone, Copy)]
struct Usage {
    count: usize,
    bytes: usize,
}

#[derive(Default)]
struct State {
    items: VecDeque<HookEvent>,
    sessions: HashMap<String, Usage>,
    bytes: usize,
}

impl State {
    fn add(&mut self, event: HookEvent) {
        let usage = self.sessions.entry(event.session_id.clone()).or_default();
        usage.count += 1;
        usage.bytes += event.bytes;
        self.bytes += event.bytes;
        self.items.push_back(event);
    }

    fn take(&mut self, index: usize) -> Option<HookEvent> {
        let event = self.items.remove(index)?;
        if let Some(usage) = self.sessions.get_mut(&event.session_id) {
            usage.count -= 1;
            usage.bytes -= event.bytes;
            if usage.count == 0 {
                self.sessions.remove(&event.session_id);
            }
        }
        self.bytes -= event.bytes;
        Some(event)
    }

    /// `planned[i]` is true for an entry already chosen to go.
    fn oldest_droppable(&self, session: &str, planned: &[bool]) -> Option<usize> {
        self.items.iter().enumerate().position(|(i, e)| e.session_id == session && !e.never_dropped() && !planned[i])
    }

    /// Among the sessions with something droppable left, the one holding the most bytes (`by_bytes`) or entries, whichever resource is short;
    /// the other measure breaks a tie, then the smaller id.
    fn heaviest_with_droppable(&self, planned: &[bool], by_bytes: bool) -> Option<&str> {
        let mut usage: HashMap<&str, (usize, usize, bool)> = HashMap::new();
        for e in self.items.iter().enumerate().filter(|(i, _)| !planned[*i]).map(|(_, e)| e) {
            let entry = usage.entry(e.session_id.as_str()).or_default();
            entry.0 += 1;
            entry.1 += e.bytes;
            entry.2 |= !e.never_dropped();
        }
        usage
            .into_iter()
            .filter(|(_, (_, _, droppable))| *droppable)
            .max_by_key(|(id, (count, bytes, _))| {
                let (first, second) = if by_bytes { (*bytes, *count) } else { (*count, *bytes) };
                (first, second, std::cmp::Reverse(*id))
            })
            .map(|(id, _)| id)
    }

    /// The entries to drop, oldest first, so that `event` fits every limit; `None` when dropping everything droppable still would not make room.
    /// Nothing is dropped here: a refused newcomer must not have cost anyone else a hook.
    fn plan_room(&self, event: &HookEvent, limits: &Limits) -> Option<Vec<usize>> {
        let mut planned = vec![false; self.items.len()];
        let mut victims = Vec::new();
        let mut own = self.sessions.get(&event.session_id).copied().unwrap_or_default();
        let (mut count, mut bytes) = (self.items.len(), self.bytes);
        loop {
            let session_full = own.count >= limits.per_session || own.bytes + event.bytes > limits.session_bytes;
            let bytes_full = bytes + event.bytes > limits.global_bytes;
            if !session_full && !bytes_full && count < limits.capacity {
                return Some(victims);
            }
            let victim = if session_full {
                self.oldest_droppable(&event.session_id, &planned)
            } else {
                self.heaviest_with_droppable(&planned, bytes_full).and_then(|session| self.oldest_droppable(session, &planned))
            };
            let index = victim?;
            let gone = &self.items[index];
            planned[index] = true;
            victims.push(index);
            count -= 1;
            bytes -= gone.bytes;
            if gone.session_id == event.session_id {
                own.count -= 1;
                own.bytes -= gone.bytes;
            }
        }
    }
}

pub struct HookQueue {
    limits: Limits,
    state: Mutex<State>,
    pub(crate) ready: Notify,
    dropped: AtomicU64,
    overflow_log: LogGate,
    overflow_logged: AtomicU64,
}

impl HookQueue {
    pub fn new(limits: Limits) -> Self {
        Self {
            limits,
            state: Mutex::default(),
            ready: Notify::new(),
            dropped: AtomicU64::new(0),
            overflow_log: LogGate::new(OVERFLOW_LOG_WINDOW),
            overflow_logged: AtomicU64::new(0),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn push(&self, event: HookEvent) -> Admission {
        let (admission, drops) = self.place(event);
        if drops > 0 {
            self.dropped.fetch_add(drops, Ordering::SeqCst);
        }
        if admission != Admission::DroppedNew {
            self.ready.notify_one();
        }
        admission
    }

    /// A never-dropped hook is bound by the byte budgets only (each hook is charged at least `ENTRY_FLOOR`, so they bound the entry count too), and
    /// is shrunk and admitted rather than refused past them. How many shrunk hooks pile up under a stalled drain is not capped: `unhealthy` is the escape.
    fn place(&self, mut event: HookEvent) -> (Admission, u64) {
        let mut state = self.state();
        let mut shrunk = false;
        let plan = if event.never_dropped() {
            let uncounted = Limits { capacity: usize::MAX, per_session: usize::MAX, ..self.limits };
            let plan = state.plan_room(&event, &uncounted);
            if plan.is_none() {
                event.shrink();
                shrunk = true;
            }
            plan.or_else(|| state.plan_room(&event, &uncounted)).or_else(|| Some(Vec::new()))
        } else {
            state.plan_room(&event, &self.limits)
        };
        let Some(mut planned) = plan else {
            if self.overflow_may_be_logged(Instant::now()) {
                self.overflow_logged.fetch_add(1, Ordering::SeqCst);
                tracing::warn!(
                    session = %logged_session(&event.session_id),
                    hook = event.name(),
                    "hook queue full with nothing droppable that would make room: dropped the new hook"
                );
            }
            return (Admission::DroppedNew, 1);
        };
        planned.sort_unstable_by(|a, b| b.cmp(a));
        let evicted = planned.len() as u64;
        for index in planned {
            if let Some(gone) = state.take(index) {
                if self.overflow_may_be_logged(Instant::now()) {
                    self.overflow_logged.fetch_add(1, Ordering::SeqCst);
                    tracing::warn!(session = %logged_session(&gone.session_id), hook = gone.name(), "hook queue full: dropped a droppable hook");
                }
            }
        }
        state.add(event);
        let admission = if shrunk {
            Admission::Shrunk
        } else if evicted > 0 {
            Admission::Evicted
        } else {
            Admission::Queued
        };
        (admission, evicted)
    }

    fn overflow_may_be_logged(&self, now: Instant) -> bool {
        self.overflow_log.allow_key(OVERFLOW_LOG_KEY, now)
    }

    /// How many overflow warnings were actually written (the rest were held back by the log gate).
    #[cfg(test)]
    pub(crate) fn overflow_logged(&self) -> u64 {
        self.overflow_logged.load(Ordering::SeqCst)
    }

    pub fn pop(&self) -> Option<HookEvent> {
        self.state().take(0)
    }

    /// Empties the queue and returns how many hooks that discarded, and how many of them were never dropped.
    pub fn discard_all(&self) -> (usize, usize) {
        let mut state = self.state();
        let total = state.items.len();
        let never = state.items.iter().filter(|e| e.never_dropped()).count();
        *state = State::default();
        (total, never)
    }

    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn queued_bytes(&self) -> usize {
        self.state().bytes
    }

    #[cfg(test)]
    pub(crate) fn contents(&self) -> Vec<String> {
        self.state().items.iter().map(|e| format!("{}:{}", e.session_id, e.name())).collect()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn event(session: &str, name: &str) -> HookEvent {
        HookEvent::new(session.to_owned(), json!({ "hook_event_name": name }), 10)
    }

    fn sized(session: &str, name: &str, bytes: usize) -> HookEvent {
        HookEvent { bytes, ..event(session, name) }
    }

    fn queue(capacity: usize, per_session: usize) -> HookQueue {
        HookQueue::new(Limits { capacity, per_session, ..Limits::default() })
    }

    #[test]
    fn a_full_queue_drops_its_oldest_droppable_hook_and_keeps_the_survivors_in_order() {
        let q = queue(3, 3);
        assert_eq!(q.push(event("s1", "PreToolUse")), Admission::Queued);
        assert_eq!(q.push(event("s1", "Stop")), Admission::Queued);
        assert_eq!(q.push(event("s2", "InstructionsLoaded")), Admission::Queued);
        assert_eq!(q.push(event("s2", "Notification")), Admission::Evicted);
        assert_eq!(q.contents(), ["s1:Stop", "s2:InstructionsLoaded", "s2:Notification"]);
        assert_eq!(q.push(event("s1", "Notification")), Admission::Evicted);
        assert_eq!(q.contents(), ["s1:Stop", "s2:Notification", "s1:Notification"]);
        assert_eq!(q.dropped(), 2);
    }

    #[test]
    fn a_queue_full_of_never_dropped_hooks_still_admits_a_never_dropped_hook_and_only_drops_a_droppable_one() {
        let q = queue(2, 2);
        q.push(event("s1", "UserPromptSubmit"));
        q.push(event("s2", "StopFailure"));
        assert_eq!(q.push(event("s2", "PreToolUse")), Admission::DroppedNew);
        assert_eq!(q.push(event("s1", "Stop")), Admission::Queued);
        assert_eq!(q.contents(), ["s1:UserPromptSubmit", "s2:StopFailure", "s1:Stop"]);
        assert_eq!(q.dropped(), 1);
    }

    #[test]
    fn exactly_the_six_state_bearing_hooks_are_never_dropped() {
        for name in ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "SubagentStart", "SubagentStop"] {
            assert!(event("s", name).never_dropped(), "{name}");
        }
        assert_eq!(NEVER_DROPPED.len(), 6);
        for name in ["PreToolUse", "PostToolUse", "InstructionsLoaded", "Notification", "stop", ""] {
            assert!(!event("s", name).never_dropped(), "{name}");
        }
        let unnamed = [json!({}), json!({ "hook_event_name": 7 }), json!({ "hook_event_name": null }), json!("Stop")];
        for hook in unnamed {
            assert!(!HookEvent::new("s".into(), hook, 1).never_dropped());
        }
    }

    #[test]
    fn hooks_leave_the_queue_in_the_order_they_arrived() {
        let q = queue(8, 8);
        for name in ["SessionStart", "PreToolUse", "UserPromptSubmit", "Stop"] {
            q.push(event("s1", name));
        }
        let drained: Vec<String> = std::iter::from_fn(|| q.pop()).map(|e| e.name().to_owned()).collect();
        assert_eq!(drained, ["SessionStart", "PreToolUse", "UserPromptSubmit", "Stop"]);
    }

    #[test]
    fn a_session_whose_share_is_full_of_never_dropped_hooks_still_has_its_next_never_dropped_hook_admitted() {
        let q = queue(8, 2);
        q.push(event("b", "PreToolUse"));
        q.push(event("a", "Stop"));
        q.push(event("a", "UserPromptSubmit"));
        assert_eq!(q.push(event("a", "SessionStart")), Admission::Queued, "the share is not a limit on a hook that must be kept");
        assert_eq!(q.push(event("a", "PreToolUse")), Admission::DroppedNew);
        assert_eq!(q.push(event("b", "Stop")), Admission::Queued);
        assert_eq!(q.contents(), ["b:PreToolUse", "a:Stop", "a:UserPromptSubmit", "a:SessionStart", "b:Stop"]);
    }

    #[test]
    fn a_session_at_its_quota_evicts_only_its_own_oldest_droppable_hook() {
        let q = queue(8, 2);
        q.push(event("b", "PreToolUse"));
        q.push(event("a", "PreToolUse"));
        q.push(event("a", "InstructionsLoaded"));
        assert_eq!(q.push(event("a", "Notification")), Admission::Evicted);
        assert_eq!(q.contents(), ["b:PreToolUse", "a:InstructionsLoaded", "a:Notification"]);
    }

    #[test]
    fn a_globally_full_queue_takes_from_the_session_holding_the_most_entries() {
        let q = queue(4, 4);
        q.push(event("big", "PreToolUse"));
        q.push(event("big", "PreToolUse"));
        q.push(event("big", "Stop"));
        q.push(event("small", "PreToolUse"));
        assert_eq!(q.push(event("small", "Notification")), Admission::Evicted);
        assert_eq!(q.contents(), ["big:PreToolUse", "big:Stop", "small:PreToolUse", "small:Notification"]);
    }

    #[test]
    fn a_full_queue_with_nothing_droppable_anywhere_admits_a_never_dropped_newcomer_and_drops_a_droppable_one() {
        let q = queue(2, 2);
        q.push(event("a", "Stop"));
        q.push(event("b", "Stop"));
        assert_eq!(q.push(event("c", "Stop")), Admission::Queued);
        assert_eq!(q.push(event("c", "PreToolUse")), Admission::DroppedNew);
        assert_eq!(q.contents(), ["a:Stop", "b:Stop", "c:Stop"]);
    }

    #[test]
    fn a_session_over_its_byte_budget_drops_its_own_droppable_bytes_and_the_global_budget_binds_the_whole_queue() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 100, global_bytes: 150 });
        q.push(sized("a", "PreToolUse", 60));
        q.push(sized("b", "PreToolUse", 60));
        assert_eq!(q.push(sized("a", "Stop", 60)), Admission::Evicted, "a's own 60 bytes make room within a's 100");
        assert_eq!(q.contents(), ["b:PreToolUse", "a:Stop"]);
        assert_eq!(
            q.push(sized("c", "Stop", 60)),
            Admission::Evicted,
            "120 + 60 is over the global 150: the busiest session's droppable goes"
        );
        assert_eq!(q.contents(), ["a:Stop", "c:Stop"]);
    }

    #[test]
    fn a_session_over_its_byte_budget_alone_drops_its_own_droppable_hook() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 100, global_bytes: 10_000 });
        q.push(sized("a", "PreToolUse", 60));
        q.push(sized("b", "PreToolUse", 60));
        assert_eq!(q.push(sized("a", "Stop", 60)), Admission::Evicted);
        assert_eq!(q.contents(), ["b:PreToolUse", "a:Stop"]);
    }

    #[test]
    fn when_the_byte_budget_binds_the_session_holding_the_most_bytes_pays_not_the_one_with_the_most_entries() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 100, global_bytes: 150 });
        for _ in 0..5 {
            q.push(sized("x", "PreToolUse", 1));
        }
        q.push(sized("a", "PreToolUse", 70));
        q.push(sized("c", "PreToolUse", 70));
        assert_eq!(q.push(sized("e", "Stop", 10)), Admission::Evicted);
        assert_eq!(q.contents().iter().filter(|c| c.starts_with("x:")).count(), 5, "x lost nothing");
        assert_eq!(q.contents().last().map(String::as_str), Some("e:Stop"));
        assert_eq!(q.dropped(), 1);
    }

    #[test]
    fn a_hook_that_no_eviction_can_make_room_for_costs_nobody_else_a_hook_and_a_shrunk_one_that_still_does_not_fit_is_admitted_alone() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 200, global_bytes: 200 });
        q.push(sized("a", "PreToolUse", 40));
        q.push(sized("b", "PreToolUse", 40));
        q.push(sized("c", "Stop", 120));
        assert_eq!(q.push(sized("d", "PreToolUse", 120)), Admission::DroppedNew);
        assert_eq!(q.contents(), ["a:PreToolUse", "b:PreToolUse", "c:Stop"]);
        assert_eq!(q.push(sized("d", "Stop", 120)), Admission::Shrunk, "80 droppable bytes freed still leaves 120 + 120 over 200");
        assert_eq!(
            q.contents(),
            ["a:PreToolUse", "b:PreToolUse", "c:Stop", "d:Stop"],
            "even shrunk it is charged ENTRY_FLOOR: it fits nowhere and evicts nothing"
        );
        assert_eq!(q.dropped(), 1);
    }

    #[test]
    fn a_never_dropped_hook_larger_than_its_session_budget_is_shrunk_and_evicts_nothing() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 100, global_bytes: 10_000 });
        q.push(sized("s", "PreToolUse", 30));
        assert_eq!(q.push(sized("s", "Stop", 101)), Admission::Shrunk);
        assert_eq!(q.contents(), ["s:PreToolUse", "s:Stop"]);
    }

    #[test]
    fn a_shrunk_hook_keeps_only_what_the_consumer_reads_and_is_sized_by_it() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 100, global_bytes: 10_000 });
        let body = "x".repeat(10_000);
        let hook = json!({ "hook_event_name": "SessionStart", "session_id": "engine-1", "cwd": body, "transcript_path": "p" });
        assert_eq!(q.push(HookEvent::new("s".into(), hook, 10_000)), Admission::Shrunk);
        let watched = json!({
            "hook_event_name": "PreToolUse", "tool_name": "mcp__loom-tasks__wake_me", "tool_input": { "k": body }, "session_id": "no",
            "agent_id": "agent-1", "tool_use_id": "toolu_01",
        });
        assert_eq!(q.push(HookEvent::new("s".into(), watched, 10_000)), Admission::Shrunk);
        let (first, second) = (q.pop().map(|e| (e.hook, e.bytes)), q.pop().map(|e| (e.hook, e.bytes)));
        assert_eq!(first.as_ref().map(|f| &f.0), Some(&json!({ "hook_event_name": "SessionStart", "session_id": "engine-1" })));
        let kept = json!({ "hook_event_name": "PreToolUse", "tool_name": "mcp__loom-tasks__wake_me", "agent_id": "agent-1", "tool_use_id": "toolu_01" });
        assert_eq!(second.as_ref().map(|f| &f.0), Some(&kept));
        assert!(
            first.is_some_and(|f| f.1 == ENTRY_FLOOR) && second.is_some_and(|f| f.1 == ENTRY_FLOOR),
            "a shrunk hook is charged the floor"
        );
    }

    /// RPR f62b55a8: the reference keys tool attribution on the QUALIFIED name, and `memory_write` exists on two servers.
    #[test]
    fn a_shrunk_watched_hook_keeps_the_qualified_table_name_and_nothing_for_a_foreign_server_or_a_bare_name() {
        let q = HookQueue::new(Limits { session_bytes: 1, ..Limits::default() });
        let tool_of = |name: &str| {
            let hook = json!({ "hook_event_name": "PreToolUse", "tool_name": name });
            assert_eq!(q.push(HookEvent::new("s".into(), hook, 1000)), Admission::Shrunk, "{name}");
            q.pop().and_then(|e| e.hook.get("tool_name").and_then(Value::as_str).map(str::to_owned))
        };
        let (tasks, orchestration) = (tool_of("mcp__loom-tasks__memory_write"), tool_of("mcp__loom-orchestration__worker_report"));
        assert_eq!(tasks.as_deref(), Some("mcp__loom-tasks__memory_write"));
        assert_eq!(orchestration.as_deref(), Some("mcp__loom-orchestration__worker_report"));
        assert_ne!(tasks, orchestration);
        assert_eq!(tool_of("mcp__loom-orchestration__memory_write"), None, "the table lists memory_write for loom-tasks only");
        assert_eq!(tool_of("mcp__evil__wake_me"), None);
        assert_eq!(tool_of("wake_me"), None);
    }

    #[test]
    fn a_shrunk_hook_keeps_an_attribution_field_only_when_it_is_a_short_plain_token() {
        let q = HookQueue::new(Limits { session_bytes: 1, ..Limits::default() });
        let kept = |field: &str, value: &str| {
            let hook = json!({ "hook_event_name": "SubagentStart", field: value });
            assert_eq!(q.push(HookEvent::new("s".into(), hook, 1000)), Admission::Shrunk);
            q.pop().and_then(|e| e.hook.get(field).and_then(Value::as_str).map(str::to_owned))
        };
        for field in ["agent_id", "agent_type", "tool_use_id"] {
            assert_eq!(kept(field, &"a".repeat(64)).as_deref(), Some("a".repeat(64).as_str()), "{field}");
            assert_eq!(kept(field, "A.b_c:d-1").as_deref(), Some("A.b_c:d-1"), "{field}");
            assert_eq!(kept(field, &"a".repeat(65)), None, "{field}");
            assert_eq!(kept(field, "a b"), None, "{field}");
            assert_eq!(kept(field, "a\n"), None, "{field}");
        }
    }

    /// A flood of tiny hooks with nothing draining is bounded by charged bytes: past the budget they are shrunk, and each such admission is reported.
    #[test]
    fn a_flood_of_tiny_never_dropped_hooks_fills_the_budget_by_the_floor_and_is_then_shrunk() {
        let q = HookQueue::new(Limits { global_bytes: 64 * ENTRY_FLOOR, ..Limits::default() });
        let (mut queued, mut shrunk) = (0, 0);
        for i in 0..200 {
            match q.push(event(&format!("s{i}"), "Stop")) {
                Admission::Queued => queued += 1,
                Admission::Shrunk => shrunk += 1,
                other => panic!("{other:?}"),
            }
        }
        assert_eq!((queued, shrunk), (64, 136), "the budget holds 64 floors, the rest were shrunk and still admitted");
        assert_eq!(q.contents().len(), 200);
    }

    /// 40 hooks of about 1 MiB each, one per session, past the 32 MiB global budget with nothing draining: all are admitted, and the queue holds at most
    /// the budget plus one shrunk hook each.
    fn flood_with_a_megabyte_in(hook_of: impl Fn(&str) -> Value) {
        let q = HookQueue::new(Limits::default());
        let big = "x".repeat(1024 * 1024 - 1024);
        let mut shrunk = 0;
        for i in 0..40 {
            let hook = hook_of(&big);
            let size = hook.to_string().len();
            let admission = q.push(HookEvent::new(format!("s{i}"), hook, size));
            assert_ne!(admission, Admission::DroppedNew);
            shrunk += usize::from(admission == Admission::Shrunk);
        }
        assert_eq!(q.contents().len(), 40, "every hook was admitted");
        assert!(shrunk >= 5, "{shrunk} hooks were shrunk");
        assert!(q.queued_bytes() <= GLOBAL_BYTES + 40 * ENTRY_FLOOR, "the queue holds {} bytes", q.queued_bytes());
    }

    #[test]
    fn a_megabyte_tool_name_on_a_stop_hook_cannot_grow_the_queue_past_the_budget() {
        flood_with_a_megabyte_in(|big| json!({ "hook_event_name": "Stop", "tool_name": big }));
    }

    #[test]
    fn a_megabyte_server_name_on_a_watched_tool_hook_cannot_grow_the_queue_past_the_budget() {
        flood_with_a_megabyte_in(|big| json!({ "hook_event_name": "PreToolUse", "tool_name": format!("mcp__{big}__wake_me") }));
    }

    #[test]
    fn a_shrunk_hook_never_weighs_more_than_the_shrunk_maximum_whatever_its_fields_hold() {
        let q = HookQueue::new(Limits { session_bytes: 1, ..Limits::default() });
        let big = "x".repeat(10_000);
        let id = "a".repeat(128);
        let mut kinds: Vec<&str> = NEVER_DROPPED.to_vec();
        kinds.push("PreToolUse");
        for (i, kind) in kinds.into_iter().enumerate() {
            let token = "t".repeat(64);
            let hook = json!({
                "hook_event_name": kind, "tool_name": "mcp__loom-orchestration__worker_report", "session_id": id, "tool_input": big, "cwd": big,
                "agent_id": token, "agent_type": token, "tool_use_id": token,
            });
            assert_eq!(q.push(HookEvent::new(format!("s{i}"), hook, 10_000)), Admission::Shrunk, "{kind}");
        }
        let mut widest = 0;
        while let Some(e) = q.pop() {
            let size = e.hook.to_string().len();
            assert!(size <= MAX_SHRUNK_BYTES, "{} is {size} bytes", e.name());
            assert_eq!(e.bytes, ENTRY_FLOOR, "a shrunk hook is charged the floor");
            widest = widest.max(size);
        }
        assert!(widest > MAX_SHRUNK_BYTES * 3 / 4, "the constant is not wildly loose: the widest is {widest}");
    }

    #[test]
    fn a_shrunk_session_start_drops_an_engine_id_the_daemon_would_refuse() {
        let q = HookQueue::new(Limits { session_bytes: 1, ..Limits::default() });
        for refused in ["--add-dir=/", "a\r\n", "..", &"a".repeat(129)] {
            let start = json!({ "hook_event_name": "SessionStart", "session_id": refused });
            assert_eq!(q.push(HookEvent::new("s".into(), start, 1000)), Admission::Shrunk);
            assert_eq!(q.pop().map(|e| e.hook), Some(json!({ "hook_event_name": "SessionStart" })), "{refused:?}");
        }
    }

    #[test]
    fn one_session_flooding_never_dropped_megabyte_bodies_is_all_admitted_within_its_own_byte_budget() {
        let q = HookQueue::new(Limits::default());
        let body = "x".repeat(1024 * 1024 - 1024);
        for i in 0..40 {
            let hook = json!({ "hook_event_name": "Stop", "pad": body });
            let size = hook.to_string().len();
            assert_ne!(q.push(HookEvent::new("s".to_owned(), hook, size)), Admission::DroppedNew);
            assert!(q.queued_bytes() <= PER_SESSION_BYTES + 40 * ENTRY_FLOOR, "after {i} hooks: {}", q.queued_bytes());
        }
        assert_eq!(q.contents().len(), 40);
    }

    #[test]
    fn a_flood_of_never_dropped_megabyte_bodies_past_the_global_budget_is_all_admitted_and_the_queue_stays_bounded() {
        let q = HookQueue::new(Limits::default());
        let body = "x".repeat(1024 * 1024 - 1024);
        let mut shrunk = 0;
        for i in 0..80 {
            let hook = json!({ "hook_event_name": "Stop", "pad": body });
            let size = hook.to_string().len();
            let admission = q.push(HookEvent::new(format!("s{i}"), hook, size));
            assert_ne!(admission, Admission::DroppedNew);
            shrunk += usize::from(admission == Admission::Shrunk);
            assert!(q.queued_bytes() <= GLOBAL_BYTES + 80 * ENTRY_FLOOR, "after {i} hooks: {}", q.queued_bytes());
        }
        assert_eq!(q.contents().len(), 80, "every hook was admitted");
        assert!(shrunk > 40, "the budget bound the bodies, not the hooks: {shrunk} shrunk");
    }

    fn tool_use(session: &str, tool: &str) -> HookEvent {
        HookEvent::new(session.to_owned(), json!({ "hook_event_name": "PreToolUse", "tool_name": tool }), 10)
    }

    #[test]
    fn a_pre_tool_use_of_a_watched_tool_is_never_dropped_and_any_other_stays_droppable() {
        for tool in [
            "mcp__loom-orchestration__worker_report",
            "mcp__loom-tasks__memory_write",
            "mcp__loom-tasks__wake_cancel",
            "mcp__x__run_gate",
            "worker_report",
            "tasks_defer_item_ack",
        ] {
            assert!(tool_use("s", tool).never_dropped(), "{tool}");
        }
        for tool in [
            "Bash",
            "Read",
            "mcp__loom-tasks__tasks_list",
            "mcp__loom-tasks__tasks_get",
            "mcp__x",
            "mcp__worker_report",
            "",
            "tasks_updatex",
        ] {
            assert!(!tool_use("s", tool).never_dropped(), "{tool}");
        }
        let raw = |hook: Value| HookEvent::new("s".into(), hook, 1);
        assert!(!raw(json!({ "hook_event_name": "PreToolUse", "tool_name": 7 })).never_dropped());
        assert!(!raw(json!({ "hook_event_name": "PreToolUse" })).never_dropped());
        assert!(!raw(json!({ "hook_event_name": "PostToolUse", "tool_name": "worker_report" })).never_dropped());
        assert_eq!(WATCHED_TOOLS.len(), 11);
    }

    #[test]
    fn a_full_queue_sheds_a_plain_tool_hook_before_a_watched_one() {
        let q = queue(2, 2);
        q.push(tool_use("s", "mcp__loom-tasks__wake_me"));
        q.push(tool_use("s", "Bash"));
        assert_eq!(q.push(event("s", "Notification")), Admission::Evicted);
        assert_eq!(q.contents(), ["s:PreToolUse", "s:Notification"]);
        let second_watched = q.push(tool_use("s", "mcp__loom-tasks__wake_me"));
        assert_eq!(second_watched, Admission::Queued, "a second watched call is kept beside the plain hook");
        assert_eq!(q.contents(), ["s:PreToolUse", "s:Notification", "s:PreToolUse"]);
    }

    #[test]
    fn the_default_limits_are_the_documented_ones() {
        assert_eq!(
            Limits::default(),
            Limits { capacity: 1024, per_session: 256, session_bytes: 8 * 1024 * 1024, global_bytes: 32 * 1024 * 1024 }
        );
    }

    #[test]
    fn overflow_warnings_are_written_once_a_window_however_many_hooks_overflow() {
        let q = queue(1, 1);
        q.push(event("s", "Stop"));
        for _ in 0..20 {
            q.push(event("s", "PreToolUse"));
        }
        assert_eq!(q.dropped(), 20);
        assert_eq!(q.overflow_logged(), 1);
        let start = Instant::now();
        assert!(q.overflow_may_be_logged(start + OVERFLOW_LOG_WINDOW * 2));
    }

    #[test]
    fn a_tie_on_the_short_resource_goes_to_the_other_measure_then_to_the_smaller_session_id() {
        let by_count = || HookQueue::new(Limits { capacity: 4, per_session: 10, ..Limits::default() });
        let q = by_count();
        for (session, bytes) in [("a", 5), ("b", 30), ("a", 5), ("b", 30)] {
            q.push(sized(session, "PreToolUse", bytes));
        }
        q.push(sized("z", "Notification", 1));
        assert_eq!(
            q.contents(),
            ["a:PreToolUse", "a:PreToolUse", "b:PreToolUse", "z:Notification"],
            "equal counts: the session with more bytes pays"
        );

        let q = by_count();
        for session in ["b", "a", "b", "a"] {
            q.push(sized(session, "PreToolUse", 10));
        }
        q.push(sized("z", "Notification", 1));
        assert_eq!(
            q.contents(),
            ["b:PreToolUse", "b:PreToolUse", "a:PreToolUse", "z:Notification"],
            "equal counts and bytes: the smaller id pays"
        );

        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 1000, global_bytes: 130 });
        q.push(sized("a", "PreToolUse", 60));
        q.push(sized("b", "PreToolUse", 30));
        q.push(sized("b", "PreToolUse", 30));
        q.push(sized("z", "Notification", 20));
        assert_eq!(q.contents(), ["a:PreToolUse", "b:PreToolUse", "z:Notification"], "equal bytes: the session with more entries pays");
    }

    #[test]
    fn discarding_reports_how_many_hooks_and_how_many_never_dropped_ones_were_lost() {
        let q = queue(8, 8);
        for name in ["PreToolUse", "Stop", "SessionStart", "UserPromptSubmit"] {
            q.push(event("s", name));
        }
        assert_eq!(q.discard_all(), (4, 3));
        assert!(q.pop().is_none());
    }

    #[test]
    fn a_logged_session_id_is_cut_to_64_characters() {
        assert_eq!(logged_session(&"x".repeat(500)).len(), 64);
        assert_eq!(logged_session("short"), "short");
    }
}
