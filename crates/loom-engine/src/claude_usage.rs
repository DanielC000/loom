//! The Claude usage record, `<home>/tmp/claude-usage.json`: the writers (`record`, `clear`), the bounded read and the predicates over what was read.
//! TS: `recordClaudeRateLimit`, `clearClaudeRateLimit`, `isLikelyNearClaudeUsageLimit`, `getClaudeUsageLimitRetryAfter` and `isUsageHoldArmed`
//! (`orchestration/usage-awareness.ts`). Every function here is synchronous file work: an async caller runs it on the blocking pool.
//!
//! The read is bounded: a record is about a hundred bytes, so anything that is not a regular file, is larger than [`MAX_RECORD_BYTES`], or cannot be
//! read for a reason other than "not there" is a [`Snapshot::Held`], and a held record counts as a limit that is armed. This is a deliberate deviation
//! from TS, which reads any such file as an empty record (not limited): the record gates spend, so the gate fails closed, and a FIFO there must not
//! block the blocking pool forever. On Windows a symlink (which could resolve to a named pipe that blocks the read) at the path is held too, where
//! Node follows it; this is the one platform difference, and it closes the pipe case without `unsafe`. Every name-surrogate reparse tag is held (what
//! `FileType::is_symlink` reports: symlinks, junctions and mount points, WSL and WCI links), not every reparse point, so cloud-file placeholders and deduplicated files read normally. The remaining gap: a
//! link in an ANCESTOR directory of the path is not checked, so a pipe behind one can hang the read; that needs write access to the home, the same
//! trust level as writing the record itself.
//!
//! `record` takes numeric instants, like TS's `resetsAtSeconds`, and formats them itself, so no caller can write a time the reader cannot parse
//! (which would read as no reset, and open the gate early). A record over a file that cannot be read is refused rather than started from empty:
//! starting over would drop a known reset; so is one that is a symlink (Windows), whose target may carry one. Residual:
//! an oversize file in the way is replaced, and a reset in it is lost (it could not be read within bounds).
//!
//! The merge and the readers follow primary's usage-record fixes (0c871994 → 991fc98c8, db96cfe2 → 71f33c042, 66a904b1 → 002172660), which the judge's reference
//! copy (pinned at 313af381) does not yet contain: `record` never shortens a still-future reset and drops a passed or implausible one; every reader holds
//! until max(binding reset, hit + window); a resume clears only by [`ClaudeUsageFile::clear_if_resolved`]. A record that cannot be read within bounds is never cleared by
//! it. TS keeps a directory too (its read throws, so `unparseable`) and an oversize file that is not JSON; it differs for a Windows symlink (followed), a FIFO
//! (its read would block) and an oversize file that is valid JSON (read whole, and cleared for the session's own hit). Spec and verdicts: docs/decisions/c075805d-usage-record-merge-and-compare-and-clear.md.
//!
//! Writes go through one process-wide lock around the whole read-modify-write, so two records never lose each other's update, and through
//! `write_file_atomic` (a unique temp file renamed over the record, so a reader never sees half a file and two writers never share a temp name; TS
//! used one fixed `.tmp` name). A second process writing the same home is not guarded, as in TS: the home lock keeps it to one daemon.
//! A binding reset still ahead (inclusive) means limited however far out; the hit's own recency window (strictly inside it) holds too, so a reset that
//! passes inside the window of a later hit does not release the account. @decision 2110726d — a known reset must never be capped back down to the recency window.

#![allow(
    clippy::disallowed_methods,
    reason = "synchronous filesystem work that every caller runs on the blocking pool (this module's contract)"
)]

use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use loom_contract::atomic_write::write_file_atomic;
use loom_contract::iso_date::{iso_from_millis, parse_iso_ms};
use serde_json::{Map, Value};

use crate::loom_home_registry::CLAUDE_USAGE_REL;

/// The largest record read, in bytes.
pub const MAX_RECORD_BYTES: u64 = 64 * 1024;

/// The furthest a reset may sit past the hit that reports it and still be believed: 8 days, the 7-day weekly cap plus a day of skew. A reset beyond it is
/// dropped (never clamped, which would invent an 8-day hold from a bogus value, and never a reason to reject the hit): without a ceiling the later-wins merge
/// would make a bogus far-future reset sticky against every later correct one.
pub const MAX_PLAUSIBLE_RESET_MS: f64 = 8.0 * 24.0 * 60.0 * 60_000.0;

/// How far past a session's own cap instant the record's hit may sit and still be read as that session's own hit; the producer stamps both with one instant,
/// so the slack only absorbs skew.
pub const OWN_HIT_SLACK_MS: f64 = 5_000.0;

/// ECMAScript `TimeClip`'s bound on a time value, in milliseconds.
const TIME_RANGE_MS: f64 = 8.64e15;

/// The record's temp name before the writer used unique ones: `clear` still removes a leftover.
const LEGACY_TMP_SUFFIX: &str = ".tmp";

static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// What a home check hands back: a share of the home claim, held until the write it admitted returns.
pub type HomeShare = Box<dyn Send>;

/// Why the home check refused a write: the home is not the one the daemon booted in. The engine only carries the cause; the caller that built the check
/// worded it.
#[derive(Debug)]
pub struct HomeRefusal(pub Box<dyn std::error::Error + Send + Sync>);

impl std::fmt::Display for HomeRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for HomeRefusal {}

/// Asked with the name of the point, as the first statement of a write under the home (blocking, like the writes). `Ok` carries the share the write holds.
/// The engine cannot depend on the store that owns the pin, so the daemon injects this. @decision c477750e — built in `crates/loom`, never always-`Ok`.
pub type HomeCheck = dyn Fn(&'static str) -> Result<HomeShare, HomeRefusal> + Send + Sync;

const RECORD_STAGE: &str = "the usage record";
const CLEAR_STAGE: &str = "the usage record clear";

/// Why a record that exists is held instead of read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Hold {
    /// A directory, FIFO, socket or device sits at the path.
    NotRegular,
    /// Larger than [`MAX_RECORD_BYTES`].
    Oversize,
    /// Windows only: a symlink sits at the path. `record` refuses it, so the reset its target may carry is not lost.
    Symlink,
    /// The path could not be inspected or read, for a reason other than "not there".
    Unreadable(io::ErrorKind),
}

/// What the record's path held at one read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Snapshot {
    Missing,
    Text(String),
    Held(Hold),
}

pub struct ClaudeUsageFile {
    path: PathBuf,
    retry_limit: u32,
    /// The hold the log last named, so a record that stays held is named once, not on every read.
    noted_hold: Mutex<Option<Hold>>,
    /// Asked first by every writer; `None` only for a file nothing writes through (a reader, a test).
    home: Option<Arc<HomeCheck>>,
}

impl ClaudeUsageFile {
    /// A file with no home check: for a reader or a test. A daemon that writes the record builds it with [`Self::guarded`].
    /// `retry_limit` is the transient-rename budget (`LOOM_TRANSIENT_FS_RETRY_LIMIT`).
    pub fn new(home: &Path, retry_limit: u32) -> Self {
        Self {
            path: CLAUDE_USAGE_REL.split('/').fold(home.to_path_buf(), |path, part| path.join(part)),
            retry_limit,
            noted_hold: Mutex::new(None),
            home: None,
        }
    }

    /// A file whose writers (`record`, `clear_if_resolved`, `clear`) ask `check` first and write nothing when it refuses.
    pub fn guarded(home: &Path, retry_limit: u32, check: Arc<HomeCheck>) -> Self {
        Self { home: Some(check), ..Self::new(home, retry_limit) }
    }

    /// The first statement of every writer: the home check, whose share lives as long as the returned value.
    fn admit(&self, stage: &'static str) -> Result<Option<HomeShare>, HomeRefusal> {
        self.home.as_ref().map(|check| check(stage)).transpose()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Reads the record. A held record is named once in the log (its kind only, never content), so a hold can be told from a real hit.
    pub fn read(&self) -> Snapshot {
        let snapshot = read_bounded(&self.path);
        if let Some(hold) = self.new_hold(&snapshot) {
            tracing::warn!(hold = ?hold, "[usage] the usage record cannot be read within bounds, so the account is treated as limited");
        }
        snapshot
    }

    /// The hold to name in the log: one that is not the one named last. A read that is not held forgets it, so the next hold is named again.
    fn new_hold(&self, snapshot: &Snapshot) -> Option<Hold> {
        let mut noted = self.noted_hold.lock().unwrap_or_else(PoisonError::into_inner);
        let held = match snapshot {
            Snapshot::Held(hold) => Some(hold.clone()),
            Snapshot::Missing | Snapshot::Text(_) => None,
        };
        if *noted == held {
            return None;
        }
        noted.clone_from(&held);
        held
    }

    /// Records a hit at `now_ms` (ms since the epoch), with the reset in seconds (`resetsAtSeconds`) when known, and returns the reset the record now holds
    /// (whole epoch seconds, an integer so it serialises as `1797336000`), `None` when it holds none. The record is written whole: the hit, then the merged reset, and nothing else of an earlier record.
    /// The merge never shortens a hold: a still-future earlier reset is kept, or replaced by a LATER new one (a hit with no reset, or a reset that is not a
    /// finite number, keeps it); a passed or unreadable earlier reset is dropped, so the new hit's own window governs. A reset (new or earlier) more than
    /// [`MAX_PLAUSIBLE_RESET_MS`] past `now_ms` is ignored, not clamped. `now_ms` beyond the ECMAScript time range is refused (`InvalidInput`), as `toISOString`
    /// throws on it. A record that exists but cannot be read, or is a symlink, is refused and nothing is written: starting from empty would drop a known reset.
    /// A directory, FIFO or oversize file in the way is replaced (a directory fails to).
    /// @decision c075805d — the merge is TS `recordClaudeRateLimit` after primary 71f33c042 and 002172660; do not restore the spread-over-old-record write.
    pub fn record(&self, now_ms: i64, resets_at_seconds: Option<f64>) -> Result<Option<i64>, RecordError> {
        let _home = self.admit(RECORD_STAGE).map_err(RecordError::HomeRefused)?;
        let hit_at = iso_in_range(now_ms).map_err(RecordError::Write)?;
        let _write = WRITE_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let snapshot = self.read();
        // A directory, other non-regular file or oversize file at the path is already a hold: the account is shut whatever this write does, so a failed
        // replacement is named `held` (and retried), never `write`.
        let blocked = matches!(snapshot, Snapshot::Held(Hold::NotRegular | Hold::Oversize));
        let prior = prior_reset(snapshot)?;
        let merged = merged_reset(prior, resets_at_seconds, now_ms as f64)
            .map(f64::trunc)
            .and_then(|ms| iso_in_range(ms as i64).ok().map(|iso| (ms, iso)));
        let mut state = Map::new();
        state.insert("lastRateLimitAt".to_owned(), Value::String(hit_at));
        if let Some((_, iso)) = &merged {
            state.insert("lastResetsAt".to_owned(), Value::String(iso.clone()));
        }
        let text = serde_json::to_string_pretty(&Value::Object(state)).map_err(|error| RecordError::Write(io::Error::other(error)))?;
        write_file_atomic(&self.path, text.as_bytes(), None, self.retry_limit).map_err(|error| {
            if blocked {
                RecordError::Unreadable(error)
            } else {
                RecordError::Write(error)
            }
        })?;
        Ok(merged.map(|(ms, _)| (ms / 1000.0).floor() as i64))
    }

    /// The compare-and-clear of a resume: drops the record only on positive proof that it holds nothing beyond the park being resumed, else keeps it (a
    /// wrongly kept record is a visible, human-clearable hold; a wrongly cleared one sends spawns into a capped account). `parked_cap_at` is the resuming
    /// session's own cap instant (ISO). A record that is held (unreadable, a link, oversize, not a regular file) is kept as `Held`. TS keeps a directory and a
    /// non-JSON oversize file too (`unparseable`); it would clear a followed Windows symlink, a FIFO (after blocking) and an oversize file of valid JSON. The human clear routes use [`Self::clear`], which is unconditional.
    /// @decision c075805d — TS `clearClaudeRateLimitIfResolved` after primary 991fc98c8 and 002172660; the held keep is a deliberate fail-closed deviation.
    pub fn clear_if_resolved(&self, now_ms: f64, parked_cap_at: Option<&str>, window_ms: f64) -> io::Result<ClearOutcome> {
        let _home = self.admit(CLEAR_STAGE).map_err(refused_clear)?;
        let _write = WRITE_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let reason = match self.read() {
            Snapshot::Missing => ClearReason::NoRecord,
            Snapshot::Held(_) => ClearReason::Held,
            Snapshot::Text(text) => resolve_clear(&text, now_ms, parked_cap_at, window_ms),
        };
        if reason.clears() {
            self.clear_locked()?;
        }
        Ok(ClearOutcome { cleared: reason.clears(), reason })
    }

    /// Removes the record, then a legacy temp file beside it, so every kind of record the account is held on can be cleared by the human. A missing file is
    /// fine; a FIFO, socket or other non-regular file is unlinked; a link (a Windows symlink or junction included) is removed itself, never what it points
    /// at; a directory is removed only when it is empty, and never recursively (a directory with contents is refused with an error that says so). The result
    /// is the record's: a legacy temp that cannot be removed is logged, not returned, since the record is what gates the account.
    /// @decision 4deac1f1 — the clear never follows a link and never empties a directory.
    pub fn clear(&self) -> io::Result<()> {
        let _home = self.admit(CLEAR_STAGE).map_err(refused_clear)?;
        let _write = WRITE_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        self.clear_locked()
    }

    fn clear_locked(&self) -> io::Result<()> {
        let legacy = {
            let mut name = self.path.clone().into_os_string();
            name.push(LEGACY_TMP_SUFFIX);
            PathBuf::from(name)
        };
        let record = remove_entry(&self.path);
        if let Err(error) = remove_entry(&legacy) {
            tracing::warn!(%error, "[usage] the legacy temp file beside the usage record could not be removed");
        }
        record
    }
}

/// Why a hit was not recorded. The two differ for spend: after a [`Self::Refused`] the record cannot be read (or is a link), which every reader
/// treats as the account being HELD, so the gate is already shut; after a [`Self::Write`] the old record, possibly none, stands and the gate is as open
/// as it was.
#[derive(Debug)]
pub enum RecordError {
    /// The existing record is a link: nothing was written, as starting over would drop the reset its target may carry. A link stays a link, so a retry
    /// changes nothing.
    Refused(io::Error),
    /// The existing record cannot be read right now (a Windows sharing violation clears): nothing was written, as starting over would drop a known
    /// reset. A caller may try once more; if it still cannot be read, the account is held. A directory or oversize file in the way whose replacement
    /// fails is classed here too (it is already a hold), so it is retried like a sharing violation.
    Unreadable(io::Error),
    /// The time is beyond the range of a time value, or the write failed.
    Write(io::Error),
    /// The home check refused: the home is not the one the daemon booted in. Nothing was read or written, so the record, possibly none, stands, and a swapped
    /// home's record is never forged. Not retried: a swapped home stays swapped.
    HomeRefused(HomeRefusal),
}

impl RecordError {
    pub fn kind(&self) -> io::ErrorKind {
        match self {
            Self::Refused(error) | Self::Unreadable(error) | Self::Write(error) => error.kind(),
            Self::HomeRefused(_) => io::ErrorKind::PermissionDenied,
        }
    }

    /// A bounded name for the event and the log: `"held"`, `"write"` or `"home"`.
    pub fn label(&self) -> &'static str {
        match self {
            Self::Refused(_) | Self::Unreadable(_) => "held",
            Self::Write(_) => "write",
            Self::HomeRefused(_) => "home",
        }
    }
}

impl std::fmt::Display for RecordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(error) | Self::Unreadable(error) | Self::Write(error) => error.fmt(f),
            Self::HomeRefused(refusal) => refusal.fmt(f),
        }
    }
}

/// Whether a clear's error is the home check's refusal (its text names the home, so a caller that shows errors to a client tells it apart).
pub fn is_home_refusal(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<HomeRefusal>())
}

/// A refused clear as the `io::Error` the clears answer with: nothing was removed, so the hold stands.
fn refused_clear(refusal: HomeRefusal) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, refusal)
}

impl std::error::Error for RecordError {}

/// The reset an earlier record holds (ms), if it has a usable one. A record whose file cannot be read, or is a link, is refused: starting over would drop a
/// known reset (a link's target may carry one). A directory, FIFO or oversize file is replaced, which loses nothing that can be read.
fn prior_reset(snapshot: Snapshot) -> Result<Option<f64>, RecordError> {
    match snapshot {
        Snapshot::Text(text) => Ok(match serde_json::from_str(&text) {
            Ok(Value::Object(members)) => match stamp(members.get("lastResetsAt")) {
                Stamp::At(ms) => Some(ms),
                Stamp::Absent | Stamp::Unusable => None,
            },
            _ => None,
        }),
        Snapshot::Missing | Snapshot::Held(Hold::NotRegular | Hold::Oversize) => Ok(None),
        Snapshot::Held(Hold::Symlink) => {
            Err(RecordError::Refused(io::Error::other("the usage record is a link, so it is not overwritten")))
        }
        Snapshot::Held(Hold::Unreadable(kind)) => {
            Err(RecordError::Unreadable(io::Error::new(kind, "the usage record cannot be read, so it is not overwritten")))
        }
    }
}

/// The reset a new hit stores (ms): the later of a still-future earlier reset and the new one, else the new one; a reset beyond the ceiling is ignored first.
fn merged_reset(prior: Option<f64>, new_seconds: Option<f64>, now_ms: f64) -> Option<f64> {
    let ceiling = now_ms + MAX_PLAUSIBLE_RESET_MS;
    let live = prior.filter(|ms| *ms <= ceiling && *ms > now_ms);
    let new = new_seconds.filter(|seconds| seconds.is_finite()).map(|seconds| seconds * 1000.0).filter(|ms| *ms <= ceiling);
    match live {
        Some(live) => Some(new.map_or(live, |new| live.max(new))),
        None => new,
    }
}

/// `new Date(ms).toISOString()` for a time value in the ECMAScript range (`InvalidInput` beyond it, as the `RangeError` there).
fn iso_in_range(ms: i64) -> io::Result<String> {
    if ms.unsigned_abs() > TIME_RANGE_MS as u64 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "the time is beyond the range of a time value"));
    }
    Ok(iso_from_millis(ms))
}

fn remove_entry(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(meta) if meta.is_dir() => fs::remove_dir(path).map_err(|error| {
            let has_contents = fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_some());
            if has_contents {
                io::Error::other("the usage record is a directory with contents and is not removed: remove it by hand")
            } else {
                error
            }
        }),
        Ok(meta) => match fs::remove_file(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            // A Windows directory link is a link to delete as a directory; `remove_dir` removes the link itself, never its target.
            Err(_) if meta.file_type().is_symlink() => fs::remove_dir(path),
            other => other,
        },
    }
}

/// Windows: a symlink, junction or other link at the path, which could resolve to a named pipe that a read blocks on. `std` reports a pipe as a regular
/// file, so the link itself is what is refused. `is_symlink` holds every name-surrogate reparse tag (symlinks, junctions/mount points, WSL `LX_SYMLINK` and WCI links), so a cloud-file placeholder or a
/// deduplicated file (also reparse points) is read normally. A dangling link is held too.
#[cfg(windows)]
fn is_link(path: &Path) -> io::Result<bool> {
    Ok(fs::symlink_metadata(path)?.file_type().is_symlink())
}

#[cfg(not(windows))]
fn is_link(_: &Path) -> io::Result<bool> {
    Ok(false)
}

fn read_bounded(path: &Path) -> Snapshot {
    match is_link(path) {
        Ok(true) => return Snapshot::Held(Hold::Symlink),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Snapshot::Missing,
        Err(error) => return Snapshot::Held(Hold::Unreadable(error.kind())),
        Ok(false) => {}
    }
    match fs::metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Snapshot::Missing,
        Err(error) => return Snapshot::Held(Hold::Unreadable(error.kind())),
        Ok(meta) if !meta.is_file() => return Snapshot::Held(Hold::NotRegular),
        Ok(meta) if meta.len() > MAX_RECORD_BYTES => return Snapshot::Held(Hold::Oversize),
        Ok(_) => {}
    }
    let mut file = match open_nonblocking(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Snapshot::Missing,
        Err(error) => return Snapshot::Held(Hold::Unreadable(error.kind())),
    };
    // The path may have been swapped for a FIFO or a bigger file between the check above and the open: judge the handle that was opened.
    match file.metadata() {
        Ok(meta) if !meta.is_file() => return Snapshot::Held(Hold::NotRegular),
        Ok(meta) if meta.len() > MAX_RECORD_BYTES => return Snapshot::Held(Hold::Oversize),
        Ok(_) => {}
        Err(error) => return Snapshot::Held(Hold::Unreadable(error.kind())),
    }
    let mut bytes = Vec::new();
    if let Err(error) = (&mut file).take(MAX_RECORD_BYTES + 1).read_to_end(&mut bytes) {
        return Snapshot::Held(Hold::Unreadable(error.kind()));
    }
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Snapshot::Held(Hold::Oversize);
    }
    Snapshot::Text(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(unix)]
fn open_nonblocking(path: &Path) -> io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(path)
}

#[cfg(not(unix))]
fn open_nonblocking(path: &Path) -> io::Result<fs::File> {
    OpenOptions::new().read(true).open(path)
}

/// What a time member of the record says.
#[derive(Debug, PartialEq)]
enum Stamp {
    /// Falsy in JS: missing, null, false, 0 or an empty string.
    Absent,
    /// Truthy but not a time `new Date(x)` gives a number for (`NaN` there).
    Unusable,
    At(f64),
}

/// Time members follow `new Date(x)`: `parse_iso_ms` for strings and a finite number as epoch milliseconds; the forms it does not read are its named
/// gaps (a date-time with no offset, which Node reads as local time, and the legacy spellings), plus `true`, an array and an object, which read as
/// unusable. Measured against Node: judge/runs/582f6763/node-date-measure.txt.
///
/// Where a gap leaves Rust and Node disagreeing, the direction differs by member: a HIT string Rust cannot parse but Node can reads as no hit here,
/// so the account is NOT limited (fails OPEN); a RESET of `true` (Node: 1 ms, long past, so clear) reads as unusable here and falls to the recency
/// window (fails CLOSED when the hit is recent). Neither is reachable from this daemon's own writes: [`ClaudeUsageFile::record`] takes numeric
/// instants and formats them as `toISOString` does, so the only way to such a record is a file a human or another tool put there.
fn stamp(member: Option<&Value>) -> Stamp {
    match member {
        None | Some(Value::Null | Value::Bool(false)) => Stamp::Absent,
        Some(Value::String(text)) if text.is_empty() => Stamp::Absent,
        Some(Value::String(text)) => parse_iso_ms(text).map_or(Stamp::Unusable, Stamp::At),
        Some(Value::Number(number)) => match number.as_f64() {
            Some(0.0) => Stamp::Absent,
            Some(ms) if ms.trunc().abs() <= TIME_RANGE_MS => Stamp::At(ms.trunc()),
            _ => Stamp::Unusable,
        },
        Some(_) => Stamp::Unusable,
    }
}

/// The hit and the reset of a record's text, or `None` when the text is not a JSON object.
fn stamps(text: &str) -> Option<(Stamp, Stamp)> {
    let Ok(Value::Object(state)) = serde_json::from_str::<Value>(text) else { return None };
    Some((stamp(state.get("lastRateLimitAt")), stamp(state.get("lastResetsAt"))))
}

/// The reset that BINDS the record, or `None` when the record's reset must not decide anything: none, unusable, or STALE (the hit is strictly newer than
/// it, so the hit is a later cap that carries no reset of its own and its window governs). An unusable hit leaves the reset binding.
/// @decision c075805d — TS `bindingReset` (primary 71f33c042): every reader and the compare-and-clear share this one rule.
fn binding_reset(hit: &Stamp, reset: &Stamp) -> Option<f64> {
    let Stamp::At(reset) = reset else { return None };
    match hit {
        Stamp::At(hit) if hit > reset => None,
        _ => Some(*reset),
    }
}

/// Where a record holds the account until, and with which boundary: a reset holds through its own instant (`<=`), a window ends at its instant (`<`).
struct HeldUntil {
    at: f64,
    via_reset: bool,
}

impl HeldUntil {
    fn holds(&self, now_ms: f64) -> bool {
        if self.via_reset {
            now_ms <= self.at
        } else {
            now_ms < self.at
        }
    }
}

/// The ONE boundary every reader shares: held until max(binding reset, hit + window). The max matters when a no-reset hit was merged under an earlier future
/// reset: that reset alone would release the account while the new hit's own window still runs. `None` when there is no hit; an unusable hit leaves a binding
/// reset deciding alone.
/// @decision c075805d — TS `limitedUntil` (primary 002172660): a shorter reset never releases a hit's window.
fn limited_until(hit: &Stamp, reset: &Stamp, window_ms: f64) -> Option<HeldUntil> {
    let binding = binding_reset(hit, reset);
    match hit {
        Stamp::Absent => None,
        Stamp::Unusable => binding.map(|at| HeldUntil { at, via_reset: true }),
        Stamp::At(hit) => {
            let window_end = hit + window_ms;
            match binding {
                Some(reset) if reset >= window_end => Some(HeldUntil { at: reset, via_reset: true }),
                _ => Some(HeldUntil { at: window_end, via_reset: false }),
            }
        }
    }
}

/// The predicate over the record's text. A missing, malformed or non-object record is not limited.
pub fn near_usage_limit(text: &str, now_ms: f64, window_ms: f64) -> bool {
    let Some((hit, reset)) = stamps(text) else { return false };
    limited_until(&hit, &reset, window_ms).is_some_and(|until| until.holds(now_ms))
}

/// The instant the limit is expected to clear. `None` exactly when [`near_usage_limit`] is false.
fn retry_after_of(text: &str, now_ms: f64, window_ms: f64) -> Option<f64> {
    let (hit, reset) = stamps(text)?;
    limited_until(&hit, &reset, window_ms).filter(|until| until.holds(now_ms)).map(|until| until.at)
}

/// Why a compare-and-clear cleared or kept the record. A bounded set, safe to log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClearReason {
    NoRecord,
    ResetPassed,
    HitNotNewer,
    ResetInFuture,
    WindowAhead,
    NewerHit,
    Unparseable,
    ParkInstantUnknown,
    /// The record is held (see [`Hold`]): it cannot be read, so it is not cleared.
    Held,
}

impl ClearReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoRecord => "no-record",
            Self::ResetPassed => "reset-passed",
            Self::HitNotNewer => "hit-not-newer",
            Self::ResetInFuture => "reset-in-future",
            Self::WindowAhead => "window-ahead",
            Self::NewerHit => "newer-hit",
            Self::Unparseable => "unparseable",
            Self::ParkInstantUnknown => "park-instant-unknown",
            Self::Held => "held",
        }
    }

    fn clears(self) -> bool {
        matches!(self, Self::ResetPassed | Self::HitNotNewer)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClearOutcome {
    pub cleared: bool,
    pub reason: ClearReason,
}

/// A member read as TS's `typeof x === "string" ? new Date(x).getTime() : NaN`: only a string counts, a number is NaN.
fn string_ms(member: Option<&Value>) -> Option<f64> {
    member.and_then(Value::as_str).and_then(parse_iso_ms)
}

/// The compare-and-clear decision over a readable record's text (see [`ClaudeUsageFile::clear_if_resolved`]).
fn resolve_clear(text: &str, now_ms: f64, parked_cap_at: Option<&str>, window_ms: f64) -> ClearReason {
    let Ok(Value::Object(state)) = serde_json::from_str::<Value>(text) else { return ClearReason::Unparseable };
    let hit_member = state.get("lastRateLimitAt");
    let cap_ms = parked_cap_at.filter(|cap| !cap.is_empty()).and_then(parse_iso_ms);
    if let Some(reset_member) = state.get("lastResetsAt") {
        let Some(reset_ms) = string_ms(Some(reset_member)) else { return ClearReason::Unparseable };
        if let Some(binding) = binding_reset(&stamp(hit_member), &Stamp::At(reset_ms)) {
            if binding > now_ms {
                return ClearReason::ResetInFuture;
            }
            let hit_ms = string_ms(hit_member);
            let foreign_hit = hit_ms.is_some_and(|hit| cap_ms.is_none_or(|cap| hit > cap + OWN_HIT_SLACK_MS));
            if foreign_hit && hit_ms.is_some_and(|hit| hit + window_ms > now_ms) {
                return ClearReason::WindowAhead;
            }
            return ClearReason::ResetPassed;
        }
    }
    let Some(hit_ms) = string_ms(hit_member) else { return ClearReason::Unparseable };
    let Some(cap_ms) = cap_ms else { return ClearReason::ParkInstantUnknown };
    if hit_ms > cap_ms + OWN_HIT_SLACK_MS {
        ClearReason::NewerHit
    } else {
        ClearReason::HitNotNewer
    }
}

/// `isUsageHoldArmed`'s second arm: a record that is not a JSON object (or array) is armed, so that a corrupt file can still be cleared from the UI.
fn is_unusable_record(text: &str) -> bool {
    !matches!(serde_json::from_str::<Value>(text), Ok(Value::Object(_) | Value::Array(_)))
}

impl Snapshot {
    /// Whether the account is near its limit at `now_ms`. A held record is: the answer cannot be had, and a resume is the spend.
    pub fn is_limited(&self, now_ms: f64, window_ms: f64) -> bool {
        match self {
            Self::Missing => false,
            Self::Held(_) => true,
            Self::Text(text) => near_usage_limit(text, now_ms, window_ms),
        }
    }

    /// The retry-after instant (ms since the epoch). A held record has none: nothing says when it clears.
    pub fn retry_after_ms(&self, now_ms: f64, window_ms: f64) -> Option<f64> {
        match self {
            Self::Missing | Self::Held(_) => None,
            Self::Text(text) => retry_after_of(text, now_ms, window_ms),
        }
    }

    /// Whether the record carries a hit: TS `readClaudeUsageState().lastRateLimitAt != null`, what the human clear calls "a latch was armed". A held record
    /// counts (clearing it lifts a real hold); a record that is not an object, or has no hit, does not.
    pub fn has_hit(&self) -> bool {
        match self {
            Self::Missing => false,
            Self::Held(_) => true,
            Self::Text(text) => {
                serde_json::from_str::<Value>(text).is_ok_and(|state| state.get("lastRateLimitAt").is_some_and(|hit| !hit.is_null()))
            }
        }
    }

    /// Whether the global hold is armed: limited, or a record that exists but is held or unusable (so the clear control stays visible).
    pub fn is_hold_armed(&self, now_ms: f64, window_ms: f64) -> bool {
        match self {
            Self::Missing => false,
            Self::Held(_) => true,
            Self::Text(text) => near_usage_limit(text, now_ms, window_ms) || is_unusable_record(text),
        }
    }
}

#[cfg(test)]
mod tests;
