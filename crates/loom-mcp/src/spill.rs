//! The oversized-result spill: a tool answer that would not fit inline is written to the session's own scratch directory and the answer points at it.
//! TS: `spill.ts` `spillTextIfLarge`. Blocking: call it from a blocking job.

#![allow(clippy::disallowed_methods, reason = "the write runs only inside a blocking job, never on the async runtime")]

use std::path::{Path, PathBuf};

use crate::output::units;

/// What `spill_text_if_large` decided.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Spill {
    /// Under the cap: nothing was written.
    Inline,
    /// Over the cap: the text was written verbatim to `file`; `chars` is its length in UTF-16 units.
    File { file: PathBuf, chars: usize },
}

/// The parent of every per-session scratch directory, `<LOOM_HOME>/tmp/scratch` (TS `SCRATCH_ROOT_DIR`, `paths.ts` 76).
pub fn scratch_root(home: &Path) -> PathBuf {
    home.join("tmp").join("scratch")
}

/// One safe path segment: `[A-Za-z0-9._-]+`, and neither `.` nor `..`. Every value joined into the scratch path must be one, so no caller can leave it.
fn is_path_segment(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Writes `text` to `<scratch_root>/<session_id>/<subdir>/<key>` when it is longer than `cap_units` UTF-16 units. The path is deterministic, so a
/// repeated call overwrites rather than accumulating files. The session id, `subdir` and `key` are checked first, whatever the size.
pub(crate) fn spill_text_if_large(
    scratch_root: &Path,
    session_id: &str,
    subdir: &str,
    key: &str,
    text: &str,
    cap_units: usize,
) -> Result<Spill, String> {
    for (what, value) in [("session id", session_id), ("subdir", subdir), ("key", key)] {
        if !is_path_segment(value) {
            return Err(format!("spill: {what} {value:?} must be one path segment of [A-Za-z0-9._-]"));
        }
    }
    let chars = units(text);
    if chars <= cap_units {
        return Ok(Spill::Inline);
    }
    let dir = scratch_root.join(session_id).join(subdir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("spill: {e}"))?;
    let file = dir.join(key);
    std::fs::write(&file, text).map_err(|e| format!("spill: {e}"))?;
    Ok(Spill::File { file, chars })
}

#[cfg(test)]
mod tests;
