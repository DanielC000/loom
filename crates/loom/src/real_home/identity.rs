//! Which directory a home spelling names, by file identity rather than by text. TS: `fileIdentity`, `sameIdentity` and `isUncSpelling` in `bin/lib/agent-session-home.mjs` (card `c8986e40`).
//! @decision 44f067d2 — never use this for a lock or guard key (those stay on `canonical_home`, card `4d5e600a` owns that), and never compare `dev` strictly on Windows.

use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::Path;

use loom_engine::resolve;
use loom_pty::{file_stat, FileIdentity};

/// The deepest EXISTING ancestor's identity plus the not-yet-existing tail, so a home that is not created yet still has one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathIdentity {
    pub id: FileIdentity,
    pub tail: Vec<OsString>,
    pub unc: bool,
}

/// `None` when the path cannot be resolved: a stat error other than "not found", or no ancestor exists.
pub fn path_identity(path: &Path) -> Option<PathIdentity> {
    let mut existing = resolve(path);
    let mut tail = Vec::new();
    loop {
        match file_stat(&existing) {
            Ok(stat) => {
                tail.reverse();
                return Some(PathIdentity { id: stat.identity, tail, unc: is_unc_spelling(path) });
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                tail.push(fold(existing.file_name()?));
                if !existing.pop() {
                    return None;
                }
            }
            Err(_) => return None,
        }
    }
}

impl PathIdentity {
    /// Same directory: the same index and tail, and on POSIX the same device. On Windows the device is only compared when both sides are comparable:
    /// equal, or one is 0, or a UNC spelling is involved, because Node reports `dev` 0 for a local path and the share's serial for its UNC alias.
    pub fn same_directory(&self, other: &Self) -> bool {
        self.same_directory_on(other, cfg!(windows))
    }

    pub fn same_directory_on(&self, other: &Self, windows: bool) -> bool {
        if self.id.ino != other.id.ino || self.tail != other.tail {
            return false;
        }
        if !windows {
            return self.id.dev == other.id.dev;
        }
        self.id.dev == other.id.dev || self.id.dev == 0 || other.id.dev == 0 || self.unc || other.unc
    }
}

fn fold(name: &std::ffi::OsStr) -> OsString {
    if cfg!(windows) {
        OsString::from(name.to_string_lossy().to_lowercase())
    } else {
        name.to_owned()
    }
}

/// A Windows UNC spelling (`\\host\share\…`, `\\?\UNC\…`, `\\.\UNC\…`, `\\?\GLOBALROOT\Device\Mup\…`); `\\.\C:` and `\\?\C:` are local drive spellings.
pub fn is_unc_spelling(path: &Path) -> bool {
    cfg!(windows) && unc_text(&resolve(path).to_string_lossy())
}

pub fn unc_text(text: &str) -> bool {
    let lower = text.to_lowercase();
    let Some(rest) = lower.strip_prefix(r"\\") else { return false };
    ["?\\unc\\", ".\\unc\\", "?\\globalroot\\device\\mup\\"].iter().any(|prefix| rest.starts_with(prefix))
        || !(rest.starts_with("?\\") || rest.starts_with(".\\"))
}

#[cfg(test)]
mod tests;
