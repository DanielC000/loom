//! A hook's way into one session: the same queue as every command, so the actor applies a hook and a command in the order they arrived (as the
//! reference does, where both run inline on one thread), and a hook never waits on room or is refused for the want of it.

use std::sync::{Mutex, PoisonError};

use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit};

use crate::actor::Command;
use crate::handle::SessionHandle;

/// The hook kinds the session layer tells apart. Only `Stop` and a rate-limited `StopFailure` change a session's state inside the actor; a hook's
/// other effects (the engine id, readiness) are the consumer's, applied after the barrier, so a kind carries a flag the consumer decided, never a body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HookKind {
    SessionStart,
    UserPromptSubmit,
    /// `watched`: a tool whose call the MCP path attributes (`WATCHED_TOOLS`).
    PreToolUse {
        watched: bool,
    },
    Stop,
    /// `rate_limited`: the consumer read the hook body and it is a usage-limit cap, so the turn ended on the cap and nothing may drain into it.
    StopFailure {
        rate_limited: bool,
    },
    SubagentStart,
    SubagentStop,
    Other,
}

impl HookKind {
    /// Whether losing the hook loses state (the gateway queue's classification of the same RAW hooks, pinned equal by a test in the daemon crate):
    /// such a hook is never refused for lag or discarded from a start's buffer. The pin covers raw hooks only: the gateway shrinks a hook past its
    /// byte budget, and a shrunk `PreToolUse` with a non-table name classifies here as `watched:false`, so only a forged hook can be never-dropped
    /// in the gateway and droppable here (record 4e4df2a2, section 6).
    pub fn never_dropped(self) -> bool {
        match self {
            Self::SessionStart
            | Self::UserPromptSubmit
            | Self::Stop
            | Self::StopFailure { .. }
            | Self::SubagentStart
            | Self::SubagentStop => true,
            Self::PreToolUse { watched } => watched,
            Self::Other => false,
        }
    }
}

/// A hook carries no payload, so the lag below counts entries, not bytes. Do not put a payload in `HookKind`: this fails the build when it grows.
const _: () = assert!(std::mem::size_of::<HookKind>() <= 2);

/// @decision 4e4df2a2 — the per-session hook bound is this lag cap, never the gateway quota; a hook that must not be dropped is never refused.
/// How many hooks a session may have delivered and not yet applied before a droppable hook is refused.
pub const HOOK_LAG_SOFT_CAP: u64 = 1024;
/// The lag past which a delivery that must not be refused says so: the session may be wedged, and the caller treats it as unhealthy. A hook that
/// must not be dropped is still queued, as the reference never drops one; the flag is the only escape valve.
pub const HOOK_LAG_HARD_CAP: u64 = 4096;
/// How many hooks a start in progress keeps for the session it becomes.
pub const STARTING_HOOK_BUFFER: usize = 64;

/// Why a hook was not queued.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HookRefusal {
    /// A droppable hook, and the session is more than [`HOOK_LAG_SOFT_CAP`] hooks behind.
    Lagging,
    /// The session has ended (the hook is moot) or the registry holds nothing for the id.
    Gone,
}

/// A hook queued on a live session.
#[derive(Clone)]
pub struct HookQueued {
    pub ticket: HookTicket,
    pub handle: SessionHandle,
    /// The session is past [`HOOK_LAG_HARD_CAP`] behind: the hook is queued all the same.
    pub lagging: bool,
}

/// What the registry did with a hook.
pub enum HookDelivery {
    Queued(HookQueued),
    /// The session is still starting: the hook is kept and handed to the session it becomes, which answers on `queued`. A start that fails drops
    /// the sender, so the receiver errors. `overflowed`: the buffer was full of hooks that must not be dropped, and this one was kept beyond it.
    Buffered {
        queued: oneshot::Receiver<HookQueued>,
        overflowed: bool,
    },
    Refused(HookRefusal),
}

/// The hooks a start in progress has received, in arrival order.
#[derive(Default)]
pub(crate) struct StartBuffer {
    entries: Vec<(HookKind, oneshot::Sender<HookQueued>)>,
    /// How many of `entries` may be dropped, so a full buffer of hooks that must be kept is not scanned for one on every hook.
    droppable: usize,
}

impl StartBuffer {
    /// Keeps `kind`. A full buffer refuses a droppable hook; a hook that must not be dropped takes the place of the oldest droppable one, or, when
    /// there is none, is kept beyond the bound (`overflowed`).
    pub(crate) fn push(&mut self, kind: HookKind) -> Result<(oneshot::Receiver<HookQueued>, bool), HookRefusal> {
        let mut overflowed = false;
        if self.entries.len() >= STARTING_HOOK_BUFFER {
            if !kind.never_dropped() {
                return Err(HookRefusal::Lagging);
            }
            let oldest = if self.droppable > 0 { self.entries.iter().position(|(kept, _)| !kept.never_dropped()) } else { None };
            match oldest {
                Some(oldest) => {
                    self.entries.remove(oldest);
                    self.droppable -= 1;
                }
                None => overflowed = true,
            }
        }
        let (tx, rx) = oneshot::channel();
        self.droppable += usize::from(!kind.never_dropped());
        self.entries.push((kind, tx));
        Ok((rx, overflowed))
    }

    /// Hands every kept hook to the live session in the order it arrived.
    pub(crate) fn replay(self, handle: &SessionHandle) {
        for (kind, answer) in self.entries {
            if let Ok(queued) = handle.deliver_hook(kind) {
                let _ = answer.send(queued);
            }
        }
    }
}

/// A hook's place in one incarnation of a session: the registration it was delivered to and its number there. Only that registration's handle
/// can wait on it, so a restart of the same id never answers `Applied` for a hook of the session before it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HookTicket {
    pub(crate) token: u64,
    pub(crate) seq: u64,
}

/// One entry of a session's queue. A command carries the permit that bounds how many wait for the actor; a hook carries none.
pub(crate) struct Envelope {
    pub(crate) command: Command,
    _permit: Option<OwnedSemaphorePermit>,
}

impl Envelope {
    pub(crate) fn bounded(command: Command, permit: OwnedSemaphorePermit) -> Self {
        Self { command, _permit: Some(permit) }
    }

    pub(crate) fn unbounded(command: Command) -> Self {
        Self { command, _permit: None }
    }

    /// The command; its place in the bounded queue is given back here, as a channel slot is when its message is received.
    pub(crate) fn into_command(self) -> Command {
        self.command
    }
}

/// Numbers the hooks of one session. The number is taken and the hook queued under one lock, so the hooks are applied in numbered order and the
/// actor's applied count is the number of the last one it has applied.
pub(crate) struct HookSeq {
    submitted: Mutex<u64>,
}

impl HookSeq {
    pub(crate) fn new() -> Self {
        Self { submitted: Mutex::new(0) }
    }

    pub(crate) fn submitted(&self) -> u64 {
        *self.submitted.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The hook's number and whether the session is past the hard lag cap, or why it was not queued. `applied` is how many hooks the actor has
    /// applied; the lag is judged under the same lock that numbers the hook.
    pub(crate) fn submit(&self, queue: &mpsc::UnboundedSender<Envelope>, kind: HookKind, applied: u64) -> Result<(u64, bool), HookRefusal> {
        let mut submitted = self.submitted.lock().unwrap_or_else(PoisonError::into_inner);
        let lag = submitted.saturating_sub(applied);
        if lag >= HOOK_LAG_SOFT_CAP && !kind.never_dropped() {
            return Err(HookRefusal::Lagging);
        }
        queue.send(Envelope::unbounded(Command::Hook { kind })).map_err(|_| HookRefusal::Gone)?;
        *submitted += 1;
        Ok((*submitted, lag >= HOOK_LAG_HARD_CAP))
    }
}
