//! The files a start's prepare step writes (settings, mcp-config, temp files), removed again when the start fails or its caller goes away.
//! Tested through the public start in `tests/start_with.rs`, where a real temp directory is available.
#![allow(
    clippy::disallowed_methods,
    reason = "a Written is created and filled on the blocking pool inside a start and dropped there too: a failed start drops it in place, a finished start's `OffThread` guard re-dispatches the drop to a blocking thread"
)]

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

/// Paths to remove unless [`Written::keep`] takes them. A path is [`tracked`](Written::track) BEFORE the write that creates it, so a write that
/// fails halfway is still cleaned up. Removal is idempotent: a path that is already gone is fine, and any other error is logged by kind only
/// (the files carry tokens; a log line never names their path or content).
#[derive(Debug, Default)]
pub struct Written {
    paths: Vec<PathBuf>,
}

impl Written {
    pub fn track(&mut self, path: impl Into<PathBuf>) {
        self.paths.push(path.into());
    }

    /// The start succeeded: the paths belong to the session now and are no longer removed here.
    pub fn keep(&mut self) -> Vec<PathBuf> {
        std::mem::take(&mut self.paths)
    }
}

/// Removes one file the way a [`Written`] does, for the files a session keeps after its start: already gone is fine, and any other error is
/// logged by kind only.
pub fn remove_file_quietly(path: &Path) {
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(kind = ?error.kind(), "a session file could not be removed"),
    }
}

impl Drop for Written {
    fn drop(&mut self) {
        for path in self.paths.drain(..) {
            remove_file_quietly(&path);
        }
    }
}
