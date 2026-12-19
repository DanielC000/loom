//! What the session routes ask of the session layer: bring a stopped session back. The gateway holds only this seam; the daemon supplies the
//! service that checks, resolves and spawns (`loom::resume`), the way it supplies the gate registry for the project routes.

use std::future::Future;
use std::pin::Pin;

use loom_contract::session::Session;

pub type ControlFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// What the emergency kill did: how many workers said `live` (the reference's count), and the ids it could NOT classify and so left alone. Never a worker
/// that was stopped.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KillOutcome {
    pub stopped: usize,
    /// Held by the session registry, but whose row could not be read twice and whose own claim does not name a worker: not stopped, since a non-worker
    /// must survive the kill. The owner is told, so an unstopped worker is never invisible.
    pub unverified: Vec<String>,
}

/// Why a resume or a restore did not bring the session back. The two routes answer the same variant with different statuses, as the reference's two
/// `catch` blocks do (`gateway/server.ts` 7107 and 7989), so the variant names the REASON and each route owns its status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeFailure {
    NotFound,
    /// The session cannot be resumed (`isResumeRefusal`: no engine id, no longer resumable, or its task is held): a 409 on both routes.
    Refusal(String),
    /// A manager barred from its project's path, or a second live setup session: a 409 on `/resume`, and a 400 on `/restore`, which has no case for
    /// them.
    Barred(String),
    /// A second live manager: a 409 carrying the holder on both routes.
    SecondLiveManager {
        message: String,
        holder_session_id: String,
    },
    /// Anything else: a 500 on `/resume`, a 400 on `/restore`.
    Other(String),
    /// No session layer is wired into this gateway.
    Unavailable,
}

/// Which start was asked for: `Auto` is the reference's `startNew` (the profile's role applies), `Plain` its forced-plain `startNew`, `Manager` its
/// `startManager` as the human-REST route calls it (`spawnHumanAuthorized`), and `ManagerByAgent` its `startManager` as `spawnSessionAsPlatform`
/// calls it for an agent caller: the same start without the human's authority, so the role-grant carryover check runs (decision acd3c688). Only
/// the human route may ask for `Manager`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartKind {
    Auto,
    Plain,
    Manager,
    ManagerByAgent,
}

/// Why a fresh start did not bring a session up. The route owns each status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartFailure {
    /// The agent is unknown: a 404 with the reference's own text.
    AgentNotFound,
    /// A second live or starting manager of the agent: a 409 carrying the holder.
    SecondLiveManager { message: String, holder_session_id: String },
    /// A claim refused the start (a kill-all fired after the click decided): a 409 with the text, as the resume routes answer their refusals.
    Refused(String),
    /// Anything else the reference throws out of the route: Fastify's default 500 with this message.
    Other(String),
    /// No session layer is wired into this gateway.
    Unavailable,
}

/// How the human asked a session to stop: only the body's `mode: "hard"` is hard, anything else is graceful.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopMode {
    Graceful,
    Hard,
}

pub trait SessionControl: Send + Sync {
    /// The human stop. The kill runs on a task of its own and is not awaited; a worker's retirement is written before this returns. A session that
    /// is not live (unknown, already exited) is not an error. `Err` is the retirement's own failure.
    fn stop(&self, _session_id: String, _mode: StopMode) -> ControlFuture<Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    /// The emergency kill (`POST /api/orchestration/kill`), run AFTER the route has latched the global pause: retires then hard-stops every live
    /// worker, retires every parked one, and answers how many workers were live. One worker's failure never stops the rest; `Err` is a failed read of the rows,
    /// and the answer of a gateway with no session layer, which cannot stop anything and says so.
    fn kill_all_workers(&self) -> ControlFuture<Result<KillOutcome, String>> {
        Box::pin(async { Err("the session layer is not available".to_owned()) })
    }

    /// The human session start (`POST /api/agents/:id/sessions`): a fresh row, flipped live, with its claude spawned. Returns the row as it is after
    /// the spawn.
    fn start(&self, agent_id: String, kind: StartKind) -> ControlFuture<Result<Session, StartFailure>>;

    /// The human resume: it may force a recycled or retired session back (`allowSuperseded`). Returns the row as it is after the spawn.
    fn resume(&self, session_id: String) -> ControlFuture<Result<Session, ResumeFailure>>;

    /// An Archive restore: a dead session only loses its archive stamp (view-only), any other is resumed as `resume` does.
    fn restore(&self, session_id: String) -> ControlFuture<Result<(), ResumeFailure>>;
}

/// The control of a gateway with no session layer: every call is refused.
pub struct NoSessionControl;

impl SessionControl for NoSessionControl {
    fn start(&self, _: String, _: StartKind) -> ControlFuture<Result<Session, StartFailure>> {
        Box::pin(async { Err(StartFailure::Unavailable) })
    }

    fn resume(&self, _: String) -> ControlFuture<Result<Session, ResumeFailure>> {
        Box::pin(async { Err(ResumeFailure::Unavailable) })
    }

    fn restore(&self, _: String) -> ControlFuture<Result<(), ResumeFailure>> {
        Box::pin(async { Err(ResumeFailure::Unavailable) })
    }
}
