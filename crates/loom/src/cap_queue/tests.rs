use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use loom_session::{ClaimMode, ClaimRefused};

use super::*;

const START: u64 = 1_000_000;

struct Manual(AtomicU64);

impl Clock for Manual {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

fn clock() -> Arc<Manual> {
    Arc::new(Manual(AtomicU64::new(START)))
}

fn advance(clock: &Manual, ms: u64) {
    clock.0.fetch_add(ms, Ordering::SeqCst);
}

fn queue(clock: &Arc<Manual>) -> CapQueue {
    CapQueue::new(clock.clone(), None)
}

fn plain() -> ReviewTarget {
    ReviewTarget::default()
}

fn tasked(queue: &mut CapQueue, manager: &str, task: &str) -> CapQueued {
    queue.record(manager, "agent", Some(task), "kickoff", plain())
}

fn taskless(queue: &mut CapQueue, manager: &str, agent: &str, review: ReviewTarget) -> CapQueued {
    queue.record(manager, agent, None, "kickoff", review)
}

fn ops(queued: &[CapQueued]) -> Vec<&str> {
    queued.iter().map(|q| q.op_id.as_str()).collect()
}

#[test]
fn a_record_projects_what_a_caller_may_see_and_labels_the_prompt() {
    let clock = clock();
    let mut queue = queue(&clock);
    let queued = queue.record("m", "a", Some("t"), "do it", ReviewTarget { worker_session_id: Some("w".into()), task_id: None });
    assert_eq!((queued.manager_id.as_str(), queued.agent_id.as_str(), queued.task_id.as_deref()), ("m", "a", Some("t")));
    assert_eq!((queued.kickoff_label.as_str(), queued.queued_at_ms), ("do it", START));
    assert_eq!(queued.review_of_worker_session_id.as_deref(), Some("w"));
    assert_eq!(queued.review_of_task_id, None);
    assert_eq!(queued.op_id.len(), 36, "an op id is a uuid");
    assert_eq!(queue.list_by_manager("m"), [queued]);
}

#[test]
fn an_empty_review_id_is_no_review_id() {
    let clock = clock();
    let mut queue = queue(&clock);
    let queued = queue.record("m", "a", None, "k", ReviewTarget { worker_session_id: Some(String::new()), task_id: Some(String::new()) });
    assert_eq!((queued.review_of_worker_session_id, queued.review_of_task_id), (None, None));
    let kept = queue.record("m", "a", None, "k", ReviewTarget { worker_session_id: Some("w".into()), task_id: Some(String::new()) });
    assert_eq!((kept.review_of_worker_session_id.as_deref(), kept.review_of_task_id), (Some("w"), None));
}

#[test]
fn a_label_is_cut_at_120_utf16_units_and_never_inside_a_pair() {
    assert_eq!(kickoff_label(&"a".repeat(120)), "a".repeat(120), "120 units fit whole");
    assert_eq!(kickoff_label(&"a".repeat(121)), format!("{}…", "a".repeat(120)));
    let pairs = "😀".repeat(61);
    assert_eq!(kickoff_label(&pairs), format!("{}…", "😀".repeat(60)), "60 pairs are 120 units; the 61st is dropped whole");
    let odd = format!("{}{}", "a".repeat(119), "😀😀");
    assert_eq!(kickoff_label(&odd), format!("{}…", "a".repeat(119)), "a pair that would straddle the cut goes whole");
}

#[test]
fn the_oldest_entry_of_a_manager_is_taken_first_whatever_the_other_managers_hold() {
    let clock = clock();
    let mut queue = queue(&clock);
    let first = tasked(&mut queue, "m1", "t1");
    let _other = tasked(&mut queue, "m2", "t2");
    let second = tasked(&mut queue, "m1", "t3");
    assert_eq!(queue.take_oldest("m1").map(|e| e.queued.op_id), Some(first.op_id));
    assert_eq!(queue.take_oldest("m1").map(|e| e.queued.op_id), Some(second.op_id));
    assert_eq!(queue.take_oldest("m1"), None);
    assert!(queue.take_oldest("m2").is_some(), "another manager's entry is untouched");
}

#[test]
fn a_second_intent_for_a_task_replaces_the_first_where_it_stands() {
    let clock = clock();
    let mut queue = queue(&clock);
    tasked(&mut queue, "m", "t1");
    let middle = tasked(&mut queue, "m", "t2");
    tasked(&mut queue, "m", "t3");
    let again = tasked(&mut queue, "m", "t2");
    let listed = queue.list_by_manager("m");
    assert_eq!(listed.len(), 3);
    assert_eq!(listed[1].op_id, again.op_id, "the replacement keeps the place");
    assert_ne!(again.op_id, middle.op_id);
}

/// A drain that hit a condition of the moment puts the entry back where it was: same op id, front of the queue, still cancellable by that id.
#[test]
fn a_requeued_entry_keeps_its_op_id_and_the_front_of_the_queue() {
    let clock = clock();
    let mut queue = queue(&clock);
    let first = tasked(&mut queue, "m", "t1");
    let second = tasked(&mut queue, "m", "t2");
    let popped = queue.take_oldest("m").unwrap();
    assert_eq!(popped.queued, first);
    queue.requeue_front(popped);
    assert_eq!(ops(&queue.list_by_manager("m")), [first.op_id.as_str(), second.op_id.as_str()]);
    assert_eq!(queue.cancel("m", &first.op_id), CancelResult::Cancelled, "no longer reported as fired");
}

#[test]
fn a_requeued_taskless_entry_goes_in_front_of_the_taskless_entries_behind_it() {
    let clock = clock();
    let mut queue = queue(&clock);
    let first = taskless(&mut queue, "m", "a", plain());
    let second = taskless(&mut queue, "m", "a", plain());
    let popped = queue.take_oldest("m").unwrap();
    queue.requeue_front(popped);
    assert_eq!(ops(&queue.list_by_manager("m")), [first.op_id.as_str(), second.op_id.as_str()]);
}

#[test]
fn an_entry_is_reaped_at_exactly_the_ttl_by_every_kind_of_call_and_the_notifier_is_told() {
    type Call = fn(&mut CapQueue);
    let calls: [(&str, Call); 5] = [
        ("list", |q| drop(q.list_by_manager("m"))),
        ("record", |q| drop(q.record("m", "a", Some("later"), "k", ReviewTarget::default()))),
        ("cancel", |q| drop(q.cancel("m", "unknown"))),
        ("take", |q| drop(q.take_oldest("someone-else"))),
        ("clear", |q| q.clear_for_task("nothing")),
    ];
    for (name, call) in calls {
        let clock = clock();
        let told: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = told.clone();
        let notify: ReapNotifier = Box::new(move |reaped| sink.lock().unwrap().extend(reaped.iter().map(|q| q.op_id.clone())));
        let mut queue = CapQueue::new(clock.clone(), Some(notify));
        let queued = tasked(&mut queue, "m", "t");
        advance(&clock, CAP_QUEUE_TTL_MS - 1);
        queue.list_by_manager("m");
        assert_eq!(queue.entries.len(), 1, "{name}: alive one millisecond before the TTL");
        advance(&clock, 1);
        call(&mut queue);
        if name == "clear" {
            assert!(queue.entries.len() == 1, "a clear is not a read and does not reap");
            queue.list_by_manager("m");
        }
        assert!(!queue.entries.iter().any(|(_, e)| e.queued.op_id == queued.op_id), "{name}: reaped at the TTL");
        assert_eq!(*told.lock().unwrap(), std::slice::from_ref(&queued.op_id), "{name}: the notifier named it once");
    }
}

#[test]
fn the_oldest_entry_is_evicted_when_the_queue_is_full() {
    let clock = clock();
    let mut queue = queue(&clock);
    let oldest = tasked(&mut queue, "m", "t0");
    for n in 1..CAP_QUEUE_MAX {
        tasked(&mut queue, "m", &format!("t{n}"));
    }
    assert_eq!(queue.list_by_manager("m").len(), CAP_QUEUE_MAX);
    let newest = tasked(&mut queue, "m", "overflow");
    let listed = queue.list_by_manager("m");
    assert_eq!(listed.len(), CAP_QUEUE_MAX);
    assert!(!ops(&listed).contains(&oldest.op_id.as_str()));
    assert_eq!(listed.last().map(|q| &q.op_id), Some(&newest.op_id));
}

#[test]
fn a_clear_for_a_task_removes_only_that_tasks_marker() {
    let clock = clock();
    let mut queue = queue(&clock);
    tasked(&mut queue, "m", "t1");
    let kept = tasked(&mut queue, "m", "t2");
    taskless(&mut queue, "m", "a", plain());
    queue.clear_for_task("t1");
    queue.clear_for_task("never-queued");
    assert_eq!(queue.list_by_manager("m").len(), 2);
    assert_eq!(queue.list_by_manager("m")[0].op_id, kept.op_id);
}

/// Decisions beb6f2b5 and e3c6ec8a: a taskless success clears the OLDEST entry of its own review target, never a sibling of another target or
/// another agent's, and never every match.
#[test]
fn a_taskless_clear_removes_one_entry_of_the_same_review_target_and_no_sibling() {
    let clock = clock();
    let mut queue = queue(&clock);
    let review = |w: &str| ReviewTarget { worker_session_id: Some(w.into()), task_id: None };
    let plain_a = taskless(&mut queue, "m", "a", plain());
    let plain_b = taskless(&mut queue, "m", "a", plain());
    let reviewing = taskless(&mut queue, "m", "a", review("w1"));
    let other_agent = taskless(&mut queue, "m", "b", plain());
    let other_manager = taskless(&mut queue, "m2", "a", plain());
    queue.clear_taskless_for_agent("m", "a", &plain());
    assert_eq!(ops(&queue.list_by_manager("m")), [plain_b.op_id.as_str(), reviewing.op_id.as_str(), other_agent.op_id.as_str()]);
    assert_eq!(queue.list_by_manager("m2"), [other_manager]);
    queue.clear_taskless_for_agent("m", "a", &review("w1"));
    assert!(!ops(&queue.list_by_manager("m")).contains(&reviewing.op_id.as_str()));
    queue.clear_taskless_for_agent("m", "a", &review("w-unknown"));
    assert_eq!(queue.list_by_manager("m").len(), 2, "no entry of that target: nothing goes");
    assert_ne!(plain_a.op_id, plain_b.op_id);
}

#[test]
fn a_clear_by_op_id_removes_that_entry_for_its_own_manager_only() {
    let clock = clock();
    let mut queue = queue(&clock);
    let one = taskless(&mut queue, "m", "a", plain());
    let two = taskless(&mut queue, "m", "a", plain());
    queue.clear_by_op_id("other", &one.op_id);
    assert_eq!(queue.list_by_manager("m").len(), 2, "another manager's clear does nothing");
    queue.clear_by_op_id("m", &one.op_id);
    queue.clear_by_op_id("m", &one.op_id);
    assert_eq!(queue.list_by_manager("m"), [two], "the sibling that looks the same stays");
}

#[test]
fn a_manager_recycle_moves_its_entries_onto_the_successor_in_their_order() {
    let clock = clock();
    let mut queue = queue(&clock);
    let first = tasked(&mut queue, "old", "t1");
    tasked(&mut queue, "other", "t2");
    let second = taskless(&mut queue, "old", "a", plain());
    assert_eq!(queue.reparent("old", "new"), 2);
    assert!(queue.list_by_manager("old").is_empty());
    assert_eq!(ops(&queue.list_by_manager("new")), [first.op_id.as_str(), second.op_id.as_str()]);
    assert_eq!(queue.reparent("old", "new"), 0);
}

fn with_op_ids(queue: &mut CapQueue, ids: &[&str]) {
    for (id, (_, entry)) in ids.iter().zip(queue.entries.iter_mut()) {
        entry.queued.op_id = (*id).to_owned();
    }
}

#[test]
fn a_cancel_takes_a_full_op_id_or_an_unambiguous_prefix_of_eight_or_more() {
    let clock = clock();
    let mut queue = queue(&clock);
    for task in ["t1", "t2", "t3", "t4"] {
        tasked(&mut queue, "m", task);
    }
    with_op_ids(&mut queue, &["aaaaaaaa-1111", "aaaaaaaa-2222", "bbbbbbbb-3333", "cccc"]);
    assert_eq!(queue.cancel("m", "bbbbbbbb"), CancelResult::Cancelled, "an eight unit prefix resolves");
    assert_eq!(queue.cancel("m", "aaaaaaaa"), CancelResult::Ambiguous(vec!["aaaaaaaa-1111".into(), "aaaaaaaa-2222".into()]));
    assert_eq!(queue.cancel("m", "aaaaaaa"), CancelResult::NotCancelled(Gone::NotFound), "seven units are too short to prefix");
    assert_eq!(queue.cancel("m", "cccc"), CancelResult::Cancelled, "an exact id wins at any length");
    assert_eq!(queue.cancel("m", "aaaaaaaa-2222"), CancelResult::Cancelled);
    assert_eq!(queue.list_by_manager("m").len(), 1);
}

#[test]
fn a_cancel_of_another_managers_entry_learns_nothing_and_removes_nothing() {
    let clock = clock();
    let mut queue = queue(&clock);
    let theirs = tasked(&mut queue, "other", "t1");
    assert_eq!(queue.cancel("m", &theirs.op_id), CancelResult::NotCancelled(Gone::NotFound));
    queue.take_oldest("other");
    assert_eq!(queue.cancel("m", &theirs.op_id), CancelResult::NotCancelled(Gone::NotFound), "nor that it fired");
    assert_eq!(queue.cancel("other", &theirs.op_id), CancelResult::NotCancelled(Gone::AlreadyFired));
}

#[test]
fn a_cancel_says_whether_the_entry_fired_or_aged_out() {
    let clock = clock();
    let mut queue = queue(&clock);
    let fired = tasked(&mut queue, "m", "t1");
    queue.take_oldest("m");
    let aged = tasked(&mut queue, "m", "t2");
    advance(&clock, CAP_QUEUE_TTL_MS);
    assert_eq!(queue.cancel("m", &fired.op_id), CancelResult::NotCancelled(Gone::AlreadyFired));
    assert_eq!(queue.cancel("m", &aged.op_id), CancelResult::NotCancelled(Gone::Reaped));
}

#[test]
fn the_record_of_removed_entries_is_bounded_and_forgets_the_oldest() {
    let clock = clock();
    let mut queue = queue(&clock);
    let first = tasked(&mut queue, "m", "t-first");
    queue.take_oldest("m");
    for n in 0..CAP_QUEUE_MAX {
        tasked(&mut queue, "m", &format!("t{n}"));
        queue.take_oldest("m");
    }
    assert_eq!(queue.cancel("m", &first.op_id), CancelResult::NotCancelled(Gone::NotFound), "aged out of the record too");
}

#[test]
fn a_refused_spawn_is_recorded_and_reads_as_the_cap_message() {
    let clock = clock();
    let mut queue = queue(&clock);
    let rejected = queue.reject(3, "m", "a", Some("t"), "kickoff", plain());
    assert_eq!(rejected.to_string(), "concurrency cap reached (3)");
    assert_eq!(rejected.queued.as_ref().map(|q| q.op_id.clone()), queue.list_by_manager("m").first().map(|q| q.op_id.clone()));
    assert_eq!(
        ClaimRefused::cap_full(ClaimMode::Spawn, 3).message(),
        rejected.to_string(),
        "the claim's refusal and the queue's error say the same thing"
    );
    assert_eq!(CapQueueRejected { cap: 3, queued: None }.to_string(), "concurrency cap reached (3)");
}

fn removed_entry(op_id: &str, manager: &str) -> CapQueueEntry {
    CapQueueEntry {
        queued: CapQueued {
            op_id: op_id.to_owned(),
            manager_id: manager.to_owned(),
            agent_id: "a".to_owned(),
            task_id: None,
            kickoff_label: String::new(),
            queued_at_ms: START,
            review_of_worker_session_id: None,
            review_of_task_id: None,
        },
        kickoff_prompt: String::new(),
    }
}

fn record_of(queue: &CapQueue) -> Vec<(String, String, Gone)> {
    queue.removed.iter().map(|r| (r.op_id.clone(), r.manager_id.clone(), r.reason)).collect()
}

fn full_record(queue: &mut CapQueue) {
    for n in 0..CAP_QUEUE_MAX {
        queue.mark_removed(&removed_entry(&format!("o{n}"), "m"), Gone::AlreadyFired);
    }
}

/// TS `markRemoved` (cap-queue.ts 111-117): `Map.set` on a known key keeps its position and replaces the value.
#[test]
fn re_marking_a_known_op_id_keeps_its_place_and_replaces_its_reason_and_manager() {
    let clock = clock();
    let mut queue = queue(&clock);
    for n in 0..3 {
        queue.mark_removed(&removed_entry(&format!("o{n}"), "m"), Gone::AlreadyFired);
    }
    queue.mark_removed(&removed_entry("o1", "m2"), Gone::Reaped);
    assert_eq!(
        record_of(&queue),
        [
            ("o0".to_owned(), "m".to_owned(), Gone::AlreadyFired),
            ("o1".to_owned(), "m2".to_owned(), Gone::Reaped),
            ("o2".to_owned(), "m".to_owned(), Gone::AlreadyFired),
        ]
    );
}

/// TS evicts the oldest key whenever the map is full, BEFORE it looks at the key being set, so a full record loses its oldest even for a known id.
#[test]
fn re_marking_a_known_op_id_in_a_full_record_still_evicts_the_oldest_first() {
    let clock = clock();
    let mut queue = queue(&clock);
    full_record(&mut queue);
    queue.mark_removed(&removed_entry("o50", "m"), Gone::Reaped);
    let record = record_of(&queue);
    assert_eq!(record.len(), CAP_QUEUE_MAX - 1);
    assert_eq!(record.first().map(|r| r.0.as_str()), Some("o1"), "o0 was evicted");
    assert_eq!(
        record.get(49),
        Some(&("o50".to_owned(), "m".to_owned(), Gone::Reaped)),
        "o50 kept its place (index 50, minus the evicted o0)"
    );
}

/// When the oldest key is the one being re-marked, the eviction removes it and the set appends it as a new key at the end.
#[test]
fn re_marking_the_oldest_op_id_in_a_full_record_moves_it_to_the_end() {
    let clock = clock();
    let mut queue = queue(&clock);
    full_record(&mut queue);
    queue.mark_removed(&removed_entry("o0", "m"), Gone::Reaped);
    let record = record_of(&queue);
    assert_eq!(record.len(), CAP_QUEUE_MAX);
    assert_eq!(record.first().map(|r| r.0.as_str()), Some("o1"));
    assert_eq!(record.last(), Some(&("o0".to_owned(), "m".to_owned(), Gone::Reaped)));
}
