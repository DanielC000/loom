//! The cross-process advisory lock around a read-modify-write of the engine's `~/.claude.json`. TS: `withTrustLock` and its helpers in
//! `pty/claude-config.ts` (decision 5b97da80).
//!
//! The lock is an exclusively created file next to the config. It is best-effort and never deadlocks: a holder that is confirmed dead, or a
//! lock older than a hard ceiling, is broken; a caller that cannot get the lock in time runs its write anyway (a possible clobber, reported
//! in the result) unless it asked for `require_lock`. A caller is blocking: the spawn path runs it on the blocking pool.
//!
//! A lock is only ever broken or released as a verified incarnation (`removal`), never by path (decision 1e2bdb9c).

#![allow(clippy::disallowed_methods, reason = "the lock is synchronous file work on the blocking pool; its waits are the retry backoff")]

use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use loom_contract::atomic_write::{is_transient_fs_error, retry_backoff};
use loom_pty::FileIdentity;
use serde_json::Value;

use self::removal::{Incarnation, Removal};

mod removal;

/// How long a caller waits between two looks at a lock somebody else holds.
const POLL_MS: u64 = 50;
/// Remembered stuck lock incarnations, so the set cannot grow without bound.
const MAX_KNOWN_STUCK: usize = 1000;

/// A lock file as one stat shows it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LockStat {
    pub identity: FileIdentity,
    pub mtime_ms: i64,
    pub is_dir: bool,
}

/// What a successful create reports of the lock it made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Created {
    /// The file index of the create handle; `None` when the host could not tell.
    pub ino: Option<u64>,
    /// False when writing the holder content failed after the exclusive create succeeded (the lock is still held, its content unknown).
    pub content_written: bool,
}

/// Everything the lock needs from the host, so a test drives the clock, the files and the process table.
pub trait LockPlatform {
    fn now_ms(&self) -> u64;
    fn sleep_ms(&self, ms: u64);
    fn own_pid(&self) -> u32;
    fn create_parent(&self, lock: &Path);
    /// Creates the lock file exclusively and writes `content` into it. A failed content write after a successful create is not an error.
    fn create(&self, lock: &Path, content: &str) -> io::Result<Created>;
    fn stat(&self, lock: &Path) -> io::Result<LockStat>;
    fn read(&self, lock: &Path) -> io::Result<String>;
    fn pid_is_confirmed_dead(&self, pid: u32) -> bool;
    fn remove(&self, path: &Path) -> io::Result<()>;
    /// Moves `from` to the unused name `to`. Must be an atomic rename that is refused, never silently skipped, when it cannot move the file.
    fn rename_aside(&self, from: &Path, to: &Path) -> io::Result<()>;
    /// A hard link to `existing` at `new`: atomic, never overwrites (`AlreadyExists`), and keeps the inode.
    fn link(&self, existing: &Path, new: &Path) -> io::Result<()>;
    /// Text unique within this process and, with the pid, across processes: names the aside files and the lock's nonce.
    fn unique_suffix(&self) -> String;
    /// Called once between a break verdict and the move-aside; the host does nothing.
    fn before_break(&self, _lock: &Path) {}
    /// A metadata-only diagnostic (never lock content).
    fn warn(&self, message: &str);
}

/// The host's own files, clock and process table.
#[derive(Debug, Default, Clone, Copy)]
pub struct HostLockPlatform;

fn unix_ms(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_millis()).unwrap_or(i64::MAX),
        Err(e) => -i64::try_from(e.duration().as_millis()).unwrap_or(i64::MAX),
    }
}

impl LockPlatform for HostLockPlatform {
    fn now_ms(&self) -> u64 {
        u64::try_from(unix_ms(SystemTime::now())).unwrap_or(0)
    }

    fn sleep_ms(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }

    fn own_pid(&self) -> u32 {
        std::process::id()
    }

    fn create_parent(&self, lock: &Path) {
        if let Some(parent) = lock.parent() {
            let _ = fs::create_dir_all(parent);
        }
    }

    fn create(&self, lock: &Path, content: &str) -> io::Result<Created> {
        let mut file = open_lock_file(lock)?;
        let ino = loom_pty::handle_ino(&file).ok();
        let content_written = file.write_all(content.as_bytes()).is_ok();
        Ok(Created { ino, content_written })
    }

    fn stat(&self, lock: &Path) -> io::Result<LockStat> {
        let stat = loom_pty::file_stat(lock)?;
        Ok(LockStat { identity: stat.identity, mtime_ms: stat.mtime_ms, is_dir: stat.is_dir })
    }

    fn read(&self, lock: &Path) -> io::Result<String> {
        fs::read_to_string(lock)
    }

    fn pid_is_confirmed_dead(&self, pid: u32) -> bool {
        loom_pty::pid_is_confirmed_dead(pid)
    }

    fn remove(&self, path: &Path) -> io::Result<()> {
        fs::remove_file(path)
    }

    fn rename_aside(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)
    }

    fn link(&self, existing: &Path, new: &Path) -> io::Result<()> {
        fs::hard_link(existing, new)
    }

    fn unique_suffix(&self) -> String {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        format!("{:x}-{:x}", NEXT.fetch_add(1, Ordering::Relaxed), nanos)
    }

    fn warn(&self, message: &str) {
        tracing::warn!("{message}");
    }
}

/// The exclusive create of a lock file. No custom share mode: a peer's rename or unlink of the file must never be refused for as long as
/// this handle lives, and the handle only lives across the create and the content write.
pub(crate) fn open_lock_file(lock: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new().write(true).create_new(true).open(lock)
}

/// The holder identity a lock file carries: who took it, and when (ms since the epoch).
#[derive(Debug, Clone, Copy, PartialEq)]
struct Holder {
    pid: u32,
    acquired_at: f64,
}

/// `None` for anything that is not `{ "pid": <positive integer>, "acquiredAt": <number> }`: a lock written by an older build, or damaged,
/// has an unknown holder, never a dead one.
fn parse_holder(text: &str) -> Option<Holder> {
    let value: Value = serde_json::from_str(text).ok()?;
    let pid = value.get("pid")?.as_f64()?;
    let acquired_at = value.get("acquiredAt")?.as_f64()?;
    let pid = (pid.fract() == 0.0 && (1.0..=f64::from(u32::MAX)).contains(&pid)).then_some(pid as u32)?;
    Some(Holder { pid, acquired_at })
}

/// What a break verdict was reached on: the raw content read (`None` = unreadable), so exactly that incarnation is broken.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Judged {
    raw: Option<String>,
}

/// What a locked run reports.
#[derive(Debug)]
pub struct LockedRun<T> {
    /// What the closure returned; `None` when it was skipped because `require_lock` was set and the lock was not acquired.
    pub value: Option<T>,
    /// Whether the lock was held while the closure ran.
    pub held: bool,
    /// Why the lock was not held (always set when `held` is false).
    pub reason: Option<String>,
}

pub struct TrustLock<P: LockPlatform> {
    platform: P,
    acquire_ms: u64,
    retry_limit: u32,
    known_stuck: Mutex<HashSet<String>>,
}

impl<P: LockPlatform> TrustLock<P> {
    /// `acquire_ms` is how long a caller personally waits (`LOOM_TRUST_LOCK_MS`); `retry_limit` is the transient-error budget
    /// (`LOOM_TRANSIENT_FS_RETRY_LIMIT`). One value of this type lives for the daemon's whole life, because it remembers stuck locks.
    pub fn new(platform: P, acquire_ms: u64, retry_limit: u32) -> Self {
        TrustLock { platform, acquire_ms, retry_limit, known_stuck: Mutex::new(HashSet::new()) }
    }

    /// The age past which a held lock is broken whatever its holder looks like: far above any real hold, so a live holder is never caught,
    /// and the backstop for a crashed holder's pid reused by an unrelated live process (decision 5b97da80).
    fn stale_ceiling_ms(&self) -> i64 {
        i64::try_from(self.acquire_ms.saturating_mul(10).max(60_000)).unwrap_or(i64::MAX)
    }

    /// Whether a lock we just failed to create is abandoned: older than the ceiling, or held by a confirmed-dead pid that the SAME file
    /// (same identity and byte-identical holder content) still names on a second look. Mtime alone does not identify a lock. The verdict
    /// carries the content it was reached on.
    fn judge_break(&self, lock: &Path, stat: &LockStat) -> Option<Judged> {
        if self.is_past_ceiling(stat) {
            return Some(Judged { raw: self.platform.read(lock).ok() });
        }
        let raw = self.platform.read(lock).ok()?;
        let holder = parse_holder(&raw)?;
        if !self.platform.pid_is_confirmed_dead(holder.pid) {
            return None;
        }
        let again = self.platform.stat(lock).ok()?;
        if again.identity != stat.identity {
            return None;
        }
        let second = self.platform.read(lock).ok()?;
        (parse_holder(&second) == Some(holder)).then_some(Judged { raw: Some(second) })
    }

    fn is_directory(&self, lock: &Path) -> bool {
        self.platform.stat(lock).is_ok_and(|stat| stat.is_dir)
    }

    fn is_past_ceiling(&self, stat: &LockStat) -> bool {
        i64::try_from(self.platform.now_ms()).unwrap_or(i64::MAX) - stat.mtime_ms > self.stale_ceiling_ms()
    }

    fn holder_content(&self) -> String {
        format!(
            "{{\"pid\":{},\"acquiredAt\":{},\"nonce\":\"{}\"}}",
            self.platform.own_pid(),
            self.platform.now_ms(),
            self.platform.unique_suffix()
        )
    }

    /// Runs `f` under the lock. `f` always runs, and the lock is always released, except that with `require_lock` a caller that could not
    /// get the lock is skipped entirely (a bulk write must not run unlocked).
    pub fn with_lock<T>(&self, lock: &Path, require_lock: bool, f: impl FnOnce() -> T) -> LockedRun<T> {
        let timeout = self.acquire_ms;
        let deadline = self.platform.now_ms().saturating_add(timeout);
        let mut owned = None;
        let mut transient_attempt = 0u32;
        let mut stat_fail_attempt = 0u32;
        let mut break_failure = None;
        let mut reason = None;
        let skipped = if require_lock { "require_lock set, SKIPPING the write" } else { "proceeding best-effort (possible clobber)" };
        self.platform.create_parent(lock);
        loop {
            let content = self.holder_content();
            let error = match self.platform.create(lock, &content) {
                Ok(created) => {
                    owned = Some(Incarnation { ino: created.ino, raw: created.content_written.then_some(content) });
                    break;
                }
                Err(e) => e,
            };
            // Windows refuses a create over a directory with access denied, not "exists": look before spending any of the retry budget.
            if transient_attempt == 0 && error.kind() == io::ErrorKind::PermissionDenied && self.is_directory(lock) {
                reason = Some(directory_reason(lock, skipped));
                break;
            }
            if is_transient_fs_error(&error) && transient_attempt < self.retry_limit {
                self.platform.sleep_ms(u64::try_from(retry_backoff(transient_attempt).as_millis()).unwrap_or(50));
                transient_attempt += 1;
                continue;
            }
            if error.kind() != io::ErrorKind::AlreadyExists {
                reason = Some(format!(
                    "trust lock {} acquire failed with an unexpected error ({:?}) — proceeding best-effort (possible clobber)",
                    lock.display(),
                    error.kind()
                ));
                break;
            }
            // A lock that cannot be looked at or removed (a dangling link, a handle that denies reads) still waits out a sleep and the deadline.
            let Ok(mut stat) = self.platform.stat(lock) else {
                if self.platform.now_ms() >= deadline {
                    reason = Some(format!("trust lock {} could not be inspected for {timeout}ms — {skipped}", lock.display()));
                    break;
                }
                self.platform.sleep_ms(2u64.saturating_pow(stat_fail_attempt).min(POLL_MS));
                stat_fail_attempt = stat_fail_attempt.saturating_add(1);
                continue;
            };
            stat_fail_attempt = 0;
            // @decision e77c8572 — never judge, rename or remove a directory found at the lock path, and never treat it as an incarnation.
            if stat.is_dir {
                reason = Some(directory_reason(lock, skipped));
                break;
            }
            if let Some(judged) = self.judge_break(lock, &stat) {
                self.platform.before_break(lock);
                match self.remove_if_incarnation(lock, &Incarnation { ino: Some(stat.identity.ino), raw: judged.raw }, true) {
                    Removal::Removed | Removal::Gone => continue,
                    Removal::Failed => break_failure = Some("the stale lock could not be removed"),
                    Removal::Mismatch => match self.platform.stat(lock) {
                        Ok(live) => stat = live,
                        Err(_) => continue,
                    },
                }
            }
            if stat.is_dir {
                reason = Some(directory_reason(lock, skipped));
                break;
            }
            let key = format!("{}:{}:{}", lock.display(), stat.identity.dev, stat.identity.ino);
            if self.known_stuck.lock().unwrap_or_else(PoisonError::into_inner).contains(&key) {
                reason = Some(format!(
                    "trust lock {} is a previously-observed stuck incarnation — degrading immediately without re-waiting",
                    lock.display()
                ));
                break;
            }
            if self.platform.now_ms() >= deadline {
                reason = Some(format!(
                    "trust lock {} busy after {timeout}ms{} — {skipped}",
                    lock.display(),
                    break_failure.map(|why| format!(" ({why})")).unwrap_or_default()
                ));
                let mut stuck = self.known_stuck.lock().unwrap_or_else(PoisonError::into_inner);
                if stuck.len() >= MAX_KNOWN_STUCK {
                    stuck.clear();
                }
                stuck.insert(key);
                break;
            }
            self.platform.sleep_ms(POLL_MS);
        }
        let held = owned.is_some();
        if !held && require_lock {
            return LockedRun { value: None, held: false, reason };
        }
        let _release = owned.map(|owned| Release { trust: self, lock, owned });
        LockedRun { value: Some(f()), held, reason: if held { None } else { reason } }
    }
}

/// Why a directory at the lock path degrades the acquire; one text for every place that meets it.
fn directory_reason(lock: &Path, skipped: &str) -> String {
    format!("trust lock {} is a directory, not a lock file — {skipped}", lock.display())
}

/// Releases the lock when the run ends, on a panic too, if it is still the incarnation this run created.
struct Release<'a, P: LockPlatform> {
    trust: &'a TrustLock<P>,
    lock: &'a Path,
    owned: Incarnation,
}

impl<P: LockPlatform> Drop for Release<'_, P> {
    fn drop(&mut self) {
        self.trust.release_owned(self.lock, &self.owned);
    }
}

#[cfg(test)]
mod tests;
