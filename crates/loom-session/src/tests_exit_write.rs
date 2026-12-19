//! The exit write is never aborted, so an id is not freed before its write has ended (fcd0fa07 carried to f6235db9), and the no-pid exit of a
//! session is reported. A wait is on a published state or on the registry's own answer, never a sleep.

use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom_pty::fake::{fake_child, fake_child_with_pid};
use loom_pty::KillMode;
use tokio::sync::oneshot;

use crate::actor::Command;
use crate::{
    ExitRecord, ExitRow, RecordError, RecordFuture, SessionConfig, SessionHandle, SessionRecorder, SessionRegistry, Snapshot,
    SpawnFailureInfo, StartError, TokioClock,
};

const EPOCH: u64 = 9_000_000;

type Log = Arc<Mutex<Vec<String>>>;

/// A recorder whose exit write ends when the test says so (or fails when the test drops the sender: the store's writer is gone).
struct Writer {
    gate: Mutex<Option<oneshot::Receiver<()>>>,
    log: Log,
}

impl Writer {
    fn new(log: &Log) -> (Arc<Self>, oneshot::Sender<()>) {
        let (end, gate) = oneshot::channel();
        (Arc::new(Self { gate: Mutex::new(Some(gate)), log: Arc::clone(log) }), end)
    }
}

impl SessionRecorder for Writer {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        let gate = self.gate.lock().unwrap().take();
        let log = Arc::clone(&self.log);
        Box::pin(async move {
            let ended = match gate {
                Some(gate) => gate.await.is_ok(),
                None => true,
            };
            log.lock().unwrap().push("exit-row-ended".to_owned());
            if ended {
                Ok(())
            } else {
                Err(RecordError("the store's writer is gone".to_owned()))
            }
        })
    }

    /// The row's write, and only once it has ended the failure's line.
    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, info: SpawnFailureInfo) -> RecordFuture {
        let row = self.record_exit(session_id, exit);
        let line = format!(
            "spawn-failure {session_id} {:?} {}ms {:?} hint={}",
            exit.code, info.elapsed_ms, info.free_mem_bytes, info.possible_conpty_timeout
        );
        Box::pin(async move {
            row.await?;
            self.log.lock().unwrap().push(line);
            Ok(())
        })
    }
}

fn registry_of(recorder: Arc<dyn SessionRecorder>) -> SessionRegistry {
    SessionRegistry::with_clock(recorder, Arc::new(TokioClock::new(EPOCH)))
}

async fn until(handle: &SessionHandle, reached: impl Fn(&Snapshot) -> bool) {
    let mut watch = handle.snapshot.clone();
    tokio::time::timeout(Duration::from_secs(60), watch.wait_for(reached))
        .await
        .expect("the state was never published")
        .expect("the snapshot closed");
}

async fn until_free(registry: &SessionRegistry, id: &str, log: &Log) {
    for _ in 0..1_000_000 {
        if registry.adopt(id, fake_child().0, SessionConfig::default()).is_ok() {
            log.lock().unwrap().push("start".to_owned());
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("the id was never freed");
}

fn steps(log: &Log) -> Vec<String> {
    log.lock().unwrap().clone()
}

/// The write that outlived the bound: subscribers were told `Failed`, but the id is held (`ExitPending`) until the write has ENDED, so a new
/// incarnation's start can never precede the old exit row's commit. Both the actor's own path and the panic path.
#[tokio::test(start_paused = true)]
async fn an_id_stays_held_after_the_bound_until_the_slow_write_has_ended() {
    for panics in [false, true] {
        let log = Log::default();
        let (recorder, end) = Writer::new(&log);
        let registry = registry_of(recorder);
        let cfg = SessionConfig { record_timeout: Duration::from_secs(5), ..SessionConfig::default() };
        let (child, fake) = fake_child();
        let handle = registry.adopt("s1", child, cfg).unwrap();
        if panics {
            handle.send(Command::Panic).await.unwrap();
        } else {
            fake.exit(0);
        }
        until(&handle, |s| s.exit_row == ExitRow::Failed).await;
        assert!(
            matches!(registry.adopt("s1", fake_child().0, SessionConfig::default()), Err(StartError::ExitPending(_))),
            "settled as Failed, the write still runs, so the id is held (panics={panics})"
        );
        end.send(()).unwrap();
        until_free(&registry, "s1", &log).await;
        assert_eq!(steps(&log), ["exit-row-ended", "start"], "the new incarnation starts after the old exit row ended (panics={panics})");
        assert_eq!(handle.snapshot().exit_row, ExitRow::Failed, "what subscribers were told does not change when the write ends");
    }
}

/// `wait_released` is the event a transient `ExitPending` refusal waits for: an id nobody holds returns at once, and a held one returns only after
/// the exit write has ended and the id has left the registry (card 0a9c4778). The release is what wakes it, not a poll: the clock is paused.
#[tokio::test(start_paused = true)]
async fn wait_released_returns_when_the_exit_write_has_ended_and_not_before() {
    let log = Log::default();
    let (recorder, end) = Writer::new(&log);
    let registry = registry_of(recorder);
    tokio::time::timeout(Duration::from_secs(1), registry.wait_released("nobody")).await.expect("a free id returns at once");
    let cfg = SessionConfig { record_timeout: Duration::from_secs(5), ..SessionConfig::default() };
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, cfg).unwrap();
    fake.exit(0);
    until(&handle, |s| s.exit_row == ExitRow::Failed).await;
    let waiting = {
        let registry = registry.clone();
        tokio::spawn(async move { registry.wait_released("s1").await })
    };
    for _ in 0..16 {
        tokio::task::yield_now().await;
    }
    assert!(!waiting.is_finished(), "the exit write still runs, so the id is still held");
    end.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(60), waiting).await.expect("the release woke the waiter").unwrap();
    assert!(!registry.is_live_or_starting("s1"));
}

/// A run that has ended counts as live while its exit row is still being written (the row says `live` until then, so the reference's
/// `isSessionLive` is true: 9d73e537).
#[tokio::test(start_paused = true)]
async fn an_exited_session_is_live_while_its_exit_row_is_pending() {
    let log = Log::default();
    let (recorder, end) = Writer::new(&log);
    let registry = registry_of(recorder);
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    assert!(registry.is_live_or_starting("s1"));
    fake.exit(0);
    until(&handle, |s| s.exit_row == ExitRow::Pending).await;
    assert!(!handle.snapshot().alive, "the run has ended");
    assert!(registry.is_live_or_starting("s1"), "the exit row is still pending");
    drop(end);
}

/// A stopped session whose exit row has been written is not live, and an id the registry never saw is not either.
#[tokio::test(start_paused = true)]
async fn a_session_whose_exit_row_has_been_written_is_not_live() {
    let log = Log::default();
    let (recorder, end) = Writer::new(&log);
    let registry = registry_of(recorder);
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    fake.exit(0);
    until(&handle, |s| s.exit_row == ExitRow::Pending).await;
    end.send(()).unwrap();
    until(&handle, |s| s.exit_row == ExitRow::Committed).await;
    for _ in 0..1_000_000 {
        if !registry.is_live_or_starting("s1") {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(!registry.is_live_or_starting("s1"));
    assert!(!registry.is_live_or_starting("never-seen"));
}

/// The store's writer going away resolves the write (`Err`), so a held id is released and nothing waits for ever.
#[tokio::test(start_paused = true)]
async fn a_writer_that_is_gone_ends_the_write_and_frees_the_id() {
    let log = Log::default();
    let (recorder, end) = Writer::new(&log);
    let registry = registry_of(recorder);
    let cfg = SessionConfig { record_timeout: Duration::from_secs(5), ..SessionConfig::default() };
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, cfg).unwrap();
    fake.exit(0);
    until(&handle, |s| s.exit_row == ExitRow::Failed).await;
    drop(end);
    until_free(&registry, "s1", &log).await;
    assert_eq!(steps(&log), ["exit-row-ended", "start"]);
}

/// Daemon shutdown: a runtime dropped while an exit write is pending does not wait for it (the wait is a task, not blocking work).
#[test]
fn a_runtime_dropped_with_an_exit_write_pending_does_not_wait_for_it() {
    let (done, finished) = std_mpsc::channel();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        let log = Log::default();
        let (recorder, _never_ends) = Writer::new(&log);
        runtime.block_on(async {
            let registry = registry_of(recorder);
            let cfg = SessionConfig { record_timeout: Duration::from_secs(3600), ..SessionConfig::default() };
            let (child, fake) = fake_child();
            let handle = registry.adopt("s1", child, cfg).unwrap();
            fake.exit(0);
            until(&handle, |s| s.exit_row == ExitRow::Pending).await;
        });
        drop(runtime);
        let _ = done.send(());
    });
    finished.recv_timeout(Duration::from_secs(60)).expect("dropping the runtime waited for a pending exit write");
}

/// TS host.ts:7545-7553 + service.ts:10190-10212: an exit nobody asked for, from a root that never reported a pid, files the event after the row.
#[tokio::test(start_paused = true)]
async fn an_unrequested_exit_with_no_pid_is_reported_after_the_exit_row() {
    fn some_memory() -> Option<u64> {
        Some(3 * 1024 * 1024)
    }
    let log = Log::default();
    let (recorder, end) = Writer::new(&log);
    let registry = registry_of(recorder);
    let cfg = SessionConfig { free_mem_bytes: some_memory, ..SessionConfig::default() };
    let (child, fake) = fake_child_with_pid(crate::NO_PID);
    let handle = registry.adopt("s1", child, cfg).unwrap();
    tokio::time::advance(Duration::from_millis(5_000)).await;
    fake.exit(1);
    end.send(()).unwrap();
    until(&handle, |s| s.exit_row == ExitRow::Committed).await;
    let hint = cfg!(windows);
    assert_eq!(steps(&log), ["exit-row-ended".to_owned(), format!("spawn-failure s1 Some(1) 5000ms Some(3145728) hint={hint}")]);
}

#[tokio::test(start_paused = true)]
async fn an_exit_with_a_pid_or_after_a_stop_is_no_spawn_failure() {
    for (pid, stop_first) in [(4242, false), (crate::NO_PID, true)] {
        let log = Log::default();
        let (recorder, end) = Writer::new(&log);
        let registry = registry_of(recorder);
        let (child, fake) = fake_child_with_pid(pid);
        let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
        if stop_first {
            handle.stop(KillMode::Hard).await.unwrap();
        } else {
            fake.exit(0);
        }
        end.send(()).unwrap();
        until(&handle, |s| s.exit_row == ExitRow::Committed).await;
        assert_eq!(steps(&log), ["exit-row-ended"], "pid={pid} stop_first={stop_first}");
    }
}

/// A recorder that panics the moment it is called, before it returns a future.
struct PanicsWhenCalled;

impl SessionRecorder for PanicsWhenCalled {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        panic!("test: the recorder panics when it is called")
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// The recorder is called inside the write's task, so a call-time panic is a failed row on the actor's path and on the supervisor's, and the id is
/// freed on both: it must never leave an id `ExitPending` for ever.
#[tokio::test(start_paused = true)]
async fn a_recorder_that_panics_when_called_settles_the_row_as_failed_and_frees_the_id() {
    for panics in [false, true] {
        let registry = registry_of(Arc::new(PanicsWhenCalled));
        let (child, fake) = fake_child();
        let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
        if panics {
            handle.send(Command::Panic).await.unwrap();
        } else {
            fake.exit(7);
        }
        until(&handle, |s| s.exit_row == ExitRow::Failed).await;
        until_free(&registry, "s1", &Log::default()).await;
    }
}

/// A recorder that holds only the row of a process that exited (the actor's own write) and commits the panic row at once.
struct HoldsTheExitedRow(Writer);

impl SessionRecorder for HoldsTheExitedRow {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, session_id: &str, exit: ExitRecord) -> RecordFuture {
        if exit.reason == crate::ExitReason::Exited {
            self.0.record_exit(session_id, exit)
        } else {
            let log = Arc::clone(&self.0.log);
            Box::pin(async move {
                log.lock().unwrap().push("panic-row-ended".to_owned());
                Ok(())
            })
        }
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// An actor that panics after it started its exit write leaves that write running (its task is detached). The supervisor writes the panic row
/// itself, and the id is held for BOTH writes: the actor's own, still gated here, must end before a new incarnation may start.
#[tokio::test(start_paused = true)]
async fn a_panic_after_the_actors_exit_write_started_holds_the_id_until_that_write_has_ended() {
    let log = Log::default();
    let (writer, end) = Writer::new(&log);
    let registry = registry_of(Arc::new(HoldsTheExitedRow(Arc::into_inner(writer).unwrap())));
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    handle.send(Command::PanicAfterExitWrite).await.unwrap();
    // An answered call is behind the command in the queue, and the exit would otherwise be read first: wait until the flag is set.
    handle.mark_ready().await.unwrap();
    let begun = tokio::time::Instant::now();
    fake.exit(0);
    until(&handle, |s| s.exit_row == ExitRow::Committed).await;
    assert!(
        begun.elapsed() >= crate::DEFAULT_RECORD_TIMEOUT,
        "the panic row waited the bound for the actor's write, which is still gated, before it was written"
    );
    assert_eq!(handle.snapshot().exit, Some(ExitRecord { reason: crate::ExitReason::ActorPanicked, code: None, intended: false }));
    assert!(
        matches!(registry.adopt("s1", fake_child().0, SessionConfig::default()), Err(StartError::ExitPending(_))),
        "the supervisor's row is committed, but the actor's own write is still running, so the id is held"
    );
    end.send(()).unwrap();
    until_free(&registry, "s1", &log).await;
    assert_eq!(steps(&log), ["panic-row-ended", "exit-row-ended", "start"], "both rows ended before the new incarnation started");
}

/// The actor's own write ends before the bound: the panic row is written AFTER it, so the final row is the panic's, and no bound is waited.
#[tokio::test(start_paused = true)]
async fn the_panic_row_is_written_after_the_actors_own_write_has_ended() {
    let log = Log::default();
    let (writer, end) = Writer::new(&log);
    let registry = registry_of(Arc::new(HoldsTheExitedRow(Arc::into_inner(writer).unwrap())));
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    handle.send(Command::PanicAfterExitWrite).await.unwrap();
    handle.mark_ready().await.unwrap();
    let begun = tokio::time::Instant::now();
    fake.exit(0);
    // Time passes, short of the bound, with the actor's write still gated: a panic row that did not wait for it would be written now.
    tokio::time::advance(Duration::from_secs(1)).await;
    end.send(()).unwrap();
    until(&handle, |s| s.exit_row == ExitRow::Committed).await;
    until_free(&registry, "s1", &log).await;
    assert!(begun.elapsed() < crate::DEFAULT_RECORD_TIMEOUT, "an actor write that ends is not waited for the whole bound");
    assert_eq!(steps(&log), ["exit-row-ended", "panic-row-ended", "start"], "the actor's row first, the panic row last");
}
