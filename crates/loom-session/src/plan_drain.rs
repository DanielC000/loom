//! Which queued messages drain this turn. Ported from the reference `drainPending` (`pty/host.ts` 13362-13493); everything it does after the
//! split (the submit, `onDeliver`, the give-up bookkeeping, held-FYI bundling) belongs to the actor.

#[cfg(test)]
use crate::entry::HUMAN_COMPOSER_SENDER_ID;
use crate::entry::{exhaustion_hold_applies_to, Entry, Kind, QueueSlot, DRAIN_SEPARATOR_LEN};

pub const DEFAULT_MAX_COUNT: usize = 5;
pub const DEFAULT_MAX_BYTES: usize = 20_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DrainConfig {
    /// `AGENT_COALESCE_MAX_COUNT`: members of a same-sender agent run, and the bound on how many leapfrogs a quiet entry suffers.
    pub max_count: usize,
    /// How many entries from the tail the enqueue reorder scans. The same knob as `max_count`, but the reference scans down to
    /// `length - COUNT` as a float, which visits `floor(COUNT)` entries where its other comparisons behave as `ceil(COUNT)`.
    pub lookback: usize,
    /// `AGENT_COALESCE_MAX_BYTES`: what a same-sender agent run may write, separators included.
    pub max_bytes: usize,
    /// The human-only `coalesceAgentMessages`: coalesce the whole same-route run whatever its kind or sender.
    pub coalesce_agent_messages: bool,
}

impl DrainConfig {
    /// The bounds from the boot knobs, which are JavaScript numbers (`Number(env) || default`, already applied by the caller). The drain compares
    /// integers against them (`run >= count`, `bytes > limit`), so a fractional count rounds up and a fractional limit rounds down; the reorder's
    /// lookback starts at `length - count`, so it rounds the count down. A negative bound behaves as zero and an infinite one as unbounded, as in
    /// the reference.
    pub fn from_knobs(max_count: f64, max_bytes: f64, coalesce_agent_messages: bool) -> Self {
        Self {
            max_count: max_count.ceil().max(0.0) as usize,
            lookback: max_count.floor().max(0.0) as usize,
            max_bytes: max_bytes.floor().max(0.0) as usize,
            coalesce_agent_messages,
        }
    }
}

impl Default for DrainConfig {
    fn default() -> Self {
        Self { max_count: DEFAULT_MAX_COUNT, lookback: DEFAULT_MAX_COUNT, max_bytes: DEFAULT_MAX_BYTES, coalesce_agent_messages: false }
    }
}

/// The session state the drain reads, resolved by the caller (the two screen-derived holds arrive as booleans).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Gates {
    pub alive: bool,
    pub ready: bool,
    pub busy: bool,
    pub stopping: bool,
    /// A mid-session modal hold, or a recognised blocking dialog before boot has passed.
    pub blocked_on_boot_dialog: bool,
    pub startup_cycle_in_flight: bool,
    pub rate_limited: bool,
    /// Epoch ms until which a human Enter-submit awaits the engine's confirmation.
    pub human_submit_held_until_ms: Option<u64>,
    pub drain_held: bool,
    /// The human's composer holds typed text.
    pub composer_dirty: bool,
    pub context_exhausted: bool,
    /// A fresh session's startup prompt is not queued yet: nothing else may go ahead of it.
    pub kickoff_pending: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HoldReason {
    NotReady,
    Busy,
    Empty,
    Stopping,
    BootDialog,
    StartupCycle,
    RateLimited,
    HumanSubmit,
    DrainHeld,
    ComposerDirty,
    KickoffPending,
    /// Every queued entry is inside its give-up hold.
    AllHeld,
    /// The session's context is exhausted and no human-composer entry is queued.
    NoComposerEntry,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DrainPlan {
    Hold(HoldReason),
    /// Queue indices to drain together as one turn, ascending; not always a prefix, and not always contiguous from 0.
    Deliver {
        indices: Vec<usize>,
    },
}

/// The refusals in `drainPending` are decision-neutral, so their order changes nothing but which reason is named; the first that applies wins.
/// (`isHumanSubmitHeld` also clears an expired deadline, `pty/host.ts` 14916; that write changes no decision and belongs to the actor, card 916002c3.)
pub(crate) fn hold_reason(now_ms: u64, gates: &Gates, queue_len: usize) -> Option<HoldReason> {
    if !gates.alive || !gates.ready {
        return Some(HoldReason::NotReady);
    }
    if gates.busy {
        return Some(HoldReason::Busy);
    }
    if queue_len == 0 {
        return Some(HoldReason::Empty);
    }
    if gates.stopping {
        return Some(HoldReason::Stopping);
    }
    if gates.blocked_on_boot_dialog {
        return Some(HoldReason::BootDialog);
    }
    if gates.startup_cycle_in_flight {
        return Some(HoldReason::StartupCycle);
    }
    if gates.rate_limited {
        return Some(HoldReason::RateLimited);
    }
    if gates.human_submit_held_until_ms.is_some_and(|until| now_ms < until) {
        return Some(HoldReason::HumanSubmit);
    }
    if gates.drain_held {
        return Some(HoldReason::DrainHeld);
    }
    if gates.composer_dirty {
        return Some(HoldReason::ComposerDirty);
    }
    if gates.kickoff_pending {
        return Some(HoldReason::KickoffPending);
    }
    None
}

pub fn plan_drain<S: QueueSlot>(now_ms: u64, gates: &Gates, queue: &[S], cfg: &DrainConfig) -> DrainPlan {
    plan_drain_with(now_ms, gates, queue, cfg, &mut |index| queue[index].entry().written_len)
}

/// [`plan_drain`] with `written_len` asked per entry, at the moment the run reaches it, as TS asks `projectedWrittenLength`: the actor computes it
/// from the message text then, so it is never stored between plans (card f41d6617) and an entry the run never reaches is never projected (projecting
/// resolves a delivery tail, which must wait for the entry's own delivery, decision ea77f71d). The closure gets an index into `queue`.
pub fn plan_drain_with<S: QueueSlot>(
    now_ms: u64,
    gates: &Gates,
    queue: &[S],
    cfg: &DrainConfig,
    written_len: &mut dyn FnMut(usize) -> usize,
) -> DrainPlan {
    if let Some(reason) = hold_reason(now_ms, gates, queue.len()) {
        return DrainPlan::Hold(reason);
    }
    let Some((start, head)) =
        queue.iter().enumerate().map(|(index, slot)| (index, slot.entry())).find(|(_, entry)| !entry.is_give_up_held(now_ms))
    else {
        return DrainPlan::Hold(HoldReason::AllHeld);
    };
    if gates.context_exhausted {
        let composer = queue.iter().position(|slot| {
            let entry = slot.entry();
            !entry.is_give_up_held(now_ms) && !exhaustion_hold_applies_to(entry.sender_id.as_deref())
        });
        return composer.map_or(DrainPlan::Hold(HoldReason::NoComposerEntry), |index| DrainPlan::Deliver { indices: vec![index] });
    }
    let tail = &queue[start + 1..];
    let run = if !cfg.coalesce_agent_messages && head.kind == Kind::Agent {
        agent_run_len(now_ms, start, queue, cfg, written_len)
    } else {
        same_route_run_len(now_ms, head, tail, cfg)
    };
    DrainPlan::Deliver { indices: (start..start + run).collect() }
}

/// Head plus the same-sender, same-route, same-`proactive` agent entries right behind it, within the count and byte bounds. A requeued
/// (`give_up_gen`) entry neither starts nor extends a run: it drains alone.
fn agent_run_len<S: QueueSlot>(
    now_ms: u64,
    start: usize,
    queue: &[S],
    cfg: &DrainConfig,
    written_len: &mut dyn FnMut(usize) -> usize,
) -> usize {
    let head = queue[start].entry();
    let mut written = written_len(start);
    if head.give_up_gen.is_some() {
        return 1;
    }
    let mut run = 1;
    for (offset, next) in queue[start + 1..].iter().map(QueueSlot::entry).enumerate() {
        if run >= cfg.max_count {
            break;
        }
        if next.is_give_up_held(now_ms) {
            break;
        }
        if next.give_up_gen.is_some() {
            break;
        }
        if !head.continues_run_with(next) {
            break;
        }
        let added = DRAIN_SEPARATOR_LEN.saturating_add(written_len(start + 1 + offset));
        if written.saturating_add(added) > cfg.max_bytes {
            break;
        }
        written = written.saturating_add(added);
        run += 1;
    }
    run
}

/// Head plus the entries right behind it on the same route with the same `proactive` flag, of the head's kind unless `coalesce_agent_messages`
/// ignores kind. Deliberately unbounded (decision 8f1d7912).
fn same_route_run_len<S: QueueSlot>(now_ms: u64, head: &Entry, tail: &[S], cfg: &DrainConfig) -> usize {
    let mut run = 1;
    for behind in tail.iter().map(QueueSlot::entry) {
        if behind.is_give_up_held(now_ms) {
            break;
        }
        if behind.route_key != head.route_key {
            break;
        }
        if !cfg.coalesce_agent_messages && behind.kind != head.kind {
            break;
        }
        if behind.proactive != head.proactive {
            break;
        }
        run += 1;
    }
    run
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::testing::{agent, entry, warning, warning_from};
    use crate::entry::{route_key_of, utf16_len};

    const NOW: u64 = 1_000;

    fn open() -> Gates {
        Gates { alive: true, ready: true, ..Gates::default() }
    }

    fn plan(queue: &[Entry]) -> DrainPlan {
        plan_drain(NOW, &open(), queue, &DrainConfig::default())
    }

    fn drained(queue: &[Entry], cfg: &DrainConfig) -> Vec<usize> {
        match plan_drain(NOW, &open(), queue, cfg) {
            DrainPlan::Deliver { indices } => indices,
            DrainPlan::Hold(reason) => panic!("held: {reason:?}"),
        }
    }

    fn default_drained(queue: &[Entry]) -> Vec<usize> {
        drained(queue, &DrainConfig::default())
    }

    fn held(entry: Entry) -> Entry {
        Entry { give_up_held_until_ms: Some(NOW + 1), ..entry }
    }

    fn requeued(entry: Entry) -> Entry {
        Entry { give_up_gen: Some(1), ..entry }
    }

    fn routed(entry: Entry, channel: &str) -> Entry {
        Entry { route_key: route_key_of(Some((channel, "chat"))), ..entry }
    }

    fn proactive(entry: Entry) -> Entry {
        Entry { proactive: true, ..entry }
    }

    fn toggle_on() -> DrainConfig {
        DrainConfig { coalesce_agent_messages: true, ..DrainConfig::default() }
    }

    /// pty-agent-sender-coalesce.mjs (A): two queued messages from one sender drain as one turn.
    #[test]
    fn a_same_sender_run_drains_as_one_turn() {
        assert_eq!(default_drained(&[agent("a"), agent("a")]), vec![0, 1]);
    }

    /// pty-agent-sender-coalesce.mjs (B): a different sender breaks the run; each drains as its own turn.
    #[test]
    fn a_different_sender_breaks_the_run() {
        assert_eq!(default_drained(&[agent("a"), agent("b")]), vec![0]);
        assert_eq!(default_drained(&[agent("b")]), vec![0]);
        assert_eq!(default_drained(&[agent("a"), agent("a"), agent("b"), agent("a")]), vec![0, 1]);
    }

    /// pty-busy-drain.mjs kind-off (a): six agent messages from distinct senders drain as six turns.
    #[test]
    fn distinct_agent_senders_drain_one_per_turn() {
        let queue: Vec<Entry> = ["a", "b", "c", "d", "e", "f"].into_iter().map(agent).collect();
        assert_eq!(default_drained(&queue), vec![0]);
    }

    /// pty-agent-sender-coalesce.mjs (F): two null-sender agent entries never merge, identity cannot be established from an absent id.
    #[test]
    fn two_null_senders_never_coalesce() {
        let none = || entry(Kind::Agent, None, 10);
        assert_eq!(default_drained(&[none(), none()]), vec![0]);
    }

    /// system-sentinel-sender-no-coalesce.mjs (A)/(C) against (B): `Entry::new` null-maps the "system" sender, so two nudges never coalesce; a real one does.
    #[test]
    fn two_system_nudges_never_coalesce_but_two_real_senders_do() {
        let from = |sender: &str| entry(Kind::Agent, Some(sender), 10);
        assert_eq!(default_drained(&[from("system"), from("system")]), vec![0]);
        assert_eq!(default_drained(&[from("worker"), from("worker")]), vec![0, 1]);
    }

    /// composer-input-sender-coalesce.mjs (A)/(C): composer entries coalesce, a senderless entry behind them breaks the run.
    #[test]
    fn composer_entries_coalesce_and_a_senderless_entry_ends_the_run() {
        let composer = || agent(HUMAN_COMPOSER_SENDER_ID);
        assert_eq!(default_drained(&[composer(), composer(), entry(Kind::Agent, None, 10)]), vec![0, 1]);
        assert_eq!(default_drained(&[entry(Kind::Agent, None, 10), composer()]), vec![0]);
    }

    /// pty-agent-sender-coalesce.mjs (D): a run longer than the count bound stops at it, the rest stays queued.
    #[test]
    fn the_count_bound_stops_a_run() {
        let queue: Vec<Entry> = (0..4).map(|_| agent("a")).collect();
        let cfg = DrainConfig { max_count: 3, ..DrainConfig::default() };
        assert_eq!(drained(&queue, &cfg), vec![0, 1, 2]);
        let six: Vec<Entry> = (0..6).map(|_| agent("a")).collect();
        assert_eq!(default_drained(&six), vec![0, 1, 2, 3, 4]);
    }

    /// pty-agent-sender-coalesce.mjs (E): two messages that fit alone but not together do not coalesce.
    #[test]
    fn the_byte_bound_keeps_two_large_messages_apart() {
        let big = || entry(Kind::Agent, Some("a"), 150);
        let cfg = DrainConfig { max_bytes: 200, ..DrainConfig::default() };
        assert_eq!(drained(&[big(), big()], &cfg), vec![0]);
    }

    /// pty-agent-coalesce-byte-accounting.mjs (K): five 40-unit messages against 200. The separators count: four write 196, a fifth would write 248.
    #[test]
    fn the_byte_bound_counts_the_separators() {
        let queue: Vec<Entry> = (0..5).map(|_| entry(Kind::Agent, Some("a"), 40)).collect();
        let cfg = DrainConfig { max_bytes: 200, ..DrainConfig::default() };
        assert_eq!(drained(&queue, &cfg), vec![0, 1, 2, 3]);
    }

    /// New row (no TS case): a run that writes exactly the bound is admitted; one unit more is not.
    #[test]
    fn a_run_that_exactly_fills_the_byte_bound_is_admitted() {
        let queue = |len: usize| -> Vec<Entry> { (0..3).map(|_| entry(Kind::Agent, Some("a"), len)).collect() };
        let cfg = DrainConfig { max_bytes: 156, ..DrainConfig::default() };
        assert_eq!(drained(&queue(44), &cfg), vec![0, 1, 2]);
        assert_eq!(drained(&queue(45), &cfg), vec![0, 1]);
    }

    /// The bound counts UTF-16 units, as JavaScript's `.length` does: three 40-character emoji messages write 80 units each.
    #[test]
    fn the_byte_bound_is_measured_in_utf16_units() {
        let body = "\u{1F600}".repeat(40);
        assert_eq!(body.chars().count(), 40);
        let queue: Vec<Entry> = (0..3).map(|_| entry(Kind::Agent, Some("a"), utf16_len(&body))).collect();
        let cfg = DrainConfig { max_bytes: 200, ..DrainConfig::default() };
        assert_eq!(drained(&queue, &cfg), vec![0, 1]);
    }

    /// pty-agent-coalesce-giveup-exclusion.mjs (1): a requeued head drains alone even with fresh same-sender entries behind it.
    #[test]
    fn a_requeued_head_drains_alone() {
        assert_eq!(default_drained(&[requeued(agent("a")), agent("a"), agent("a")]), vec![0]);
    }

    /// pty-agent-coalesce-giveup-exclusion.mjs (1)/(3): a requeued entry behind the head never joins; once it is gone the fresh pair coalesces.
    #[test]
    fn a_requeued_entry_never_extends_a_run() {
        assert_eq!(default_drained(&[agent("a"), requeued(agent("a")), agent("a")]), vec![0]);
        assert_eq!(default_drained(&[agent("a"), agent("a")]), vec![0, 1]);
    }

    /// pty-agent-sender-coalesce-proactive.mjs (A)/(B)/(C): a differing `proactive` flag breaks a same-sender run either way round; equal flags coalesce.
    #[test]
    fn a_differing_proactive_flag_breaks_an_agent_run() {
        assert_eq!(default_drained(&[agent("a"), proactive(agent("a"))]), vec![0]);
        assert_eq!(default_drained(&[proactive(agent("a")), agent("a")]), vec![0]);
        assert_eq!(default_drained(&[proactive(agent("a")), proactive(agent("a"))]), vec![0, 1]);
    }

    /// New row (no TS case in the agent branch): a different route breaks a same-sender run.
    #[test]
    fn a_different_route_breaks_an_agent_run() {
        assert_eq!(default_drained(&[routed(agent("a"), "tg"), routed(agent("a"), "web")]), vec![0]);
        assert_eq!(default_drained(&[routed(agent("a"), "tg"), routed(agent("a"), "tg")]), vec![0, 1]);
    }

    /// New row (no TS case): a still-held entry ends a same-sender run.
    #[test]
    fn a_held_entry_ends_an_agent_run() {
        assert_eq!(default_drained(&[agent("a"), held(agent("a")), agent("a")]), vec![0]);
    }

    /// pty-busy-drain.mjs kind-off (b) and pty-coalesce-drain.mjs: warnings coalesce, and the run has no count or byte bound (decision 8f1d7912).
    #[test]
    fn warnings_coalesce_without_a_bound() {
        let queue: Vec<Entry> = (0..8).map(|_| entry(Kind::Warning, None, 30_000)).collect();
        assert_eq!(default_drained(&queue), (0..8).collect::<Vec<_>>());
    }

    /// pty-busy-drain.mjs kind-off (c): [W1, W2, AG1, W3] drains W1+W2, then AG1 alone, then W3; a run never mixes kinds.
    #[test]
    fn a_run_never_mixes_kinds() {
        let mut queue = vec![warning(), warning(), agent("a"), warning()];
        assert_eq!(default_drained(&queue), vec![0, 1]);
        queue.drain(..2);
        assert_eq!(default_drained(&queue), vec![0]);
        queue.drain(..1);
        assert_eq!(default_drained(&queue), vec![0]);
        assert_eq!(default_drained(&[agent("a"), warning()]), vec![0]);
    }

    /// New row (no TS case): a warning that carries the agent's own sender, route and flags is still kept out of an agent run by its kind alone.
    #[test]
    fn a_warning_from_the_same_sender_does_not_join_an_agent_run() {
        assert_eq!(default_drained(&[agent("a"), warning_from("a")]), vec![0]);
        assert_eq!(default_drained(&[agent("a"), agent("a"), warning_from("a")]), vec![0, 1]);
    }

    /// pty-busy-drain.mjs kind-on (d): with `coalesceAgentMessages` six agent messages from six senders drain as one turn.
    #[test]
    fn the_legacy_toggle_coalesces_every_sender() {
        let queue: Vec<Entry> = ["a", "b", "c", "d", "e", "f"].into_iter().map(agent).collect();
        assert_eq!(drained(&queue, &toggle_on()), (0..6).collect::<Vec<_>>());
    }

    /// pty-multisender-coalesce-attribution.mjs (K) pins only the cross-sender half (the legacy branch coalesces two senders); that kind is ignored as
    /// well, so a warning behind an agent head joins, has no TS case (new row, m5892).
    #[test]
    fn the_legacy_toggle_ignores_kind() {
        assert_eq!(drained(&[agent("a"), warning(), agent("b")], &toggle_on()), vec![0, 1, 2]);
        assert_eq!(default_drained(&[warning(), agent("a")]), vec![0]);
    }

    /// pty-route-coalesce.mjs A/B/C: a different route breaks the run, the same route and the no-route case coalesce. The legacy branch checks the route
    /// whatever the toggle.
    #[test]
    fn a_different_route_breaks_a_same_route_run() {
        let queue = [routed(warning(), "web"), routed(warning(), "tg"), routed(warning(), "web")];
        assert_eq!(default_drained(&queue), vec![0]);
        assert_eq!(drained(&queue, &toggle_on()), vec![0]);
        assert_eq!(default_drained(&[routed(warning(), "web"), routed(warning(), "web")]), vec![0, 1]);
        assert_eq!(default_drained(&[warning(), warning(), warning()]), vec![0, 1, 2]);
    }

    /// pty-agent-sender-coalesce-proactive.mjs (D)/(E)/(F): the legacy branch equalises `proactive` too, with the toggle on or off.
    #[test]
    fn a_differing_proactive_flag_breaks_a_same_route_run() {
        assert_eq!(drained(&[agent("a"), proactive(agent("b"))], &toggle_on()), vec![0]);
        assert_eq!(drained(&[proactive(agent("a")), agent("b")], &toggle_on()), vec![0]);
        assert_eq!(drained(&[proactive(agent("a")), proactive(agent("b"))], &toggle_on()), vec![0, 1]);
        assert_eq!(default_drained(&[warning(), proactive(warning())]), vec![0]);
    }

    /// New row (no TS case): a held entry ends a same-route run, and a requeued entry that is not held still joins it (only the agent run excludes them).
    #[test]
    fn a_held_entry_ends_a_same_route_run_but_a_requeued_one_joins() {
        assert_eq!(default_drained(&[warning(), held(warning()), warning()]), vec![0]);
        assert_eq!(default_drained(&[warning(), requeued(warning())]), vec![0, 1]);
    }

    /// pty-giveup-hold-until-confirmed.mjs (2): a held head is skipped and the first free entry drains, the held one staying put.
    #[test]
    fn a_held_head_is_skipped_for_the_first_free_entry() {
        assert_eq!(default_drained(&[held(agent("a")), agent("b")]), vec![1]);
        assert_eq!(default_drained(&[held(agent("a")), held(agent("a")), agent("b"), agent("b")]), vec![2, 3]);
    }

    /// pty-giveup-hold-until-confirmed.mjs (3): a hold that has expired no longer holds, and a fully held queue is a no-op.
    #[test]
    fn a_hold_ends_at_its_deadline_and_a_fully_held_queue_is_a_hold() {
        let until = |ms| Entry { give_up_held_until_ms: Some(ms), ..agent("a") };
        assert_eq!(plan_drain(NOW, &open(), &[until(NOW + 1)], &DrainConfig::default()), DrainPlan::Hold(HoldReason::AllHeld));
        assert_eq!(plan_drain(NOW, &open(), &[until(NOW)], &DrainConfig::default()), DrainPlan::Deliver { indices: vec![0] });
        assert_eq!(
            plan_drain(NOW, &open(), &[held(agent("a")), held(warning())], &DrainConfig::default()),
            DrainPlan::Hold(HoldReason::AllHeld)
        );
    }

    /// context-exhausted-drain-hold.mjs (8)/(14)/(16): exhausted, only a human-composer entry drains, alone, wherever it sits.
    #[test]
    fn an_exhausted_session_drains_one_composer_entry_wherever_it_sits() {
        let gates = Gates { context_exhausted: true, ..open() };
        let composer = || agent(HUMAN_COMPOSER_SENDER_ID);
        let cfg = DrainConfig::default();
        assert_eq!(plan_drain(NOW, &gates, &[agent("a"), composer(), composer()], &cfg), DrainPlan::Deliver { indices: vec![1] });
        assert_eq!(plan_drain(NOW, &gates, &[composer(), composer()], &cfg), DrainPlan::Deliver { indices: vec![0] });
    }

    /// context-exhausted-drain-hold.mjs (4): the reconcile drain of an exhausted session with no composer entry delivers nothing (the immediate-path holds
    /// (3) and (7) are `enqueueStdin`'s, not the drain's); (12a): a give-up-held composer entry does not count until its hold expires.
    #[test]
    fn an_exhausted_session_with_no_free_composer_entry_holds() {
        let gates = Gates { context_exhausted: true, ..open() };
        let cfg = DrainConfig::default();
        let composer = || agent(HUMAN_COMPOSER_SENDER_ID);
        assert_eq!(plan_drain(NOW, &gates, &[agent("a"), warning()], &cfg), DrainPlan::Hold(HoldReason::NoComposerEntry));
        assert_eq!(plan_drain(NOW, &gates, &[held(composer()), agent("a")], &cfg), DrainPlan::Hold(HoldReason::NoComposerEntry));
        assert_eq!(plan_drain(NOW, &gates, &[held(composer()), composer()], &cfg), DrainPlan::Deliver { indices: vec![1] });
    }

    /// Not exhausted, the same queue drains as usual (context-exhausted-drain-hold.mjs "(neg) ordinary session").
    #[test]
    fn a_session_that_is_not_exhausted_drains_the_head() {
        assert_eq!(plan(&[agent("a"), agent(HUMAN_COMPOSER_SENDER_ID)]), DrainPlan::Deliver { indices: vec![0] });
    }

    /// One row per refusal in `drainPending` (host.ts:13364-13395): each flag alone holds with its own reason, the open state delivers.
    #[test]
    fn each_gate_holds_alone() {
        let queue = [agent("a")];
        let cases: [(Gates, HoldReason); 10] = [
            (Gates { alive: false, ..open() }, HoldReason::NotReady),
            (Gates { ready: false, ..open() }, HoldReason::NotReady),
            (Gates { busy: true, ..open() }, HoldReason::Busy),
            (Gates { stopping: true, ..open() }, HoldReason::Stopping),
            (Gates { blocked_on_boot_dialog: true, ..open() }, HoldReason::BootDialog),
            (Gates { startup_cycle_in_flight: true, ..open() }, HoldReason::StartupCycle),
            (Gates { rate_limited: true, ..open() }, HoldReason::RateLimited),
            (Gates { drain_held: true, ..open() }, HoldReason::DrainHeld),
            (Gates { composer_dirty: true, ..open() }, HoldReason::ComposerDirty),
            (Gates { kickoff_pending: true, ..open() }, HoldReason::KickoffPending),
        ];
        for (gates, reason) in cases {
            assert_eq!(plan_drain(NOW, &gates, &queue, &DrainConfig::default()), DrainPlan::Hold(reason), "{reason:?}");
        }
        assert_eq!(plan_drain::<Entry>(NOW, &open(), &[], &DrainConfig::default()), DrainPlan::Hold(HoldReason::Empty));
        assert_eq!(plan_drain(NOW, &open(), &queue, &DrainConfig::default()), DrainPlan::Deliver { indices: vec![0] });
    }

    /// Several gates at once is a hold; which reason is named is the first in `hold_reason`'s order (not-ready, busy, empty, stopping, dialog, startup, rate limit,
    /// human submit, drain held, composer).
    #[test]
    fn several_gates_at_once_are_still_a_hold() {
        let gates = Gates { busy: true, rate_limited: true, composer_dirty: true, ..open() };
        assert!(matches!(plan_drain(NOW, &gates, &[agent("a")], &DrainConfig::default()), DrainPlan::Hold(_)));
    }

    /// context-exhausted and pty-rate-limit-park-drain.mjs: a hold wins over the exhausted composer path.
    #[test]
    fn a_gate_holds_even_for_a_composer_entry_when_exhausted() {
        let gates = Gates { context_exhausted: true, busy: true, ..open() };
        let queue = [agent(HUMAN_COMPOSER_SENDER_ID)];
        assert_eq!(plan_drain(NOW, &gates, &queue, &DrainConfig::default()), DrainPlan::Hold(HoldReason::Busy));
    }

    /// TS `isHumanSubmitHeld` (host.ts:14913): a deadline that has been reached no longer holds. (The TS also clears the field on expiry; that is the actor's.)
    #[test]
    fn the_human_submit_hold_ends_at_its_deadline() {
        let queue = [agent("a")];
        let gates = |until| Gates { human_submit_held_until_ms: Some(until), ..open() };
        assert_eq!(plan_drain(NOW, &gates(NOW + 1), &queue, &DrainConfig::default()), DrainPlan::Hold(HoldReason::HumanSubmit));
        assert_eq!(plan_drain(NOW, &gates(NOW), &queue, &DrainConfig::default()), DrainPlan::Deliver { indices: vec![0] });
        assert_eq!(plan_drain(NOW, &gates(NOW - 1), &queue, &DrainConfig::default()), DrainPlan::Deliver { indices: vec![0] });
    }
}
