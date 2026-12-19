//! `<home>/last-shutdown.json`: the one record of why the daemon last stopped, so a stop that was asked for can be told from a crash. The write never
//! fails the stop; the read deletes the file whatever it holds.
//! @decision 42cf3944 — write it before the drain and never let it fail the stop; read it once per boot and delete it before looking inside.

#![allow(clippy::disallowed_methods, reason = "every filesystem call here runs on the blocking pool, never on the async runtime")]

use std::collections::BTreeMap;
use std::io::Write;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::{json, Value};
use tokio::task::JoinHandle;

pub const FILE_NAME: &str = "last-shutdown.json";

/// The OS signals a stop is recorded for, by the names Node gives them. Any other reason is an intentional stop.
pub const HANDLED_SIGNALS: [&str; 3] = ["SIGINT", "SIGTERM", "SIGHUP"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Signal,
    Intentional,
}

impl Kind {
    pub fn of(reason: &str) -> Self {
        if HANDLED_SIGNALS.contains(&reason) {
            Self::Signal
        } else {
            Self::Intentional
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Signal => "signal",
            Self::Intentional => "intentional",
        }
    }

    fn parse(name: &str) -> Option<Self> {
        [Self::Signal, Self::Intentional].into_iter().find(|kind| kind.name() == name)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Marker {
    pub kind: Kind,
    pub detail: String,
    pub signal: Option<String>,
    pub at: String,
    pub pid: u32,
}

impl Marker {
    pub fn for_stop(reason: &str, pid: u32, at: String) -> Self {
        let kind = Kind::of(reason);
        Self { kind, detail: reason.to_owned(), signal: (kind == Kind::Signal).then(|| reason.to_owned()), at, pid }
    }

    fn to_text(&self) -> String {
        let record = json!({ "reason": self.kind.name(), "detail": self.detail, "signal": self.signal, "at": self.at, "pid": self.pid });
        format!("{}\n", serde_json::to_string_pretty(&record).unwrap_or_default())
    }

    /// A field of the wrong type reads as its empty value; an unknown kind is no marker.
    fn from_text(text: &str) -> Option<Self> {
        let record: Value = serde_json::from_str(text).ok()?;
        let text_of = |key: &str| record.get(key).and_then(Value::as_str).map(str::to_owned);
        Some(Self {
            kind: Kind::parse(record.get("reason")?.as_str()?)?,
            detail: text_of("detail").unwrap_or_default(),
            signal: text_of("signal"),
            at: text_of("at").unwrap_or_default(),
            pid: record.get("pid").and_then(Value::as_u64).and_then(|pid| u32::try_from(pid).ok()).unwrap_or(0),
        })
    }
}

/// The newest ticket that has written each marker file. Every touch of the file runs on the blocking pool with this lock held, so one thing at a time
/// changes it, and a job that was abandoned (a timed-out write, a boot dropped mid-read) and runs late can see that something newer got there first.
/// @decision 42cf3944 — a write or delete must never reach the file after a newer request's, and the file is never half written.
static NEWEST: Mutex<BTreeMap<PathBuf, u64>> = Mutex::new(BTreeMap::new());

static TICKETS: AtomicU64 = AtomicU64::new(0);

/// Tickets are taken in the order the work is asked for, which is the order the newest-wins rule follows.
fn next_ticket() -> u64 {
    TICKETS.fetch_add(1, Ordering::SeqCst) + 1
}

fn newest() -> MutexGuard<'static, BTreeMap<PathBuf, u64>> {
    NEWEST.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whether the home may still be written into, asked inside the write's own blocking job, under the file lock, before any filesystem call (the
/// directory creation included). `Err` is why not; a guard that panics refuses too.
pub type Guard = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

#[cfg(test)]
pub(crate) fn allow_all() -> Guard {
    Arc::new(|| Ok(()))
}

fn refusal(guard: &Guard) -> Option<String> {
    match std::panic::catch_unwind(AssertUnwindSafe(|| guard())) {
        Ok(Ok(())) => None,
        Ok(Err(why)) => Some(why),
        Err(_) => Some("[shutdown] the home pin could not be checked".to_owned()),
    }
}

/// Replaces the file with `text` unless a newer ticket has already written it or the guard refuses. The text goes to a temp file beside it first, then
/// is renamed over it, so the file is always one whole record and a link planted at the file is replaced, never written through.
/// @decision 070dec1a — no filesystem call before the guard; a refusal writes nothing and only logs. The window between the guard and the rename
/// inside this one job is not closed (as in the TS twin).
fn store(home: &Path, ticket: u64, text: &str, detail: &str, guard: &Guard) {
    let path = home.join(FILE_NAME);
    let mut newest = newest();
    if newest.get(&path).is_some_and(|&seen| seen > ticket) {
        return;
    }
    if let Some(why) = refusal(guard) {
        tracing::warn!("{why} (shutdown marker NOT written: {detail})");
        return;
    }
    newest.insert(path.clone(), ticket);
    // @decision 070dec1a — the temp file is created exclusively under a name no earlier write used: a link planted at the name makes the creation
    // fail, and the marker is then not written (fail-safe), never written through the link.
    let replaced = std::fs::create_dir_all(home).and_then(|()| {
        let temp = home.join(format!("{FILE_NAME}.{}.{ticket}.tmp", std::process::id()));
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        let renamed = file.write_all(text.as_bytes());
        drop(file);
        let renamed = renamed.and_then(|()| std::fs::rename(&temp, &path));
        if renamed.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        renamed
    });
    if let Err(error) = replaced {
        tracing::warn!(%error, "[shutdown] the last-shutdown marker could not be written");
    }
}

/// Reads and deletes the file unless a newer ticket got there first. `guard` is asked under the file lock, after the ticket check and before any
/// filesystem call, like `store`'s, so its answer is the one the delete acts on; a refusal leaves the file where it is.
/// @decision 070dec1a — never ask the guard before the lock is taken.
fn take<E>(path: &Path, ticket: u64, guard: impl FnOnce() -> Result<(), E>) -> Result<Option<Marker>, E> {
    let mut newest = newest();
    if newest.get(path).is_some_and(|&seen| seen > ticket) {
        return Ok(None);
    }
    guard()?;
    newest.insert(path.to_owned(), ticket);
    let Ok(bytes) = std::fs::read(path) else { return Ok(None) };
    let _ = std::fs::remove_file(path);
    drop(newest);
    Ok(Marker::from_text(&String::from_utf8_lossy(&bytes)))
}

fn submit(home: &Path, marker: &Marker, guard: Guard) -> JoinHandle<()> {
    let (home, ticket, text, detail) = (home.to_owned(), next_ticket(), marker.to_text(), marker.detail.clone());
    tokio::task::spawn_blocking(move || store(&home, ticket, &text, &detail, &guard))
}

/// Writes the marker, replacing any earlier one, unless `guard` refuses (then nothing is written and the refusal is logged). A failure is logged and
/// swallowed: nothing may hold up a stop. A caller that stops waiting leaves the write running on the blocking pool; it still lands whole, and never
/// over a newer record.
pub async fn write_guarded(home: &Path, marker: &Marker, guard: Guard) {
    if let Err(error) = submit(home, marker, guard).await {
        tracing::warn!(%error, "[shutdown] the last-shutdown marker write did not finish");
    }
}

/// `write_guarded` for a home nothing can have swapped (a test's own temp home). Not in a production build: every real write is guarded.
#[cfg(test)]
pub(crate) async fn write(home: &Path, marker: &Marker) {
    write_guarded(home, marker, allow_all()).await;
}

/// The blocking, guarded read-and-delete the boot runs. The ticket is taken now, when the work is asked for, not when the job runs; `guard` is asked
/// inside the job under the file lock (see `take`).
pub(crate) fn read_and_clear_job<E>(
    home: &Path,
    guard: impl FnOnce() -> Result<(), E> + Send + 'static,
) -> impl FnOnce() -> Result<Option<Marker>, E> + Send + 'static {
    let (path, ticket) = (home.join(FILE_NAME), next_ticket());
    move || take(&path, ticket, guard)
}

/// Reads the marker and deletes the file in the same call, before looking at what it holds, so no record outlives the boot it was meant for. A read
/// that runs after a newer stop has written leaves that record alone.
/// UNGUARDED: it asks nothing about the home, so it is for a home nothing can have swapped (the tests'). It is `pub` only because the integration
/// tests (`tests/boot_order.rs`) cannot see a `cfg(test)` item and the crate has no test-support feature; production code must use `read_and_clear_job`.
pub async fn read_and_clear(home: &Path) -> Option<Marker> {
    let job = read_and_clear_job(home, || Ok::<(), std::convert::Infallible>(()));
    tokio::task::spawn_blocking(job).await.ok().and_then(Result::ok).flatten()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    struct Home(PathBuf);

    impl Home {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("loom-marker-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn file(&self) -> PathBuf {
            self.0.join(FILE_NAME)
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const AT: &str = "2026-12-06T10:00:00.123Z";

    #[test]
    fn a_reason_that_is_not_a_signal_name_is_an_intentional_stop_with_no_signal() {
        let route = Marker::for_stop("POST /internal/shutdown", 7, AT.into());
        assert_eq!((route.kind, route.detail.as_str(), route.signal), (Kind::Intentional, "POST /internal/shutdown", None));
        for name in ["SIGINT", "SIGTERM", "SIGHUP"] {
            let signal = Marker::for_stop(name, 7, AT.into());
            assert_eq!((signal.kind, signal.detail.as_str(), signal.signal.as_deref()), (Kind::Signal, name, Some(name)));
        }
        assert_eq!(Kind::of("SIGUSR1"), Kind::Intentional);
    }

    #[test]
    fn the_record_is_five_fields_in_order_pretty_printed_with_a_closing_newline() {
        let text = Marker::for_stop("POST /internal/shutdown", 4321, AT.into()).to_text();
        assert_eq!(
            text,
            "{\n  \"reason\": \"intentional\",\n  \"detail\": \"POST /internal/shutdown\",\n  \"signal\": null,\n  \"at\": \"2026-12-06T10:00:00.123Z\",\n  \"pid\": 4321\n}\n"
        );
        let signal = Marker::for_stop("SIGTERM", 1, AT.into()).to_text();
        assert!(signal.contains("\"reason\": \"signal\"") && signal.contains("\"signal\": \"SIGTERM\""), "{signal}");
    }

    #[tokio::test]
    async fn a_written_marker_is_read_back_whole_and_the_file_is_gone() {
        let home = Home::new("roundtrip");
        let marker = Marker::for_stop("SIGHUP", 99, AT.into());
        write(&home.0, &marker).await;
        assert!(home.file().is_file());
        assert_eq!(read_and_clear(&home.0).await, Some(marker));
        assert!(!home.file().exists());
        assert_eq!(read_and_clear(&home.0).await, None);
    }

    #[tokio::test]
    async fn a_second_write_replaces_the_first_and_makes_a_missing_home() {
        let home = Home::new("replace");
        let nested = home.0.join("not").join("yet");
        write(&nested, &Marker::for_stop("SIGINT", 1, AT.into())).await;
        write(&nested, &Marker::for_stop("POST /internal/shutdown", 2, AT.into())).await;
        let read = read_and_clear(&nested).await.unwrap();
        assert_eq!((read.kind, read.pid), (Kind::Intentional, 2));
    }

    fn text_for(pid: u32) -> String {
        Marker::for_stop("SIGTERM", pid, AT.into()).to_text()
    }

    #[test]
    fn a_write_that_runs_late_never_replaces_a_newer_record() {
        let home = Home::new("late");
        let (older, newer) = (next_ticket(), next_ticket());
        put(&home.0, newer, &text_for(2));
        put(&home.0, older, &text_for(1));
        let kept = Marker::from_text(&std::fs::read_to_string(home.file()).unwrap()).unwrap();
        assert_eq!(kept.pid, 2);
    }

    /// The jobs wait on the file's lock on the blocking pool, so which one the pool starts first is not up to the test.
    #[tokio::test(flavor = "multi_thread")]
    async fn writes_waiting_behind_a_busy_file_leave_the_newest_whatever_order_the_pool_runs_them_in() {
        for round in 0..20 {
            let home = Home::new(&format!("queued-{round}"));
            let busy = newest();
            let jobs: Vec<_> = (1..=8).map(|pid| submit(&home.0, &Marker::for_stop("SIGTERM", pid, AT.into()), allow_all())).collect();
            drop(busy);
            for job in jobs {
                job.await.unwrap();
            }
            assert_eq!(read_and_clear(&home.0).await.unwrap().pid, 8, "round {round}");
        }
    }

    #[test]
    fn a_reader_never_sees_half_a_record_while_writers_replace_it() {
        let home = Home::new("whole");
        put(&home.0, next_ticket(), &text_for(0));
        let mut reads = 0_u32;
        std::thread::scope(|scope| {
            let writers: Vec<_> = (1..=4)
                .map(|pid| {
                    let home = &home;
                    scope.spawn(move || {
                        for _ in 0..300 {
                            put(&home.0, next_ticket(), &text_for(pid));
                        }
                    })
                })
                .collect();
            while !writers.iter().all(|writer| writer.is_finished()) {
                if let Ok(text) = std::fs::read_to_string(home.file()) {
                    reads += 1;
                    assert!(Marker::from_text(&text).is_some(), "a reader saw {text:?}");
                }
            }
            for writer in writers {
                writer.join().unwrap();
            }
        });
        assert!(reads > 0, "the reader never saw the file");
    }

    #[test]
    fn a_read_that_runs_after_a_newer_write_leaves_that_record_alone() {
        let home = Home::new("orphan");
        let (read, write) = (next_ticket(), next_ticket());
        put(&home.0, write, &text_for(3));
        assert_eq!(taken(&home.file(), read), None);
        assert!(home.file().is_file(), "an abandoned boot read deleted a newer stop's record");
        assert_eq!(taken(&home.file(), next_ticket()).map(|marker| marker.pid), Some(3));
    }

    /// `take` with a guard that always agrees: the tests' home is nothing's swapped.
    fn taken(path: &Path, ticket: u64) -> Option<Marker> {
        take(path, ticket, || Ok::<(), std::convert::Infallible>(())).unwrap_or_else(|never| match never {})
    }

    #[test]
    fn the_guard_is_asked_under_the_file_lock_before_anything_is_read() {
        let home = Home::new("guard-in-lock");
        std::fs::write(home.file(), text_for(5)).unwrap();
        let (asked_under_lock, file) = (Arc::new(std::sync::atomic::AtomicBool::new(false)), home.file());
        let seen = asked_under_lock.clone();
        let job = read_and_clear_job(&home.0, move || {
            seen.store(matches!(NEWEST.try_lock(), Err(std::sync::TryLockError::WouldBlock)), Ordering::SeqCst);
            assert!(file.is_file(), "the file was touched before the guard answered");
            Ok::<(), ()>(())
        });
        assert_eq!(job().map(|marker| marker.map(|m| m.pid)), Ok(Some(5)));
        assert!(asked_under_lock.load(Ordering::SeqCst), "the guard was asked outside the file lock");
    }

    #[test]
    fn a_refusing_guard_leaves_the_marker_where_it_is() {
        let home = Home::new("guard-refuses");
        std::fs::write(home.file(), text_for(6)).unwrap();
        let job = read_and_clear_job(&home.0, || Err("swapped"));
        assert_eq!(job(), Err("swapped"));
        assert!(home.file().is_file(), "a refused read deleted the marker");
    }

    #[test]
    fn a_read_older_than_a_newer_ticket_returns_before_the_guard_is_asked() {
        let home = Home::new("guard-newer");
        std::fs::write(home.file(), text_for(7)).unwrap();
        let job = read_and_clear_job(&home.0, || -> Result<(), ()> { unreachable!("the guard was asked after a newer ticket") });
        newest().insert(home.file(), u64::MAX);
        assert_eq!(job(), Ok(None));
        assert!(home.file().is_file());
    }

    #[test]
    fn a_write_that_runs_after_a_newer_read_leaves_no_record() {
        let home = Home::new("older-write");
        let (write, read) = (next_ticket(), next_ticket());
        assert_eq!(taken(&home.file(), read), None);
        put(&home.0, write, &text_for(4));
        assert!(!home.file().exists(), "a write older than the boot's read brought a stale record back");
    }

    #[tokio::test]
    async fn the_boot_deletes_a_record_it_cannot_use_and_reports_none() {
        let home = Home::new("unusable");
        let unusable = [
            ("corrupt", "{not json".to_owned()),
            ("an unknown kind", json!({ "reason": "bogus", "detail": "x", "signal": null, "at": "", "pid": 1 }).to_string()),
            ("a missing kind", json!({ "detail": "x" }).to_string()),
            ("a kind that is not text", json!({ "reason": 5 }).to_string()),
            ("not an object", "[1]".to_owned()),
            ("a null", "null".to_owned()),
            ("empty", String::new()),
        ];
        for (what, content) in unusable {
            std::fs::write(home.file(), content).unwrap();
            assert_eq!(read_and_clear(&home.0).await, None, "{what}");
            assert!(!home.file().exists(), "{what} was left behind");
        }
    }

    #[tokio::test]
    async fn the_boot_deletes_a_valid_signal_record_and_reads_it() {
        let home = Home::new("signal");
        let planted = json!({ "reason": "signal", "detail": "SIGTERM", "signal": "SIGTERM", "at": AT, "pid": 1 });
        std::fs::write(home.file(), planted.to_string()).unwrap();
        let read = read_and_clear(&home.0).await.unwrap();
        assert_eq!((read.kind, read.signal.as_deref(), read.pid), (Kind::Signal, Some("SIGTERM"), 1));
        assert!(!home.file().exists());
    }

    #[tokio::test]
    async fn a_field_of_the_wrong_type_reads_as_empty_and_a_record_that_is_not_text_is_still_deleted() {
        let home = Home::new("coerce");
        let odd = json!({ "reason": "intentional", "detail": 5, "signal": 7, "at": [], "pid": "1" });
        std::fs::write(home.file(), odd.to_string()).unwrap();
        let read = read_and_clear(&home.0).await.unwrap();
        assert_eq!((read.detail.as_str(), read.signal, read.at.as_str(), read.pid), ("", None, "", 0));
        std::fs::write(home.file(), [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(read_and_clear(&home.0).await, None);
        assert!(!home.file().exists());
    }

    #[tokio::test]
    async fn a_directory_in_the_marker_slot_is_no_marker_and_a_failed_write_is_swallowed() {
        let home = Home::new("blocked");
        std::fs::create_dir(home.file()).unwrap();
        write(&home.0, &Marker::for_stop("SIGINT", 1, AT.into())).await;
        assert_eq!(read_and_clear(&home.0).await, None);
        assert!(home.file().is_dir());
    }

    fn put(home: &Path, ticket: u64, text: &str) {
        store(home, ticket, text, "test", &allow_all());
    }

    fn refusing() -> Guard {
        Arc::new(|| Err("[boot] REFUSING to start: test.".to_owned()))
    }

    /// The guard comes before the directory creation, so a refused write leaves nothing, not even the directory.
    #[tokio::test]
    async fn a_refused_write_touches_no_filesystem_entry_not_even_the_directory() {
        let home = Home::new("refused");
        let missing = home.0.join("not-yet");
        write_guarded(&missing, &Marker::for_stop("SIGTERM", 1, AT.into()), refusing()).await;
        assert!(!missing.exists(), "the directory was created before the guard was asked");
        write_guarded(&home.0, &Marker::for_stop("SIGTERM", 1, AT.into()), refusing()).await;
        assert!(std::fs::read_dir(&home.0).unwrap().next().is_none(), "a refused write left a file");
    }

    #[tokio::test]
    async fn a_guard_that_panics_refuses_and_a_later_write_still_lands() {
        let home = Home::new("panics");
        write_guarded(
            &home.0,
            &Marker::for_stop("SIGTERM", 1, AT.into()),
            Arc::new(|| -> Result<(), String> { panic!("the pin could not be read") }),
        )
        .await;
        assert!(!home.file().exists(), "a guard that panicked let the write through");
        write(&home.0, &Marker::for_stop("SIGHUP", 2, AT.into())).await;
        assert_eq!(read_and_clear(&home.0).await.unwrap().signal.as_deref(), Some("SIGHUP"));
    }

    /// The guard is asked inside the write's own job, under the file lock, not when the write is requested: a swap that lands between the two is seen.
    #[tokio::test]
    #[allow(
        clippy::await_holding_lock,
        reason = "the test holds the file lock on purpose while the write is queued behind it, on a current-thread runtime"
    )]
    async fn the_guard_is_asked_when_the_write_runs_not_when_it_is_requested() {
        let home = Home::new("late-guard");
        let swapped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let guard: Guard = {
            let swapped = swapped.clone();
            Arc::new(move || if swapped.load(Ordering::SeqCst) { Err("swapped".to_owned()) } else { Ok(()) })
        };
        let lock = newest();
        // `submit` returns once the job is queued behind the lock the test holds: that is the "submitted" signal.
        let writing = submit(&home.0, &Marker::for_stop("SIGTERM", 1, AT.into()), guard);
        swapped.store(true, Ordering::SeqCst);
        drop(lock);
        writing.await.unwrap();
        assert!(!home.file().exists(), "the verdict was taken before the swap and acted on after it");
    }

    /// A link planted at the marker's name is replaced, never written through (the rename, not an in-place write).
    #[tokio::test]
    async fn a_hard_link_planted_at_the_marker_is_replaced_and_its_target_is_left_alone() {
        let home = Home::new("planted");
        let outside = home.0.join("outside.txt");
        std::fs::write(&outside, "outside").unwrap();
        std::fs::hard_link(&outside, home.file()).unwrap();
        write(&home.0, &Marker::for_stop("SIGTERM", 1, AT.into())).await;
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "outside", "the write went through the planted link");
        assert_eq!(read_and_clear(&home.0).await.unwrap().signal.as_deref(), Some("SIGTERM"));
    }

    /// The temp file is created exclusively: a link planted at the name this write would use makes the write refuse, and nothing is written through it.
    /// A link at the old fixed temp name is not used at all.
    #[test]
    fn a_hard_link_planted_at_the_temp_name_is_never_written_through() {
        let home = Home::new("planted-temp");
        let outside = home.0.join("outside.txt");
        std::fs::write(&outside, "outside").unwrap();
        std::fs::hard_link(&outside, home.0.join(format!("{FILE_NAME}.tmp"))).unwrap();
        put(&home.0, next_ticket(), &text_for(1));
        assert!(home.file().is_file(), "a link at the old fixed temp name stopped the write");
        let ticket = next_ticket();
        std::fs::remove_file(home.file()).unwrap();
        std::fs::hard_link(&outside, home.0.join(format!("{FILE_NAME}.{}.{ticket}.tmp", std::process::id()))).unwrap();
        put(&home.0, ticket, &text_for(2));
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "outside", "the write went through the planted temp link");
        assert!(!home.file().exists(), "a marker was written although its temp file could not be created exclusively");
    }
}
