//! Who decides when the daemon stops: the one place a stop request, from a signal or from the shutdown route, becomes a marker on disk and then a
//! drain. Every request writes its own marker, one at a time, so the file holds the latest request's reason (the TS wrote on every call, synchronously).
//! @decision 42cf3944 — the marker is written, awaited for at most `WRITE_BOUND`, before the drain begins and before a second signal may end the wait.
//! The bound limits what the stop waits for, not the write: a write that outlives it finishes on the blocking pool, whole and never over a newer record
//! (`shutdown_marker`), unless the process exits first: the exit (`runtime::EXIT_BOUND`) cuts off every blocking-pool job still running.

use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::pin::{pin, Pin};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use loom_gateway::Stop;
use tokio::sync::mpsc::UnboundedReceiver;

use crate::real_home::HomePin;
use crate::shutdown_marker::{self, Guard, Kind, Marker};

/// The stop requests, in the order they were made: signals and the shutdown route.
pub type StopRequests = UnboundedReceiver<String>;

/// How long a stop waits for one marker write. The write is a few bytes; a stalled disk must not keep the daemon from stopping, and a write that is
/// still running when the wait ends is left to finish on its own.
pub const WRITE_BOUND: Duration = Duration::from_secs(1);

pub trait MarkerSink: Send + Sync {
    fn record<'a>(&'a self, reason: &'a str) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>>;
}

/// Writes `<home>/last-shutdown.json` for a stop.
pub struct MarkerWriter {
    home: PathBuf,
    guard: Guard,
}

impl MarkerWriter {
    /// The daemon's writer, for the boot and the teardown alike: every write asks `progress` first, inside the write's own blocking job. There is no
    /// unguarded writer in a production build.
    /// @decision 070dec1a — one guarded writer for every stop marker; never write the file by another path.
    pub fn guarded(home: PathBuf, progress: &BootProgress) -> Self {
        Self { home, guard: progress.marker_guard() }
    }
}

fn stop_marker(reason: &str) -> Marker {
    Marker::for_stop(reason, std::process::id(), loom_store::iso_now())
}

impl MarkerSink for MarkerWriter {
    fn record<'a>(&'a self, reason: &'a str) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move { shutdown_marker::write_guarded(&self.home, &stop_marker(reason), self.guard.clone()).await })
    }
}

/// What the boot has reached, for the stop that arrives while it runs.
#[derive(Clone, Default)]
pub struct BootProgress {
    home_locked: Arc<AtomicBool>,
    home_cleared: Arc<AtomicBool>,
    home_refused: Arc<AtomicBool>,
    pin: Arc<Mutex<Option<HomePin>>>,
}

/// The stage name a refusal of a stop marker write carries.
const MARKER_STAGE: &str = "the stop marker";

/// Held by the boot until the store is open; dropping it releases the pin that every stop marker write and the store's close assert. Once the store is
/// open, `hand_over` leaves the release to the store's final close (`BootProgress::release_pin`), so the pin lives for the whole run and not past it.
pub struct HomeClearance(Option<Arc<Mutex<Option<HomePin>>>>);

impl HomeClearance {
    pub fn hand_over(mut self) {
        self.0 = None;
    }
}

impl Drop for HomeClearance {
    fn drop(&mut self) {
        if let Some(pin) = &self.0 {
            pin.lock().unwrap_or_else(PoisonError::into_inner).take();
        }
    }
}

impl BootProgress {
    /// A boot assertion found the home swapped. Set before the refusal is returned, so a stop that arrives after it never writes a marker into the
    /// home the boot was refused for. @decision 86dda757 — never reset it, and never gate the marker on `home_cleared` alone.
    pub fn mark_home_refused(&self) {
        self.home_refused.store(true, Ordering::SeqCst);
    }

    pub fn home_refused(&self) -> bool {
        self.home_refused.load(Ordering::SeqCst)
    }

    /// The boot holds the home's lock.
    pub fn mark_home_locked(&self) {
        self.home_locked.store(true, Ordering::SeqCst);
    }

    /// The home, now it exists, passed the agent-session check again: it is this process's to write into. `pin` is what every stop marker write and the
    /// store's close assert; the returned clearance releases it, and the run holds it to its end.
    /// @decision 86dda757 — no clearing without a pin, and no marker write while the pin is held and refuses.
    pub fn mark_home_cleared(&self, pin: HomePin) -> HomeClearance {
        *self.pin.lock().unwrap_or_else(PoisonError::into_inner) = Some(pin);
        self.home_cleared.store(true, Ordering::SeqCst);
        HomeClearance(Some(self.pin.clone()))
    }

    /// The pin is no longer needed: the store is closed, and no stop marker is written after that.
    pub fn release_pin(&self) {
        self.pin.lock().unwrap_or_else(PoisonError::into_inner).take();
    }

    /// The pin while the store is open, `None` once `release_pin` ran. A copy: the slot's lock is not held while the caller asserts it.
    pub(crate) fn pin(&self) -> Option<HomePin> {
        self.pin.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Whether a stop marker may be written into the home right now: the home is locked, cleared and not refused, and the pin still holds. Blocking:
    /// it runs inside the marker write's own job, under the file lock. A refusal sets `home_refused`. @decision 070dec1a — never ask this on the async
    /// side and then write: the answer must be the one the write acts on.
    pub fn marker_verdict(&self) -> Result<(), String> {
        if !(self.home_locked() && self.home_cleared()) {
            return Err("[shutdown] the home is not claimed and cleared yet".to_owned());
        }
        if self.home_refused() {
            return Err("[shutdown] the boot found the home swapped".to_owned());
        }
        match self.pin() {
            Some(pin) => pin
                .assert(MARKER_STAGE)
                .map_err(|refused| format!("[shutdown] the home is no longer the one that was claimed ({:?})", refused.kind)),
            None => Err("[shutdown] the home pin was released".to_owned()),
        }
    }

    fn marker_guard(&self) -> Guard {
        let progress = self.clone();
        Arc::new(move || progress.marker_verdict())
    }

    pub fn home_locked(&self) -> bool {
        self.home_locked.load(Ordering::SeqCst)
    }

    pub fn home_cleared(&self) -> bool {
        self.home_cleared.load(Ordering::SeqCst)
    }
}

pub struct Coordinator<S> {
    sink: S,
    bound: Duration,
}

impl<S: MarkerSink> Coordinator<S> {
    pub fn new(sink: S) -> Self {
        Self::bounded(sink, WRITE_BOUND)
    }

    pub fn bounded(sink: S, bound: Duration) -> Self {
        Self { sink, bound }
    }

    async fn record(&self, reason: &str) {
        if tokio::time::timeout(self.bound, self.sink.record(reason)).await.is_err() {
            tracing::warn!("[shutdown] the last-shutdown marker was not written within {:?} ({reason})", self.bound);
        }
    }

    /// Writes what was asked while an earlier write or the drain was going on. Only the newest queued request is written, since it is the one left on
    /// disk either way; what arrives during that write is taken in turn. The whole flush gets twice one write's bound, so requests that keep arriving
    /// cannot keep the stop alive.
    async fn flush(&self, requests: &mut StopRequests) {
        let flushing = async {
            loop {
                let mut newest = None;
                while let Ok(reason) = requests.try_recv() {
                    newest = Some(reason);
                }
                let Some(reason) = newest else { return };
                self.record(&reason).await;
            }
        };
        if tokio::time::timeout(self.bound * 2, flushing).await.is_err() {
            tracing::warn!("[shutdown] stop requests were still arriving after {:?}; the newest may not be recorded", self.bound * 2);
        }
    }

    /// Runs the boot. A stop that arrives first ends it with `None` (the process then exits 0). The writer writes the marker only once the boot holds
    /// the home's lock and the home has been cleared: before that the home may belong to another daemon, or be a real home reached through a link.
    pub async fn boot<T>(
        &self,
        prepare: impl Future<Output = anyhow::Result<T>>,
        requests: &mut StopRequests,
    ) -> anyhow::Result<Option<T>> {
        let mut prepare = pin!(prepare);
        tokio::select! {
            biased;
            prepared = &mut prepare => prepared.map(Some),
            Some(reason) = requests.recv() => {
                self.record(&reason).await;
                tracing::info!("[shutdown] stop during boot ({reason})");
                Ok(None)
            }
        }
    }

    /// Waits for a stop SIGNAL once the drain has begun, for a wait that a signal may end (as `serve` is). Every request it takes is recorded first, as
    /// the marker requires; a route request (a repeated POST, a retried `loom stop`) is recorded and never ends the wait. Pends for ever once the stop
    /// requests can no longer arrive.
    pub async fn signal(&self, requests: &mut StopRequests) {
        while let Some(reason) = requests.recv().await {
            self.record(&reason).await;
            if Kind::of(&reason) == Kind::Signal {
                self.flush(requests).await;
                return;
            }
        }
        std::future::pending::<()>().await;
    }

    /// Runs the gateway until it has drained. Each request is recorded, then the first one begins the drain. A signal while a stop is already under way
    /// is recorded and then ends the wait, so a second Ctrl+C never leaves a daemon held up behind its drain.
    pub async fn serve(&self, serving: impl Future<Output = io::Result<()>>, stop: &Stop, requests: &mut StopRequests) -> io::Result<()> {
        let mut serving = pin!(serving);
        let mut stopping = false;
        loop {
            tokio::select! {
                biased;
                Some(reason) = requests.recv() => {
                    self.record(&reason).await;
                    if stopping && Kind::of(&reason) == Kind::Signal {
                        self.flush(requests).await;
                        return Ok(());
                    }
                    stop.drain();
                    stopping = true;
                }
                served = &mut serving => {
                    self.flush(requests).await;
                    return served;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    const ROUTE: &str = "POST /internal/shutdown";

    /// The write bound of every test that is not about the bound: a loaded host must not turn a slow write into a missed marker.
    const PATIENT: Duration = Duration::from_secs(30);

    /// The marker writer of a home nothing swaps: the production writer is always guarded, so the tests that are not about the guard write through this.
    struct Unguarded(PathBuf);

    impl MarkerSink for Unguarded {
        fn record<'a>(&'a self, reason: &'a str) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
            Box::pin(async move { shutdown_marker::write(&self.0, &stop_marker(reason)).await })
        }
    }

    struct Home(PathBuf);

    impl Home {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("loom-stopping-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn coordinator(&self) -> Coordinator<Unguarded> {
            Coordinator::bounded(Unguarded(self.0.clone()), PATIENT)
        }

        fn guarded_coordinator(&self, progress: &BootProgress) -> Coordinator<MarkerWriter> {
            Coordinator::bounded(MarkerWriter::guarded(self.0.clone(), progress), PATIENT)
        }

        async fn marker(&self) -> Option<Marker> {
            shutdown_marker::read_and_clear(&self.0).await
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn queued(stop: &Stop, reasons: &[&str]) {
        for reason in reasons {
            stop.request(reason);
        }
    }

    /// A gateway that serves until it is told to drain.
    async fn until_drained(stop: Stop) -> io::Result<()> {
        stop.drained().await;
        Ok(())
    }

    #[tokio::test]
    async fn the_writer_records_the_reason_this_process_and_a_stamp_from_the_stop() {
        let home = Home::new("writer");
        let before = loom_store::iso_now();
        Unguarded(home.0.clone()).record(ROUTE).await;
        let after = loom_store::iso_now();
        let read = home.marker().await.unwrap();
        assert_eq!((read.kind, read.detail.as_str(), read.signal, read.pid), (Kind::Intentional, ROUTE, None, std::process::id()));
        assert!(before <= read.at && read.at <= after, "{} is not between {before} and {after}", read.at);
    }

    /// Notes each write as it is made.
    struct Log(Arc<Mutex<Vec<String>>>);

    impl MarkerSink for Log {
        fn record<'a>(&'a self, reason: &'a str) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
            Box::pin(async move { self.0.lock().unwrap().push(format!("write {reason}")) })
        }
    }

    /// Its first write really blocks a blocking-pool thread, until the test drops the sender. It notes that write only if it is still waited for when
    /// it finishes; every later write goes straight through.
    struct Blocking {
        log: Arc<Mutex<Vec<String>>>,
        held: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        entered: Arc<tokio::sync::Notify>,
    }

    impl Blocking {
        fn new(log: &Arc<Mutex<Vec<String>>>) -> (Self, std::sync::mpsc::Sender<()>, Arc<tokio::sync::Notify>) {
            let (release, held) = std::sync::mpsc::channel();
            let entered = Arc::new(tokio::sync::Notify::new());
            (Self { log: log.clone(), held: Mutex::new(Some(held)), entered: entered.clone() }, release, entered)
        }
    }

    impl MarkerSink for Blocking {
        fn record<'a>(&'a self, reason: &'a str) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
            let held = self.held.lock().unwrap().take();
            Box::pin(async move {
                if let Some(held) = held {
                    self.entered.notify_one();
                    let _ = tokio::task::spawn_blocking(move || held.recv()).await;
                }
                self.log.lock().unwrap().push(format!("write {reason}"));
            })
        }
    }

    /// Each write really blocks a pool thread for a moment and then asks for another stop, so requests never stop arriving.
    struct Chain {
        stop: Stop,
        writes: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl MarkerSink for Chain {
        fn record<'a>(&'a self, _reason: &'a str) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
            Box::pin(async move {
                self.writes.fetch_add(1, Ordering::SeqCst);
                let _ = tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(20))).await;
                self.stop.request("SIGTERM");
            })
        }
    }

    #[tokio::test]
    async fn requests_that_keep_arriving_cannot_keep_the_final_flush_going() {
        let writes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (stop, mut requests) = Stop::channel();
        let ended = {
            let stop = stop.clone();
            async move {
                stop.request("SIGINT");
                Ok(())
            }
        };
        let coordinator = Coordinator::bounded(Chain { stop: stop.clone(), writes: writes.clone() }, Duration::from_millis(100));
        let served = tokio::time::timeout(Duration::from_secs(30), coordinator.serve(ended, &stop, &mut requests)).await;
        assert!(matches!(served, Ok(Ok(()))), "requests that kept arriving held the stop up");
        assert!(writes.load(Ordering::SeqCst) > 1, "the flush never went round again");
    }

    #[tokio::test]
    async fn the_marker_is_on_disk_before_the_drain_begins() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &["SIGTERM"]);
        let serving = {
            let (stop, events) = (stop.clone(), events.clone());
            async move {
                stop.drained().await;
                events.lock().unwrap().push("drain".to_owned());
                Ok(())
            }
        };
        Coordinator::bounded(Log(events.clone()), PATIENT).serve(serving, &stop, &mut requests).await.unwrap();
        assert_eq!(*events.lock().unwrap(), ["write SIGTERM", "drain"]);
    }

    #[tokio::test]
    async fn two_signals_queued_at_once_leave_the_marker_of_the_last_one() {
        let home = Home::new("two");
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &["SIGINT", "SIGTERM"]);
        home.coordinator().serve(until_drained(stop.clone()), &stop, &mut requests).await.unwrap();
        let marker = home.marker().await.unwrap();
        assert_eq!((marker.kind, marker.signal.as_deref()), (Kind::Signal, Some("SIGTERM")));
    }

    #[tokio::test]
    async fn a_signal_during_a_pending_boot_after_the_lock_ends_it_with_a_signal_marker() {
        let home = Home::new("boot-after");
        let (stop, mut requests) = Stop::channel();
        let progress = BootProgress::default();
        let env = crate::env::Env::from_vars(
            [("LOOM_HOME", home.0.as_os_str()), ("LOOM_PORT", std::ffi::OsStr::new("0"))].map(|(k, v)| (k.into(), v.to_owned())),
            None,
        )
        .unwrap();
        let lock = loom_store::HomeLock::acquire(&env.home).await.unwrap();
        let pin = crate::real_home::claim_and_pin(&env, &lock, Arc::new(|| {})).unwrap();
        let prepare = {
            let progress = progress.clone();
            async move {
                progress.mark_home_locked();
                let _clearance = progress.mark_home_cleared(pin);
                std::future::pending::<anyhow::Result<u32>>().await
            }
        };
        queued(&stop, &["SIGHUP"]);
        assert_eq!(home.guarded_coordinator(&progress).boot(prepare, &mut requests).await.unwrap(), None);
        let marker = home.marker().await.unwrap();
        assert_eq!((marker.kind, marker.signal.as_deref()), (Kind::Signal, Some("SIGHUP")));
    }

    #[tokio::test]
    async fn a_signal_during_the_recheck_window_writes_no_marker() {
        let home = Home::new("boot-recheck");
        let (stop, mut requests) = Stop::channel();
        let progress = BootProgress::default();
        let prepare = {
            let progress = progress.clone();
            async move {
                progress.mark_home_locked();
                std::future::pending::<anyhow::Result<u32>>().await
            }
        };
        queued(&stop, &["SIGHUP"]);
        assert_eq!(home.guarded_coordinator(&progress).boot(prepare, &mut requests).await.unwrap(), None);
        assert!(home.marker().await.is_none(), "a marker was written into a home the boot had not cleared");
    }

    #[tokio::test]
    async fn a_signal_during_a_pending_boot_before_the_lock_writes_nothing() {
        let home = Home::new("boot-before");
        let (stop, mut requests) = Stop::channel();
        let progress = BootProgress::default();
        queued(&stop, &["SIGINT"]);
        let prepare = std::future::pending::<anyhow::Result<u32>>();
        assert_eq!(home.guarded_coordinator(&progress).boot(prepare, &mut requests).await.unwrap(), None);
        assert!(home.marker().await.is_none(), "a marker was written into a home the boot did not hold");
    }

    #[tokio::test]
    async fn a_boot_that_finishes_is_handed_back() {
        let home = Home::new("boot-done");
        let (_stop, mut requests) = Stop::channel();
        let done = home.coordinator().boot(async { Ok(7_u32) }, &mut requests).await.unwrap();
        assert_eq!(done, Some(7));
        assert!(home.marker().await.is_none());
    }

    #[tokio::test]
    async fn a_route_stop_leaves_an_intentional_marker_and_a_signal_after_it_ends_the_wait_with_its_own_record() {
        let home = Home::new("route-then-signal");
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &[ROUTE, "SIGHUP"]);
        // The gateway never finishes by itself: its drain is held up, as by a merge in flight.
        let held_up = std::future::pending::<io::Result<()>>();
        let ended = tokio::time::timeout(Duration::from_secs(30), home.coordinator().serve(held_up, &stop, &mut requests)).await;
        assert!(matches!(ended, Ok(Ok(()))), "a signal during a held-up stop did not end the wait");
        let marker = home.marker().await.unwrap();
        assert_eq!((marker.kind, marker.detail.as_str(), marker.signal.as_deref()), (Kind::Signal, "SIGHUP", Some("SIGHUP")));
    }

    #[tokio::test]
    async fn the_wait_for_a_signal_records_every_request_it_takes_and_only_a_signal_ends_it() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let (stop, mut requests) = Stop::channel();
        // A repeated route request (a double click, a retried `loom stop`) comes before the signal and must not end the wait.
        queued(&stop, &[ROUTE, ROUTE, "SIGHUP"]);
        let coordinator = Coordinator::bounded(Log(events.clone()), PATIENT);
        tokio::time::timeout(Duration::from_secs(30), coordinator.signal(&mut requests)).await.expect("a signal did not end the wait");
        assert_eq!(*events.lock().unwrap(), [format!("write {ROUTE}"), format!("write {ROUTE}"), "write SIGHUP".to_owned()]);
    }

    #[tokio::test]
    async fn the_wait_for_a_signal_leaves_the_marker_of_the_signal_that_ended_it() {
        let home = Home::new("signal-wait");
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &[ROUTE, "SIGHUP", "SIGTERM"]);
        tokio::time::timeout(Duration::from_secs(30), home.coordinator().signal(&mut requests))
            .await
            .expect("a signal did not end the wait");
        let marker = home.marker().await.unwrap();
        assert_eq!((marker.kind, marker.signal.as_deref()), (Kind::Signal, Some("SIGTERM")));
    }

    #[tokio::test]
    async fn a_second_route_stop_is_recorded_and_the_wait_goes_on() {
        let home = Home::new("route-twice");
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &[ROUTE, ROUTE]);
        let drained = until_drained(stop.clone());
        home.coordinator().serve(drained, &stop, &mut requests).await.unwrap();
        let marker = home.marker().await.unwrap();
        assert_eq!((marker.kind, marker.signal), (Kind::Intentional, None));
    }

    #[tokio::test]
    async fn a_write_stuck_on_the_blocking_pool_is_bounded_and_the_stop_still_goes_through() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let (sink, release, entered) = Blocking::new(&log);
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &["SIGTERM"]);
        let coordinator = Coordinator::bounded(sink, Duration::from_millis(50));
        let served =
            tokio::time::timeout(Duration::from_secs(30), coordinator.serve(until_drained(stop.clone()), &stop, &mut requests)).await;
        drop(release);
        assert!(matches!(served, Ok(Ok(()))), "a stuck write held the stop up");
        assert!(tokio::time::timeout(Duration::from_secs(30), entered.notified()).await.is_ok(), "the write was never attempted");
        assert!(log.lock().unwrap().is_empty(), "a write nobody waited for was counted as made");
    }

    #[tokio::test]
    async fn a_request_that_arrives_during_a_write_is_recorded_after_it() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let (sink, release, entered) = Blocking::new(&log);
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &[ROUTE]);
        let serving = tokio::spawn({
            let stop = stop.clone();
            async move { Coordinator::bounded(sink, PATIENT).serve(until_drained(stop.clone()), &stop, &mut requests).await }
        });
        entered.notified().await;
        stop.request("SIGTERM");
        drop(release);
        tokio::time::timeout(Duration::from_secs(30), serving).await.unwrap().unwrap().unwrap();
        assert_eq!(*log.lock().unwrap(), [format!("write {ROUTE}"), "write SIGTERM".to_owned()]);
    }

    #[tokio::test]
    async fn a_request_that_arrives_during_the_final_write_is_recorded_after_it() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let (sink, release, entered) = Blocking::new(&log);
        let (stop, mut requests) = Stop::channel();
        // The gateway ends in the poll that queues the request, so the request is written by the final flush.
        let serving = tokio::spawn({
            let stop = stop.clone();
            async move {
                let ended = async {
                    stop.request("SIGINT");
                    Ok(())
                };
                Coordinator::bounded(sink, PATIENT).serve(ended, &stop, &mut requests).await
            }
        });
        entered.notified().await;
        stop.request("SIGTERM");
        drop(release);
        tokio::time::timeout(Duration::from_secs(30), serving).await.unwrap().unwrap().unwrap();
        assert_eq!(*log.lock().unwrap(), ["write SIGINT", "write SIGTERM"]);
    }

    #[tokio::test]
    async fn requests_queued_while_the_stop_is_held_up_leave_the_newest_and_write_only_it() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &[ROUTE, "SIGHUP", "SIGINT", "SIGTERM"]);
        let held_up = std::future::pending::<io::Result<()>>();
        let coordinator = Coordinator::bounded(Log(events.clone()), PATIENT);
        let ended = tokio::time::timeout(Duration::from_secs(30), coordinator.serve(held_up, &stop, &mut requests)).await;
        assert!(matches!(ended, Ok(Ok(()))));
        assert_eq!(*events.lock().unwrap(), [format!("write {ROUTE}"), "write SIGHUP".to_owned(), "write SIGTERM".to_owned()]);
    }

    #[tokio::test]
    async fn a_route_a_signal_and_a_later_signal_leave_the_later_signals_marker() {
        let home = Home::new("flush-arm");
        let (stop, mut requests) = Stop::channel();
        queued(&stop, &[ROUTE, "SIGHUP", "SIGTERM"]);
        let held_up = std::future::pending::<io::Result<()>>();
        let ended = tokio::time::timeout(Duration::from_secs(30), home.coordinator().serve(held_up, &stop, &mut requests)).await;
        assert!(matches!(ended, Ok(Ok(()))));
        let marker = home.marker().await.unwrap();
        assert_eq!((marker.kind, marker.signal.as_deref()), (Kind::Signal, Some("SIGTERM")));
    }

    #[tokio::test]
    async fn a_gateway_that_ends_by_itself_still_records_what_was_asked_before_it_ended() {
        let home = Home::new("ended");
        let (stop, mut requests) = Stop::channel();
        // The request lands in the channel in the same poll that finishes the gateway, so only the final flush can see it.
        let serving = {
            let stop = stop.clone();
            async move {
                stop.request("SIGINT");
                Ok(())
            }
        };
        home.coordinator().serve(serving, &stop, &mut requests).await.unwrap();
        assert_eq!(home.marker().await.unwrap().signal.as_deref(), Some("SIGINT"));
    }
}
