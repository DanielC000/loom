//! The copy of a session's engine transcript into the archive store. TS: `claudeSnapshotTranscript` (sessions/transcript.ts:459), called by the crash
//! path's archive backstop while the engine's file still exists. Best-effort and blocking: a failure answers `false` and never gates the boot.

#![allow(clippy::disallowed_methods, reason = "this runs on the blocking pool, never on the async runtime")]

use std::path::Path;

use loom_contract::session::Session;
use loom_engine::{ClaudeDirs, TranscriptResolver};
use loom_gateway::archive_snapshots;

/// Copies the session's transcript to `<archives>/<project>/<session>.jsonl`, atomically (temp file, then rename). A snapshot at least as new as
/// the source is left alone. `true` iff a snapshot now exists; `false` for a session with no engine id, no transcript (already dead) or an id that
/// is not one path segment.
pub fn snapshot_transcript(dirs: &ClaudeDirs, archives: &Path, session: &Session) -> bool {
    if session.harness.as_deref() == Some("codex") {
        return false;
    }
    let Some(engine_id) = session.engine_session_id.as_deref().filter(|id| !id.is_empty()) else { return false };
    let Some(dest) = archive_snapshots::confined_path(archives, &session.project_id, &session.id) else { return false };
    let Some(source) = TranscriptResolver::new().resolve(dirs, Path::new(&session.cwd), engine_id) else { return false };
    if let (Ok(have), Ok(from)) =
        (std::fs::metadata(&dest).and_then(|m| m.modified()), std::fs::metadata(&source).and_then(|m| m.modified()))
    {
        if have >= from {
            return true;
        }
    }
    let Some(dir) = dest.parent() else { return false };
    let temp = dest.with_file_name(format!("{}.jsonl.tmp-{}", session.id, std::process::id()));
    let copied = std::fs::create_dir_all(dir).and_then(|()| std::fs::copy(&source, &temp)).and_then(|_| std::fs::rename(&temp, &dest));
    if copied.is_err() {
        let _ = std::fs::remove_file(&temp);
        return false;
    }
    true
}
