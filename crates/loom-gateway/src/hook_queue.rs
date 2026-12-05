//! The bounded queue behind `POST /internal/hook` and its overflow policy. A flooding session pays for its own flood: its quota and byte budget
//! are enforced against its own entries first, and only a full queue takes from the busiest session.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Instant;

use serde_json::Value;
use tokio::sync::Notify;

use crate::guard::LogGate;

pub const HOOK_QUEUE_CAPACITY: usize = 1024;
pub const PER_SESSION_QUOTA: usize = 256;
pub const PER_SESSION_BYTES: usize = 8 * 1024 * 1024;
pub const GLOBAL_BYTES: usize = 32 * 1024 * 1024;
const LOGGED_SESSION_CHARS: usize = 64;

/// Hooks whose loss loses session state, so they are never dropped. Every other name, and a hook with no name, is telemetry and may be.
/// Why each is here: docs/cutover-notes.md, "Hook ingress queue".
const NEVER_DROPPED: [&str; 6] = ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "SubagentStart", "SubagentStop"];

/// The write/action tools whose `PreToolUse` the reference correlates with the MCP call that follows (`WATCHED_TOOLS`, tool-attribution.ts).
/// Dropping one of two concurrent hooks for the same tool would turn an honest "ambiguous" attribution into a confident wrong one.
const WATCHED_TOOLS: [&str; 11] = [
    "worker_report",
    "run_gate",
    "gate_cancel",
    "memory_write",
    "memory_forget",
    "tasks_create",
    "tasks_update",
    "tasks_defer_item",
    "tasks_defer_item_ack",
    "wake_me",
    "wake_cancel",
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
    /// The size of the request body the hook arrived in.
    pub bytes: usize,
    never_dropped: bool,
}

impl HookEvent {
    pub fn new(session_id: String, hook: Value, bytes: usize) -> Self {
        let never_dropped = Self::classify(&hook);
        Self { session_id, hook, bytes, never_dropped }
    }

    pub(crate) fn never_dropped(&self) -> bool {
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
    fn watched_tool(hook: &Value) -> bool {
        let Some(tool) = hook.get("tool_name").and_then(Value::as_str) else {
            return false;
        };
        let parts: Vec<&str> = tool.split("__").collect();
        let bare = if parts.len() >= 3 { parts[2..].join("__") } else { tool.to_owned() };
        WATCHED_TOOLS.contains(&bare.as_str())
    }

    fn name(&self) -> &str {
        self.hook.get("hook_event_name").and_then(Value::as_str).unwrap_or("?")
    }
}

/// A session id as a log line may carry it: it comes from an untrusted body.
pub fn logged_session(session_id: &str) -> String {
    session_id.chars().take(LOGGED_SESSION_CHARS).collect()
}

/// What the queue did with one hook. Every variant but `Queued` counts as a drop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    Queued,
    /// The hook was queued after dropping at least one older droppable hook to make room.
    Evicted,
    /// No room, nothing of its own to drop, and this hook is droppable.
    DroppedNew,
    /// No room, nothing droppable to take it from, and this hook is never dropped.
    Refused,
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
        if matches!(admission, Admission::Queued | Admission::Evicted) {
            self.ready.notify_one();
        }
        admission
    }

    fn place(&self, event: HookEvent) -> (Admission, u64) {
        let mut state = self.state();
        let Some(mut planned) = state.plan_room(&event, &self.limits) else {
            let refused = event.never_dropped();
            if self.overflow_may_be_logged(Instant::now()) {
                self.overflow_logged.fetch_add(1, Ordering::SeqCst);
                tracing::warn!(
                    session = %logged_session(&event.session_id),
                    hook = event.name(),
                    "hook queue full with nothing droppable that would make room: {} the new hook",
                    if refused { "refused" } else { "dropped" }
                );
            }
            return (if refused { Admission::Refused } else { Admission::DroppedNew }, 1);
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
        (if evicted > 0 { Admission::Evicted } else { Admission::Queued }, evicted)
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
        assert_eq!(q.push(event("s2", "SessionStart")), Admission::Evicted);
        assert_eq!(q.contents(), ["s1:Stop", "s2:InstructionsLoaded", "s2:SessionStart"]);
        assert_eq!(q.push(event("s1", "SubagentStop")), Admission::Evicted);
        assert_eq!(q.contents(), ["s1:Stop", "s2:SessionStart", "s1:SubagentStop"]);
        assert_eq!(q.dropped(), 2);
    }

    #[test]
    fn a_queue_full_of_never_dropped_hooks_refuses_a_never_dropped_hook_and_only_drops_a_droppable_one() {
        let q = queue(2, 2);
        q.push(event("s1", "UserPromptSubmit"));
        q.push(event("s2", "StopFailure"));
        assert_eq!(q.push(event("s2", "PreToolUse")), Admission::DroppedNew);
        assert_eq!(q.push(event("s1", "Stop")), Admission::Refused);
        assert_eq!(q.contents(), ["s1:UserPromptSubmit", "s2:StopFailure"]);
        assert_eq!(q.dropped(), 2);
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
    fn a_session_at_its_quota_of_never_dropped_hooks_cannot_make_another_session_lose_a_hook() {
        let q = queue(8, 2);
        q.push(event("b", "PreToolUse"));
        q.push(event("a", "Stop"));
        q.push(event("a", "UserPromptSubmit"));
        assert_eq!(q.push(event("a", "Stop")), Admission::Refused, "the flooding session's own never-dropped hook is the one refused");
        assert_eq!(q.push(event("a", "PreToolUse")), Admission::DroppedNew);
        assert_eq!(q.push(event("b", "Stop")), Admission::Queued);
        assert_eq!(q.contents(), ["b:PreToolUse", "a:Stop", "a:UserPromptSubmit", "b:Stop"]);
    }

    #[test]
    fn a_session_at_its_quota_evicts_only_its_own_oldest_droppable_hook() {
        let q = queue(8, 2);
        q.push(event("b", "PreToolUse"));
        q.push(event("a", "PreToolUse"));
        q.push(event("a", "InstructionsLoaded"));
        assert_eq!(q.push(event("a", "Stop")), Admission::Evicted);
        assert_eq!(q.contents(), ["b:PreToolUse", "a:InstructionsLoaded", "a:Stop"]);
    }

    #[test]
    fn a_globally_full_queue_takes_from_the_session_holding_the_most_entries() {
        let q = queue(4, 4);
        q.push(event("big", "PreToolUse"));
        q.push(event("big", "PreToolUse"));
        q.push(event("big", "Stop"));
        q.push(event("small", "PreToolUse"));
        assert_eq!(q.push(event("small", "Stop")), Admission::Evicted);
        assert_eq!(q.contents(), ["big:PreToolUse", "big:Stop", "small:PreToolUse", "small:Stop"]);
    }

    #[test]
    fn a_globally_full_queue_with_nothing_droppable_anywhere_refuses_the_newcomer() {
        let q = queue(2, 2);
        q.push(event("a", "Stop"));
        q.push(event("b", "Stop"));
        assert_eq!(q.push(event("c", "Stop")), Admission::Refused);
        assert_eq!(q.push(event("c", "PreToolUse")), Admission::DroppedNew);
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
    fn a_hook_that_no_eviction_can_make_room_for_costs_nobody_else_a_hook() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 200, global_bytes: 200 });
        q.push(sized("a", "PreToolUse", 40));
        q.push(sized("b", "PreToolUse", 40));
        q.push(sized("c", "Stop", 120));
        assert_eq!(q.push(sized("d", "Stop", 120)), Admission::Refused, "80 droppable bytes freed still leaves 120 + 120 over 200");
        assert_eq!(q.contents(), ["a:PreToolUse", "b:PreToolUse", "c:Stop"]);
        assert_eq!(q.push(sized("d", "PreToolUse", 120)), Admission::DroppedNew);
        assert_eq!(q.contents(), ["a:PreToolUse", "b:PreToolUse", "c:Stop"]);
        assert_eq!(q.dropped(), 2);
    }

    #[test]
    fn a_hook_larger_than_its_session_budget_evicts_nothing() {
        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 100, global_bytes: 10_000 });
        q.push(sized("s", "PreToolUse", 30));
        assert_eq!(q.push(sized("s", "Stop", 101)), Admission::Refused);
        assert_eq!(q.contents(), ["s:PreToolUse"]);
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
        assert_eq!(q.push(event("s", "Stop")), Admission::Evicted);
        assert_eq!(q.contents(), ["s:PreToolUse", "s:Stop"]);
        let second_watched = q.push(tool_use("s", "mcp__loom-tasks__wake_me"));
        assert_eq!(second_watched, Admission::Refused, "the second watched call has nothing droppable to displace");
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
        q.push(sized("z", "Stop", 1));
        assert_eq!(
            q.contents(),
            ["a:PreToolUse", "a:PreToolUse", "b:PreToolUse", "z:Stop"],
            "equal counts: the session with more bytes pays"
        );

        let q = by_count();
        for session in ["b", "a", "b", "a"] {
            q.push(sized(session, "PreToolUse", 10));
        }
        q.push(sized("z", "Stop", 1));
        assert_eq!(q.contents(), ["b:PreToolUse", "b:PreToolUse", "a:PreToolUse", "z:Stop"], "equal counts and bytes: the smaller id pays");

        let q = HookQueue::new(Limits { capacity: 100, per_session: 100, session_bytes: 1000, global_bytes: 130 });
        q.push(sized("a", "PreToolUse", 60));
        q.push(sized("b", "PreToolUse", 30));
        q.push(sized("b", "PreToolUse", 30));
        q.push(sized("z", "Stop", 20));
        assert_eq!(q.contents(), ["a:PreToolUse", "b:PreToolUse", "z:Stop"], "equal bytes: the session with more entries pays");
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
