//! Removing a lock file as a verified incarnation: moved aside, checked, then deleted or put back. TS: `removeLockIfIncarnation` and its
//! helpers in `pty/claude-config.ts` (decision 1e2bdb9c, see `docs/decisions/1e2bdb9c-trust-lock-break-and-release-by-incarnation.md`).

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};

use super::{parse_holder, LockPlatform, TrustLock};

/// What a lock file is: where it lives on disk (`ino`) plus exactly what it says (`raw`, which carries a random per-acquire nonce). A
/// `None` member, and an `ino` of 0 (some filesystems report it for everything), is unknown and never compared. The device is deliberately
/// not part of it, as in TS (`1e2bdb9c`: a Node handle's volume serial and a path's differ on NTFS; Rust's `GetFileInformationByHandle` read
/// of both agrees, see `docs/decisions/9b812231-*`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Incarnation {
    pub ino: Option<u64>,
    pub raw: Option<String>,
}

impl Incarnation {
    fn usable_ino(&self) -> Option<u64> {
        self.ino.filter(|&ino| ino != 0)
    }

    /// An identity with nothing to compare would match every file.
    fn is_unknown(&self) -> bool {
        self.raw.is_none() && self.usable_ino().is_none()
    }
}

/// How a removal ended. Every caller matches it exhaustively.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Removal {
    /// The moved-aside file was the expected incarnation and is deleted.
    Removed,
    /// Nothing was at the path: somebody else removed it first.
    Gone,
    /// A different incarnation was at the path; it was put back (or its aside copy kept) and the path is not ours to take.
    Mismatch,
    /// Nothing was removed: an identity with nothing to compare, or a rename that was refused (sharing violation, delete pending,
    /// permission). The caller must not treat the lock as gone and must not spin on it.
    Failed,
}

impl<P: LockPlatform> TrustLock<P> {
    /// The unique name a lock is moved aside to: the pid and a process-unique suffix, so no two moves in any two processes can collide.
    pub(super) fn aside_path(&self, lock: &Path) -> PathBuf {
        let mut name = OsString::from(lock.as_os_str());
        name.push(format!(".aside-{}-{}", self.platform.own_pid(), self.platform.unique_suffix()));
        PathBuf::from(name)
    }

    /// Removes the lock at `lock` only if it is still the incarnation `expected` describes: move it aside to a unique name (an atomic rename;
    /// nobody else can then be handed it), verify the moved file, and only then delete it. On a break (`breaking`) the moved file must also
    /// still look abandoned, because `expected` was captured by path and can be a newer holder's identity when the filesystem reuses inodes.
    pub(super) fn remove_if_incarnation(&self, lock: &Path, expected: &Incarnation, breaking: bool) -> Removal {
        if expected.is_unknown() {
            return Removal::Failed;
        }
        let aside = self.aside_path(lock);
        match self.platform.rename_aside(lock, &aside) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Removal::Gone,
            Err(_) => return Removal::Failed,
        }
        if self.is_incarnation(&aside, expected) && (!breaking || self.aside_is_abandoned(&aside)) {
            let _ = self.platform.remove(&aside);
            return Removal::Removed;
        }
        self.restore_aside(lock, &aside);
        Removal::Mismatch
    }

    fn is_incarnation(&self, path: &Path, expected: &Incarnation) -> bool {
        let Ok(stat) = self.platform.stat(path) else { return false };
        if expected.usable_ino().is_some_and(|ino| stat.identity.ino != ino) {
            return false;
        }
        expected.raw.as_ref().is_none_or(|raw| self.platform.read(path).is_ok_and(|text| &text == raw))
    }

    /// The break verdict, run again on the moved file: past the hard ceiling (rename and link keep the mtime) or a holder confirmed dead.
    /// A fresh lock from a newer holder fails both on any filesystem.
    fn aside_is_abandoned(&self, aside: &Path) -> bool {
        let Ok(stat) = self.platform.stat(aside) else { return false };
        if self.is_past_ceiling(&stat) {
            return true;
        }
        self.platform
            .read(aside)
            .ok()
            .and_then(|text| parse_holder(&text))
            .is_some_and(|holder| self.platform.pid_is_confirmed_dead(holder.pid))
    }

    /// Puts a moved-aside lock that was somebody else's back with a hard link: atomic, keeps the inode, and never overwrites. It never
    /// renames it back (a rename clobbers). When the link fails the aside file stays where it is; either way the warning names a possible
    /// double hold.
    fn restore_aside(&self, lock: &Path, aside: &Path) {
        let name = lock.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let foreign = self.describe(aside);
        match self.platform.link(aside, lock) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => self.platform.warn(&format!(
                "{name}: another process took the lock while a live holder's lock ({foreign}) was set aside — a possible double hold; the set-aside copy was dropped"
            )),
            Err(e) => {
                self.platform.warn(&format!(
                    "{name}: could not put back a live holder's lock ({foreign}, {:?}) — treated as not restored, a possible double hold; the set-aside copy was left in place",
                    e.kind()
                ));
                return;
            }
        }
        let _ = self.platform.remove(aside);
    }

    /// Metadata only: the holder pid and the file index, never the content.
    fn describe(&self, path: &Path) -> String {
        let pid =
            self.platform.read(path).ok().and_then(|text| parse_holder(&text)).map_or_else(|| "unknown".to_owned(), |h| h.pid.to_string());
        let ino = self.platform.stat(path).map_or_else(|_| "unknown".to_owned(), |s| s.identity.ino.to_string());
        format!("pid={pid} ino={ino}")
    }

    /// Removes the lock this run created, only if it is still that incarnation. A holder that outlived the ceiling may have had its lock
    /// broken and re-taken; deleting by path would free the NEXT holder's lock.
    pub(super) fn release_owned(&self, lock: &Path, owned: &Incarnation) {
        let name = lock.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let ours = format!("pid={} ino={}", self.platform.own_pid(), owned.ino.map_or_else(|| "unknown".to_owned(), |i| i.to_string()));
        match self.remove_if_incarnation(lock, owned, false) {
            Removal::Removed | Removal::Gone => {}
            Removal::Mismatch => self.platform.warn(&format!(
                "{name}: our lock ({ours}) was replaced by another holder before release — left theirs in place (the guarded section outlived the stale-lock ceiling)"
            )),
            Removal::Failed => self.platform.warn(&format!(
                "{name}: our lock ({ours}) was not released (identity unknown or the move-aside was refused) — left for the stale-lock paths"
            )),
        }
    }
}
