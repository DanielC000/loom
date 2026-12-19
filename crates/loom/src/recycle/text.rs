//! The words of a halted recycle: the two halt nudges, the blocked-self-recycle note, its refusals and the reattempt's handoff. TS: `recycleManager`'s halt
//! branch (sessions/service.ts:19857-19890), `notifyPredecessorOfBlockedSelfRecycle` (:19919), the guard's refusals (:19570-19623) and
//! `reattemptManagerOwnershipTransfer` (:19992). Every string is the reference's own; a scenario reads several of them whole.

use loom_contract::current_plan::neutralise_relayed;
use loom_session::short;

/// What the halt names as still the predecessor's.
pub struct Stranded<'a> {
    pub workers: &'a [String],
    pub questions: &'a [String],
    pub wakes: &'a [String],
    pub failed_messages: usize,
    /// The pending queue was deliberately left with the predecessor because the workers step failed.
    pub carry_skipped: bool,
}

fn ids(list: &[String]) -> String {
    list.iter().map(|id| short(id)).collect::<Vec<_>>().join(", ")
}

fn failed_list(steps: &[String]) -> String {
    if steps.is_empty() {
        "(none — only individual carried message(s) failed)".to_owned()
    } else {
        steps.join(", ")
    }
}

/// The predecessor's halt nudge.
pub fn halt_for_predecessor(fresh: &str, steps: &[String], s: &Stranded<'_>) -> String {
    let part = |present: bool, text: String| if present { text } else { String::new() };
    let skipped = if s.carry_skipped {
        "Your queued inbound (worker reports among it) was deliberately left with you rather than carried to your successor, since the workers it concerns were never reparented. "
    } else {
        ""
    };
    format!(
        "[loom:recycle-ownership-transfer-failed] your recycle's ownership handoff to successor {} partially failed after a retry (failed step(s): {}). You were NOT retired and remain live. {}{}{}{}{}Everything else transferred correctly to your successor. Call recycle_reattempt to retry the handoff once your successor has reached SessionStart — it will settle normally and retire you if everything clears, or reclaim the fleet back onto you if your successor has since died.",
        short(fresh),
        failed_list(steps),
        part(!s.workers.is_empty(), format!("Still yours: worker(s) {}. ", ids(s.workers))),
        part(!s.questions.is_empty(), format!("Still yours: question(s) {}. ", ids(s.questions))),
        part(!s.wakes.is_empty(), format!("Still yours: wake(s) {}. ", ids(s.wakes))),
        part(s.failed_messages > 0, format!("{} queued message(s) also did not transfer and remain yours to deliver. ", s.failed_messages)),
        skipped,
    )
}

/// The successor's CORRECTION of its kickoff, which claimed everything moved.
pub fn halt_for_successor(old: &str, steps: &[String], s: &Stranded<'_>) -> String {
    let part = |present: bool, text: String| if present { text } else { String::new() };
    let workers = if s.workers.is_empty() {
        "Worker re-parenting itself DID succeed — any live workers are genuinely yours. ".to_owned()
    } else {
        format!(
            "The claim \"your predecessor's live workers have been re-parented to you\" is WRONG for worker(s) {} — those remain your predecessor's, not yours; do not run worker_list expecting them there. ",
            ids(s.workers)
        )
    };
    let skipped = if s.carry_skipped {
        "Nothing from your predecessor's pending inbound queue was carried to you either, for the same reason — it was deliberately left with your predecessor. "
    } else {
        ""
    };
    format!(
        "[loom:recycle-ownership-transfer-failed] CORRECTION to your kickoff: your predecessor {}'s ownership handoff to you partially failed after a retry (failed step(s): {}) — your predecessor was NOT retired and remains live. {}{}{}{}{}Coordinate with your predecessor directly if you need any of this — your predecessor can call recycle_reattempt to retry the handoff and settle this normally.",
        short(old),
        failed_list(steps),
        workers,
        part(!s.questions.is_empty(), format!("Question(s) {} also remain your predecessor's. ", ids(s.questions))),
        part(!s.wakes.is_empty(), format!("Wake(s) {} also remain your predecessor's. ", ids(s.wakes))),
        part(s.failed_messages > 0, format!("{} queued message(s) also did not reach you and remain your predecessor's to deliver. ", s.failed_messages)),
        skipped,
    )
}

/// Nudge to a live predecessor whose halted successor tried to recycle.
pub fn blocked_nudge(blocked: &str) -> String {
    format!(
        "[loom:recycle-blocked] your successor {id} just tried to recycle itself to a further successor, but Loom refused it because YOUR OWN ownership-transfer handoff to it is still unresolved (halted). Call recycle_reattempt to resolve it (or escalate to a human/Platform Lead if the failing step can't be fixed) so {id} — and anyone after it — can recycle safely again.",
        id = short(blocked)
    )
}

/// The banner on a dead predecessor whose successor tried to recycle.
pub fn orphan_banner(predecessor: &str, blocked: &str) -> String {
    format!(
        "[loom:orphaned-fleet] Your successor {b} tried to recycle itself further, but your own ownership-transfer handoff to it is still unresolved (halted) and could not be settled forward automatically — and this predecessor is NOT live to resolve it (recycle_reattempt requires a live session). A human must RESUME this session (e.g. the Sessions UI, or POST /api/sessions/{p}/resume — no override flag needed, this exact pairing is already sanctioned to coexist) so it can call recycle_reattempt; once resolved, {b} can recycle again.",
        b = short(blocked),
        p = predecessor
    )
}

/// The refusal while the predecessor is live.
pub fn live_refusal(predecessor: &str) -> String {
    format!(
        "cannot recycle: your own immediate predecessor {}'s ownership-transfer handoff to you is still unresolved (halted) — ask it to call recycle_reattempt (it received halted:true from its own recycle_me and is expected to retry once the failing step is fixed), or escalate to a human/Platform Lead to ask them to do so on its behalf. You have NOT been recycled and remain fully live.",
        short(predecessor)
    )
}

/// The refusal while the predecessor is dead and the forward settle still fails. `banner` says whether the orphaned-fleet banner is confirmed.
pub fn forward_refusal(predecessor: &str, steps: &[String], banner: bool) -> String {
    let list = if steps.is_empty() { "queued message carry".to_owned() } else { steps.join(", ") };
    let banner_text = if banner {
        "A [loom:orphaned-fleet] banner has been raised on your predecessor for visibility. "
    } else {
        "A [loom:orphaned-fleet] banner could NOT be confirmed on your predecessor (notification may have failed) — escalate to a human/Platform Lead directly if this persists. "
    };
    format!(
        "cannot recycle: your own immediate predecessor {p} is NOT live, and its ownership-transfer handoff to you is STILL unresolved after an attempted forward settle (failed step(s): {list}) — recycle_reattempt requires a LIVE predecessor, so recycle_reattempt cannot fix this on its own right now. A human must RESUME your predecessor first (e.g. the Sessions UI, or POST /api/sessions/{full}/resume — no override flag needed, this exact pairing is already sanctioned to coexist), after which it can call recycle_reattempt. {banner_text}You have NOT been recycled and remain fully live.",
        p = short(predecessor),
        full = predecessor
    )
}

/// The handoff the resolved successor receives, behind the lifecycle notice. The note is agent-written text relayed under Loom's own frame: it is
/// neutralised, and only the notice's own prefix stays live (decision b3635c3b).
pub fn reattempt_resolved(predecessor: &str, note: &str) -> String {
    format!(
        "[loom:recycle-reattempt-resolved] your predecessor {}'s ownership handoff to you is now fully resolved — everything that was split has transferred, and your predecessor is being retired. Its handoff:\n\n{}",
        short(predecessor),
        neutralise_relayed(note)
    )
}

#[cfg(test)]
mod tests;
