//! Whether a session could be resumed, answered from its row and two filesystem facts alone: no service, no registry, no write. TS:
//! `isDurablyResumable` (sessions/recycle-settle-reconcile.ts:79), the replica of `resume`'s own up-front preconditions that the boot reconciles
//! use before any session service exists.
//! @decision a4c5f234 — UPDATE: the reference skips the engine checks for a forced-role codex row, which it then fresh-starts. This daemon runs no
//! codex row at all, and `resume` refuses one, so a codex (or assistant) row is never durably resumable: the answer follows `row_refusal`, the
//! check `resume` itself makes first, so the two cannot drift.

use std::sync::Arc;

use loom_contract::session::Session;

use super::checks::row_refusal;
use super::probes::Probes;

/// Blocking: reads the filesystem. A caller on the runtime uses [`durably_resumable`].
pub fn is_durably_resumable(probes: &dyn Probes, session: &Session) -> bool {
    row_refusal(session).is_ok()
        && session.engine_session_id.as_deref().is_some_and(|id| !id.is_empty() && probes.transcript_exists(id))
        && probes.cwd_exists(&session.cwd)
}

/// Whether the engine still holds a transcript for `engine_session_id`, on the blocking pool; a probe that panicked answers false.
pub async fn transcript_present(probes: &Arc<dyn Probes>, engine_session_id: &str) -> bool {
    let (probes, id) = (Arc::clone(probes), engine_session_id.to_owned());
    tokio::task::spawn_blocking(move || probes.transcript_exists(&id)).await.unwrap_or(false)
}

/// [`is_durably_resumable`] on the blocking pool. A probe that panicked answered nothing, which reads as not resumable (the TS `existsSync` also
/// answers false on any error): the callers treat that as the conservative, never-resurrect side.
pub async fn durably_resumable(probes: &Arc<dyn Probes>, session: &Session) -> bool {
    let (probes, session) = (Arc::clone(probes), session.clone());
    tokio::task::spawn_blocking(move || is_durably_resumable(probes.as_ref(), &session)).await.unwrap_or(false)
}
