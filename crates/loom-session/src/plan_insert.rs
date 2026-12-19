//! Where an arriving message lands in the queue. Ported from the reorder in `enqueueStdin` (`pty/host.ts` 11906-11962): a same-sender agent
//! arrival moves up next to that sender's last queued entry so the drain has a run to coalesce, bounded so it can never starve a quiet entry.

use crate::entry::{Entry, QueueSlot};
use crate::plan_drain::DrainConfig;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InsertPlan {
    pub insert_at: usize,
    /// Every entry the arrival lands in front of is one leapfrog further back (`leapfrogCount`).
    pub bump_displaced: bool,
}

/// `head_insert` wins outright: the arrival goes first, with no reorder and nothing displaced counted.
pub fn plan_insert<S: QueueSlot>(now_ms: u64, queue: &[S], arrival: &Entry, head_insert: bool, cfg: &DrainConfig) -> InsertPlan {
    if head_insert {
        return InsertPlan { insert_at: 0, bump_displaced: false };
    }
    let mut insert_at = queue.len();
    let lookback_start = queue.len().saturating_sub(cfg.lookback);
    for (index, candidate) in queue.iter().map(QueueSlot::entry).enumerate().skip(lookback_start).rev() {
        if candidate.is_give_up_held(now_ms) {
            break;
        }
        if candidate.give_up_gen.is_some() {
            break;
        }
        if arrival.continues_run_with(candidate) {
            insert_at = index + 1;
            break;
        }
        if candidate.leapfrog_count >= cfg.max_count {
            break;
        }
    }
    InsertPlan { insert_at, bump_displaced: true }
}

/// Splices the arrival in and counts the leapfrog on whatever it now sits in front of. A plan made for a longer queue degrades to the tail.
pub fn apply_insert<S: QueueSlot>(queue: &mut Vec<S>, arrival: S, plan: InsertPlan) {
    let at = plan.insert_at.min(queue.len());
    if plan.bump_displaced {
        for displaced in &mut queue[at..] {
            displaced.entry_mut().leapfrog_count += 1;
        }
    }
    queue.insert(at, arrival);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::testing::{agent, warning_from};
    use crate::entry::{route_key_of, Kind};

    const NOW: u64 = 1_000;

    fn cfg(max_count: usize) -> DrainConfig {
        DrainConfig { max_count, lookback: max_count, ..DrainConfig::default() }
    }

    /// Plans and applies one arrival; names the queue by entry sender so a row reads as a list.
    fn arrive(queue: &mut Vec<Entry>, arrival: Entry, head_insert: bool, cfg: &DrainConfig) -> usize {
        let plan = plan_insert(NOW, queue, &arrival, head_insert, cfg);
        apply_insert(queue, arrival, plan);
        plan.insert_at
    }

    fn senders(queue: &[Entry]) -> Vec<String> {
        queue.iter().map(|e| e.sender_id.clone().unwrap_or_default()).collect()
    }

    fn named(sender: &str) -> Entry {
        agent(sender)
    }

    fn held(entry: Entry) -> Entry {
        Entry { give_up_held_until_ms: Some(NOW + 1), ..entry }
    }

    fn counts(queue: &[Entry]) -> Vec<usize> {
        queue.iter().map(|e| e.leapfrog_count).collect()
    }

    /// pty-agent-sender-coalesce.mjs (C): sender A, then B, then A again reorders to [A, A, B].
    #[test]
    fn a_same_sender_arrival_moves_up_next_to_its_senders_last_entry() {
        let mut queue = vec![named("A"), named("B")];
        let at = arrive(&mut queue, named("A"), false, &cfg(5));
        assert_eq!(at, 1);
        assert_eq!(senders(&queue), ["A", "A", "B"]);
    }

    /// pty-agent-sender-coalesce.mjs (A)/(B): already adjacent, or no same-sender anchor, goes to the tail.
    #[test]
    fn with_nothing_to_anchor_on_an_arrival_goes_to_the_tail() {
        let mut queue = vec![named("A")];
        assert_eq!(arrive(&mut queue, named("B"), false, &cfg(5)), 1);
        assert_eq!(arrive(&mut queue, named("B"), false, &cfg(5)), 2);
        assert_eq!(senders(&queue), ["A", "B", "B"]);
        assert_eq!(counts(&queue), [0, 0, 0]);
    }

    /// pty-agent-sender-coalesce.mjs (F): a null sender is never reordered, even behind another null sender.
    #[test]
    fn a_null_sender_never_reorders() {
        let none = || Entry { sender_id: None, ..agent("x") };
        let mut queue = vec![none(), named("B")];
        assert_eq!(arrive(&mut queue, none(), false, &cfg(5)), 2);
    }

    /// New row (no TS case; the kind guard is `enqueueStdin` host.ts:11923): only an agent arrival reorders. The warning carries the anchor's own
    /// sender, so only its kind keeps it at the tail.
    #[test]
    fn a_warning_never_reorders() {
        let mut queue = vec![named("A"), named("B")];
        assert_eq!(arrive(&mut queue, warning_from("A"), false, &cfg(5)), 2);
    }

    /// New row (no TS case; host.ts:11944 `candidate.kind === "agent"`): a warning from the arrival's own sender is not an anchor for it.
    #[test]
    fn a_warning_from_the_same_sender_is_not_an_anchor() {
        let mut queue = vec![warning_from("A"), named("B")];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg(5)), 2);
    }

    /// New row (no TS case in the reorder): the same sender on another route, or with another `proactive` flag, is not an anchor.
    #[test]
    fn a_different_route_or_proactive_flag_is_not_an_anchor() {
        let routed = |entry: Entry, channel: &str| Entry { route_key: route_key_of(Some((channel, "chat"))), ..entry };
        let mut queue = vec![routed(named("A"), "tg"), named("B")];
        assert_eq!(arrive(&mut queue, routed(named("A"), "web"), false, &cfg(5)), 2);
        let mut queue = vec![named("A"), named("B")];
        assert_eq!(arrive(&mut queue, Entry { proactive: true, ..named("A") }, false, &cfg(5)), 2);
    }

    /// New row (host.ts:11924): only the last `max_count` entries are scanned, so an anchor further back is not found.
    #[test]
    fn the_scan_looks_back_only_max_count_entries() {
        let mut queue = vec![named("A"), named("X"), named("Y"), named("Z")];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg(3)), 4);
        let mut queue = vec![named("A"), named("X"), named("Y")];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg(3)), 1);
    }

    /// TS scans `i >= length - COUNT` with COUNT a float (host.ts:11924): at 2.5 and a queue of three that is `i >= 0.5`, so two entries, not three.
    /// The drain and leapfrog bounds round the same knob up (3); only the lookback rounds it down (2).
    #[test]
    fn a_fractional_count_scans_floor_of_it_and_bounds_the_rest_by_ceil() {
        let cfg = DrainConfig::from_knobs(2.5, 20_000.0, false);
        assert_eq!((cfg.max_count, cfg.lookback), (3, 2));
        let mut queue = vec![named("A"), named("X"), named("Y")];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg), 3, "A sits three back: out of a two-entry lookback");
        let mut queue = vec![named("X"), named("A"), named("Y")];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg), 2, "A sits two back: inside it");
        let mut queue = vec![named("A"), Entry { leapfrog_count: 2, ..named("Q") }];
        arrive(&mut queue, named("A"), false, &cfg);
        assert_eq!(senders(&queue), ["A", "A", "Q"]);
        assert_eq!(counts(&queue), [0, 0, 3], "a leapfrog count of 2 is still under the rounded-up bound of 3");
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg), 3, "at the bound Q is frozen");
    }

    /// pty-agent-sender-coalesce.mjs (G): the scan stops dead at a held entry, so B never jumps past it onto A; its position is untouched.
    #[test]
    fn the_scan_stops_at_a_held_entry() {
        let mut queue = vec![named("A"), held(named("H"))];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg(5)), 2);
        assert_eq!(senders(&queue), ["A", "H", "A"]);
        assert_eq!(counts(&queue), [0, 0, 0]);
    }

    /// pty-agent-coalesce-giveup-exclusion.mjs (2): nothing anchors onto, or past, a requeued entry.
    #[test]
    fn the_scan_stops_at_a_requeued_entry() {
        let mut queue = vec![Entry { give_up_gen: Some(1), ..named("A") }];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg(5)), 1);
        let mut queue = vec![named("A"), Entry { give_up_gen: Some(1), ..named("Q") }];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg(5)), 2);
    }

    /// pty-agent-sender-coalesce.mjs (I): a quiet entry is leapfrogged at most `max_count` times, then frozen; later arrivals pile up behind it.
    #[test]
    fn a_quiet_entry_is_leapfrogged_at_most_max_count_times() {
        let cfg = cfg(3);
        let mut queue = vec![named("A"), named("Q")];
        for _ in 0..3 {
            arrive(&mut queue, named("A"), false, &cfg);
        }
        assert_eq!(senders(&queue), ["A", "A", "A", "A", "Q"]);
        assert_eq!(counts(&queue), [0, 0, 0, 0, 3]);
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg), 5);
        assert_eq!(senders(&queue), ["A", "A", "A", "A", "Q", "A"]);
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg), 6);
    }

    /// pty-agent-sender-coalesce.mjs (J): a frozen entry is still a match target, so its own sender lands right behind it (match is checked before the freeze).
    #[test]
    fn a_frozen_entry_still_anchors_its_own_sender() {
        let cfg = cfg(3);
        let frozen = Entry { leapfrog_count: 3, ..named("X") };
        let mut queue = vec![named("J"), frozen, named("J2")];
        assert_eq!(arrive(&mut queue, named("X"), false, &cfg), 2);
        assert_eq!(senders(&queue), ["J", "X", "X", "J2"]);
        assert_eq!(counts(&queue), [0, 3, 0, 1]);
    }

    /// TS leapfrogCount bump (host.ts:11957): every entry the arrival lands in front of counts one leapfrog, and no other does.
    #[test]
    fn only_the_displaced_entries_count_a_leapfrog() {
        let mut queue = vec![named("A"), named("B"), named("C")];
        assert_eq!(arrive(&mut queue, named("A"), false, &cfg(5)), 1);
        assert_eq!(counts(&queue), [0, 0, 1, 1]);
    }

    /// dacc6d9e: `head_insert` goes first, skips the reorder and displaces nothing it counts.
    #[test]
    fn a_head_insert_goes_first_without_reorder_or_leapfrog() {
        let mut queue = vec![named("A"), named("B")];
        assert_eq!(arrive(&mut queue, named("A"), true, &cfg(5)), 0);
        assert_eq!(senders(&queue), ["A", "A", "B"]);
        assert_eq!(counts(&queue), [0, 0, 0]);
        let mut queue = vec![named("B"), named("C")];
        assert_eq!(arrive(&mut queue, named("C"), true, &cfg(5)), 0);
        assert_eq!(counts(&queue), [0, 0, 0]);
    }

    /// An empty queue is the tail.
    #[test]
    fn an_empty_queue_takes_the_arrival_at_zero() {
        let mut queue: Vec<Entry> = Vec::new();
        assert_eq!(arrive(&mut queue, Entry { kind: Kind::Agent, ..named("A") }, false, &cfg(5)), 0);
    }
}
