//! POSIX only: whether a home's PHYSICAL reading (what the kernel does with the raw string) and its LEXICAL form (where the daemon derives every path) agree.
//! TS: `ambiguousHomeReason` and `walkPhysical` in the PRIMARY repo's `bin/lib/agent-session-home.mjs` (card `573aedd3`; this repo's reference copy lacks the rule).
//! @decision ec926dbf — an input to the real-home refusal only: never an identity, a lock key or a path, and never fall back to a string when the walk fails.

use std::path::Path;

use super::AmbiguousReason;

/// Why the home is ambiguous, or `None` when its physical and lexical readings agree. Windows has no such rule (TS returns null there).
#[cfg(unix)]
pub fn ambiguity(home: &Path) -> Option<AmbiguousReason> {
    let Some(walked) = walk(home) else { return Some(AmbiguousReason::PhysicallyUnresolvable) };
    if walked.tail_has_dotdot {
        return Some(AmbiguousReason::TailDotDot);
    }
    (walked.path != super::canonical_home(home)).then_some(AmbiguousReason::Mismatch)
}

#[cfg(not(unix))]
pub fn ambiguity(_home: &Path) -> Option<AmbiguousReason> {
    None
}

#[cfg(unix)]
pub(super) struct Walked {
    pub path: std::path::PathBuf,
    /// A `..` in the part the kernel never saw: it is folded here, but a raw fs call, or a symlink created in that tail later, could land elsewhere.
    pub tail_has_dotdot: bool,
}

/// The longest existing prefix of the RAW absolute path resolved by the kernel (`..` is left for it, so it is resolved after a symlink), with the
/// missing tail folded on top of the resolved base. `None` when a component cannot be resolved (anything but "not found"), and when a relative
/// home has no readable working directory to anchor it (fail closed; TS throws there).
#[cfg(unix)]
pub(super) fn walk(home: &Path) -> Option<Walked> {
    use std::ffi::OsStr;
    use std::path::{Component, PathBuf};

    let raw = if home.is_absolute() { home.to_path_buf() } else { std::env::current_dir().ok()?.join(home) };
    let segments: Vec<&OsStr> = raw
        .components()
        .filter_map(|part| match part {
            Component::Normal(_) | Component::ParentDir => Some(part.as_os_str()),
            _ => None,
        })
        .collect();
    let up = OsStr::new("..");
    for kept in (0..=segments.len()).rev() {
        let prefix: PathBuf = std::iter::once(OsStr::new("/")).chain(segments[..kept].iter().copied()).collect();
        let real = match loom_engine::real_path(&prefix) {
            Ok(real) => real,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        let tail = &segments[kept..];
        let mut base: Vec<&OsStr> =
            real.components().filter_map(|part| if let Component::Normal(name) = part { Some(name) } else { None }).collect();
        for segment in tail {
            if *segment == up {
                base.pop();
            } else {
                base.push(segment);
            }
        }
        let path = std::iter::once(OsStr::new("/")).chain(base).collect();
        return Some(Walked { path, tail_has_dotdot: tail.contains(&up) });
    }
    None
}
