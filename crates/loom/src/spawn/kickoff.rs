//! Delivering the startup prompt of a fresh claude session once the session is ready. TS: `scheduleKickoffGuarantee` (pty/host.ts:16042) behind
//! `markReady` (card 0050a17e: the prompt never rides argv, so every role boots with none and this is the one delivery path).
//! @decision 096231e8 — delivery is bound to the run it was started for: the task holds that run's handle, so a respawn of the same id can never
//! receive the earlier run's prompt. @decision 0050a17e — the prompt is never put on argv; it is queued as one agent-kind message, which drains alone.

use loom_session::{EnqueueOutcome, HoldChange, Kind, Queued, SessionHandle};

/// Waits for the run to be ready, then queues `text` as its first turn. A run that ends first receives nothing. The queue is the one serialised
/// write path, so a held, stopping or busy run takes the prompt at its next safe boundary, never dropped and never spliced into another write.
/// @decision 198fcd14 — `first` is true for a session that starts held on a usage-limit park: its actor holds every other message back until this has
/// queued the prompt (or given up) and the prompt goes to the HEAD of the queue, so a report carried from a predecessor, or queued while the session was
/// held, is never written ahead of the handoff, and the lift of the hold never replays it. The latch is turned off on every way out. An unheld start
/// keeps the queue order (what was queued before ready goes first); TS front-loads the prompt there too, which is not ported.
pub async fn deliver_kickoff(handle: SessionHandle, text: String, first: bool) {
    queue(&handle, text, first).await;
    if first {
        if let Err(error) = handle.hold(HoldChange::ReleaseKickoff).await {
            tracing::warn!(session = %handle.id(), %error, "[pty] the startup-prompt latch could not be released; the session's queue stays held");
        }
    }
}

async fn queue(handle: &SessionHandle, text: String, head_insert: bool) {
    if !handle.wait_ready().await {
        tracing::info!(session = %handle.id(), "[pty] the session ended before it was ready, so its startup prompt was not delivered");
        return;
    }
    let mut message = Queued::new(text, Kind::Agent);
    message.logical_id = uuid::Uuid::new_v4().to_string();
    match handle.enqueue(message, head_insert).await {
        Ok(EnqueueOutcome::Dropped(reason)) => {
            tracing::warn!(session = %handle.id(), ?reason, "[pty] the session could not take its startup prompt, so it was not delivered")
        }
        Ok(outcome) => tracing::info!(session = %handle.id(), ?outcome, "[pty] the session is ready: its startup prompt is queued"),
        Err(error) => tracing::warn!(session = %handle.id(), %error, "[pty] the startup prompt could not be queued"),
    }
}
