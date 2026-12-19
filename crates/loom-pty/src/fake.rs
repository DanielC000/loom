//! An in-memory [`PtyBackend`] for the session actor's tests (feature `test-support`, never a default feature, enabled only from a
//! `[dev-dependencies]` entry). It starts no thread and no process: the test feeds output, reads what the session wrote and ends the child itself,
//! so a test under a paused clock never waits on a real thread.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use tokio::sync::{mpsc, oneshot};

use crate::child::{Containment, ProcessTree, PtyChild, PtyWriter, Shared};
use crate::error::PtyError;
use crate::spec::{ExitInfo, SpawnSpec, StopTimings, KILLED_EXIT_CODE};
use crate::PtyBackend;

const OUTPUT_QUEUE: usize = 256;

struct State {
    pid: u32,
    exit_tx: Mutex<Option<oneshot::Sender<ExitInfo>>>,
    shared: OnceLock<Weak<Shared>>,
    killed: AtomicBool,
    kill_started: AtomicBool,
    /// Set by [`FakeHandle::panic_on_kill`]: the next kill panics on its blocking thread.
    kill_panics: AtomicBool,
    /// Set by [`FakeHandle::hold_kill`]: the next kill waits on it before it takes the tree down.
    kill_gate: Mutex<Option<std_mpsc::Receiver<()>>>,
    /// The thread the tree was taken down on.
    killed_on: Mutex<Option<std::thread::ThreadId>>,
}

impl State {
    /// Ends the child once: the first call sets the exit, any later one changes nothing.
    fn end(&self, code: u32) {
        if let Some(shared) = self.shared.get().and_then(Weak::upgrade) {
            shared.mark_exited();
        }
        let sender = self.exit_tx.lock().ok().and_then(|mut slot| slot.take());
        if let Some(tx) = sender {
            let _ = tx.send(ExitInfo { code });
        }
    }
}

struct FakeContainment(Arc<State>);

impl Containment for FakeContainment {
    fn root_pid(&self) -> u32 {
        self.0.pid
    }

    fn wait_root(&self) -> ExitInfo {
        ExitInfo { code: 0 }
    }

    fn members(&self) -> Result<Vec<u32>, PtyError> {
        Ok(Vec::new())
    }

    fn terminate_tree(&self) {
        self.0.kill_started.store(true, Ordering::SeqCst);
        assert!(!self.0.kill_panics.swap(false, Ordering::SeqCst), "test: the kill panics");
        let gate = self.0.kill_gate.lock().ok().and_then(|mut slot| slot.take());
        if let Some(gate) = gate {
            let _ = gate.recv();
        }
        if let Ok(mut thread) = self.0.killed_on.lock() {
            *thread = Some(std::thread::current().id());
        }
        self.0.killed.store(true, Ordering::SeqCst);
        self.0.end(KILLED_EXIT_CODE);
    }

    fn describe(&self) -> &'static str {
        "fake"
    }
}

/// The test's side of one fake child.
#[derive(Clone)]
pub struct FakeHandle {
    state: Arc<State>,
    output: mpsc::Sender<Vec<u8>>,
    written: Arc<Mutex<std_mpsc::Receiver<Vec<u8>>>>,
}

impl FakeHandle {
    /// Output the session reads, as if the engine had printed it.
    pub async fn emit(&self, bytes: impl Into<Vec<u8>>) {
        let _ = self.output.send(bytes.into()).await;
    }

    /// Every write the session made since the last call, in order.
    pub fn written(&self) -> Vec<Vec<u8>> {
        self.written.lock().map(|rx| rx.try_iter().collect()).unwrap_or_default()
    }

    /// The child exits by itself with `code`.
    pub fn exit(&self, code: u32) {
        self.state.end(code);
    }

    /// Whether the tree was taken down (a hard stop, an escalation, or the tree dropped alive).
    pub fn killed(&self) -> bool {
        self.state.killed.load(Ordering::SeqCst)
    }

    /// The thread the tree was taken down on, once it has been.
    pub fn killed_on(&self) -> Option<std::thread::ThreadId> {
        self.state.killed_on.lock().ok().and_then(|thread| *thread)
    }

    /// Makes the next kill wait, so a test can look at the session while its kill is in progress: send on (or drop) the returned sender to let it
    /// finish.
    pub fn hold_kill(&self) -> std_mpsc::Sender<()> {
        let (release, gate) = std_mpsc::channel();
        if let Ok(mut slot) = self.state.kill_gate.lock() {
            *slot = Some(gate);
        }
        release
    }

    /// Makes the next kill panic, as a kill that fails on its blocking thread would.
    pub fn panic_on_kill(&self) {
        self.state.kill_panics.store(true, Ordering::SeqCst);
    }

    /// Whether a kill has begun (and, under [`FakeHandle::hold_kill`], is waiting).
    pub fn kill_started(&self) -> bool {
        self.state.kill_started.load(Ordering::SeqCst)
    }
}

/// One fake child and the test's handle on it.
pub fn fake_child() -> (PtyChild, FakeHandle) {
    fake_child_with_pid(4242)
}

/// A fake child whose root reports `pid`; 0 is the shape of a process that never came to exist.
pub fn fake_child_with_pid(pid: u32) -> (PtyChild, FakeHandle) {
    let (in_tx, in_rx) = std_mpsc::channel::<Vec<u8>>();
    let input = PtyWriter::new(in_tx);
    let (out_tx, output) = mpsc::channel::<Vec<u8>>(OUTPUT_QUEUE);
    let (exit_tx, exit) = oneshot::channel();
    let state = Arc::new(State {
        pid,
        exit_tx: Mutex::new(Some(exit_tx)),
        shared: OnceLock::new(),
        killed: AtomicBool::new(false),
        kill_started: AtomicBool::new(false),
        kill_panics: AtomicBool::new(false),
        kill_gate: Mutex::new(None),
        killed_on: Mutex::new(None),
    });
    let shared = Arc::new(Shared::new(Box::new(FakeContainment(Arc::clone(&state)))));
    let _ = state.shared.set(Arc::downgrade(&shared));
    let tree = ProcessTree::new(shared, input.clone(), StopTimings::default());
    let handle = FakeHandle { state, output: out_tx, written: Arc::new(Mutex::new(in_rx)) };
    (PtyChild { output, input, exit, tree }, handle)
}

/// A backend whose every spawn is a fake child; the test reaches each through [`FakeBackend::handle`].
#[derive(Default)]
pub struct FakeBackend {
    spawned: Mutex<Vec<FakeHandle>>,
}

impl FakeBackend {
    pub fn new() -> Self {
        Self::default()
    }

    /// The handle of the `index`th spawn, in spawn order.
    pub fn handle(&self, index: usize) -> Option<FakeHandle> {
        self.spawned.lock().ok().and_then(|all| all.get(index).cloned())
    }

    pub fn spawns(&self) -> usize {
        self.spawned.lock().map_or(0, |all| all.len())
    }
}

impl PtyBackend for FakeBackend {
    fn spawn(&self, _spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        let (child, handle) = fake_child();
        self.spawned.lock().map_err(|_| PtyError::Spawn("the fake backend's spawn list is poisoned".into()))?.push(handle);
        Ok(child)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spec::KillMode;

    #[tokio::test]
    async fn output_writes_and_exit_cross_the_fake() {
        let (mut child, handle) = fake_child();
        handle.emit("hello").await;
        assert_eq!(child.output.recv().await.as_deref(), Some(&b"hello"[..]));
        child.input.write("ping").unwrap();
        assert_eq!(handle.written(), vec![b"ping".to_vec()]);
        assert!(handle.written().is_empty());
        handle.exit(7);
        assert_eq!(child.exit.await.unwrap().code, 7);
        assert!(!child.tree.is_alive());
        assert!(!handle.killed());
    }

    #[tokio::test]
    async fn a_hard_kill_ends_the_child_and_says_so() {
        let (child, handle) = fake_child();
        let tree = child.tree;
        let report = tokio::task::spawn_blocking(move || tree.kill(KillMode::Hard)).await.unwrap();
        assert!(report.exited);
        assert!(handle.killed());
        assert_eq!(child.exit.await.unwrap().code, KILLED_EXIT_CODE);
    }

    #[test]
    fn a_held_kill_waits_for_its_release_and_then_takes_the_tree_down() {
        let (child, handle) = fake_child();
        let release = handle.hold_kill();
        let tree = child.tree;
        let killing = std::thread::spawn(move || tree.kill(crate::spec::KillMode::Hard));
        while !handle.kill_started() {
            std::thread::yield_now();
        }
        assert!(!handle.killed(), "the kill has begun and is waiting");
        release.send(()).unwrap();
        assert!(killing.join().unwrap().exited);
        assert!(handle.killed());
    }

    #[test]
    fn the_backend_hands_the_test_each_childs_handle() {
        let backend = FakeBackend::new();
        assert!(backend.handle(0).is_none());
        let child = backend.spawn(SpawnSpec::new("p", "c")).unwrap();
        assert_eq!(backend.spawns(), 1);
        backend.handle(0).unwrap().exit(0);
        drop(child);
    }
}
