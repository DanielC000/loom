//! Why a resume refused or failed, and which REST failure each is. The message of every variant is the reference's own text: the web shows it, and the
//! judge compares it whole.

use loom_gateway::{ResumeFailure, StartFailure};
use loom_session::{ClaimRefused, StartError};
use loom_store::StoreError;

use crate::spawn::mcp_servers::McpBuildError;
use crate::spawn::resolve::ResolveError;
use crate::start::ClaudeStartError;

/// `MANAGER_SESSION_BARRED_ERROR` (agents/clone-core.ts:21).
pub const MANAGER_SESSION_BARRED: &str = "refusing to start a manager session: a manager session can never start in this project (it is a reserved/system project, or its repoPath is the workspace home or an ancestor of it)";
/// `SETUP_SESSION_RESUME_BARRED_ERROR` (agents/clone-core.ts:27).
pub const SETUP_SESSION_RESUME_BARRED: &str =
    "refusing to resume: a live setup session already exists for this agent (the Setup operator is a singleton — never two LIVE setup sessions)";

/// What a fresh start says of a store fault, in its row and on the wire; the resume's own wording is `ResumeError::Store`'s `Display`.
const START_STORE_FAULT: &str = "the session could not be started: its record could not be read or written";

#[derive(Debug, thiserror::Error)]
pub enum ResumeError {
    #[error("session not found")]
    NotFound,
    /// A fresh start's own: the agent the session would start under is unknown.
    #[error("agent not found")]
    AgentNotFound,
    /// The task that ran the resume or start panicked or was cancelled.
    #[error("{RESUME_TASK_FAILED}")]
    TaskFailed,
    #[error("session has no engine id to resume")]
    NoEngineId,
    #[error("session is no longer resumable (engine transcript missing)")]
    TranscriptMissing,
    #[error("session is no longer resumable (worktree/cwd missing)")]
    CwdMissing,
    #[error("session was recycled — a successor exists; only a manual (human) resume may force it")]
    Recycled,
    #[error("session was administratively retired (its recycle successor was superseded by the predecessor) — only a manual (human) resume may force it")]
    SuccessorRetired,
    #[error("session was administratively retired (worker_stop/killAllWorkers/auto-retire/merge-confirm/sibling-sweep) — only a manual (human) resume may force it")]
    WorkerRetired,
    #[error("project not found")]
    ProjectNotFound,
    /// A probe task panicked: nothing was learned, so the session is refused and nothing is stamped.
    #[error("the session could not be checked for a resume")]
    ProbeFailed,
    #[error("{MANAGER_SESSION_BARRED}")]
    ManagerBarred,
    #[error("{SETUP_SESSION_RESUME_BARRED}")]
    SetupSibling,
    #[error("platform-role sessions are restricted to the seeded end-user Platform Lead on this install")]
    PlatformNotSanctioned,
    #[error("a live Platform Lead session already exists — only one may run at a time on this install")]
    PlatformSecondLive,
    #[error(
        "a live or starting manager session already exists for this agent ({holder}) — stop it, or recycle it, before starting another"
    )]
    SecondLiveManager { holder: String },
    /// The row's own harness or role is one this daemon cannot run; the resolver's text, refused before anything is written.
    #[error(transparent)]
    Resolve(#[from] ResolveError),
    #[error("the session's tool servers could not be assembled")]
    Mounts(#[source] McpBuildError),
    #[error(transparent)]
    Claim(ClaimRefused),
    #[error(transparent)]
    Start(StartError),
    #[error(transparent)]
    Launch(ClaudeStartError),
    /// A store read or write failed. `Display` names no store text.
    #[error("the session could not be resumed: its record could not be read or written")]
    Store(#[source] StoreError),
}

impl From<StoreError> for ResumeError {
    fn from(error: StoreError) -> Self {
        ResumeError::Store(error)
    }
}

impl From<ClaudeStartError> for ResumeError {
    /// A refused claim is the reference's `TaskClaimResumeError`, so it keeps its own variant.
    fn from(error: ClaudeStartError) -> Self {
        match error {
            ClaudeStartError::Start(StartError::Refused(refused)) => ResumeError::Claim(refused),
            ClaudeStartError::Start(other) => ResumeError::Start(other),
            other => ResumeError::Launch(other),
        }
    }
}

impl ResumeError {
    /// Whether the claim was refused or the daemon is stopping: nothing was spawned and the row goes back exactly as it was.
    pub fn is_unstarted(&self) -> bool {
        matches!(self, ResumeError::Claim(_) | ResumeError::Start(StartError::Closed))
    }

    /// Whether another owner holds the id (a live or starting start, or a previous run's exit write still in flight): that owner writes the row, so
    /// a refusal here writes nothing.
    pub fn leaves_row(&self) -> bool {
        matches!(self, ResumeError::Start(StartError::Duplicate(_) | StartError::ExitPending(_)))
    }

    /// Whether a caller that waits and tries again can succeed with nothing else changed (`StartError::is_transient`, O26). A refused claim is not
    /// retried here even when it clears on its own: a boot pass skips it.
    pub fn is_transient(&self) -> bool {
        matches!(self, ResumeError::Start(start) if start.is_transient())
    }

    /// Whether the pause or a kill-all held the start back at its claim: housekeeping for a boot pass, never a crash.
    pub fn is_halt(&self) -> bool {
        matches!(self, ResumeError::Claim(refused) if refused.is_halt())
    }

    /// Whether a kill-all fired after the start decided (a `Paused` refusal is not this one).
    pub fn is_killed(&self) -> bool {
        matches!(self, ResumeError::Claim(refused) if refused.is_killed())
    }

    /// Whether this daemon cannot run the row at all (codex). Such a row is refused by name; its stamp is never touched.
    pub fn is_codex_refusal(&self) -> bool {
        matches!(self, ResumeError::Resolve(ResolveError::CodexNotSupported))
    }

    /// `isResumeRefusal` (gateway/server.ts:527) plus the row refusals of this daemon: a 409 on both routes, with the refusal's own message.
    fn is_refusal(&self) -> bool {
        use loom_contract::error::{Classify, ErrorKind};
        match self {
            ResumeError::NoEngineId | ResumeError::TranscriptMissing | ResumeError::CwdMissing | ResumeError::Claim(_) => true,
            ResumeError::Start(StartError::ExitPending(_) | StartError::Closed) => true,
            ResumeError::Resolve(error) => matches!(error.kind(), ErrorKind::Refusal(_)),
            _ => false,
        }
    }

    /// The text a rolled-back row records: the error's own, except a store fault, whose resume wording a fresh start must not carry.
    pub(super) fn text_for(&self, door: super::Door) -> String {
        match (self, door) {
            (ResumeError::Store(_), super::Door::Start) => START_STORE_FAULT.to_owned(),
            _ => self.to_string(),
        }
    }

    /// The failure of a fresh start (`POST /api/agents/:id/sessions`): the reference answers an unknown agent 404 and a second live manager 409; a refused
    /// claim (a kill-all or the pause) is also a 409 here, and it lets every other throw (a barred project, a grants refusal, a failed spawn) fall to Fastify's 500 with its own message.
    pub fn into_start_failure(self) -> StartFailure {
        match self {
            ResumeError::AgentNotFound => StartFailure::AgentNotFound,
            ResumeError::SecondLiveManager { ref holder } => {
                StartFailure::SecondLiveManager { holder_session_id: holder.clone(), message: self.to_string() }
            }
            ResumeError::Claim(_) => StartFailure::Refused(self.to_string()),
            ResumeError::Store(_) => StartFailure::Other(START_STORE_FAULT.to_owned()),
            ResumeError::TaskFailed => StartFailure::Other("the session could not be started: the start task failed".to_owned()),
            other => StartFailure::Other(other.to_string()),
        }
    }

    /// The REST failure of this error.
    pub fn into_failure(self) -> ResumeFailure {
        let message = self.to_string();
        match self {
            ResumeError::NotFound => ResumeFailure::NotFound,
            ResumeError::ManagerBarred | ResumeError::SetupSibling => ResumeFailure::Barred(message),
            ResumeError::SecondLiveManager { holder } => ResumeFailure::SecondLiveManager { message, holder_session_id: holder },
            ref refusal if refusal.is_refusal() => ResumeFailure::Refusal(message),
            _ => ResumeFailure::Other(message),
        }
    }
}

/// What a resume whose own task panicked or was cancelled reports, on the REST path and in the boot passes alike.
pub const RESUME_TASK_FAILED: &str = "the session could not be resumed: the resume task failed";

/// `RESUME_UNKNOWN_REASON_FALLBACK` (orchestration/resume-nudge.ts:142).
pub const UNKNOWN_REASON_FALLBACK: &str = "unexpected error during resume";

/// The reason a durable event or a chat notice may carry for a failed resume: `normalizeResumeOneResult` (resume-nudge.ts:160). An ALLOWLIST of the
/// resume's own identity-free refusals; any other text (a spawn error can name a host path or a session id) becomes the fallback, so the
/// redaction fails closed. The full text still reaches the log through the pass's own line.
pub fn safe_failure_reason(reason: &str) -> String {
    let known = [
        ResumeError::NotFound,
        ResumeError::NoEngineId,
        ResumeError::TranscriptMissing,
        ResumeError::CwdMissing,
        ResumeError::Recycled,
        ResumeError::SuccessorRetired,
        ResumeError::ProjectNotFound,
        ResumeError::ManagerBarred,
        ResumeError::SetupSibling,
        // Not in the reference's list (its codex rows resume): static and identity-free, and a refused row must be named, not read as an unknown fault.
        ResumeError::Resolve(ResolveError::CodexNotSupported),
    ];
    if known.iter().any(|error| error.to_string() == reason) {
        reason.to_owned()
    } else {
        UNKNOWN_REASON_FALLBACK.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use loom_contract::error::{Classify, ErrorKind};
    use loom_session::{ClaimMode, ClaimRefusal};

    use super::*;

    fn claim_refused() -> ResumeError {
        let refused = ClaimRefused {
            kind: ClaimRefusal::LiveWorker,
            mode: ClaimMode::Resume,
            holder: Some("w9".to_owned()),
            task_id: Some("t1".to_owned()),
            transient: false,
        };
        ResumeError::Claim(refused)
    }

    /// The nine reason strings of `RESUME_KNOWN_SAFE_REASONS` (orchestration/resume-nudge.ts:123-139), typed out: each passes through verbatim.
    #[test]
    fn the_nine_reference_reasons_pass_the_redaction_verbatim() {
        let reference = [
            "session not found",
            "session has no engine id to resume",
            "session is no longer resumable (engine transcript missing)",
            "session is no longer resumable (worktree/cwd missing)",
            "session was recycled — a successor exists; only a manual (human) resume may force it",
            "session was administratively retired (its recycle successor was superseded by the predecessor) — only a manual (human) resume may force it",
            "project not found",
            "refusing to start a manager session: a manager session can never start in this project (it is a reserved/system project, or its repoPath is the workspace home or an ancestor of it)",
            "refusing to resume: a live setup session already exists for this agent (the Setup operator is a singleton — never two LIVE setup sessions)",
        ];
        for text in reference {
            assert_eq!(safe_failure_reason(text), text);
        }
        assert_eq!(ResumeError::SuccessorRetired.to_string(), reference[5]);
        assert_eq!(ResumeError::ManagerBarred.to_string(), reference[7]);
        assert_eq!(ResumeError::SetupSibling.to_string(), reference[8]);
    }

    #[test]
    fn only_the_identity_free_resume_refusals_survive_the_reason_redaction() {
        for error in [
            ResumeError::NoEngineId,
            ResumeError::Recycled,
            ResumeError::ManagerBarred,
            ResumeError::Resolve(ResolveError::CodexNotSupported),
        ] {
            let text = error.to_string();
            assert_eq!(safe_failure_reason(&text), text);
        }
        for leaky in [
            "EPERM rename 'C:\\Users\\someone\\x'",
            "session 3f2a9c1e-0000 failed",
            ResumeError::Store(StoreError::ThreadGone).to_string().as_str(),
            "",
        ] {
            assert_eq!(safe_failure_reason(leaky), UNKNOWN_REASON_FALLBACK, "{leaky}");
        }
    }

    /// The set the reference's `isResumeRefusal` names, and nothing else, is a 409 whose body is the error's own text.
    #[test]
    fn exactly_the_refusals_of_the_reference_set_are_refusals() {
        let refusals = [ResumeError::NoEngineId, ResumeError::TranscriptMissing, ResumeError::CwdMissing, claim_refused()];
        for error in refusals {
            let text = error.to_string();
            assert!(loom_session::is_resume_refusal(&text), "{text}");
            assert_eq!(error.into_failure(), ResumeFailure::Refusal(text));
        }
        let others = [
            ResumeError::Recycled,
            ResumeError::SuccessorRetired,
            ResumeError::WorkerRetired,
            ResumeError::ProjectNotFound,
            ResumeError::PlatformNotSanctioned,
            ResumeError::PlatformSecondLive,
        ];
        for error in others {
            let text = error.to_string();
            assert!(!loom_session::is_resume_refusal(&text), "{text}");
            assert_eq!(error.into_failure(), ResumeFailure::Other(text));
        }
    }

    #[test]
    fn the_barred_and_second_manager_errors_keep_their_own_failure() {
        assert_eq!(ResumeError::ManagerBarred.into_failure(), ResumeFailure::Barred(MANAGER_SESSION_BARRED.to_owned()));
        assert_eq!(ResumeError::SetupSibling.into_failure(), ResumeFailure::Barred(SETUP_SESSION_RESUME_BARRED.to_owned()));
        let held = ResumeError::SecondLiveManager { holder: "m2".to_owned() }.into_failure();
        let ResumeFailure::SecondLiveManager { message, holder_session_id } = held else { panic!("{held:?}") };
        assert_eq!(holder_session_id, "m2");
        assert_eq!(
            message,
            "a live or starting manager session already exists for this agent (m2) — stop it, or recycle it, before starting another"
        );
        assert_eq!(ResumeError::NotFound.into_failure(), ResumeFailure::NotFound);
    }

    #[test]
    fn a_resolve_refusal_is_a_refusal_and_a_failed_read_is_a_fault() {
        assert_eq!(ResolveError::CodexNotSupported.kind(), ErrorKind::Refusal("codex_not_supported"));
        assert_eq!(ResolveError::AssistantNotPorted.kind(), ErrorKind::Refusal("assistant_not_ported"));
        assert_eq!(ResolveError::GrantCarryover("x".to_owned()).kind(), ErrorKind::Refusal("grant_carryover"));
        for refused in [ResolveError::CodexNotSupported, ResolveError::AssistantNotPorted] {
            let text = refused.to_string();
            assert_eq!(ResumeError::Resolve(refused).into_failure(), ResumeFailure::Refusal(text));
        }
        let fault = ResumeError::Store(StoreError::ThreadGone).into_failure();
        assert_eq!(fault, ResumeFailure::Other("the session could not be resumed: its record could not be read or written".to_owned()));
    }

    #[test]
    fn only_a_refused_claim_restores_the_row_and_a_held_id_leaves_it() {
        assert!(claim_refused().is_unstarted());
        for held in [StartError::Duplicate("s".to_owned()), StartError::ExitPending("s".to_owned())] {
            let error = ResumeError::Start(held);
            assert!(error.leaves_row() && !error.is_unstarted());
        }
        assert!(!claim_refused().leaves_row());
        assert!(!ResumeError::Start(StartError::Join { panicked: false }).is_unstarted());
        assert!(!ResumeError::NoEngineId.is_unstarted());
    }

    #[test]
    fn a_pending_exit_is_a_retryable_refusal_and_a_duplicate_is_not() {
        let pending = ResumeError::Start(StartError::ExitPending("s".to_owned()));
        let text = pending.to_string();
        assert_eq!(pending.into_failure(), ResumeFailure::Refusal(text));
        assert!(matches!(ResumeError::Start(StartError::Duplicate("s".to_owned())).into_failure(), ResumeFailure::Other(_)));
    }
}
