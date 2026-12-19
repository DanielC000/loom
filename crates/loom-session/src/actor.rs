//! One session's actor: it owns the queue, the phase and the pty, and applies the planner's decisions. Nothing slow runs on its loop: the process
//! tree is stopped and dropped on a blocking thread, and the actor never awaits anything but its own channels.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, PoisonError};
use std::time::Duration;

use loom_pty::{ExitInfo, KillMode, ProcessTree, PtyWriter, StopReport};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;

use crate::api::{
    DropReason, EnqueueOutcome, ExitReason, ExitRecord, ExitRow, ExitWrite, PendingWrite, SessionConfig, SessionError, SessionRecorder,
    Snapshot,
};
use crate::clock::Clock;
use crate::entry::{exhaustion_hold_applies_to, sender_identity, utf16_len, Kind, QueueSlot};
use crate::hook::{Envelope, HookKind};
use crate::message::{GiveUp, Queued, Slot};
use crate::phase::{drain_block, idle_eligible, DrainBlock, Holds, Phase, Turn};
use crate::plan_drain::{plan_drain_with, DrainPlan};
use crate::plan_insert::{apply_insert, plan_insert};
use crate::spawn_failure::{SpawnFailureInfo, NO_PID};
use crate::text::join_submitted_text;

/// Commands a caller may have waiting for one actor. A caller awaits a permit before it queues, so a stalled actor holds its callers back, not
/// memory. A hook takes no permit: the gateway queue releases its share when it hands a hook off, so what bounds a session's hooks is the lag cap
/// (`HOOK_LAG_SOFT_CAP` refuses a droppable hook, `HOOK_LAG_HARD_CAP` flags the session wedged), which counts entries. That holds only while the
/// actor never awaits inside `handle` and `Command::Hook` carries a payload-free `HookKind`: do neither.
pub const COMMAND_QUEUE: usize = 256;

/// What a parked session is told when its resume has no turn to replay. Specific on purpose: a bare "Continue" to an idle resumed session draws "No
/// response requested". Fixed text, never interpolated with content.
pub const RATE_LIMIT_NO_REPLAY_NOTE: &str = "[loom:rate-limit-resumed] The account usage limit has reset. The daemon restarted while this session was parked on that limit, so the turn the limit cut off was NOT replayed. Re-read the last instruction you were given (or your own last message) in this transcript and continue that work from where it stopped. If that work is already complete, report as your role normally would.";

/// What a lifted session is told when the cap killed no turn and nothing waits in its queue: the park promised an auto-wake, and replaying a
/// finished turn is not one. Fixed text, never interpolated with content (@decision 4ffe9724).
pub const RATE_LIMIT_LIFTED_WAKE_NOTE: &str = "[loom:rate-limit-resumed] The account usage limit has reset and this session is no longer on hold. Nothing was cut off, so nothing is replayed. If you were waiting on the limit (for example a worker_spawn that was deferred), retry it now and continue; if your work is already complete, report as your role normally would.";

const BRACKET_PASTE_START: &[u8] = b"\x1b[200~";
const BRACKET_PASTE_END: &[u8] = b"\x1b[201~";
const ENTER: &[u8] = b"\r";

/// One hold set or cleared from outside; the actor drains afterwards, because any change may open the gate. The usage-limit hold is not among them: a
/// cap's StopFailure sets it and the resume step alone lifts it (@decision sha:6198ae6a), so no caller can clear it any other way.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HoldChange {
    DrainHeld(bool),
    ComposerDirty(bool),
    ContextExhausted(bool),
    ModalWriteBlocked(bool),
    BootDialogBlocked(bool),
    StartupCycleInFlight(bool),
    HumanSubmitHeldUntil(Option<u64>),
    /// The startup prompt has been queued, or will never be (@decision 198fcd14): ends the gate that is set at the start.
    ReleaseKickoff,
}

type Reply<T> = oneshot::Sender<Result<T, SessionError>>;

pub(crate) enum Command {
    Enqueue {
        message: Box<Queued>,
        head_insert: bool,
        reply: Reply<EnqueueOutcome>,
    },
    TurnCompleted {
        reply: Reply<()>,
    },
    Drain {
        reply: Reply<()>,
    },
    MarkReady {
        reply: Reply<()>,
    },
    Hold {
        change: HoldChange,
        reply: Reply<()>,
    },
    DrainBlock {
        reply: oneshot::Sender<Option<DrainBlock>>,
    },
    /// Takes every queued message out, oldest first (TS `flushPending`): a recycle carries them to its successor.
    Flush {
        reply: Reply<Vec<Queued>>,
    },
    Stop {
        how: KillMode,
        reply: Reply<Option<StopReport>>,
    },
    /// A hook of the engine, applied in arrival order with every other command. No reply: the hook route has already answered.
    Hook {
        kind: HookKind,
    },
    /// TS `resumeAfterRateLimit`: lifts the usage-limit hold and replays the turn the cap killed, as one step of the actor. The answer is false when
    /// the session is not alive. `note` says whether a session with no turn to replay is sent the no-replay note.
    ResumeAfterRateLimit {
        note: bool,
        reply: Reply<bool>,
    },
    #[cfg(test)]
    Panic,
    /// The actor panics once its exit write has started, with the write still running.
    #[cfg(test)]
    PanicAfterExitWrite,
    /// Holds the actor still: it says it has stopped, then waits for the release.
    #[cfg(test)]
    Park {
        parked: oneshot::Sender<()>,
        release: oneshot::Receiver<()>,
    },
}

impl Command {
    /// The answer a command gets when its actor has ended before reaching it: the one an actor that has already exited gives (an enqueue is a
    /// dead-session drop, a stop has nothing to stop, a drain has nothing to drain). Every command is named, so a new one must choose its answer.
    fn refuse(self) {
        match self {
            Command::Enqueue { reply, .. } => {
                let _ = reply.send(Ok(EnqueueOutcome::Dropped(DropReason::SessionDead)));
            }
            Command::TurnCompleted { reply } | Command::Drain { reply } | Command::MarkReady { reply } | Command::Hold { reply, .. } => {
                let _ = reply.send(Ok(()));
            }
            Command::DrainBlock { reply } => {
                let _ = reply.send(None);
            }
            Command::Flush { reply } => {
                let _ = reply.send(Ok(Vec::new()));
            }
            Command::Stop { reply, .. } => {
                let _ = reply.send(Ok(None));
            }
            Command::Hook { .. } => {}
            Command::ResumeAfterRateLimit { reply, .. } => {
                let _ = reply.send(Ok(false));
            }
            #[cfg(test)]
            Command::Panic | Command::PanicAfterExitWrite | Command::Park { .. } => {}
        }
    }
}

/// The turn most recently written, with what a replay must carry forward.
#[derive(Clone)]
struct LastPrompt {
    text: String,
    kind: Kind,
    sender: Option<String>,
    route: Option<(String, String)>,
    proactive: bool,
}

pub(crate) struct Actor {
    pub(crate) id: Arc<str>,
    pub(crate) phase: Phase,
    /// In force in every phase: a hold set while the session boots is still there when it is ready.
    pub(crate) holds: Holds,
    slots: Vec<Slot>,
    /// The last turn written to the engine: what a usage-limit resume replays (TS `live.lastPrompt` and its route, kind, sender and proactive tag).
    last_prompt: Option<LastPrompt>,
    /// The usage cap killed the turn in `last_prompt`: set by a cap's StopFailure alone, read and cleared by the lift (@decision 4ffe9724).
    killed_turn: bool,
    /// The startup prompt this session was started with has not been written yet: a lift neither replays nor sends the no-replay note, for its own
    /// delivery owns the first turn. Cleared by the first turn written (@decision 198fcd14).
    kickoff_owed: bool,
    submit_generation: u64,
    arrivals: u64,
    busy_since_ms: Option<u64>,
    cfg: SessionConfig,
    clock: Arc<dyn Clock>,
    input: PtyWriter,
    tree: Option<Arc<ProcessTree>>,
    snapshot: Arc<watch::Sender<Snapshot>>,
    recorder: Arc<dyn SessionRecorder>,
    exit: Option<ExitRecord>,
    exit_row: ExitRow,
    hooks_applied: u64,
    started_ms: u64,
    spawn_failure: Option<SpawnFailureInfo>,
    pending_write: PendingWrite,
    /// Set by `SessionHandle::kill_tree` before it signals: a kill that bypasses the actor is a stop somebody asked for all the same.
    kill_requested: Arc<AtomicBool>,
    #[cfg(test)]
    panic_after_exit_write: bool,
}

pub(crate) struct ActorParts {
    pub kill_requested: Arc<AtomicBool>,
    pub pending_write: PendingWrite,
    pub id: Arc<str>,
    pub cfg: SessionConfig,
    pub clock: Arc<dyn Clock>,
    pub input: PtyWriter,
    pub tree: Arc<ProcessTree>,
    pub snapshot: Arc<watch::Sender<Snapshot>>,
    pub recorder: Arc<dyn SessionRecorder>,
}

pub(crate) fn initial_snapshot() -> Snapshot {
    Snapshot {
        alive: true,
        ready: false,
        busy: false,
        rate_limited: false,
        stopping: false,
        queued: 0,
        submit_generation: 0,
        exit: None,
        exit_row: ExitRow::NotExited,
        hooks_applied: 0,
        drain_block: None,
        drain_block_until_ms: None,
    }
}

impl Actor {
    pub(crate) fn new(parts: ActorParts) -> Self {
        let started_ms = parts.clock.now_ms();
        let actor = Self {
            started_ms,
            spawn_failure: None,
            pending_write: parts.pending_write,
            kill_requested: parts.kill_requested,
            #[cfg(test)]
            panic_after_exit_write: false,
            id: parts.id,
            phase: Phase::Booting,
            holds: Holds {
                rate_limited: parts.cfg.initial_rate_limit_hold,
                kickoff_pending: parts.cfg.kickoff_pending,
                ..Holds::default()
            },
            slots: Vec::new(),
            last_prompt: None,
            killed_turn: false,
            kickoff_owed: parts.cfg.kickoff_pending,
            submit_generation: 0,
            arrivals: 0,
            busy_since_ms: None,
            cfg: parts.cfg,
            clock: parts.clock,
            input: parts.input,
            tree: Some(parts.tree),
            snapshot: parts.snapshot,
            recorder: parts.recorder,
            exit: None,
            exit_row: ExitRow::NotExited,
            hooks_applied: 0,
        };
        actor.publish();
        actor
    }

    pub(crate) async fn run(
        mut self,
        mut commands: mpsc::UnboundedReceiver<Envelope>,
        mut output: mpsc::Receiver<Vec<u8>>,
        mut exit: oneshot::Receiver<ExitInfo>,
    ) {
        let every = self.cfg.reconcile_every.max(Duration::from_millis(1));
        let mut tick = tokio::time::interval_at(Instant::now() + every, every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut output_open = true;
        let mut exit_pending = true;
        while self.phase.is_alive() {
            // The exit is read first: a command that is ready in the same poll must not run against a process that is already gone.
            tokio::select! {
                biased;
                info = &mut exit, if exit_pending => {
                    exit_pending = false;
                    self.on_exit(info.ok());
                }
                entry = commands.recv() => match entry {
                    Some(entry) => self.handle(entry.into_command()).await,
                    None => break,
                },
                bytes = output.recv(), if output_open => {
                    // The engine's screen is read by a later card; the bytes are drained so the backend never stalls on a full pipe.
                    output_open = bytes.is_some();
                }
                _ = tick.tick() => self.reconcile(),
            }
            self.publish();
        }
        commands.close();
        while let Ok(entry) = commands.try_recv() {
            entry.into_command().refuse();
        }
        let record = self.teardown();
        self.publish();
        // Waits for the exit row, bounded, and settles the exit either way: a wedged or failing store never leaves a subscriber waiting for it. The
        // callers' commands were refused above, so none of them waits on the store.
        let mut write = ExitWrite::start(&self.recorder, &self.id, record, self.spawn_failure);
        *self.pending_write.lock().unwrap_or_else(PoisonError::into_inner) = Some(write.end_signal());
        #[cfg(test)]
        assert!(!self.panic_after_exit_write, "test: the actor panics after its exit write started");
        self.exit_row = write.settle(self.cfg.record_timeout).await;
        self.publish();
        // The actor's end is what frees the id, so it waits, unbounded, for a write that outlived the bound (see `ExitWrite`).
        write.ended().await;
    }

    async fn handle(&mut self, command: Command) {
        match command {
            Command::Enqueue { message, head_insert, reply } => {
                let result = self.enqueue(*message, head_insert);
                self.answer(reply, result);
            }
            Command::TurnCompleted { reply } => {
                self.set_busy(false);
                let result = self.drain();
                self.answer(reply, result);
            }
            Command::Drain { reply } => {
                let result = self.drain();
                self.answer(reply, result);
            }
            Command::MarkReady { reply } => {
                match &mut self.phase {
                    Phase::Booting => self.phase = Phase::Ready { turn: Turn::Idle },
                    Phase::Stopping { ready, .. } => *ready = true,
                    Phase::Ready { .. } | Phase::Exited(_) => {}
                }
                let result = self.drain();
                self.answer(reply, result);
            }
            Command::Hold { change, reply } => {
                self.apply_hold(change);
                let result = self.drain();
                self.answer(reply, result);
            }
            Command::DrainBlock { reply } => {
                let block = drain_block(self.clock.now_ms(), &self.phase, &self.holds, &self.slots);
                self.answer(reply, block);
            }
            Command::Flush { reply } => {
                let flushed = self.slots.drain(..).map(|slot| slot.message).collect();
                self.answer(reply, Ok(flushed));
            }
            Command::Stop { how, reply } => self.stop(how, reply),
            Command::Hook { kind } => self.apply_hook(kind),
            Command::ResumeAfterRateLimit { note, reply } => {
                let resumed = self.resume_after_rate_limit_with(note);
                self.answer(reply, Ok(resumed));
            }
            #[cfg(test)]
            Command::Panic => std::panic::resume_unwind(Box::new("test: the actor panics")),
            #[cfg(test)]
            Command::PanicAfterExitWrite => self.panic_after_exit_write = true,
            #[cfg(test)]
            Command::Park { parked, release } => {
                let _ = parked.send(());
                let _ = release.await;
            }
        }
    }

    /// The Stop hook ends the turn, as `turn_completed` does, and so does a StopFailure that is not a usage-limit cap (TS shares the branch): a
    /// session that failed its turn for another reason must not stay busy for good. A StopFailure that IS a cap ends the turn too, but holds the queue
    /// instead of draining it (TS `live.rateLimited = true`, @decision sha:6198ae6a): the held turn waits for the resume. Every other kind is counted so
    /// the barrier covers it, and takes its effect from the card that wires the consumer.
    fn apply_hook(&mut self, kind: HookKind) {
        match kind {
            HookKind::Stop | HookKind::StopFailure { rate_limited: false } => {
                self.set_busy(false);
                if let Err(error) = self.drain() {
                    tracing::warn!(session = %self.id, %error, "the drain after a Stop hook was refused");
                }
            }
            HookKind::StopFailure { rate_limited: true } => {
                self.set_busy(false);
                self.holds.rate_limited = true;
                self.killed_turn = true;
            }
            _ => {}
        }
        self.hooks_applied += 1;
    }

    /// TS `resumeAfterRateLimit`, in one step so a caller that goes away mid-call leaves nothing half done. A session that is not held is left alone:
    /// no replay, no note, no drain, and the answer is false, so a second lift (a route retry, the watcher finishing a resume) wakes nothing and records
    /// no resume. A held one has the hold lifted, then exactly one of:
    /// - a fresh session whose startup prompt is not written yet: nothing (its own delivery owns the first turn);
    /// - a turn the cap killed: that turn is replayed, unless the session is busy (never parked: a second turn on top of one in flight);
    /// - a completed turn the session was only held after: nothing is replayed; a queue drains, and an empty one is sent ONE
    ///   [`RATE_LIMIT_LIFTED_WAKE_NOTE`], the auto-wake the park promised;
    /// - no turn at all (a restart while it was parked): [`RATE_LIMIT_NO_REPLAY_NOTE`].
    ///
    /// A replay or a note that a stop, a drain hold, a modal or a boot dialog would race is queued instead of written.
    ///
    /// @decision 9a9e6249 — a lift of a session that is not held returns false before any bookkeeping. This supersedes 4deac1f1, where such a lift sent
    /// nothing but still drained and answered true.
    /// @decision 4ffe9724 — only a turn the cap killed is replayed. `killed_turn` is set by a cap's StopFailure and by nothing else here: the
    /// weekly-text sentinel (card 48653134) and the worker_spawn deferral hold (card b36e57f1) are not ported yet.
    #[cfg(test)]
    fn resume_after_rate_limit(&mut self) -> bool {
        self.resume_after_rate_limit_with(true)
    }

    /// [`Self::resume_after_rate_limit`], where `note` false lifts the hold and drains but never sends a note (a session whose auto-resume was abandoned
    /// must not be told to carry on).
    fn resume_after_rate_limit_with(&mut self, note: bool) -> bool {
        if !self.phase.is_alive() {
            return false;
        }
        tracing::info!(
            session = %self.id,
            was_rate_limited = self.holds.rate_limited,
            busy = self.phase.is_busy(),
            last_prompt_len = self.last_prompt.as_ref().map_or(0, |last| last.text.len()),
            "[rate-limit-resume] invoked"
        );
        if !std::mem::take(&mut self.holds.rate_limited) {
            tracing::info!(session = %self.id, "[rate-limit-resume] not held, no lift");
            return false;
        }
        let killed = std::mem::take(&mut self.killed_turn);
        if !self.kickoff_owed && !self.phase.is_busy() {
            match self.last_prompt.clone() {
                Some(last) if killed => self.replay_killed_turn(last),
                Some(_) if note => self.wake_a_lifted_session(),
                Some(_) => {}
                None if note => self.send_no_replay_note(),
                None => {}
            }
        }
        if let Err(error) = self.drain() {
            tracing::warn!(session = %self.id, %error, "the drain after a usage-limit resume was refused");
        }
        true
    }

    /// A session held after a turn that finished: a queue is the wake (the drain delivers it); an empty one is sent the fixed note.
    fn wake_a_lifted_session(&mut self) {
        if !self.slots.is_empty() {
            return;
        }
        if let Err(error) = self.enqueue(Queued::new(RATE_LIMIT_LIFTED_WAKE_NOTE, Kind::Warning), false) {
            tracing::warn!(session = %self.id, %error, "the note that the hold was lifted was refused");
        }
    }

    /// A replay that a stop, a drain hold, a modal or a boot dialog would race is queued instead of written.
    fn replay_killed_turn(&mut self, last: LastPrompt) {
        let racing = matches!(self.phase, Phase::Stopping { .. })
            || self.holds.drain_held
            || self.holds.boot_dialog_blocked
            || self.holds.modal_write_blocked;
        if racing {
            let mut message = Queued::new(last.text, last.kind);
            message.sender = last.sender;
            message.route = last.route;
            message.proactive = last.proactive;
            if let Err(error) = self.enqueue(message, false) {
                tracing::warn!(session = %self.id, %error, "the replay of the turn a usage limit killed was refused");
            }
        } else if matches!(self.phase, Phase::Ready { .. }) {
            self.write_turn(&last.text);
        }
    }

    /// A session with no turn to replay (a daemon restart while it was parked) is told so, in place of an idle session the watcher would then mark
    /// recovered with nothing running. A queued note goes out behind what the hold kept, through the one enqueue path.
    fn send_no_replay_note(&mut self) {
        if let Err(error) = self.enqueue(Queued::new(RATE_LIMIT_NO_REPLAY_NOTE, Kind::Warning), false) {
            tracing::warn!(session = %self.id, %error, "the note that no turn was replayed was refused");
        }
    }

    /// Publishes the new state before the caller hears the answer, so a caller that reads the snapshot after its reply sees what it caused.
    fn answer<T>(&self, reply: oneshot::Sender<T>, value: T) {
        self.publish();
        let _ = reply.send(value);
    }

    /// TS `enqueueStdin` (`pty/host.ts` 11682), for the claude harness: hand the message over at once when the session could take a turn and
    /// nothing is queued ahead of it, otherwise queue it where [`plan_insert`] puts it and let the drain decide. The sender is mapped by
    /// [`Entry::new`] (decision 6439c51f), through [`Slot::new`], which is also where the arrival's give-up state moves onto its entry.
    fn enqueue(&mut self, message: Queued, head_insert: bool) -> Result<EnqueueOutcome, SessionError> {
        self.enqueue_with(message, GiveUp::default(), head_insert)
    }

    /// [`Self::enqueue`] for a message that arrives already given up (a requeue); the give-up state lands on its entry and nowhere else.
    fn enqueue_with(&mut self, message: Queued, give_up: GiveUp, head_insert: bool) -> Result<EnqueueOutcome, SessionError> {
        if !self.phase.is_alive() {
            return Ok(EnqueueOutcome::Dropped(DropReason::SessionDead));
        }
        if message.from_human && self.holds.modal_write_blocked {
            return Ok(EnqueueOutcome::Dropped(DropReason::ModalHeld));
        }
        let now = self.clock.now_ms();
        self.expire_human_submit(now);
        self.arrivals += 1;
        let seq = self.arrivals;
        let slot = Slot::new(message, give_up, seq);
        let arrival_held = slot.entry().is_give_up_held(now);
        let eligible = idle_eligible(now, &self.phase, &self.holds, sender_identity(slot.message.sender.as_deref()), arrival_held);
        if eligible && self.slots.is_empty() {
            // Decision 2ca18433: a message handed straight to the engine is never persisted as queued, so its delivery marker is not run here.
            self.submit(&mut [slot]);
            return self.expect_busy(EnqueueOutcome::HandedOff);
        }
        let plan = plan_insert(now, &self.slots, slot.entry(), head_insert, &self.cfg.drain);
        apply_insert(&mut self.slots, slot, plan);
        if eligible {
            self.drain()?;
            if self.position_of(seq).is_none() {
                return self.expect_busy(EnqueueOutcome::HandedOff);
            }
        }
        let position = self.position_of(seq).map_or(self.slots.len(), |index| index + 1);
        let busy_for_ms = self.busy_since_ms.map(|since| now.saturating_sub(since));
        Ok(EnqueueOutcome::Queued { position, busy_for_ms })
    }

    /// TS `drainPending`'s effect half: the planner decides which entries go, the actor removes them and writes them as one turn.
    fn drain(&mut self) -> Result<(), SessionError> {
        let now = self.clock.now_ms();
        self.expire_human_submit(now);
        let gates = self.phase.gates(&self.holds);
        let generation = self.submit_generation;
        let slots = &self.slots;
        let plan = plan_drain_with(now, &gates, slots, &self.cfg.drain, &mut |index| utf16_len(&slots[index].written_text(generation)));
        let DrainPlan::Deliver { indices } = plan else {
            return Ok(());
        };
        let mut drained: Vec<Slot> = indices.into_iter().rev().map(|index| self.slots.remove(index)).collect();
        drained.reverse();
        self.submit(&mut drained);
        for slot in &mut drained {
            slot.message.fire_on_deliver();
        }
        self.expect_busy(())
    }

    /// The minimal submit: one bracketed paste and an Enter, one generation, busy re-armed in the same step. The chunked write, the delayed Enter
    /// and its verification, and the give-up recovery are later cards' (kickoff delivery, give-up and composer). Running the delivery markers is
    /// the drain's alone (TS `drainPending` tail, h:13551), never a hand-off's.
    fn submit(&mut self, drained: &mut [Slot]) {
        let text = join_submitted_text(drained, self.submit_generation);
        self.last_prompt = drained.first().map(|slot| LastPrompt {
            text: text.clone(),
            kind: slot.message.kind,
            sender: slot.message.sender.clone(),
            route: slot.message.route.clone(),
            proactive: slot.message.proactive,
        });
        self.write_turn(&text);
    }

    /// One bracketed paste and an Enter as one generation, busy re-armed in the same step.
    fn write_turn(&mut self, text: &str) {
        self.kickoff_owed = false;
        self.set_busy(true);
        self.submit_generation += 1;
        for chunk in [BRACKET_PASTE_START, text.as_bytes(), BRACKET_PASTE_END, ENTER] {
            if self.input.write(chunk).is_err() {
                tracing::warn!(session = %self.id, "the session's input is closed; the exit follows");
                break;
            }
        }
    }

    /// M1: a delivery re-arms busy in the same step. The reference throws; the actor refuses the call and keeps running.
    fn expect_busy<T>(&self, value: T) -> Result<T, SessionError> {
        if self.phase.is_busy() {
            Ok(value)
        } else {
            Err(SessionError::Invariant("a delivery did not arm busy"))
        }
    }

    fn set_busy(&mut self, busy: bool) {
        let now = self.clock.now_ms();
        match &mut self.phase {
            Phase::Ready { turn, .. } | Phase::Stopping { turn, .. } => {
                self.recorder.record_busy(&self.id, busy);
                *turn = if busy { Turn::Busy } else { Turn::Idle };
                if busy {
                    self.busy_since_ms.get_or_insert(now);
                } else {
                    self.busy_since_ms = None;
                }
            }
            Phase::Booting | Phase::Exited(_) => {}
        }
    }

    fn apply_hold(&mut self, change: HoldChange) {
        let holds = &mut self.holds;
        match change {
            HoldChange::DrainHeld(on) => holds.drain_held = on,
            HoldChange::ComposerDirty(on) => holds.composer_dirty = on,
            HoldChange::ContextExhausted(on) => holds.context_exhausted = on,
            HoldChange::ModalWriteBlocked(on) => holds.modal_write_blocked = on,
            HoldChange::BootDialogBlocked(on) => holds.boot_dialog_blocked = on,
            HoldChange::StartupCycleInFlight(on) => holds.startup_cycle_in_flight = on,
            HoldChange::HumanSubmitHeldUntil(until) => holds.human_submit_held_until_ms = until,
            HoldChange::ReleaseKickoff => holds.kickoff_pending = false,
        }
    }

    fn expire_human_submit(&mut self, now: u64) {
        self.holds.expire_human_submit(now);
    }

    /// The periodic safety net: drain a queue that has been waiting (a hold that cleared without an event). The stuck-busy heal is the watchers' card.
    fn reconcile(&mut self) {
        if let Err(error) = self.drain() {
            tracing::warn!(session = %self.id, %error, "reconcile drain refused");
        }
    }

    /// A stop clears the queue and moves to `Stopping`; the blocking kill runs on its own thread and answers the caller itself. The exit arrives
    /// through the actor's exit channel like any other.
    fn stop(&mut self, how: KillMode, reply: Reply<Option<StopReport>>) {
        let (ready, turn) = match self.phase {
            Phase::Ready { turn } => (true, turn),
            Phase::Stopping { ready, turn, .. } => (ready, turn),
            Phase::Booting => (false, Turn::Idle),
            Phase::Exited(_) => {
                let _ = reply.send(Ok(None));
                return;
            }
        };
        self.slots.clear();
        // TS `stop` bumps the generation so an in-flight Enter-verify chain of the turn being stopped recognises it is stale (h:16354).
        self.submit_generation += 1;
        self.phase = Phase::Stopping { ready, turn, how };
        let Some(tree) = self.tree.clone() else {
            let _ = reply.send(Ok(None));
            return;
        };
        let id = Arc::clone(&self.id);
        tokio::spawn(async move {
            let answer = match tokio::task::spawn_blocking(move || tree.kill(how)).await {
                Ok(report) => Ok(Some(report)),
                Err(error) => {
                    tracing::error!(session = %id, %error, "the process tree's kill did not finish");
                    Err(SessionError::StopFailed(error.to_string()))
                }
            };
            let _ = reply.send(answer);
        });
    }

    /// Ends the session once: a second call changes nothing and returns the first call's record.
    fn on_exit(&mut self, info: Option<ExitInfo>) -> ExitRecord {
        if let Some(record) = self.exit {
            return record;
        }
        let intended = matches!(self.phase, Phase::Stopping { .. }) || self.kill_requested.load(Ordering::SeqCst);
        let record = ExitRecord { reason: ExitReason::Exited, code: info.map(|i| i.code), intended };
        // TS host.ts:7545-7553: an exit nobody asked for, from a root that never had a pid.
        let never_started = info.is_some() && !intended && self.tree.as_ref().is_some_and(|t| t.root_pid() == NO_PID);
        if never_started {
            let elapsed = self.clock.now_ms().saturating_sub(self.started_ms);
            let failure = SpawnFailureInfo::build(elapsed, (self.cfg.free_mem_bytes)(), cfg!(windows));
            tracing::warn!("{}", failure.warn_line(&self.id, record.code));
            self.spawn_failure = Some(failure);
        }
        self.exit = Some(record);
        self.phase = Phase::Exited(record.code);
        self.slots.clear();
        self.busy_since_ms = None;
        self.exit_row = ExitRow::Pending;
        record
    }

    /// Releases the process tree on a blocking thread (its drop can block); a tree still alive is taken down first.
    fn teardown(&mut self) -> ExitRecord {
        let record = self.on_exit(None);
        if let Some(tree) = self.tree.take() {
            tokio::task::spawn_blocking(move || {
                if tree.is_alive() {
                    tree.kill(KillMode::Hard);
                }
                drop(tree);
            });
        }
        record
    }

    fn publish(&self) {
        let (ready, stopping) = match self.phase {
            Phase::Ready { .. } => (true, false),
            Phase::Stopping { ready, .. } => (ready, true),
            Phase::Booting | Phase::Exited(_) => (false, false),
        };
        let now = self.clock.now_ms();
        let drain_block = drain_block(now, &self.phase, &self.holds, &self.slots);
        let next = Snapshot {
            alive: self.phase.is_alive(),
            ready,
            busy: self.phase.is_busy(),
            rate_limited: self.holds.rate_limited,
            stopping,
            queued: self.slots.len(),
            submit_generation: self.submit_generation,
            exit: self.exit,
            exit_row: self.exit_row,
            hooks_applied: self.hooks_applied,
            drain_block,
            drain_block_until_ms: self.drain_block_until(drain_block),
        };
        self.snapshot.send_if_modified(|current| {
            let changed = *current != next;
            if changed {
                *current = next;
            }
            changed
        });
    }

    /// The blocks that end by themselves: a human-submit hold at its deadline, a retry wait at the earliest give-up deadline in the queue, and a
    /// context-exhausted block while an entry the exhaustion hold exempts (the human composer's) waits out its own give-up hold.
    fn drain_block_until(&self, block: Option<DrainBlock>) -> Option<u64> {
        let earliest = |exempt_only: bool| {
            let entries = self.slots.iter().map(|slot| slot.entry());
            entries
                .filter(|entry| !exempt_only || !exhaustion_hold_applies_to(entry.sender_id.as_deref()))
                .filter_map(|entry| entry.give_up_held_until_ms)
                .min()
        };
        match block? {
            DrainBlock::HumanSubmit => self.holds.human_submit_held_until_ms,
            DrainBlock::RetryWait => earliest(false),
            DrainBlock::ContextExhausted => earliest(true),
            _ => None,
        }
    }

    fn position_of(&self, seq: u64) -> Option<usize> {
        self.slots.iter().position(|slot| slot.seq == seq)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entry::{Kind, DRAIN_SEPARATOR, HUMAN_COMPOSER_SENDER_ID};
    use crate::plan_drain::DrainConfig;
    use loom_pty::fake::{fake_child, FakeHandle};
    use loom_pty::PtyChild;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const EPOCH: u64 = 1_000_000;

    struct NoRecorder;
    impl SessionRecorder for NoRecorder {
        fn record_busy(&self, _session_id: &str, _busy: bool) {}

        fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> crate::api::RecordFuture {
            Box::pin(async { Ok(()) })
        }

        fn record_exit_failed(
            self: Arc<Self>,
            session_id: &str,
            exit: ExitRecord,
            _info: crate::spawn_failure::SpawnFailureInfo,
        ) -> crate::api::RecordFuture {
            self.record_exit(session_id, exit)
        }
    }

    /// A clock that stands still until the test replaces it (`set_now`).
    struct ManualClock(u64);
    impl Clock for ManualClock {
        fn now_ms(&self) -> u64 {
            self.0
        }
    }

    fn actor_with(cfg: SessionConfig) -> (Actor, FakeHandle) {
        let (child, fake) = fake_child();
        let PtyChild { input, tree, .. } = child;
        let (snapshot, _rx) = watch::channel(initial_snapshot());
        let actor = Actor::new(ActorParts {
            kill_requested: Arc::new(AtomicBool::new(false)),
            id: Arc::from("s"),
            cfg,
            clock: Arc::new(ManualClock(EPOCH)),
            input,
            tree: Arc::new(tree),
            snapshot: Arc::new(snapshot),
            pending_write: PendingWrite::default(),
            recorder: Arc::new(NoRecorder),
        });
        (actor, fake)
    }

    fn ready_actor() -> (Actor, FakeHandle) {
        let (mut actor, fake) = actor_with(SessionConfig::default());
        actor.phase = Phase::Ready { turn: Turn::Idle };
        (actor, fake)
    }

    fn agent(sender: &str, text: &str) -> Queued {
        Queued::new(text, Kind::Agent).from_sender(sender)
    }

    /// The text of every turn written, one entry per submit: a submit is the paste start, the body, the paste end and Enter.
    fn turns(fake: &FakeHandle) -> Vec<String> {
        fake.written().chunks(4).map(|chunk| String::from_utf8_lossy(&chunk[1]).into_owned()).collect()
    }

    fn senders(actor: &Actor) -> Vec<String> {
        actor.slots.iter().map(|slot| slot.entry().sender_id.clone().unwrap_or_default()).collect()
    }

    fn held_until(until_ms: u64) -> GiveUp {
        GiveUp { gen: None, held_until_ms: Some(until_ms) }
    }

    fn drain_block_of(actor: &Actor) -> Option<DrainBlock> {
        drain_block(actor.clock.now_ms(), &actor.phase, &actor.holds, &actor.slots)
    }

    fn leapfrogs(actor: &Actor) -> Vec<usize> {
        actor.slots.iter().map(|slot| slot.entry().leapfrog_count).collect()
    }

    fn mark(counter: &AtomicUsize) {
        counter.fetch_add(1, Ordering::SeqCst);
    }

    fn set_now(actor: &mut Actor, epoch_ms: u64) {
        actor.clock = Arc::new(ManualClock(epoch_ms));
    }

    #[tokio::test(start_paused = true)]
    async fn an_idle_ready_session_hands_a_message_over_at_once_as_one_bracketed_paste() {
        let (mut actor, fake) = ready_actor();
        assert_eq!(actor.enqueue(agent("w", "hello"), false), Ok(EnqueueOutcome::HandedOff));
        assert_eq!(fake.written(), vec![b"\x1b[200~".to_vec(), b"hello".to_vec(), b"\x1b[201~".to_vec(), b"\r".to_vec()]);
        assert!(actor.phase.is_busy());
        assert_eq!(actor.submit_generation, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_busy_session_queues_and_the_turn_end_drains_in_order() {
        let (mut actor, fake) = ready_actor();
        actor.enqueue(agent("w", "one"), false).unwrap();
        assert_eq!(actor.enqueue(agent("x", "two"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: Some(0) }));
        assert_eq!(actor.enqueue(agent("y", "three"), false), Ok(EnqueueOutcome::Queued { position: 2, busy_for_ms: Some(0) }));
        actor.set_busy(false);
        actor.drain().unwrap();
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["one", "two", "three"]);
    }

    /// Decision b5ab3aa4 and eac3464d: the arrival moves up next to its sender's last entry, the entry it jumps is one leapfrog further back, and the
    /// same-sender run then drains as ONE turn.
    #[tokio::test(start_paused = true)]
    async fn a_same_sender_arrival_is_spliced_next_to_its_sender_and_the_run_drains_as_one_turn() {
        let (mut actor, fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        actor.enqueue(agent("a", "a1"), false).unwrap();
        actor.enqueue(agent("b", "b1"), false).unwrap();
        actor.enqueue(agent("a", "a2"), false).unwrap();
        assert_eq!(senders(&actor), ["a", "a", "b"]);
        assert_eq!(leapfrogs(&actor), [0, 0, 1]);
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["busy", format!("a1{DRAIN_SEPARATOR}a2").as_str()]);
        assert_eq!(senders(&actor), ["b"]);
    }

    /// Decision 6439c51f: a "system" sender has no identity, so two of them never coalesce and never reorder.
    #[tokio::test(start_paused = true)]
    async fn two_system_messages_never_share_a_turn() {
        let (mut actor, fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        actor.enqueue(agent("system", "s1"), false).unwrap();
        actor.enqueue(agent("system", "s2"), false).unwrap();
        assert_eq!(senders(&actor), ["", ""]);
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["busy", "s1"]);
        assert_eq!(actor.slots.len(), 1);
    }

    /// Card f41d6617: the byte bound counts what the drain will write at plan time. A mint stamp that appears only once the generation has advanced
    /// is counted then, so two messages that fit when they arrived do not fit when they drain.
    #[tokio::test(start_paused = true)]
    async fn the_byte_bound_is_measured_at_plan_time_not_at_enqueue() {
        let cfg = SessionConfig { drain: DrainConfig { max_bytes: 40, ..DrainConfig::default() }, ..SessionConfig::default() };
        let (mut actor, fake) = actor_with(cfg);
        actor.phase = Phase::Ready { turn: Turn::Idle };
        actor.enqueue(agent("z", "first"), false).unwrap();
        let stamped = |text: &str| {
            let mut m = agent("a", text);
            m.minted_at_gen = Some(1);
            m.minted_at_wall_ms = Some(0);
            m
        };
        actor.enqueue(agent("y", "second"), false).unwrap();
        actor.enqueue(stamped("0123456789"), false).unwrap();
        actor.enqueue(stamped("abcdefghij"), false).unwrap();
        for _ in 0..3 {
            actor.set_busy(false);
            actor.drain().unwrap();
        }
        let written = turns(&fake);
        assert_eq!(written.len(), 4, "the two stamped messages must not share a turn: {written:?}");
        assert_eq!(written[1], "second");
        let stamp = "\n\n[loom:mint-time] Originally sent at 1970-01-01T00:00:00.000Z.";
        assert_eq!(written[2], format!("0123456789{stamp}"));
        assert_eq!(written[3], format!("abcdefghij{stamp}"));
        assert!(actor.slots.is_empty());
    }

    /// Decision 4af5aefa: the plan and the write read the generation BEFORE the submit increments it, so a message minted in the current generation
    /// is not yet old enough to carry the stamp, in the length the plan counted or in the text written.
    #[tokio::test(start_paused = true)]
    async fn the_plan_and_the_write_use_the_generation_before_the_submit_increments_it() {
        let cfg = SessionConfig { drain: DrainConfig { max_bytes: 40, ..DrainConfig::default() }, ..SessionConfig::default() };
        let (mut actor, fake) = actor_with(cfg);
        actor.phase = Phase::Ready { turn: Turn::Idle };
        actor.enqueue(agent("z", "busy"), false).unwrap();
        for text in ["a1", "a2"] {
            let mut minted_now = agent("a", text);
            minted_now.minted_at_gen = Some(actor.submit_generation);
            minted_now.minted_at_wall_ms = Some(0);
            actor.enqueue(minted_now, false).unwrap();
        }
        actor.set_busy(false);
        actor.drain().unwrap();
        let joined = format!("a1{DRAIN_SEPARATOR}a2");
        assert_eq!(turns(&fake), ["busy", joined.as_str()], "unstamped in the plan's length and in the written text");
    }

    /// TS `isHumanSubmitHeld` clears an expired deadline; a viewer's read never does.
    #[tokio::test(start_paused = true)]
    async fn the_drain_clears_an_expired_human_submit_deadline_and_the_viewers_read_does_not() {
        let (mut actor, _fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        actor.enqueue(agent("a", "queued"), false).unwrap();
        actor.apply_hold(HoldChange::HumanSubmitHeldUntil(Some(EPOCH + 100)));
        set_now(&mut actor, EPOCH + 100);
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::Busy));
        assert_eq!(actor.holds.human_submit_held_until_ms, Some(EPOCH + 100));
        actor.drain().unwrap();
        assert_eq!(actor.holds.human_submit_held_until_ms, None);
    }

    /// A passed deadline never holds, whether or not anyone has cleared it; an unexpired one holds an arrival even on an idle session.
    #[tokio::test(start_paused = true)]
    async fn a_human_submit_hold_queues_an_arrival_until_it_passes() {
        let (mut actor, fake) = ready_actor();
        actor.apply_hold(HoldChange::HumanSubmitHeldUntil(Some(EPOCH + 100)));
        assert_eq!(actor.enqueue(agent("w", "late"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
        assert!(turns(&fake).is_empty());
        set_now(&mut actor, EPOCH + 100);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["late"]);
    }

    /// An arrival still inside its own give-up hold waits, and a later arrival is not blocked by it: the held entry is skipped as head.
    #[tokio::test(start_paused = true)]
    async fn a_held_entry_waits_while_a_later_arrival_goes_out() {
        let (mut actor, fake) = ready_actor();
        assert_eq!(
            actor.enqueue_with(agent("w", "held"), held_until(EPOCH + 5_000), false),
            Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None })
        );
        assert_eq!(actor.enqueue(agent("x", "fresh"), false), Ok(EnqueueOutcome::HandedOff));
        assert_eq!(turns(&fake), ["fresh"]);
        assert_eq!(actor.slots.len(), 1);
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(actor.slots.len(), 1, "still inside its hold");
        set_now(&mut actor, EPOCH + 5_000);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["held"]);
    }

    /// Decision 5f825506: an exhausted context holds every sender but the composer, whose message drains alone wherever it sits.
    #[tokio::test(start_paused = true)]
    async fn an_exhausted_session_lets_only_the_composer_through() {
        let (mut actor, fake) = ready_actor();
        actor.apply_hold(HoldChange::ContextExhausted(true));
        assert_eq!(actor.enqueue(agent("w", "agent"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
        assert_eq!(actor.enqueue(agent(HUMAN_COMPOSER_SENDER_ID, "human"), false), Ok(EnqueueOutcome::HandedOff));
        assert_eq!(turns(&fake), ["human"]);
        assert_eq!(senders(&actor), ["w"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_human_message_is_refused_while_a_modal_holds_the_screen_and_an_agent_one_queues() {
        let (mut actor, _fake) = ready_actor();
        actor.apply_hold(HoldChange::ModalWriteBlocked(true));
        let mut human = agent(HUMAN_COMPOSER_SENDER_ID, "typed");
        human.from_human = true;
        assert_eq!(actor.enqueue(human, false), Ok(EnqueueOutcome::Dropped(DropReason::ModalHeld)));
        assert_eq!(actor.enqueue(agent("w", "queued"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
    }

    #[tokio::test(start_paused = true)]
    async fn a_dead_session_drops_what_it_is_given() {
        let (mut actor, _fake) = ready_actor();
        actor.on_exit(None);
        assert_eq!(actor.enqueue(agent("w", "x"), false), Ok(EnqueueOutcome::Dropped(DropReason::SessionDead)));
    }

    /// A message queued at the head goes first and displaces nothing it counts.
    #[tokio::test(start_paused = true)]
    async fn a_head_insert_goes_first_without_a_leapfrog() {
        let (mut actor, _fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        actor.enqueue(agent("a", "a1"), false).unwrap();
        actor.enqueue(agent("b", "head"), true).unwrap();
        assert_eq!(senders(&actor), ["b", "a"]);
        assert_eq!(leapfrogs(&actor), [0, 0]);
    }

    /// TS `drainPending` fires `onDeliver` for every drained member after the one submit, and a marker that throws never breaks the drain.
    #[tokio::test(start_paused = true)]
    async fn every_drained_member_is_marked_delivered_even_when_a_marker_fails() {
        let (mut actor, fake) = ready_actor();
        let marked = Arc::new(AtomicUsize::new(0));
        actor.enqueue(agent("z", "busy"), false).unwrap();
        let count = Arc::clone(&marked);
        actor.enqueue(agent("a", "a1").on_deliver(move || mark(&count)), false).unwrap();
        actor.enqueue(agent("a", "a2").on_deliver(|| std::panic::resume_unwind(Box::new("marker failed"))), false).unwrap();
        let count = Arc::clone(&marked);
        actor.enqueue(agent("a", "a3").on_deliver(move || mark(&count)), false).unwrap();
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(marked.load(Ordering::SeqCst), 2);
        assert_eq!(turns(&fake), ["busy", format!("a1{DRAIN_SEPARATOR}a2{DRAIN_SEPARATOR}a3").as_str()]);
    }

    /// A stop clears the queue: nothing queued is ever written after it.
    #[tokio::test(start_paused = true)]
    async fn a_stop_clears_the_queue_and_holds_every_later_drain() {
        let (mut actor, fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        actor.enqueue(agent("a", "a1"), false).unwrap();
        let (reply, _answer) = oneshot::channel();
        actor.stop(KillMode::Hard, reply);
        assert!(actor.slots.is_empty());
        assert!(matches!(actor.phase, Phase::Stopping { how: KillMode::Hard, .. }));
        assert_eq!(actor.enqueue(agent("a", "late"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: Some(0) }));
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["busy"]);
    }

    /// Decision 2ca18433 (TS h:11882-11890): a message handed straight to the engine never runs its delivery marker, because it was never persisted as
    /// queued. The marker runs only at the drain's tail (h:13551), including when an arrival is drained through the queue behind a held entry
    /// (decision b5ab3aa4).
    #[tokio::test(start_paused = true)]
    async fn a_handed_off_arrival_never_runs_its_delivery_marker_and_the_drain_tail_does() {
        let (mut actor, fake) = ready_actor();
        let marked = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&marked);
        assert_eq!(actor.enqueue(agent("w", "now").on_deliver(move || mark(&count)), false), Ok(EnqueueOutcome::HandedOff));
        assert_eq!(marked.load(Ordering::SeqCst), 0, "the immediate hand-off must not run it");
        let count = Arc::clone(&marked);
        actor.enqueue(agent("x", "later").on_deliver(move || mark(&count)), false).unwrap();
        assert_eq!(marked.load(Ordering::SeqCst), 0, "a queued message has not been delivered");
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(marked.load(Ordering::SeqCst), 1, "the drain tail runs it");
        assert_eq!(turns(&fake), ["now", "later"]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_arrival_drained_through_the_queue_behind_a_held_entry_runs_its_delivery_marker() {
        let (mut actor, fake) = ready_actor();
        actor.enqueue_with(agent("w", "held"), held_until(EPOCH + 5_000), false).unwrap();
        let marked = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&marked);
        assert_eq!(actor.enqueue(agent("x", "fresh").on_deliver(move || mark(&count)), false), Ok(EnqueueOutcome::HandedOff));
        assert_eq!(turns(&fake), ["fresh"]);
        assert_eq!(marked.load(Ordering::SeqCst), 1, "this arrival went out through the drain, not the immediate branch");
    }

    /// TS `stop` bumps the generation (h:16354) so the Enter-verify chain of the turn in flight sees it is stale.
    #[tokio::test(start_paused = true)]
    async fn a_stop_bumps_the_submit_generation_each_time_it_is_asked() {
        let (mut actor, _fake) = ready_actor();
        actor.enqueue(agent("w", "running"), false).unwrap();
        assert_eq!(actor.submit_generation, 1);
        actor.stop(KillMode::Hard, oneshot::channel().0);
        assert_eq!(actor.submit_generation, 2);
        actor.stop(KillMode::Hard, oneshot::channel().0);
        assert_eq!(actor.submit_generation, 3);
        actor.publish();
        assert_eq!(actor.snapshot.subscribe().borrow().submit_generation, 3);
    }

    /// A stop does not make a session ready (TS leaves `live.ready` alone): a session stopped while booting keeps publishing `ready: false` and a
    /// viewer is told "starting"; the readiness that arrives later is then kept under the stop.
    #[tokio::test(start_paused = true)]
    async fn a_session_stopped_while_booting_stays_not_ready_until_it_is() {
        let (mut actor, fake) = actor_with(SessionConfig::default());
        actor.stop(KillMode::Hard, oneshot::channel().0);
        actor.publish();
        let published = actor.snapshot.subscribe().borrow().clone();
        assert!(published.alive && published.stopping && !published.ready, "{published:?}");
        assert_eq!(actor.enqueue(agent("w", "early"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::Starting));
        let (reply, _answer) = oneshot::channel();
        actor.handle(Command::MarkReady { reply }).await;
        actor.publish();
        assert!(actor.snapshot.subscribe().borrow().ready);
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::Stopping));
        assert!(turns(&fake).is_empty(), "a stopping session writes nothing");
    }

    /// TS `enqueueStdin` on a stopping live: `live.alive` is still true, `idleEligible` is false (`!live.stopping`), so the message is queued, never
    /// dropped as session-dead (h:11749, h:11841). `stop` cleared the queue before it; the exit clears whatever arrived since.
    #[tokio::test(start_paused = true)]
    async fn an_enqueue_on_a_stopping_session_is_queued_and_never_dropped() {
        let (mut actor, fake) = ready_actor();
        actor.stop(KillMode::Hard, oneshot::channel().0);
        assert_eq!(actor.enqueue(agent("w", "late"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
        assert!(turns(&fake).is_empty());
        actor.on_exit(Some(ExitInfo { code: 0 }));
        assert!(actor.slots.is_empty());
    }

    /// The phase carries the code the exit record carries: no code was observed when the exit channel closed.
    #[tokio::test(start_paused = true)]
    async fn the_exited_phase_carries_the_same_code_as_the_exit_record() {
        let (mut actor, _fake) = ready_actor();
        actor.on_exit(None);
        assert_eq!((actor.phase, actor.exit.map(|e| e.code)), (Phase::Exited(None), Some(None)));
        let (mut actor, _fake) = ready_actor();
        actor.on_exit(Some(ExitInfo { code: 7 }));
        assert_eq!((actor.phase, actor.exit.map(|e| e.code)), (Phase::Exited(Some(7)), Some(Some(7))));
    }

    /// The reply to a command that reached an ended actor: an enqueue is a dead-session drop, as in the reference.
    #[tokio::test(start_paused = true)]
    async fn a_command_left_in_the_channel_at_the_end_gets_the_dead_session_answer() {
        let (reply, mut answer) = oneshot::channel();
        Command::Enqueue { message: Box::new(Queued::new("x", Kind::Agent)), head_insert: false, reply }.refuse();
        assert_eq!(answer.try_recv(), Ok(Ok(EnqueueOutcome::Dropped(DropReason::SessionDead))));
    }

    /// What an actor that has already exited answers a command, against what [`Command::refuse`] answers the same command left in its channel.
    async fn refused_like_an_exited_actor<T: std::fmt::Debug>(make: impl Fn(oneshot::Sender<T>) -> Command) {
        let (mut exited, _fake) = ready_actor();
        exited.on_exit(None);
        let (reply, mut answer) = oneshot::channel();
        exited.handle(make(reply)).await;
        let (reply, mut refusal) = oneshot::channel();
        make(reply).refuse();
        let refused = refusal.try_recv().expect("a refused command must be answered, not dropped");
        let exited = answer.try_recv().expect("an exited actor answers");
        assert_eq!(format!("{refused:?}"), format!("{exited:?}"));
    }

    /// Card 75b05567 B7: every command, not only an enqueue, left in the channel when its actor ends gets the answer the exited actor's own `handle`
    /// gives it. A command sent after the channel closed gets the same answer from the handle (card fcd0fa07 B7), so no caller can tell the timings apart.
    #[tokio::test(start_paused = true)]
    async fn every_command_left_at_the_end_gets_the_answer_an_exited_actor_gives() {
        let message = || Box::new(agent("w", "x"));
        refused_like_an_exited_actor(|reply| Command::Enqueue { message: message(), head_insert: false, reply }).await;
        refused_like_an_exited_actor(|reply| Command::TurnCompleted { reply }).await;
        refused_like_an_exited_actor(|reply| Command::Drain { reply }).await;
        refused_like_an_exited_actor(|reply| Command::MarkReady { reply }).await;
        refused_like_an_exited_actor(|reply| Command::Hold { change: HoldChange::DrainHeld(true), reply }).await;
        refused_like_an_exited_actor(|reply| Command::DrainBlock { reply }).await;
        refused_like_an_exited_actor(|reply| Command::Stop { how: KillMode::Hard, reply }).await;
        refused_like_an_exited_actor(|reply| Command::Flush { reply }).await;
        refused_like_an_exited_actor(|reply| Command::ResumeAfterRateLimit { note: true, reply }).await;
    }

    fn capped_actor() -> (Actor, FakeHandle) {
        let (mut actor, fake) = ready_actor();
        assert_eq!(actor.enqueue(agent("w", "turn1"), false), Ok(EnqueueOutcome::HandedOff));
        assert!(matches!(actor.enqueue(agent("w", "later"), false), Ok(EnqueueOutcome::Queued { .. })));
        actor.apply_hook(HookKind::StopFailure { rate_limited: true });
        (actor, fake)
    }

    #[tokio::test(start_paused = true)]
    async fn a_rate_limited_stop_failure_ends_the_turn_and_holds_the_queue_undrained() {
        let (actor, fake) = capped_actor();
        assert!(!actor.phase.is_busy());
        assert!(actor.holds.rate_limited);
        let published = published(&actor);
        assert!((published.rate_limited, published.busy) == (true, false), "a reader of the snapshot sees the hold and the ended turn");
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::RateLimited));
        assert_eq!(senders(&actor), ["w"]);
        assert_eq!(turns(&fake), ["turn1"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_failure_that_is_not_a_cap_ends_the_turn_and_drains_without_holding() {
        let (mut actor, fake) = ready_actor();
        assert_eq!(actor.enqueue(agent("w", "turn1"), false), Ok(EnqueueOutcome::HandedOff));
        assert!(matches!(actor.enqueue(agent("w", "later"), false), Ok(EnqueueOutcome::Queued { .. })));
        actor.apply_hook(HookKind::StopFailure { rate_limited: false });
        assert!(!actor.holds.rate_limited, "no hold");
        assert_eq!(turns(&fake), ["turn1", "later"], "the turn is over, so the queued message was drained");
        assert!(actor.phase.is_busy(), "and the drain's own delivery re-armed busy, as after a Stop");
    }

    #[tokio::test(start_paused = true)]
    async fn a_resume_lifts_the_hold_and_replays_the_killed_turn_ahead_of_the_held_queue() {
        let (mut actor, fake) = capped_actor();
        assert!(actor.resume_after_rate_limit());
        assert!(!actor.holds.rate_limited);
        assert_eq!(turns(&fake), ["turn1", "turn1"]);
        assert!(actor.phase.is_busy());
        assert_eq!(senders(&actor), ["w"], "the held message waits for the replayed turn to end");
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["later"], "each read of the fake's writes takes them");
    }

    #[tokio::test(start_paused = true)]
    async fn an_actor_started_with_the_hold_queues_every_input_until_the_resume() {
        let (mut actor, fake) = actor_with(SessionConfig { initial_rate_limit_hold: true, ..SessionConfig::default() });
        actor.phase = Phase::Ready { turn: Turn::Idle };
        assert!(matches!(actor.enqueue(agent("w", "held"), false), Ok(EnqueueOutcome::Queued { .. })));
        assert!(turns(&fake).is_empty(), "nothing is written into a possibly capped account");
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::RateLimited));
        assert!(published(&actor).rate_limited, "a reader of the snapshot sees the hold");
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["held"], "the held input goes out at the resume, first");
        assert_eq!(
            queued_texts(&actor),
            [RATE_LIMIT_NO_REPLAY_NOTE],
            "and the note that no turn was replayed waits behind it, in addition"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_second_resume_never_sends_a_finished_turn_again() {
        let (mut actor, fake) = capped_actor();
        assert!(actor.resume_after_rate_limit());
        actor.set_busy(false);
        assert!(!actor.resume_after_rate_limit(), "the hold is gone: a second lift lifts nothing");
        assert_eq!(turns(&fake), ["turn1", "turn1"], "the replay only: the second lift neither replays nor drains");
        assert_eq!(senders(&actor), ["w"], "the held message still waits for the next stop");
    }

    #[tokio::test(start_paused = true)]
    async fn a_resume_on_a_busy_session_replays_nothing() {
        let (mut actor, fake) = ready_actor();
        assert_eq!(actor.enqueue(agent("w", "turn1"), false), Ok(EnqueueOutcome::HandedOff));
        actor.holds.rate_limited = true;
        assert!(actor.resume_after_rate_limit());
        assert!(!actor.holds.rate_limited);
        assert_eq!(turns(&fake), ["turn1"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_resume_with_no_turn_to_replay_drains_what_was_held_and_queues_the_note_behind_it() {
        let (mut actor, fake) = ready_actor();
        actor.holds.rate_limited = true;
        assert!(matches!(actor.enqueue(agent("w", "held"), false), Ok(EnqueueOutcome::Queued { .. })));
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["held"]);
        assert_eq!(queued_texts(&actor), [RATE_LIMIT_NO_REPLAY_NOTE]);
    }

    fn queued_texts(actor: &Actor) -> Vec<String> {
        actor.slots.iter().map(|slot| slot.message.text.clone()).collect()
    }

    /// TS `RATE_LIMIT_LIFTED_WAKE_NOTE` (df2f6d46b), word for word: the session reads it, so a drift is a behaviour change.
    const TS_LIFTED_WAKE_NOTE: &str = "[loom:rate-limit-resumed] The account usage limit has reset and this session is no longer on hold. Nothing was cut off, so nothing is replayed. If you were waiting on the limit (for example a worker_spawn that was deferred), retry it now and continue; if your work is already complete, report as your role normally would.";
    /// TS `RATE_LIMIT_NO_REPLAY_NOTE`, word for word: the session reads it, so a drift is a behaviour change.
    const TS_NO_REPLAY_NOTE: &str = "[loom:rate-limit-resumed] The account usage limit has reset. The daemon restarted while this session was parked on that limit, so the turn the limit cut off was NOT replayed. Re-read the last instruction you were given (or your own last message) in this transcript and continue that work from where it stopped. If that work is already complete, report as your role normally would.";

    fn held_with_no_turn() -> (Actor, FakeHandle) {
        let (mut actor, fake) = actor_with(SessionConfig { initial_rate_limit_hold: true, ..SessionConfig::default() });
        actor.phase = Phase::Ready { turn: Turn::Idle };
        (actor, fake)
    }

    #[tokio::test(start_paused = true)]
    async fn a_parked_session_with_no_turn_to_replay_is_told_so_with_the_ts_text() {
        let (mut actor, fake) = held_with_no_turn();
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), [TS_NO_REPLAY_NOTE]);
        assert!(actor.phase.is_busy(), "the note is a turn: the session is working again, so the watcher does not mark it recovered");
    }

    #[tokio::test(start_paused = true)]
    async fn the_note_is_not_sent_to_a_busy_session_nor_when_there_was_no_hold_nor_twice() {
        let (mut busy, fake) = held_with_no_turn();
        busy.set_busy(true);
        assert!(busy.resume_after_rate_limit());
        assert!(turns(&fake).is_empty(), "a turn is in flight: a second one on top of it is never started");
        assert!(queued_texts(&busy).is_empty(), "nor is the note kept for later");

        let (mut unheld, fake) = ready_actor();
        assert!(!unheld.resume_after_rate_limit());
        assert!(turns(&fake).is_empty(), "no hold, no note: a second resume of an idle session sends nothing");

        let (mut twice, fake) = held_with_no_turn();
        assert!(twice.resume_after_rate_limit());
        twice.set_busy(false);
        assert!(!twice.resume_after_rate_limit());
        assert_eq!(turns(&fake), [TS_NO_REPLAY_NOTE], "two lifts of one hold send one note");
    }

    #[tokio::test(start_paused = true)]
    async fn a_lift_without_the_note_frees_the_session_and_sends_nothing() {
        let (mut actor, fake) = held_with_no_turn();
        assert!(actor.resume_after_rate_limit_with(false));
        assert!(!actor.holds.rate_limited, "the hold is lifted");
        assert!(turns(&fake).is_empty(), "no note is written");
        assert!(queued_texts(&actor).is_empty(), "and none is queued");
    }

    #[tokio::test(start_paused = true)]
    async fn a_note_that_a_drain_hold_would_race_is_queued_not_written() {
        let (mut actor, fake) = held_with_no_turn();
        actor.apply_hold(HoldChange::DrainHeld(true));
        assert!(actor.resume_after_rate_limit());
        assert!(turns(&fake).is_empty(), "nothing is written into a held pane");
        assert_eq!(queued_texts(&actor), [RATE_LIMIT_NO_REPLAY_NOTE]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_that_has_a_turn_to_replay_is_never_sent_the_note() {
        let (mut actor, fake) = capped_actor();
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["turn1", "turn1"]);
        assert!(queued_texts(&actor).iter().all(|text| text != RATE_LIMIT_NO_REPLAY_NOTE));
    }

    #[tokio::test(start_paused = true)]
    async fn a_replay_that_a_drain_hold_would_race_is_queued_with_its_sender_and_route_not_written() {
        let (mut actor, fake) = ready_actor();
        let mut first = agent("w", "turn1");
        first.route = Some(("telegram".to_owned(), "chat".to_owned()));
        first.proactive = true;
        assert_eq!(actor.enqueue(first, false), Ok(EnqueueOutcome::HandedOff));
        actor.apply_hook(HookKind::StopFailure { rate_limited: true });
        actor.apply_hold(HoldChange::DrainHeld(true));
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["turn1"], "nothing is written into a held pane");
        assert_eq!(senders(&actor), ["w"]);
        let queued = &actor.slots[0];
        assert_eq!(queued.message.text, "turn1");
        assert_eq!(queued.message.route, Some(("telegram".to_owned(), "chat".to_owned())));
        assert!(queued.message.proactive);
        actor.apply_hold(HoldChange::DrainHeld(false));
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["turn1"], "the queued replay goes out once the hold lifts");
    }

    #[tokio::test(start_paused = true)]
    async fn a_replay_on_a_stopping_session_is_queued_not_written() {
        let (mut actor, fake) = ready_actor();
        assert_eq!(actor.enqueue(agent("w", "turn1"), false), Ok(EnqueueOutcome::HandedOff));
        actor.apply_hook(HookKind::StopFailure { rate_limited: true });
        actor.phase = Phase::Stopping { ready: true, turn: Turn::Idle, how: KillMode::Graceful };
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["turn1"]);
        assert_eq!(actor.slots.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_resume_on_an_ended_session_is_false_and_writes_nothing() {
        let (mut actor, fake) = capped_actor();
        actor.on_exit(None);
        assert!(!actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["turn1"]);
    }

    /// A held session whose last turn FINISHED (the spawn seed, a deferral): the hold is not a killed turn.
    fn held_after_a_finished_turn() -> (Actor, FakeHandle) {
        let (mut actor, fake) = ready_actor();
        assert_eq!(actor.enqueue(agent("w", "turn1"), false), Ok(EnqueueOutcome::HandedOff));
        actor.set_busy(false);
        assert_eq!(turns(&fake), ["turn1"]);
        actor.holds.rate_limited = true;
        (actor, fake)
    }

    /// @decision 9a9e6249 — a lift of a session that is not held answers false and does nothing: no drain, no replay, no note.
    #[tokio::test(start_paused = true)]
    async fn a_lift_of_a_session_that_is_not_held_answers_false_and_drains_nothing() {
        let (mut actor, fake) = ready_actor();
        actor.holds.drain_held = true;
        assert!(matches!(actor.enqueue(agent("w", "queued"), false), Ok(EnqueueOutcome::Queued { .. })));
        actor.holds.drain_held = false;
        assert!(!actor.resume_after_rate_limit());
        assert!(turns(&fake).is_empty(), "a lift that lifted nothing drains nothing");
        assert_eq!(senders(&actor), ["w"]);
        assert!(!actor.resume_after_rate_limit_with(false), "the no-note lift is the same no-op");
    }

    /// @decision 4ffe9724 — the hold after a completed turn is lifted without replaying that turn; the empty queue is woken by ONE fixed note.
    #[tokio::test(start_paused = true)]
    async fn a_lift_after_a_finished_turn_replays_nothing_and_wakes_an_empty_queue_with_the_fixed_note_once() {
        let (mut actor, fake) = held_after_a_finished_turn();
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), [RATE_LIMIT_LIFTED_WAKE_NOTE], "the finished turn is not run again; the note is the wake");
        actor.set_busy(false);
        assert!(!actor.resume_after_rate_limit(), "a second lift finds no hold and writes no second note");
        assert!(turns(&fake).is_empty());
        assert_eq!(RATE_LIMIT_LIFTED_WAKE_NOTE, TS_LIFTED_WAKE_NOTE, "the wake note is TS df2f6d46b's text word for word");
    }

    #[tokio::test(start_paused = true)]
    async fn a_lift_after_a_finished_turn_drains_what_queued_and_adds_no_note() {
        let (mut actor, fake) = held_after_a_finished_turn();
        assert!(matches!(actor.enqueue(agent("w", "queued"), false), Ok(EnqueueOutcome::Queued { .. })));
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["queued"], "a non-empty queue is the wake");
        assert!(queued_texts(&actor).is_empty(), "and no note joins it");
    }

    #[tokio::test(start_paused = true)]
    async fn the_lift_that_abandons_a_resume_sends_no_wake_note() {
        let (mut actor, fake) = held_after_a_finished_turn();
        assert!(actor.resume_after_rate_limit_with(false));
        assert!(turns(&fake).is_empty());
        assert!(queued_texts(&actor).is_empty());
    }

    /// The killed-turn flag is read and cleared by the lift: a hold that follows later (no cap kill) does not replay the same turn again.
    #[tokio::test(start_paused = true)]
    async fn the_killed_turn_flag_is_cleared_by_the_lift_that_replays_it() {
        let (mut actor, fake) = capped_actor();
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["turn1", "turn1"]);
        actor.set_busy(false);
        actor.holds.rate_limited = true;
        assert!(actor.resume_after_rate_limit());
        assert!(queued_texts(&actor).is_empty(), "the held message drained and no note joined it");
        assert_eq!(turns(&fake), ["later"], "no second replay of turn1: the drain's message goes out instead");
    }

    fn held_with_a_kickoff_to_come() -> (Actor, FakeHandle) {
        let (mut actor, fake) =
            actor_with(SessionConfig { initial_rate_limit_hold: true, kickoff_pending: true, ..SessionConfig::default() });
        actor.phase = Phase::Ready { turn: Turn::Idle };
        (actor, fake)
    }

    /// @decision 198fcd14 — the handoff of a held successor is delivered once and first: the lift before it is queued writes nothing (no replay,
    /// no no-replay note, no carried report), and when it is queued at the head and the latch is released it goes out ahead of every carried report.
    #[tokio::test(start_paused = true)]
    async fn a_carried_report_never_overtakes_the_handoff_of_a_held_successor() {
        let (mut actor, fake) = held_with_a_kickoff_to_come();
        assert!(matches!(actor.enqueue(agent("w", "carried report"), false), Ok(EnqueueOutcome::Queued { .. })));
        assert!(actor.resume_after_rate_limit(), "the hold is lifted");
        assert!(turns(&fake).is_empty(), "the lift before the handoff is queued writes nothing: not the report, not a note");
        assert_eq!(queued_texts(&actor), ["carried report"], "and queues no note");
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::Starting), "the queue is named as waiting for the start");
        assert!(matches!(actor.enqueue(agent("k", "handoff"), true), Ok(EnqueueOutcome::Queued { .. })));
        assert!(turns(&fake).is_empty(), "queued at the head, still held back until the latch is released");
        actor.apply_hold(HoldChange::ReleaseKickoff);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["handoff"], "the handoff goes out first");
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["carried report"]);
        assert!(queued_texts(&actor).is_empty(), "nothing else is owed: no note, no replay");
        assert!(!actor.kickoff_owed, "the handoff's write ended the debt");
    }

    /// The lift that comes after the handoff is queued and before it is written: it is the handoff's turn that goes out, not a replay and not the
    /// no-replay note, and the carried report follows it.
    #[tokio::test(start_paused = true)]
    async fn a_lift_after_the_handoff_is_queued_sends_the_handoff_once_and_no_note() {
        let (mut actor, fake) = held_with_a_kickoff_to_come();
        assert!(matches!(actor.enqueue(agent("w", "carried report"), false), Ok(EnqueueOutcome::Queued { .. })));
        assert!(matches!(actor.enqueue(agent("k", "handoff"), true), Ok(EnqueueOutcome::Queued { .. })));
        actor.apply_hold(HoldChange::ReleaseKickoff);
        actor.drain().unwrap();
        assert!(turns(&fake).is_empty(), "the latch is released, the usage hold still holds the queue");
        assert!(actor.resume_after_rate_limit());
        assert_eq!(turns(&fake), ["handoff"], "the lift drains: the handoff first, once");
        assert_eq!(queued_texts(&actor), ["carried report"], "and no note was queued behind it");
    }

    /// The latch applies while the hold is lifted too: a lift never lets a carried report go first.
    #[tokio::test(start_paused = true)]
    async fn the_handoff_latch_holds_the_queue_even_with_no_usage_hold() {
        let (mut actor, fake) = actor_with(SessionConfig { kickoff_pending: true, ..SessionConfig::default() });
        actor.phase = Phase::Ready { turn: Turn::Idle };
        assert!(matches!(actor.enqueue(agent("w", "carried report"), false), Ok(EnqueueOutcome::Queued { .. })));
        assert!(turns(&fake).is_empty());
        actor.apply_hold(HoldChange::ReleaseKickoff);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["carried report"], "released: the queue drains as usual");
    }

    /// TS `flushPending`: the whole queue comes out oldest first with its senders and delivery markers, and a second flush finds nothing.
    #[tokio::test(start_paused = true)]
    async fn a_flush_takes_the_whole_queue_once_oldest_first() {
        let (mut actor, _fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        actor.enqueue(agent("a", "first"), false).unwrap();
        actor.enqueue(Queued::new("second", Kind::Warning).on_deliver(|| {}), false).unwrap();
        let (reply, mut answer) = oneshot::channel();
        actor.handle(Command::Flush { reply }).await;
        let flushed = answer.try_recv().unwrap().unwrap();
        let flushed: Vec<(String, bool)> = flushed.iter().map(|m| (m.text.clone(), m.is_durable())).collect();
        assert_eq!(flushed, [("first".to_owned(), false), ("second".to_owned(), true)]);
        assert!(actor.slots.is_empty());
        let (reply, mut answer) = oneshot::channel();
        actor.handle(Command::Flush { reply }).await;
        assert!(answer.try_recv().unwrap().unwrap().is_empty(), "a second flush finds the queue already drained");
    }

    async fn send_hold(actor: &mut Actor, change: HoldChange) {
        let (reply, mut answer) = oneshot::channel();
        actor.handle(Command::Hold { change, reply }).await;
        assert_eq!(answer.try_recv(), Ok(Ok(())));
    }

    async fn mark_ready(actor: &mut Actor) {
        let (reply, mut answer) = oneshot::channel();
        actor.handle(Command::MarkReady { reply }).await;
        assert_eq!(answer.try_recv(), Ok(Ok(())));
    }

    /// Card 75b05567 A1: a drain hold set while the session boots is still in force when it is ready (TS `holdDrain` sets `drainHeld` on any live
    /// session, host.ts 16787), so the queue does not drain over it.
    #[tokio::test(start_paused = true)]
    async fn a_drain_hold_set_while_booting_is_still_in_force_once_ready() {
        let (mut actor, fake) = actor_with(SessionConfig::default());
        send_hold(&mut actor, HoldChange::DrainHeld(true)).await;
        assert_eq!(actor.enqueue(agent("w", "queued"), false), Ok(EnqueueOutcome::Queued { position: 1, busy_for_ms: None }));
        mark_ready(&mut actor).await;
        assert!(turns(&fake).is_empty(), "the queue drained over a hold set during boot");
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::DrainHeld));
        send_hold(&mut actor, HoldChange::DrainHeld(false)).await;
        assert_eq!(turns(&fake), ["queued"], "clearing the hold opens the drain");
    }

    /// Card 75b05567 A1: the human's draft typed into a booting terminal is a hold too, and survives readiness.
    #[tokio::test(start_paused = true)]
    async fn a_draft_typed_while_booting_is_still_in_force_once_ready() {
        let (mut actor, fake) = actor_with(SessionConfig::default());
        send_hold(&mut actor, HoldChange::ComposerDirty(true)).await;
        actor.enqueue(agent("w", "queued"), false).unwrap();
        mark_ready(&mut actor).await;
        assert!(turns(&fake).is_empty(), "the queue drained over the human's draft");
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::HumanDraft));
    }

    /// Card 75b05567 A1 (TS `enqueueStdin` refuses a human entry on `modalWriteBlocked(live)` with no ready test, host.ts 11311): a modal hold set
    /// while the session boots refuses the composer.
    #[tokio::test(start_paused = true)]
    async fn a_human_message_is_refused_by_a_modal_hold_set_while_booting() {
        let (mut actor, _fake) = actor_with(SessionConfig::default());
        send_hold(&mut actor, HoldChange::ModalWriteBlocked(true)).await;
        let mut human = agent(HUMAN_COMPOSER_SENDER_ID, "typed");
        human.from_human = true;
        assert_eq!(actor.enqueue(human, false), Ok(EnqueueOutcome::Dropped(DropReason::ModalHeld)));
    }

    /// Card 75b05567 A2: the give-up hold of a queued message lives on its slot's entry, the one place the planner reads, so updating it there is seen
    /// by the next drain and by the viewer.
    #[tokio::test(start_paused = true)]
    async fn updating_a_queued_messages_hold_is_honoured_by_the_planner() {
        let (mut actor, fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        actor.enqueue(agent("a", "queued"), false).unwrap();
        actor.slots[0].entry_mut().give_up_held_until_ms = Some(EPOCH + 1_000);
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["busy"], "a message inside its hold is not written");
        assert_eq!(drain_block_of(&actor), Some(DrainBlock::RetryWait));
        set_now(&mut actor, EPOCH + 1_000);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["queued"], "the next read of the fake's writes names only what came after the first");
    }

    fn published(actor: &Actor) -> Snapshot {
        actor.publish();
        actor.snapshot.subscribe().borrow().clone()
    }

    /// Card fcd0fa07 B6: a retry wait ends at the earliest give-up deadline in the queue, and the snapshot says when.
    #[tokio::test(start_paused = true)]
    async fn a_retry_wait_is_published_with_the_earliest_give_up_deadline() {
        let (mut actor, _fake) = ready_actor();
        actor.enqueue_with(agent("w", "late"), held_until(EPOCH + 5_000), false).unwrap();
        actor.enqueue_with(agent("x", "early"), held_until(EPOCH + 3_000), false).unwrap();
        let snapshot = published(&actor);
        assert_eq!(snapshot.drain_block, Some(DrainBlock::RetryWait));
        assert_eq!(snapshot.drain_block_until_ms, Some(EPOCH + 3_000));
    }

    /// Card fcd0fa07 B6 (code review F): a context-exhausted block ends when the composer's own given-up entry leaves its hold, not when another
    /// sender's does (the exhaustion hold keeps that one back whatever its deadline).
    #[tokio::test(start_paused = true)]
    async fn a_context_exhausted_block_is_published_with_the_composers_give_up_deadline() {
        let (mut actor, _fake) = ready_actor();
        actor.apply_hold(HoldChange::ContextExhausted(true));
        actor.enqueue_with(agent("w", "agent"), held_until(EPOCH + 1_000), false).unwrap();
        actor.enqueue_with(agent(HUMAN_COMPOSER_SENDER_ID, "typed"), held_until(EPOCH + 2_000), false).unwrap();
        actor.enqueue(agent("x", "fresh"), false).unwrap();
        let snapshot = published(&actor);
        assert_eq!(snapshot.drain_block, Some(DrainBlock::ContextExhausted));
        assert_eq!(snapshot.drain_block_until_ms, Some(EPOCH + 2_000));
    }

    /// Card 75b05567 A2: a message that arrives already given up carries that on its entry alone, and both readers see it there: the write frames
    /// it as a possible duplicate (decision 78e4b3f2) and the planner drains it alone, never joined with the same sender's next message.
    #[tokio::test(start_paused = true)]
    async fn a_requeued_arrival_is_framed_as_a_possible_duplicate_and_drains_alone() {
        let (mut actor, fake) = ready_actor();
        actor.enqueue(agent("z", "busy"), false).unwrap();
        let mut redo = agent("a", "redo");
        redo.logical_id = "0123abcd-1".to_owned();
        actor.enqueue_with(redo, GiveUp { gen: Some(1), held_until_ms: None }, false).unwrap();
        actor.enqueue(agent("a", "next"), false).unwrap();
        assert_eq!(turns(&fake), ["busy"]);
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["[loom:possible-duplicate root:0123abcd] redo"], "framed, and not joined with the sender's next message");
        assert_eq!(actor.slots.len(), 1);
        actor.set_busy(false);
        actor.drain().unwrap();
        assert_eq!(turns(&fake), ["next"]);
    }

    struct Wired {
        actor: Actor,
        commands: mpsc::UnboundedReceiver<Envelope>,
        send: mpsc::UnboundedSender<Envelope>,
        output: mpsc::Receiver<Vec<u8>>,
        out_send: mpsc::Sender<Vec<u8>>,
        exit: oneshot::Receiver<ExitInfo>,
        fake: FakeHandle,
        snapshot: watch::Receiver<Snapshot>,
    }

    /// A ready actor with every channel of its run loop in the test's hands.
    fn wired() -> Wired {
        let (child, fake) = fake_child();
        let PtyChild { input, tree, exit, .. } = child;
        let (snapshot_tx, snapshot) = watch::channel(initial_snapshot());
        let mut actor = Actor::new(ActorParts {
            kill_requested: Arc::new(AtomicBool::new(false)),
            id: Arc::from("s"),
            cfg: SessionConfig::default(),
            clock: Arc::new(ManualClock(EPOCH)),
            input,
            tree: Arc::new(tree),
            snapshot: Arc::new(snapshot_tx),
            pending_write: PendingWrite::default(),
            recorder: Arc::new(NoRecorder),
        });
        actor.phase = Phase::Ready { turn: Turn::Idle };
        let (send, commands) = mpsc::unbounded_channel();
        let (out_send, output) = mpsc::channel(16);
        Wired { actor, commands, send, output, out_send, exit, fake, snapshot }
    }

    /// Card 75b05567 A3: an exit and an enqueue that are ready in the same poll end the session first, so the message is a dead-session drop and
    /// nothing is written to the dead pty. `select!` without `biased;` starts at a random one of its four branches, so a run that took the command
    /// first passes a round with probability at most 3/4 (the exit is ahead of the command in three of the four rotations), and 160 rounds make an
    /// unbiased run survive with probability (3/4)^160, about 1e-20. The biased code cannot flake: the exit is a completed oneshot and always wins.
    /// m6164 (the command ahead of the exit, deterministically) is the order guard; the loop is the control against an unbiased select.
    #[tokio::test(start_paused = true)]
    async fn an_exit_ready_with_an_enqueue_ends_the_session_before_the_write() {
        for round in 0..160 {
            let w = wired();
            let (reply, mut answer) = oneshot::channel();
            let late = Command::Enqueue { message: Box::new(agent("w", "late")), head_insert: false, reply };
            w.send.send(Envelope::unbounded(late)).unwrap();
            w.fake.exit(0);
            w.actor.run(w.commands, w.output, w.exit).await;
            assert_eq!(answer.try_recv(), Ok(Ok(EnqueueOutcome::Dropped(DropReason::SessionDead))), "round {round}");
            assert!(w.fake.written().is_empty(), "round {round}: a write reached the dead pty");
        }
    }

    /// Card 75b05567 A4: output the actor only drains changes nothing a viewer sees, so it wakes no watcher; a real change still does.
    #[tokio::test(start_paused = true)]
    async fn identical_output_chunks_wake_no_snapshot_watcher_and_a_real_change_does() {
        let w = wired();
        let (send, out_send, mut snapshot) = (w.send, w.out_send, w.snapshot);
        let task = tokio::spawn(w.actor.run(w.commands, w.output, w.exit));
        let (reply, answer) = oneshot::channel();
        send.send(Envelope::unbounded(Command::Drain { reply })).unwrap();
        answer.await.unwrap().unwrap();
        snapshot.borrow_and_update();
        for _ in 0..5 {
            out_send.send(b"x".to_vec()).await.unwrap();
        }
        for _ in 0..1_000 {
            if out_send.capacity() == out_send.max_capacity() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(out_send.capacity(), out_send.max_capacity(), "the actor never read the output");
        assert!(!snapshot.has_changed().unwrap(), "an unchanged snapshot woke its watchers");
        let (reply, answer) = oneshot::channel();
        send.send(Envelope::unbounded(Command::Enqueue { message: Box::new(agent("w", "go")), head_insert: false, reply })).unwrap();
        answer.await.unwrap().unwrap();
        assert!(snapshot.has_changed().unwrap(), "a real change must wake them");
        assert!(snapshot.borrow_and_update().busy);
        w.fake.exit(0);
        task.await.unwrap();
    }
}
