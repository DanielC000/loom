//! The content fingerprint of a skill directory, the one fact every overwrite and delete of an injected copy is gated on. A fingerprint a TS
//! daemon persisted must match the one computed here for the same bytes, or every placed copy would read as hand-edited after the cutover:
//! so the format, and the UTF-16 order the paths are sorted in, are the reference's. TS: `skills/inject.ts` 744 to 816.

use std::fs;

use sha2::{Digest, Sha256};

use crate::fs_guard::{is_link_path_under, scan_files, Root, Scan, UserRoot};
use crate::text::hex;

/// Longest fingerprint read back from an untrusted sidecar (sha256 hex is 64).
pub(crate) const FINGERPRINT_MAX_LEN: usize = 128;

/// Every regular file under `dir` as `/` paths, in UTF-16 order. An error anywhere, and any non-surrogate reparse point (which is never opened),
/// is `None`: "cannot read" never means "empty".
fn regular_files(dir: &UserRoot) -> Option<Vec<String>> {
    let mut files = scan_files(dir, Scan::Strict)?;
    files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Some(files)
}

/// sha256 over the sorted `<rel>:<sha256 of that file's bytes>\n` lines of a user's copy. `None` when the directory is missing, is itself a
/// symlink or junction, or any file cannot be read: every caller keeps what it cannot verify.
///
/// It is also `None`, without reading anything, when the copy holds a non-surrogate reparse point (a cloud placeholder, a deduplicated file,
/// a socket), file or directory. The reference's `readdir` skips such an entry, so its fingerprint would not cover the file: a hand edit there
/// would leave it unchanged and a readopt would discard the edit. The one deviation, and the stricter one: no fingerprint means a readopt
/// refuses and a prune or a re-place keeps the copy.
pub fn fingerprint_skill_dir(dir: &UserRoot) -> Option<String> {
    if is_link_path_under(dir.rule(), dir.path()) {
        return None;
    }
    let mut hash = Sha256::new();
    for rel in regular_files(dir)? {
        let bytes = fs::read(rel.split('/').fold(dir.to_path_buf(), |p, part| p.join(part))).ok()?;
        hash.update(format!("{rel}:{}\n", hex(&Sha256::digest(bytes))));
    }
    Some(hex(&hash.finalize()))
}

/// Safe to treat `current` as Loom's own: it is one of the fingerprints recorded at a real placement, or (with a fallback) it equals what
/// placement would write right now. Anything unreadable fails closed.
pub(crate) fn matches_recorded(current: Option<&str>, recorded: Option<&[String]>, fallback: impl FnOnce() -> Option<String>) -> bool {
    let Some(current) = current.filter(|c| !c.is_empty()) else { return false };
    if recorded.is_some_and(|r| r.iter().any(|fp| fp == current)) {
        return true;
    }
    fallback().is_some_and(|fp| !fp.is_empty() && fp == current)
}

#[cfg(test)]
mod tests;
