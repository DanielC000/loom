//! What a session is doing, and the holds that keep a queued message from being written. The planner reads [`Gates`]; a viewer reads
//! [`DrainBlock`]. They are two readings of one state with two orders (TS `drainPending` and `getDrainBlock`), so each is written out and pinned.

use loom_pty::KillMode;

use crate::entry::{exhaustion_hold_applies_to, QueueSlot};
use crate::plan_drain::{hold_reason, Gates};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turn {
    Idle,
    Busy,
}

/// The independent holds that survive a phase. Unlike the architecture sketch's boot stages, a boot dialog and the boot mode-cycle are holds on a
/// session that is already `ready` (TS sets `ready` before either clears), so they live here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Holds {
    pub rate_limited: bool,
    /// Epoch ms until which a human Enter-submit awaits the engine's confirmation.
    pub human_submit_held_until_ms: Option<u64>,
    pub drain_held: bool,
    /// The human's composer holds typed text.
    pub composer_dirty: bool,
    pub context_exhausted: bool,
    /// An on-screen modal holds the pane.
    pub modal_write_blocked: bool,
    pub boot_dialog_blocked: bool,
    pub startup_cycle_in_flight: bool,
    /// A fresh session's startup prompt is not queued yet: nothing may be written ahead of it (@decision 198fcd14).
    pub kickoff_pending: bool,
}

impl Holds {
    /// TS `isHumanSubmitHeld`: a deadline that has passed is cleared here, so a later reader sees no hold. This is the one write in a drain refusal;
    /// it changes no decision, because a passed deadline never holds.
    pub fn expire_human_submit(&mut self, now_ms: u64) {
        if self.human_submit_held_until_ms.is_some_and(|until| now_ms >= until) {
            self.human_submit_held_until_ms = None;
        }
    }

    fn human_submit_held(&self, now_ms: u64) -> bool {
        self.human_submit_held_until_ms.is_some_and(|until| now_ms < until)
    }
}

/// What the process is doing. The [`Holds`] are not part of it: a hold can be set in any phase (a drain hold or a typed draft arrives while the
/// session is still booting), so the actor keeps them beside the phase and every reader takes both.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Spawned and not yet ready.
    Booting,
    Ready {
        turn: Turn,
    },
    /// A stop of either mode is in flight; what the session was doing is kept because the viewer's order still names it. A stop issued before the
    /// session was ready keeps `ready: false`, so the viewer still names "starting" (TS `stop` leaves `live.ready` alone).
    Stopping {
        ready: bool,
        turn: Turn,
        how: KillMode,
    },
    /// The process ended; `None` when no exit code was ever observed (the exit channel closed), the same value the exit record carries.
    Exited(Option<u32>),
}

impl Phase {
    pub fn is_alive(&self) -> bool {
        !matches!(self, Phase::Exited(_))
    }

    pub fn is_busy(&self) -> bool {
        matches!(self, Phase::Ready { turn: Turn::Busy } | Phase::Stopping { turn: Turn::Busy, .. })
    }

    /// The planner's input. A stopping session is still alive, and as ready as it was when the stop came (a stop before ready stays not ready),
    /// so the planner names `Stopping` after `Busy` and `Empty`, as TS does.
    pub fn gates(&self, holds: &Holds) -> Gates {
        match self {
            Phase::Booting => Gates { alive: true, ..Gates::default() },
            Phase::Exited(_) => Gates::default(),
            Phase::Ready { turn } => live_gates(true, *turn, holds, false),
            Phase::Stopping { ready, turn, .. } => live_gates(*ready, *turn, holds, true),
        }
    }
}

fn live_gates(ready: bool, turn: Turn, holds: &Holds, stopping: bool) -> Gates {
    Gates {
        alive: true,
        ready,
        busy: turn == Turn::Busy,
        stopping,
        blocked_on_boot_dialog: holds.boot_dialog_blocked || holds.modal_write_blocked,
        startup_cycle_in_flight: holds.startup_cycle_in_flight,
        rate_limited: holds.rate_limited,
        human_submit_held_until_ms: holds.human_submit_held_until_ms,
        drain_held: holds.drain_held,
        composer_dirty: holds.composer_dirty,
        context_exhausted: holds.context_exhausted,
        kickoff_pending: holds.kickoff_pending,
    }
}

/// Why a queued message is not being written, as a viewer names it (TS `SessionDrainBlockReason`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrainBlock {
    Starting,
    ScreenPrompt,
    Busy,
    Stopping,
    BootDialog,
    BootModeCycle,
    RateLimited,
    HumanSubmit,
    DrainHeld,
    HumanDraft,
    RetryWait,
    ContextExhausted,
}

impl DrainBlock {
    pub fn as_str(self) -> &'static str {
        match self {
            DrainBlock::Starting => "starting",
            DrainBlock::ScreenPrompt => "screen-prompt",
            DrainBlock::Busy => "busy",
            DrainBlock::Stopping => "stopping",
            DrainBlock::BootDialog => "boot-dialog",
            DrainBlock::BootModeCycle => "boot-mode-cycle",
            DrainBlock::RateLimited => "rate-limited",
            DrainBlock::HumanSubmit => "human-submit",
            DrainBlock::DrainHeld => "drain-held",
            DrainBlock::HumanDraft => "human-draft",
            DrainBlock::RetryWait => "retry-wait",
            DrainBlock::ContextExhausted => "context-exhausted",
        }
    }
}

/// TS `getDrainBlock` (`pty/host.ts` 13236): the first gate that would stop a drain, in the viewer's own order. A read: it takes `&Phase`, so it
/// can never clear an expired human-submit deadline (a read for a viewer must not change delivery state). The modal hold is named ahead of
/// `busy` because a held pane also reads busy and the hold, not the turn, needs the human.
pub fn drain_block<S: QueueSlot>(now_ms: u64, phase: &Phase, holds: &Holds, queue: &[S]) -> Option<DrainBlock> {
    if !phase.is_alive() || queue.is_empty() {
        return None;
    }
    let (turn, stopping) = match phase {
        Phase::Booting | Phase::Stopping { ready: false, .. } => return Some(DrainBlock::Starting),
        Phase::Exited(_) => return None,
        Phase::Ready { turn } => (*turn, false),
        Phase::Stopping { turn, .. } => (*turn, true),
    };
    if holds.modal_write_blocked {
        return Some(DrainBlock::ScreenPrompt);
    }
    if turn == Turn::Busy {
        return Some(DrainBlock::Busy);
    }
    if stopping {
        return Some(DrainBlock::Stopping);
    }
    if holds.boot_dialog_blocked {
        return Some(DrainBlock::BootDialog);
    }
    if holds.startup_cycle_in_flight {
        return Some(DrainBlock::BootModeCycle);
    }
    if holds.rate_limited {
        return Some(DrainBlock::RateLimited);
    }
    if holds.human_submit_held(now_ms) {
        return Some(DrainBlock::HumanSubmit);
    }
    if holds.drain_held {
        return Some(DrainBlock::DrainHeld);
    }
    if holds.composer_dirty {
        return Some(DrainBlock::HumanDraft);
    }
    if holds.kickoff_pending {
        return Some(DrainBlock::Starting);
    }
    if queue.iter().all(|slot| slot.entry().is_give_up_held(now_ms)) {
        return Some(DrainBlock::RetryWait);
    }
    let anything_drains =
        queue.iter().any(|slot| !slot.entry().is_give_up_held(now_ms) && !exhaustion_hold_applies_to(slot.entry().sender_id.as_deref()));
    if holds.context_exhausted && !anything_drains {
        return Some(DrainBlock::ContextExhausted);
    }
    None
}

/// Whether a message arriving now may be handed to the engine at once (TS `idleEligible`, `pty/host.ts` 11841): the drain's own gates, plus the
/// arrival's own give-up hold and the exhaustion hold for its sender. The caller has already cleared an expired human-submit deadline.
pub fn idle_eligible(now_ms: u64, phase: &Phase, holds: &Holds, sender_id: Option<&str>, arrival_give_up_held: bool) -> bool {
    let gates = phase.gates(holds);
    let context_exhausted_hold = gates.context_exhausted && exhaustion_hold_applies_to(sender_id);
    hold_reason(now_ms, &gates, 1).is_none() && !context_exhausted_hold && !arrival_give_up_held
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::{Entry, Kind, HUMAN_COMPOSER_SENDER_ID};

    const NOW: u64 = 1_000;

    fn slot(sender: Option<&str>) -> Entry {
        Entry::new(Kind::Agent, sender, 0)
    }

    fn held(mut slot: Entry) -> Entry {
        slot.give_up_held_until_ms = Some(NOW + 1);
        slot
    }

    fn idle() -> Phase {
        Phase::Ready { turn: Turn::Idle }
    }

    fn block(phase: &Phase, holds: &Holds) -> Option<DrainBlock> {
        drain_block(NOW, phase, holds, &[slot(Some("w"))])
    }

    /// TS session-drain-block.mjs: an empty queue or a dead session is never blocked, whatever else is true.
    #[test]
    fn nothing_blocks_an_empty_queue_or_a_dead_session() {
        let busy = Phase::Ready { turn: Turn::Busy };
        let none: [Entry; 0] = [];
        assert_eq!(drain_block(NOW, &busy, &Holds::default(), &none), None);
        assert_eq!(drain_block(NOW, &Phase::Exited(Some(0)), &Holds::default(), &[slot(None)]), None);
        assert_eq!(drain_block(NOW, &Phase::Booting, &Holds::default(), &none), None);
    }

    #[test]
    fn each_hold_is_named_alone() {
        let cases: [(Holds, DrainBlock); 9] = [
            (Holds { modal_write_blocked: true, ..Holds::default() }, DrainBlock::ScreenPrompt),
            (Holds { boot_dialog_blocked: true, ..Holds::default() }, DrainBlock::BootDialog),
            (Holds { startup_cycle_in_flight: true, ..Holds::default() }, DrainBlock::BootModeCycle),
            (Holds { rate_limited: true, ..Holds::default() }, DrainBlock::RateLimited),
            (Holds { human_submit_held_until_ms: Some(NOW + 1), ..Holds::default() }, DrainBlock::HumanSubmit),
            (Holds { drain_held: true, ..Holds::default() }, DrainBlock::DrainHeld),
            (Holds { composer_dirty: true, ..Holds::default() }, DrainBlock::HumanDraft),
            (Holds { context_exhausted: true, ..Holds::default() }, DrainBlock::ContextExhausted),
            (Holds::default(), DrainBlock::Busy),
        ];
        for (holds, expected) in cases {
            let phase = if expected == DrainBlock::Busy { Phase::Ready { turn: Turn::Busy } } else { idle() };
            assert_eq!(block(&phase, &holds), Some(expected), "{expected:?}");
        }
        assert_eq!(block(&Phase::Booting, &Holds::default()), Some(DrainBlock::Starting));
        assert_eq!(stopping(true, Turn::Idle), Some(DrainBlock::Stopping));
        assert_eq!(block(&idle(), &Holds::default()), None);
    }

    fn stopping(ready: bool, turn: Turn) -> Option<DrainBlock> {
        block(&Phase::Stopping { ready, turn, how: KillMode::Hard }, &Holds::default())
    }

    /// TS `getDrainBlock` names `starting` before every other gate (`!live.ready`, h:13249), and a stop leaves `ready` alone: a session stopped
    /// while it was still booting is still "starting", not "stopping".
    #[test]
    fn a_session_stopped_before_it_was_ready_is_still_starting() {
        assert_eq!(stopping(false, Turn::Idle), Some(DrainBlock::Starting));
        assert_eq!(stopping(true, Turn::Idle), Some(DrainBlock::Stopping));
        let gates = Phase::Stopping { ready: false, turn: Turn::Idle, how: KillMode::Hard }.gates(&Holds::default());
        assert!(gates.alive && !gates.ready && gates.stopping);
    }

    /// The viewer's order: a modal ahead of busy, busy ahead of stopping, then boot dialog, mode cycle, rate limit, human submit, drain hold, draft.
    #[test]
    fn the_viewer_names_the_first_gate_in_its_own_order() {
        let all = Holds {
            modal_write_blocked: true,
            boot_dialog_blocked: true,
            startup_cycle_in_flight: true,
            rate_limited: true,
            human_submit_held_until_ms: Some(NOW + 1),
            drain_held: true,
            composer_dirty: true,
            context_exhausted: true,
            kickoff_pending: true,
        };
        type Clear = fn(&mut Holds);
        let order: [(Clear, DrainBlock); 9] = [
            (|h| h.modal_write_blocked = false, DrainBlock::Busy),
            (|_| (), DrainBlock::BootDialog),
            (|h| h.boot_dialog_blocked = false, DrainBlock::BootModeCycle),
            (|h| h.startup_cycle_in_flight = false, DrainBlock::RateLimited),
            (|h| h.rate_limited = false, DrainBlock::HumanSubmit),
            (|h| h.human_submit_held_until_ms = None, DrainBlock::DrainHeld),
            (|h| h.drain_held = false, DrainBlock::HumanDraft),
            (|h| h.composer_dirty = false, DrainBlock::Starting),
            (|h| h.kickoff_pending = false, DrainBlock::ContextExhausted),
        ];
        let mut holds = all;
        assert_eq!(block(&Phase::Ready { turn: Turn::Busy }, &holds), Some(DrainBlock::ScreenPrompt));
        let mut turn = Turn::Busy;
        for (clear, expected) in order {
            clear(&mut holds);
            if expected == DrainBlock::BootDialog {
                turn = Turn::Idle;
            }
            assert_eq!(block(&Phase::Ready { turn }, &holds), Some(expected), "{expected:?}");
        }
        assert_eq!(stopping(true, Turn::Busy), Some(DrainBlock::Busy));
    }

    #[test]
    fn every_queued_entry_inside_its_hold_is_a_retry_wait() {
        let (phase, holds) = (idle(), Holds::default());
        assert_eq!(drain_block(NOW, &phase, &holds, &[held(slot(None)), held(slot(None))]), Some(DrainBlock::RetryWait));
        assert_eq!(drain_block(NOW, &phase, &holds, &[held(slot(None)), slot(None)]), None);
        assert_eq!(drain_block(NOW + 1, &phase, &holds, &[held(slot(None))]), None);
    }

    /// Decision 5f825506: exhaustion blocks unless a queued, un-held composer entry could drain.
    #[test]
    fn an_exhausted_session_is_blocked_unless_the_composer_has_an_entry() {
        let (phase, holds) = (idle(), Holds { context_exhausted: true, ..Holds::default() });
        assert_eq!(drain_block(NOW, &phase, &holds, &[slot(Some("w"))]), Some(DrainBlock::ContextExhausted));
        assert_eq!(drain_block(NOW, &phase, &holds, &[slot(Some("w")), slot(Some(HUMAN_COMPOSER_SENDER_ID))]), None);
        assert_eq!(
            drain_block(NOW, &phase, &holds, &[slot(Some("w")), held(slot(Some(HUMAN_COMPOSER_SENDER_ID)))]),
            Some(DrainBlock::ContextExhausted)
        );
    }

    /// A read for a viewer must never change delivery state; only the actor's clear does.
    #[test]
    fn an_expired_human_submit_deadline_is_cleared_by_the_clear_and_not_by_the_read() {
        let mut holds = Holds { human_submit_held_until_ms: Some(NOW), ..Holds::default() };
        assert_eq!(block(&idle(), &holds), None);
        assert_eq!(holds.human_submit_held_until_ms, Some(NOW));
        holds.expire_human_submit(NOW);
        assert_eq!(holds.human_submit_held_until_ms, None);
        let mut live = Holds { human_submit_held_until_ms: Some(NOW + 1), ..Holds::default() };
        live.expire_human_submit(NOW);
        assert_eq!(live.human_submit_held_until_ms, Some(NOW + 1));
    }

    #[test]
    fn the_drain_block_names_are_the_reference_names() {
        let names = [
            (DrainBlock::Starting, "starting"),
            (DrainBlock::ScreenPrompt, "screen-prompt"),
            (DrainBlock::BootModeCycle, "boot-mode-cycle"),
            (DrainBlock::HumanDraft, "human-draft"),
            (DrainBlock::RetryWait, "retry-wait"),
            (DrainBlock::ContextExhausted, "context-exhausted"),
        ];
        for (reason, name) in names {
            assert_eq!(reason.as_str(), name);
        }
    }

    /// The enqueue gate against the drain's gates: the same refusals, so an arrival is handed over at once exactly when the drain would deliver.
    #[test]
    fn the_immediate_gate_refuses_what_the_drain_refuses() {
        let one = |holds: Holds, turn: Turn| idle_eligible(NOW, &Phase::Ready { turn }, &holds, Some("w"), false);
        assert!(one(Holds::default(), Turn::Idle));
        assert!(!one(Holds::default(), Turn::Busy));
        for holds in [
            Holds { rate_limited: true, ..Holds::default() },
            Holds { drain_held: true, ..Holds::default() },
            Holds { composer_dirty: true, ..Holds::default() },
            Holds { boot_dialog_blocked: true, ..Holds::default() },
            Holds { modal_write_blocked: true, ..Holds::default() },
            Holds { startup_cycle_in_flight: true, ..Holds::default() },
            Holds { human_submit_held_until_ms: Some(NOW + 1), ..Holds::default() },
            Holds { context_exhausted: true, ..Holds::default() },
            Holds { kickoff_pending: true, ..Holds::default() },
        ] {
            assert!(!one(holds, Turn::Idle), "{holds:?}");
        }
        assert!(one(Holds { human_submit_held_until_ms: Some(NOW), ..Holds::default() }, Turn::Idle));
        for phase in [Phase::Booting, Phase::Stopping { ready: true, turn: Turn::Idle, how: KillMode::Hard }, Phase::Exited(Some(0))] {
            assert!(!idle_eligible(NOW, &phase, &Holds::default(), Some("w"), false), "{phase:?}");
        }
    }

    /// The enqueue gate's own pair of terms: the human composer escapes an exhausted context, and an arrival still inside its give-up hold waits.
    #[test]
    fn the_immediate_gate_exempts_the_composer_from_exhaustion_and_honours_the_arrivals_own_hold() {
        let (phase, exhausted) = (idle(), Holds { context_exhausted: true, ..Holds::default() });
        assert!(idle_eligible(NOW, &phase, &exhausted, Some(HUMAN_COMPOSER_SENDER_ID), false));
        assert!(!idle_eligible(NOW, &phase, &exhausted, Some("w"), false));
        assert!(!idle_eligible(NOW, &phase, &exhausted, None, false));
        assert!(!idle_eligible(NOW, &phase, &Holds::default(), Some("w"), true));
    }

    /// The planner gates and the viewer agree on what is alive and ready for every phase.
    #[test]
    fn the_phase_maps_to_the_planners_gates() {
        assert_eq!(Phase::Booting.gates(&Holds::default()), Gates { alive: true, ..Gates::default() });
        assert_eq!(Phase::Exited(Some(1)).gates(&Holds::default()), Gates::default());
        let holds = Holds { modal_write_blocked: true, ..Holds::default() };
        let g = Phase::Stopping { ready: true, turn: Turn::Busy, how: KillMode::Graceful }.gates(&holds);
        assert!(g.alive && g.ready && g.busy && g.stopping && g.blocked_on_boot_dialog);
    }
}
