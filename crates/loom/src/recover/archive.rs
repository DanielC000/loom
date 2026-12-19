//! The crash-path archive backstop. TS: `snapshotAndArchiveRecovered` (sessions/boot-backstop.ts:20). A crash fires no pty exit, so the auto-archive
//! that exit normally runs never happened for the sessions `session_recover_stale` just marked exited; this does it, after both derivations have
//! read the un-archived rows. A session resumed later clears its own archive stamp, so archiving here is harmless for a recovered fleet.
//! The engine transcript is copied into the archive store first, a parked worker's included: this is the only snapshot point on the crash path.

use std::path::Path;

use loom_contract::session::Session;
use loom_engine::ClaudeDirs;
use loom_store::Store;

use super::short;
use super::snapshot::snapshot_transcript;

/// Archives every session in `recovered` except an ephemeral `run` session (finalised and collected elsewhere) and a worker caught mid-park
/// (decision e6277d9c: it stays on the rail; its transcript is still copied). Best-effort: a failure is logged and never gates the boot. A park
/// read that fails leaves the row unarchived, the side that hides nothing.
pub async fn archive_recovered(store: &Store, recovered: &[Session], dirs: &ClaudeDirs, archives: &Path) {
    for s in recovered {
        if s.role.as_deref() == Some("run") {
            continue;
        }
        let (dirs, archives, session) = (dirs.clone(), archives.to_path_buf(), s.clone());
        if let Err(e) = tokio::task::spawn_blocking(move || snapshot_transcript(&dirs, &archives, &session)).await {
            tracing::warn!("[boot] the transcript snapshot of session {} did not finish: {e}", short(&s.id));
        }
        if s.role.as_deref() == Some("worker") {
            match store.session_is_worker_parked(s.id.clone()).await {
                Ok(false) => {}
                Ok(true) => continue,
                Err(e) => {
                    tracing::warn!("[boot] could not read whether worker {} is parked, leaving it unarchived: {e}", short(&s.id));
                    continue;
                }
            }
        }
        if let Err(e) = store.session_archive(s.id.clone(), None).await {
            tracing::warn!("[boot] could not archive recovered session {}: {e}", short(&s.id));
        }
    }
}
