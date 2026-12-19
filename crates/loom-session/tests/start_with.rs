//! The reserve-then-prepare start and its atomic claim, through the public API. Two starts are ordered by explicit phases: a prepare step that
//! says it has entered and then waits for the test, so a claim is placed while the first start holds its slot. Never a race.
#![allow(clippy::unwrap_used, clippy::panic, clippy::disallowed_methods)]

use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex};
use std::task::{Context, Wake, Waker};
use std::time::Duration;

use loom_pty::fake::{fake_child, FakeBackend};
use loom_pty::{KillMode, PtyBackend, PtyChild, PtyError, SpawnSpec};
use loom_session::{
    Cap, ClaimKey, ClaimMode, ClaimRefusal, ClaimRefused, ExitRecord, ExitRow, Held, RecordFuture, SessionConfig, SessionRecorder,
    SessionRegistry, StartError, StartWithError, Started, StopTarget, TokioClock, Written,
};
use tokio::sync::{mpsc, oneshot};

/// How long a held prepare step waits for its release before it gives up: only a test that is already failing ever reaches it, so a broken claim
/// ends the test instead of hanging it.
const STUCK: Duration = Duration::from_secs(10);

type Outcome = Result<Started, StartWithError<String>>;

struct Quiet;
impl SessionRecorder for Quiet {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: loom_session::SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// A recorder whose exit write ends when the test says so.
struct GatedRecorder {
    gate: Mutex<Option<oneshot::Receiver<()>>>,
}
impl SessionRecorder for GatedRecorder {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        let gate = self.gate.lock().unwrap().take();
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            Ok(())
        })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: loom_session::SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

fn registry_of(recorder: Arc<dyn SessionRecorder>) -> SessionRegistry {
    SessionRegistry::with_clock(recorder, Arc::new(TokioClock::new(1_000)))
}

fn registry() -> SessionRegistry {
    registry_of(Arc::new(Quiet))
}

fn spec() -> SpawnSpec {
    SpawnSpec::new("engine", ".")
}

fn dir(tag: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("start-with-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn held(task: Option<&str>, manager: Option<&str>) -> Held {
    Held { task_id: task.map(str::to_owned), manager_id: manager.map(str::to_owned), worker: false }
}

fn claim(mode: ClaimMode, task: Option<&str>, manager: Option<&str>) -> ClaimKey {
    ClaimKey::new(mode, held(task, manager))
}

/// A prepare step that writes `file` (tracked first), says it has entered, and waits for `release`.
fn gated(
    file: Option<PathBuf>,
    entered: oneshot::Sender<()>,
) -> (impl FnOnce(&mut Written) -> Result<SpawnSpec, String> + Send + 'static, std_mpsc::Sender<()>) {
    let (release, gate) = std_mpsc::channel::<()>();
    let prepare = move |written: &mut Written| {
        if let Some(file) = file {
            written.track(&file);
            std::fs::write(&file, "secret").map_err(|e| e.to_string())?;
        }
        let _ = entered.send(());
        let _ = gate.recv_timeout(STUCK);
        Ok(spec())
    };
    (prepare, release)
}

fn go(
    registry: &SessionRegistry,
    id: &str,
    claim: ClaimKey,
    prepare: impl FnOnce(&mut Written) -> Result<SpawnSpec, String> + Send + 'static,
) -> tokio::task::JoinHandle<Outcome> {
    go_on(registry, id, claim, Arc::new(FakeBackend::new()), prepare)
}

/// [`go`] on a backend the test keeps, so it can look at the child the start spawned.
fn go_on(
    registry: &SessionRegistry,
    id: &str,
    claim: ClaimKey,
    backend: Arc<FakeBackend>,
    prepare: impl FnOnce(&mut Written) -> Result<SpawnSpec, String> + Send + 'static,
) -> tokio::task::JoinHandle<Outcome> {
    let (registry, id) = (registry.clone(), id.to_owned());
    tokio::spawn(async move { registry.start_with(&id, claim, backend, SessionConfig::default(), prepare).await })
}

/// A start whose prepare step succeeds at once, on the fake backend.
async fn begin(registry: &SessionRegistry, id: &str, key: ClaimKey, backend: &Arc<FakeBackend>) -> Outcome {
    let backend: Arc<dyn PtyBackend> = backend.clone();
    registry.start_with(id, key, backend, SessionConfig::default(), |_| Ok(spec())).await
}

fn refusal(outcome: Outcome) -> ClaimRefused {
    match outcome {
        Err(StartWithError::Start(StartError::Refused(refused))) => refused,
        Err(other) => panic!("expected a refused claim, got {other:?}"),
        Ok(_) => panic!("expected a refused claim, the start went through"),
    }
}

/// Waits for an event on a blocking thread that nothing announces: the id coming free.
async fn until_free(registry: &SessionRegistry, id: &str) {
    for _ in 0..10_000 {
        if registry.adopt(id, fake_child().0, SessionConfig::default()).is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    panic!("the id {id} was never freed");
}

/// B3: two starts of one id, and the second is refused before it writes anything or runs its prepare.
#[tokio::test]
async fn a_second_start_of_an_id_is_refused_before_any_write() {
    let (registry, dir) = (registry(), dir("dup"));
    let (entered, first_in) = oneshot::channel();
    let (prepare, release) = gated(Some(dir.join("first.json")), entered);
    let first = go(&registry, "s1", ClaimKey::none(), prepare);
    first_in.await.unwrap();
    let second_file = dir.join("second.json");
    let ran = Arc::new(Mutex::new(false));
    let probe = Arc::clone(&ran);
    let path = second_file.clone();
    let second = go(&registry, "s1", ClaimKey::none(), move |written| {
        *probe.lock().unwrap() = true;
        written.track(&path);
        std::fs::write(&path, "x").map_err(|e| e.to_string())?;
        Ok(spec())
    })
    .await
    .unwrap();
    assert!(matches!(second, Err(StartWithError::Start(StartError::Duplicate(_)))));
    assert!(!*ran.lock().unwrap(), "the refused start never ran its prepare step");
    assert!(!second_file.exists(), "and wrote nothing");
    release.send(()).unwrap();
    let started = first.await.unwrap().unwrap();
    assert_eq!(started.files, [dir.join("first.json")], "the first start's files are handed to the session, not removed");
    assert!(dir.join("first.json").exists());
    std::fs::remove_file(dir.join("first.json")).unwrap();
}

/// B4, the resume refusal: a start of the task still in progress is transient; a live worker of the task is durable and named. The text is what
/// the two judge scenarios assert.
#[tokio::test]
async fn a_resume_is_refused_for_a_spawn_in_flight_and_then_for_the_live_holder() {
    let registry = registry();
    let (entered, in_prepare) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let spawn = go(&registry, "w2", claim(ClaimMode::Spawn, Some("t1"), Some("m")), prepare);
    in_prepare.await.unwrap();
    let resume =
        |registry: &SessionRegistry| go(registry, "w1", claim(ClaimMode::Resume, Some("t1"), Some("m")).excluding("w1"), |_| Ok(spec()));
    let refused = refusal(resume(&registry).await.unwrap());
    assert_eq!((&refused.kind, refused.transient, refused.holder.as_deref()), (&ClaimRefusal::SpawnInFlight, true, None));
    assert_eq!(refused.message(), "cannot resume this worker: its task has a spawn or recycle in flight; resume after it settles");
    release.send(()).unwrap();
    spawn.await.unwrap().unwrap();
    let refused = refusal(resume(&registry).await.unwrap());
    assert_eq!((&refused.kind, refused.transient, refused.holder.as_deref()), (&ClaimRefusal::LiveWorker, false, Some("w2")));
    assert_eq!(
        refused.message(),
        "cannot resume this worker: its task already has a live worker (w2); stop or recycle it before resuming",
        "the text both judge scenarios assert (409 via is_resume_refusal)"
    );
    assert!(loom_session::is_resume_refusal(&refused.message()));
    assert!(registry.get("w1").is_none(), "a refused resume leaves no session behind");
}

/// A session whose run has ended and whose exit row is still being written is not a holder of its task and does not count against the cap.
#[tokio::test]
async fn an_ended_session_with_its_row_pending_holds_neither_its_task_nor_a_cap_slot() {
    let (end, gate) = oneshot::channel();
    let registry = registry_of(Arc::new(GatedRecorder { gate: Mutex::new(Some(gate)) }));
    let backend = Arc::new(FakeBackend::new());
    let claim_of = |mode| claim(mode, Some("t1"), None).with_cap("m", 1);
    let started = begin(&registry, "w1", claim_of(ClaimMode::Spawn), &backend).await.unwrap();
    let second = begin(&registry, "w9", claim_of(ClaimMode::Spawn), &backend).await;
    assert!(second.is_err(), "the cap of 1 and the task are held while it runs");
    backend.handle(0).unwrap().exit(0);
    for _ in 0..10_000 {
        if started.handle.snapshot().exit_row == ExitRow::Pending {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(started.handle.snapshot().exit_row, ExitRow::Pending, "the ended session's row is being written");
    let resumed = begin(&registry, "w2", claim_of(ClaimMode::Resume), &backend).await;
    assert!(resumed.is_ok(), "an ended worker is not 'a live worker', and its slot is not counted: {:?}", resumed.err());
    end.send(()).unwrap();
}

/// B4, the cap counts a start in progress: three starts for a cap of two. Phases: two reach their prepare step (both hold a Starting slot), the
/// third is refused while they hold it, then both are released. This pins that Starting slots are counted; that the check and the insert happen
/// in ONE critical section (so two starts cannot both pass) is established by review of `reserve` and is not testable from here.
#[tokio::test]
async fn concurrent_starts_cannot_overshoot_the_cap() {
    let registry = registry();
    let (entered, mut entries) = mpsc::unbounded_channel::<usize>();
    let mut releases = Vec::new();
    let mut tasks = Vec::new();
    for index in 0..3 {
        let (release, gate) = std_mpsc::channel::<()>();
        releases.push(release);
        let entered = entered.clone();
        let prepare = move |_: &mut Written| {
            let _ = entered.send(index);
            let _ = gate.recv_timeout(STUCK);
            Ok(spec())
        };
        let task = format!("t{index}");
        let key = claim(ClaimMode::Spawn, Some(&task), None).with_cap("m", 2);
        tasks.push(go(&registry, &format!("w{index}"), key, prepare));
    }
    let mut inside = vec![entries.recv().await.unwrap(), entries.recv().await.unwrap()];
    inside.sort_unstable();
    let refused_index = (0..3).find(|i| !inside.contains(i)).unwrap();
    let refused = refusal(tasks.remove(refused_index).await.unwrap());
    assert_eq!(refused.kind, ClaimRefusal::CapFull { cap: 2 });
    assert_eq!(refused.message(), "concurrency cap reached (2)");
    for index in inside {
        releases[index].send(()).unwrap();
    }
    for task in tasks {
        assert!(task.await.unwrap().is_ok(), "the two that held a slot both started");
    }
    assert_eq!(registry.len(), 2);
}

/// The cap is per manager (7234688b), a plain resume carries none, a recycle excludes its predecessor, and a taskless spawn claims no task.
#[tokio::test]
async fn the_cap_and_the_task_claim_are_scoped_as_the_reference_scopes_them() {
    let registry = registry();
    let backend = Arc::new(FakeBackend::new());
    let start = |id: &'static str, key: ClaimKey| begin(&registry, id, key, &backend);
    start("a1", claim(ClaimMode::Spawn, Some("ta"), None).with_cap("m1", 1)).await.unwrap();
    let other_manager = start("b1", claim(ClaimMode::Spawn, Some("tb"), None).with_cap("m2", 1)).await;
    assert!(other_manager.is_ok(), "another manager's worker is not counted");
    let over = start("a2", claim(ClaimMode::Spawn, Some("tc"), None).with_cap("m1", 1)).await;
    assert!(matches!(over, Err(StartWithError::Start(StartError::Refused(_)))));
    let resumed = start("a3", claim(ClaimMode::Resume, Some("td"), Some("m1"))).await;
    assert!(resumed.is_ok(), "a plain resume has no cap");
    start("t1", claim(ClaimMode::Spawn, None, Some("m3"))).await.unwrap();
    let taskless = start("t2", claim(ClaimMode::Spawn, None, Some("m3"))).await;
    assert!(taskless.is_ok(), "taskless spawns never collide");
    let recycled = start("a1b", claim(ClaimMode::Recycle, Some("ta"), Some("m1")).excluding("a1")).await;
    assert!(recycled.is_ok(), "a recycle does not count its predecessor as a holder: {:?}", recycled.err());
    let refused = refusal(start("a1c", claim(ClaimMode::Recycle, Some("ta"), Some("m1")).excluding("zzz")).await);
    let holder = refused.holder.clone().unwrap_or_default();
    assert!(holder == "a1" || holder == "a1b", "either live worker of the task is named: {holder}");
    assert_eq!(
        refused.message(),
        format!("worker_recycle: taskId 'ta' already has a live worker ({holder}); stop or recycle it before re-spawning")
    );
}

/// When a task has both a start in progress and a live holder, a resume names the start in flight first and a spawn or recycle names the live
/// worker first: the order the reference checks them in (service.ts:3526-3532 against 11234 then 11361). A Plain claim sets the two up without
/// judging itself.
#[tokio::test]
async fn the_checks_run_in_the_order_the_reference_runs_them_for_each_path() {
    let registry = registry();
    start_plain(&registry, "holder", "t1").await;
    let (entered, in_prepare) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let starting = go(&registry, "starting", ClaimKey::new(ClaimMode::Plain, held(Some("t1"), None)), prepare);
    in_prepare.await.unwrap();
    let resume = refusal(go(&registry, "r", claim(ClaimMode::Resume, Some("t1"), None).excluding("r"), |_| Ok(spec())).await.unwrap());
    assert_eq!(resume.kind, ClaimRefusal::SpawnInFlight, "a resume looks at a start in flight first");
    let spawn = refusal(go(&registry, "s", claim(ClaimMode::Spawn, Some("t1"), None), |_| Ok(spec())).await.unwrap());
    assert_eq!(spawn.kind, ClaimRefusal::LiveWorker, "a spawn looks at the live holder first");
    release.send(()).unwrap();
    starting.await.unwrap().unwrap();
}

async fn start_plain(registry: &SessionRegistry, id: &str, task: &str) {
    go(registry, id, ClaimKey::new(ClaimMode::Plain, held(Some(task), None)), |_| Ok(spec())).await.unwrap().unwrap();
}

/// A live worker of `manager` on `task`, started without judging itself.
async fn start_held(registry: &SessionRegistry, id: &str, task: &str, manager: &str) {
    go(registry, id, ClaimKey::new(ClaimMode::Plain, held(Some(task), Some(manager))), |_| Ok(spec())).await.unwrap().unwrap();
}

/// The three resume paths and the cap (service.ts:12788-12795, 12822-12839): a manager's `worker_resume` judges the claim then the cap and refuses
/// a full cap for good; a park wake judges the cap FIRST and defers (typed transient) on a full one, so the wake is re-inserted, never dropped.
#[tokio::test]
async fn each_resume_path_judges_the_cap_and_the_claim_as_the_reference_does() {
    let registry = registry();
    start_held(&registry, "a1", "ta", "m").await;
    let key = |mode, task| claim(mode, Some(task), None).with_cap("m", 1);

    let manager = refusal(go(&registry, "w2", key(ClaimMode::WorkerResume, "tb"), |_| Ok(spec())).await.unwrap());
    assert_eq!((&manager.kind, manager.transient), (&ClaimRefusal::CapFull { cap: 1 }, false));
    assert_eq!(manager.message(), "worker concurrency cap reached (1); retry when a slot frees (a resume is not queued)");
    let wake = refusal(go(&registry, "w3", key(ClaimMode::ParkWake, "tb"), |_| Ok(spec())).await.unwrap());
    assert_eq!((&wake.kind, wake.transient), (&ClaimRefusal::CapFull { cap: 1 }, true), "a full cap defers a park wake");

    let held_task = refusal(go(&registry, "w4", key(ClaimMode::WorkerResume, "ta"), |_| Ok(spec())).await.unwrap());
    assert_eq!(held_task.kind, ClaimRefusal::LiveWorker, "a manager's resume looks at the task's claim before the cap");
    assert_eq!(
        held_task.message(),
        "that worker's task already has a live worker (a1); stop or recycle it before resuming",
        "worker_resume words the claim as service.ts:12790 does"
    );
    let held_task = refusal(go(&registry, "w5", key(ClaimMode::ParkWake, "ta"), |_| Ok(spec())).await.unwrap());
    assert_eq!((&held_task.kind, held_task.transient), (&ClaimRefusal::CapFull { cap: 1 }, true), "a park wake looks at the cap first");

    let plain = go(&registry, "w6", claim(ClaimMode::Resume, Some("tb"), Some("m")), |_| Ok(spec())).await.unwrap();
    assert!(plain.is_ok(), "a plain resume has no cap: {:?}", plain.err());
}

/// A claim the cap would refuse is first asked whether a merge in flight or a parked worker refuses it (service.ts:11234 before 11371), so the
/// caller is told the real reason and never queues a start that can never run. A park wake judges the cap first and never asks.
#[tokio::test]
async fn a_full_cap_gives_way_to_a_refusal_of_the_claims_facts() {
    let registry = registry();
    start_held(&registry, "a1", "ta", "m").await;
    let asked = Arc::new(Mutex::new(0_u32));
    let key = |mode, answer: Option<ClaimRefused>| {
        let asked = Arc::clone(&asked);
        let facts = Box::new(move || {
            *asked.lock().unwrap() += 1;
            answer
        });
        claim(mode, Some("tb"), None).with_cap("m", 1).with_facts(facts)
    };
    let merge = ClaimRefused::merge_in_flight(ClaimMode::Spawn, Some("tb".to_owned()), "op7".to_owned());
    let refused = refusal(go(&registry, "w2", key(ClaimMode::Spawn, Some(merge)), |_| Ok(spec())).await.unwrap());
    assert_eq!(refused.kind, ClaimRefusal::MergeInFlight { op: "op7".to_owned() }, "the merge is named, not the cap");
    let refused = refusal(go(&registry, "w3", key(ClaimMode::Spawn, None), |_| Ok(spec())).await.unwrap());
    assert_eq!(refused.kind, ClaimRefusal::CapFull { cap: 1 }, "no fact refuses: the cap does");
    assert_eq!(*asked.lock().unwrap(), 2, "each claim's facts ran once, without a slot");
    let parked = ClaimRefused::parked(ClaimMode::ParkWake, Some("tb".to_owned()), "w9".to_owned());
    let refused = refusal(go(&registry, "w4", key(ClaimMode::ParkWake, Some(parked)), |_| Ok(spec())).await.unwrap());
    assert_eq!(refused.kind, ClaimRefusal::CapFull { cap: 1 }, "a park wake judges the cap first, and defers");
    assert_eq!(*asked.lock().unwrap(), 2, "without asking");
    assert!(registry.get("w2").is_none() && registry.get("w3").is_none() && registry.get("w4").is_none());
}

/// A recycle's successor and the live predecessor it replaces are one seat: a third party's cap sees one, as the reference does, not two.
#[tokio::test]
async fn a_recycles_starting_successor_and_its_live_predecessor_are_one_cap_seat() {
    let registry = registry();
    start_held(&registry, "p", "t", "m").await;
    let (entered, in_prepare) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let recycle = go(&registry, "s", claim(ClaimMode::Recycle, Some("t"), Some("m")).excluding("p"), prepare);
    in_prepare.await.unwrap();
    let third = go(&registry, "x", claim(ClaimMode::Spawn, Some("tx"), None).with_cap("m", 2), |_| Ok(spec())).await.unwrap();
    assert!(third.is_ok(), "the predecessor and its successor in flight are one seat of the cap of 2: {:?}", third.err());
    let fourth = refusal(go(&registry, "y", claim(ClaimMode::Spawn, Some("ty"), None).with_cap("m", 2), |_| Ok(spec())).await.unwrap());
    assert_eq!(fourth.kind, ClaimRefusal::CapFull { cap: 2 }, "and the cap still holds: that seat and the third party's make two");
    release.send(()).unwrap();
    recycle.await.unwrap().unwrap();
}

/// A resume's Starting slot excludes its own row, which is no seat to take over: it is a seat of its own, so a third party at the cap is refused
/// while the resume is still preparing (the reference's resume is synchronous, so it can never be half-started).
#[tokio::test]
async fn a_resume_in_prepare_holds_its_own_cap_seat() {
    let registry = registry();
    let (entered, in_prepare) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let resume = go(&registry, "w1", claim(ClaimMode::Resume, Some("t1"), Some("m")).excluding("w1"), prepare);
    in_prepare.await.unwrap();
    let third = refusal(go(&registry, "x", claim(ClaimMode::Spawn, Some("tx"), None).with_cap("m", 1), |_| Ok(spec())).await.unwrap());
    assert_eq!(third.kind, ClaimRefusal::CapFull { cap: 1 }, "the resume in prepare is the one worker of the cap of 1");
    release.send(()).unwrap();
    resume.await.unwrap().unwrap();
}

/// A recycle excludes its predecessor as a LIVE holder, but a start of that predecessor still in progress (a resume in prepare) is a start in
/// flight on the task: the recycle is refused with the reference's transient text (service.ts:17892) instead of racing it to two live workers.
#[tokio::test]
async fn a_recycle_is_refused_while_its_predecessor_is_being_resumed() {
    let registry = registry();
    let (entered, in_prepare) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let resume = go(&registry, "p", claim(ClaimMode::Resume, Some("t"), Some("m")).excluding("p"), prepare);
    in_prepare.await.unwrap();
    let recycle =
        refusal(go(&registry, "s", claim(ClaimMode::Recycle, Some("t"), Some("m")).excluding("p"), |_| Ok(spec())).await.unwrap());
    assert_eq!((&recycle.kind, recycle.transient), (&ClaimRefusal::SpawnInFlight, true));
    assert_eq!(recycle.message(), "worker_recycle: taskId 't' already has a spawn or recycle in flight; retry once it settles");
    assert!(registry.get("s").is_none(), "the refused recycle reserved nothing");
    release.send(()).unwrap();
    resume.await.unwrap().unwrap();
}

/// Even a recycle that names its own id as the predecessor is a seat of its own, not the takeover of one.
#[tokio::test]
async fn a_recycle_naming_its_own_id_holds_a_cap_seat_of_its_own() {
    let registry = registry();
    let (entered, in_prepare) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let recycle = go(&registry, "s", claim(ClaimMode::Recycle, Some("t"), Some("m")).excluding("s"), prepare);
    in_prepare.await.unwrap();
    let third = refusal(go(&registry, "x", claim(ClaimMode::Spawn, Some("tx"), None).with_cap("m", 1), |_| Ok(spec())).await.unwrap());
    assert_eq!(third.kind, ClaimRefusal::CapFull { cap: 1 });
    release.send(()).unwrap();
    recycle.await.unwrap().unwrap();
}

/// `worker_resume` and `worker_unpark` are refused for a merge or gate in flight with the reference's own text (service.ts:12788), which is
/// neither the resume routes' wording nor the spawn path's.
#[tokio::test]
async fn a_managers_resume_refused_for_a_merge_says_what_the_reference_says() {
    let registry = registry();
    let facts = Box::new(|| Some(ClaimRefused::merge_in_flight(ClaimMode::WorkerResume, Some("t".to_owned()), "op7".to_owned())));
    let key = claim(ClaimMode::WorkerResume, Some("t"), Some("m")).with_facts(facts);
    let refused = refusal(go(&registry, "w1", key, |_| Ok(spec())).await.unwrap());
    assert_eq!(refused.message(), "a merge or gate for that worker's task is in flight; retry after it settles");
    assert!(refused.transient);
}

/// A recycle excludes only its own predecessor. With another live worker and a start in flight on the task, a recycle names the live worker
/// first (a spawn's order) and a resume names the start in flight first (service.ts:3526-3532, 11234 then 11361).
#[tokio::test]
async fn a_recycle_with_a_start_in_flight_and_another_live_holder_names_the_live_holder() {
    let registry = registry();
    start_held(&registry, "p", "t", "m").await;
    start_held(&registry, "q", "t", "m").await;
    let (entered, in_prepare) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let starting = go(&registry, "starting", ClaimKey::new(ClaimMode::Plain, held(Some("t"), Some("m"))), prepare);
    in_prepare.await.unwrap();
    let recycle = refusal(go(&registry, "r1", claim(ClaimMode::Recycle, Some("t"), None).excluding("p"), |_| Ok(spec())).await.unwrap());
    assert_eq!((&recycle.kind, recycle.holder.as_deref()), (&ClaimRefusal::LiveWorker, Some("q")), "p is excluded, q is not");
    let resume = refusal(go(&registry, "r2", claim(ClaimMode::Resume, Some("t"), None).excluding("p"), |_| Ok(spec())).await.unwrap());
    assert_eq!(resume.kind, ClaimRefusal::SpawnInFlight);
    release.send(()).unwrap();
    starting.await.unwrap().unwrap();
}

struct Failing;
impl PtyBackend for Failing {
    fn spawn(&self, _spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        Err(PtyError::Spawn("no engine".into()))
    }
}

/// B3 cleanup: whatever ends a start before a session exists removes what it wrote and frees the id. Files are tracked before they are written.
#[tokio::test]
async fn every_way_a_start_can_fail_or_be_abandoned_removes_its_files_and_frees_its_id() {
    let (registry, dir) = (registry(), dir("cleanup"));
    let writes = |name: &str| {
        let path = dir.join(name);
        (path.clone(), move |written: &mut Written| {
            written.track(&path);
            std::fs::write(&path, "token").map_err(|e| e.to_string())
        })
    };

    let (path, write) = writes("prepare-err.json");
    let outcome = registry
        .start_with("s1", ClaimKey::none(), Arc::new(FakeBackend::new()), SessionConfig::default(), move |written| {
            write(written)?;
            Err::<SpawnSpec, _>("the second write failed".to_owned())
        })
        .await;
    assert!(matches!(outcome, Err(StartWithError::Prepare(message)) if message == "the second write failed"));
    assert!(!path.exists(), "a prepare that failed after one write removed it");
    registry.adopt("s1", fake_child().0, SessionConfig::default()).expect("the id is free");

    let (path, write) = writes("spawn-err.json");
    let outcome = registry
        .start_with("s2", ClaimKey::none(), Arc::new(Failing), SessionConfig::default(), move |written| write(written).map(|()| spec()))
        .await;
    assert!(matches!(outcome, Err(StartWithError::Start(StartError::Spawn(_)))));
    assert!(!path.exists(), "a failed spawn removed what prepare wrote");
    registry.adopt("s2", fake_child().0, SessionConfig::default()).expect("the id is free");

    let (path, write) = writes("panic.json");
    let panicking = move |written: &mut Written| -> Result<SpawnSpec, String> {
        write(written)?;
        panic!("prepare panics");
    };
    let backend = Arc::new(FakeBackend::new());
    let outcome = registry.start_with("s3", ClaimKey::none(), backend, SessionConfig::default(), panicking).await;
    match outcome {
        Err(StartWithError::Start(error @ StartError::Join { panicked: true })) => {
            assert_eq!(error.to_string(), "the spawn task failed", "the panic's own message is never carried");
        }
        Err(other) => panic!("expected a panicked join, got {other:?}"),
        Ok(_) => panic!("a panicking prepare cannot start a session"),
    }
    assert!(!path.exists(), "a panicking prepare removed its file");
    registry.adopt("s3", fake_child().0, SessionConfig::default()).expect("the id is free");

    let (path, write) = writes("abandoned.json");
    let (entered, in_prepare) = oneshot::channel();
    let (release, gate) = std_mpsc::channel::<()>();
    let backend = Arc::new(FakeBackend::new());
    let abandoned = go_on(&registry, "s4", ClaimKey::none(), Arc::clone(&backend), move |written| {
        write(written)?;
        let _ = entered.send(());
        let _ = gate.recv_timeout(STUCK);
        Ok(spec())
    });
    in_prepare.await.unwrap();
    abandoned.abort();
    assert!(matches!(abandoned.await, Err(joined) if joined.is_cancelled()));
    assert!(path.exists(), "the blocking step is still running: nothing was removed under it");
    let retry = registry.adopt("s4", fake_child().0, SessionConfig::default());
    assert!(matches!(retry, Err(StartError::Duplicate(_))), "and the id is still held");
    release.send(()).unwrap();
    until_free(&registry, "s4").await;
    assert!(!path.exists(), "the abandoned start's file was removed before its id was freed");
    assert_eq!(backend.spawns(), 1, "the abandoned start still spawned its engine");
    assert!(backend.handle(0).unwrap().killed(), "and nobody was left holding it: the child was taken down before its id was freed");
}

struct Woken(AtomicBool);

impl Wake for Woken {
    fn wake(self: Arc<Self>) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// A start abandoned AFTER its blocking part finished (the future dropped without observing the result) leaves the result for the dropper, here
/// this async thread; the child's pty close must still happen on a blocking one. The start is polled once by hand, so its blocking part is
/// submitted; the join handle's wake says the part has ended, and only then is the start dropped, never polled again.
#[tokio::test]
async fn an_abandoned_successful_start_releases_its_child_on_a_blocking_thread() {
    let registry = registry();
    let backend = Arc::new(FakeBackend::new());
    let woken = Arc::new(Woken(AtomicBool::new(false)));
    let waker = Waker::from(Arc::clone(&woken));
    let (release, gate) = std_mpsc::channel::<()>();
    let mut start = Box::pin({
        let (registry, backend) = (registry.clone(), Arc::clone(&backend));
        async move {
            let prepare = move |_: &mut Written| {
                // Held until the first poll has returned: without it the blocking part can finish inside that poll and the start is not pending.
                // `STUCK` bounds the wait, so a release that is never sent fails the test instead of hanging it.
                let _ = gate.recv_timeout(STUCK);
                Ok::<_, String>(spec())
            };
            registry.start_with("s1", ClaimKey::none(), backend, SessionConfig::default(), prepare).await
        }
    });
    assert!(start.as_mut().poll(&mut Context::from_waker(&waker)).is_pending());
    release.send(()).unwrap();
    let mut spins: u64 = 0;
    while !woken.0.load(Ordering::SeqCst) {
        spins += 1;
        assert!(spins < 100_000_000, "the blocking part never finished");
        std::thread::yield_now();
    }
    drop(start);
    until_free(&registry, "s1").await;
    let child = backend.handle(0).unwrap();
    assert!(child.killed(), "the abandoned child was taken down");
    assert_ne!(child.killed_on(), Some(std::thread::current().id()), "and not on the async thread that dropped the start");
}

/// The claim's facts (a merge in flight, a parked worker) run after the start's slot is in place: a racing claim sees it. A refusal frees the
/// slot and the prepare step never runs.
#[tokio::test]
async fn facts_run_after_the_slot_is_visible_and_a_refusal_there_frees_it() {
    let registry = registry();
    let (entered, in_facts) = oneshot::channel();
    let (release, gate) = std_mpsc::channel::<()>();
    let facts = Box::new(move || {
        let _ = entered.send(());
        let _ = gate.recv_timeout(STUCK);
        Some(ClaimRefused::merge_in_flight(ClaimMode::Spawn, Some("t1".to_owned()), "op7".to_owned()))
    });
    let ran = Arc::new(Mutex::new(false));
    let probe = Arc::clone(&ran);
    let first = go(&registry, "w1", claim(ClaimMode::Spawn, Some("t1"), Some("m")).with_facts(facts), move |_| {
        *probe.lock().unwrap() = true;
        Ok(spec())
    });
    in_facts.await.unwrap();
    let racing = refusal(go(&registry, "w2", claim(ClaimMode::Spawn, Some("t1"), Some("m")), |_| Ok(spec())).await.unwrap());
    assert_eq!(racing.kind, ClaimRefusal::SpawnInFlight, "the first start's slot was already visible while its facts ran");
    release.send(()).unwrap();
    let refused = refusal(first.await.unwrap());
    assert_eq!(refused.kind, ClaimRefusal::MergeInFlight { op: "op7".to_owned() });
    assert!(refused.transient);
    assert!(!*ran.lock().unwrap(), "a refused claim never prepared");
    registry.adopt("w1", fake_child().0, SessionConfig::default()).expect("the refusal freed the id");
}

/// A facts closure that panics is a failed start, not a held id: the blocking thread unwinds, which drops the reservation, and the start answers `Join`.
#[tokio::test]
async fn a_panicking_facts_closure_frees_the_id_and_the_prepare_step_never_runs() {
    let registry = registry();
    let ran = Arc::new(Mutex::new(false));
    let probe = Arc::clone(&ran);
    let facts = Box::new(|| -> Option<ClaimRefused> { panic!("the facts closure panics") });
    let outcome = go(&registry, "w1", claim(ClaimMode::Spawn, Some("t1"), Some("m")).with_facts(facts), move |_| {
        *probe.lock().unwrap() = true;
        Ok(spec())
    })
    .await
    .unwrap();
    assert!(matches!(outcome, Err(StartWithError::Start(StartError::Join { panicked: true }))), "the start answered something else");
    assert!(!*ran.lock().unwrap(), "a start whose facts panicked never prepared");
    assert!(!registry.is_live_or_starting("w1"), "the id is free");
    registry.adopt("w1", fake_child().0, SessionConfig::default()).expect("the panic freed the id");
}

/// A recycle carries no cap by construction: the key's fields are public, so a `Cap` set on a recycle by a struct update, a field write or a release
/// build (where the builder's debug assertion is gone) must still never be judged, or the recycle would be refused with `concurrency cap reached`,
/// a text the reference never gives a recycle (service.ts 17826-18290). A spawn with the same cap is still refused, so the cap is real.
#[tokio::test]
async fn a_cap_set_on_a_recycle_by_any_route_is_never_judged() {
    let registry = registry();
    let backend = Arc::new(FakeBackend::new());
    start_held(&registry, "a1", "ta", "m").await;
    let cap = || Cap { manager_id: "m".to_owned(), limit: 1 };
    let mut recycle = claim(ClaimMode::Recycle, Some("tb"), Some("m"));
    recycle.cap = Some(cap());
    begin(&registry, "r1", recycle, &backend).await.expect("a recycle is never cap-judged");
    let mut spawn = claim(ClaimMode::Spawn, Some("tc"), Some("m"));
    spawn.cap = Some(cap());
    let refused = refusal(begin(&registry, "s1", spawn, &backend).await);
    assert_eq!(refused.kind, ClaimRefusal::CapFull { cap: 1 }, "the same cap refuses a spawn");
}

/// A start held in its prepare step, with a stop asked of it meanwhile: the registry answers `Deferred`, never a handle.
async fn stop_a_held_start(
    registry: &SessionRegistry,
    backend: Arc<dyn PtyBackend>,
    stops: &[KillMode],
) -> (tokio::task::JoinHandle<Outcome>, std_mpsc::Sender<()>) {
    let (entered, entered_rx) = oneshot::channel();
    let (prepare, release) = gated(None, entered);
    let (registry_for_start, id) = (registry.clone(), "s1");
    let start =
        tokio::spawn(async move { registry_for_start.start_with(id, ClaimKey::none(), backend, SessionConfig::default(), prepare).await });
    entered_rx.await.unwrap();
    assert!(registry.get("s1").is_none(), "a start in progress has no handle");
    for how in stops {
        assert!(matches!(registry.stop_target("s1", *how), StopTarget::Deferred), "a start in progress defers the stop");
    }
    (start, release)
}

/// A stop that arrives while the start is still preparing is applied the moment the engine is up: the engine is killed, the id is released.
#[tokio::test]
async fn a_hard_stop_during_a_start_kills_the_engine_once_it_is_up() {
    let (registry, backend) = (registry(), Arc::new(FakeBackend::new()));
    let (start, release) = stop_a_held_start(&registry, backend.clone(), &[KillMode::Hard]).await;
    release.send(()).unwrap();
    start.await.unwrap().unwrap();
    tokio::time::timeout(STUCK, registry.wait_released("s1")).await.expect("the stopped session was released");
    assert_eq!(backend.spawns(), 1);
    assert!(backend.handle(0).unwrap().killed(), "the engine that came up after the stop was asked for was killed");
}

/// The graceful stop is applied too: the engine gets its Ctrl-C, and the session ends when the engine does.
#[tokio::test]
async fn a_graceful_stop_during_a_start_reaches_the_engine_once_it_is_up() {
    let (registry, backend) = (registry(), Arc::new(FakeBackend::new()));
    let (start, release) = stop_a_held_start(&registry, backend.clone(), &[KillMode::Graceful]).await;
    release.send(()).unwrap();
    start.await.unwrap().unwrap();
    let engine = backend.handle(0).unwrap();
    let mut written = Vec::new();
    for _ in 0..10_000 {
        written.extend(engine.written());
        if written.iter().any(|chunk| chunk == b"\x03") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert!(written.iter().any(|chunk| chunk == b"\x03"), "the deferred graceful stop wrote the engine's Ctrl-C: {written:?}");
    engine.exit(0);
    tokio::time::timeout(STUCK, registry.wait_released("s1")).await.expect("the stopped session was released");
}

/// A hard stop asked after a graceful one, both before the engine is up, is still hard (the graceful kill alone takes six seconds), and the
/// reverse order does not soften it.
#[tokio::test]
async fn a_hard_stop_outranks_a_graceful_one_recorded_for_the_same_start() {
    for stops in [[KillMode::Graceful, KillMode::Hard], [KillMode::Hard, KillMode::Graceful]] {
        let (registry, backend) = (registry(), Arc::new(FakeBackend::new()));
        let (start, release) = stop_a_held_start(&registry, backend.clone(), &stops).await;
        release.send(()).unwrap();
        start.await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(3), registry.wait_released("s1")).await.expect("a hard stop ends it promptly");
        assert!(backend.handle(0).unwrap().killed(), "{stops:?}: the kill was hard");
    }
}

/// A start that fails after a stop was recorded for it ends clean: nothing is killed, the id is free, and the stop does not follow the id to the
/// next session that takes it.
#[tokio::test]
async fn a_start_that_fails_after_a_pending_stop_ends_clean_and_leaves_no_stop_behind() {
    let registry = registry();
    let (start, release) = stop_a_held_start(&registry, Arc::new(Failing), &[KillMode::Hard]).await;
    release.send(()).unwrap();
    assert!(matches!(start.await.unwrap(), Err(StartWithError::Start(StartError::Spawn(_)))), "the spawn failed");
    assert!(!registry.is_live_or_starting("s1"), "the id is free");
    let (child, engine) = fake_child();
    let next = registry.adopt("s1", child, SessionConfig::default()).expect("the failed start freed the id");
    assert!(matches!(registry.stop_target("s1", KillMode::Hard), StopTarget::Live(_)), "the next session is live, not starting");
    assert!(!engine.killed(), "the stop recorded for the failed start did not follow the id");
    drop(next);
}
