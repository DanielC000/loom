//! The pin assertions (card 86dda757): every boot stage that writes into the home before the store is open asserts it first.
//!
//! The swap is a link that is RETARGETED, not one made over a plain directory: the claim's lock file is open inside the home, and Windows refuses to
//! rename or remove a directory with an open file in it. The home is reached through `x -> t1` while the boot claims it; at a named stage the hook
//! points `x` somewhere else. Every swap test checks first, with `std::fs` alone, that the link really reaches the other directory.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use loom_contract::test_support::{link_dir, unlink_dir};
use loom_store::OpenedDb;

mod backup_guard;
mod deny_roots;
mod home_guard;
mod skills_guard;
mod usage_gate;
mod usage_guard;

use super::tests::{agent_env, link, names_in, TempHome};
use super::*;
use crate::real_home::RefusalKind;
use crate::shutdown_marker;
use crate::stopping::{Coordinator, MarkerSink, MarkerWriter};

/// Every assertion site, in the order a plain boot reaches them.
const STAGES: [&str; 11] = [
    "EnsureDirs",
    "SeedGlobalSkills",
    "the backup",
    "the backup source opened",
    "the backup source",
    "the DB open",
    "the DB opened",
    "loom.db migrations",
    "loom.db migrated",
    "the shutdown marker read",
    "the loopback secret",
];
const REACH: &str = "reach.txt";
const MARKER_FILE: &str = "last-shutdown.json";
const KEY_FILE: &str = "gateway-loopback.key";

struct Scene {
    scratch: TempHome,
    env: Env,
    x: PathBuf,
    stamp: PathBuf,
    t2_home: PathBuf,
    claimed: PathBuf,
}

/// `x -> t1` and the home `x/.loom`; `t2` and the protected `real/.loom` each hold an empty `loom.db` and a `reach.txt`, which `t1/.loom` does not.
fn scene(name: &str) -> Option<Scene> {
    let scratch = TempHome(std::env::temp_dir().join(format!("loom-pin-{name}-{}", std::process::id())));
    std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
    let (t1, t2, x) = (scratch.0.join("t1"), scratch.0.join("t2"), scratch.0.join("x"));
    let (stamp, t2_home, claimed) = (scratch.0.join("real").join(".loom"), t2.join(".loom"), t1.join(".loom"));
    for dir in [&stamp, &t2_home, &claimed] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("loom.db"), b"").unwrap();
    }
    std::fs::write(stamp.join(REACH), b"x").unwrap();
    std::fs::write(t2_home.join(REACH), b"x").unwrap();
    if !link(&t1, &x) {
        loom_contract::test_support::skip("no directory link");
        return None;
    }
    let env = agent_env(&scratch.0, &x.join(".loom"), &stamp);
    assert!(env.home.starts_with(&scratch.0) && stamp.starts_with(&scratch.0), "the test never names a real home");
    Some(Scene { scratch, env, x, stamp, t2_home, claimed })
}

struct Swap {
    fired: Arc<AtomicBool>,
    reached: Arc<AtomicBool>,
}

/// A stage hook that points `x` at `to` the first time `stage` is reached at `moment`, and records whether `x/.loom/reach.txt` then exists. With
/// `carry` the held lock file is first renamed `from -> to`, so the swapped-to home also holds the claim's own lock file.
fn swap_at(
    x: &Path,
    moment: Moment,
    stage: &'static str,
    to: PathBuf,
    carry: Option<(PathBuf, PathBuf)>,
) -> (impl Fn(Moment, &'static str) + Send + Sync + 'static, Swap) {
    let (fired, reached) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let swap = Swap { fired: fired.clone(), reached: reached.clone() };
    let x = x.to_path_buf();
    let hook = move |at_moment: Moment, at: &'static str| {
        if at_moment == moment && at == stage && !fired.swap(true, Ordering::SeqCst) {
            let carried = carry.as_ref().is_none_or(|(from, into)| std::fs::rename(from, into).is_ok());
            unlink_dir(&x);
            let linked = link_dir(&to, &x);
            reached.store(carried && linked && std::fs::metadata(x.join(".loom").join(REACH)).is_ok(), Ordering::SeqCst);
        }
    };
    (hook, swap)
}

/// What the swapped-to home may hold after a refused boot: `loom.db`, `reach.txt` and the files the test planted there (`seeded`, kept as they were).
fn nothing_written_to(dir: &Path, seeded: &[Planted]) {
    let mut want = vec!["loom.db", REACH];
    want.extend(seeded.iter().map(|(name, _)| *name));
    want.sort_unstable();
    assert_eq!(names_in(dir), want, "something was written into, or removed from, the swapped-to home");
    assert_eq!(std::fs::metadata(dir.join("loom.db")).unwrap().len(), 0, "loom.db in the swapped-to home was written");
    for (name, content) in seeded {
        assert_eq!(std::fs::read(dir.join(name)).unwrap(), *content, "{name} in the swapped-to home was changed");
    }
}

/// A file a test plants in the homes before the boot, with its content.
type Planted = (&'static str, &'static [u8]);

const PLANTED: &[u8] = b"{}";
/// A marker the boot would read and unlink through a swapped path.
const PLANTED_MARKER: Planted = (MARKER_FILE, PLANTED);
/// An EMPTY key: `load_or_create` finds no usable key in it and renames a new key over it, so it is the one a swapped write would change.
const PLANTED_EMPTY_KEY: Planted = (KEY_FILE, b"");

/// Boots with `x` pointed at the protected home (`to_protected`) or at another plain home (`t2`) right before `stage`'s assertion.
async fn swap_test(name: &str, stage: &'static str, to_protected: bool) {
    swap_at_moment(name, Moment::Before, stage, stage, to_protected, &[]).await;
}

/// `swap_test` with `seeded` files planted in the swapped-to home first: a write or an unlink through the swapped path shows up there.
async fn swap_test_seeded(name: &str, stage: &'static str, to_protected: bool, seeded: &[Planted]) {
    swap_at_moment(name, Moment::Before, stage, stage, to_protected, seeded).await;
}

/// `swap_test` with the swap at `moment` of `swap_stage`; the refusal is expected at `stage`.
async fn swap_at_moment(name: &str, moment: Moment, swap_stage: &'static str, stage: &'static str, to_protected: bool, seeded: &[Planted]) {
    let Some(scene) = scene(name) else { return };
    for dir in [&scene.stamp, &scene.t2_home] {
        for (file, content) in seeded {
            std::fs::write(dir.join(file), content).unwrap();
        }
    }
    let (to, swapped_to) = if to_protected {
        (scene.scratch.0.join("real"), scene.stamp.clone())
    } else {
        (scene.scratch.0.join("t2"), scene.t2_home.clone())
    };
    let (hook, swap) = swap_at(&scene.x, moment, swap_stage, to, None);
    let progress = BootProgress::default();
    let outcome = prepare_at_stages(&scene.env, &progress, || {}, hook).await;
    assert!(swap.fired.load(Ordering::SeqCst), "the stage {swap_stage} was never reached: this test proved nothing");
    assert!(swap.reached.load(Ordering::SeqCst), "the link does not reach the other home: this test proved nothing");
    let error = match outcome {
        Ok(prepared) => {
            prepared.store.close().await;
            unreachable!("the swapped home was not refused before {stage}: the boot went on")
        }
        Err(error) => error,
    };
    let Some(refused) = error.downcast_ref::<RealHomeRefused>() else { unreachable!("refused with something else: {error:#}") };
    let want = if to_protected { RefusalKind::RealHome } else { RefusalKind::HomeMoved };
    assert_eq!(refused.kind, want, "refused for the wrong reason at {stage}: {error:#}");
    assert_eq!(refused.stage, Some(stage), "refused at another stage than the swap: {error:#}");
    assert!(refused.to_string().starts_with("[boot] REFUSING to start: ") && refused.to_string().ends_with(&format!("(before: {stage})")));
    assert!(!refused.to_string().contains("Nothing else was written"), "a refusal at a stage cannot claim that nothing was written");
    nothing_written_to(&swapped_to, seeded);
    assert!(progress.home_cleared() && progress.home_refused(), "a refusal past the clearing must stop the shutdown marker");
    let freed = HomeLock::acquire_once_released(&scene.claimed, HomeLock::RELEASE_BOUND).await;
    assert!(freed.is_ok(), "the refused boot kept its claim: {:?}", freed.err());
}

/// Positive control, first on purpose: with no swap the boot reaches every assertion site in order, so a swap test that passes did not pass by a
/// site that is never called, and a removed site fails here by name.
#[tokio::test]
async fn a_boot_with_no_swap_asserts_at_every_stage_in_order() {
    let Some(scene) = scene("control") else { return };
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let progress = BootProgress::default();
    let test_thread = std::thread::current().id();
    let outcome = prepare_at_stages(
        &scene.env,
        &progress,
        || {},
        move |moment, stage| {
            if moment == Moment::Before {
                sink.lock().unwrap().push((stage, std::thread::current().id()));
            }
        },
    )
    .await;
    let prepared = outcome.unwrap_or_else(|e| unreachable!("a plain linked home was refused: {e:#}"));
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.iter().map(|(stage, _)| *stage).collect::<Vec<_>>(), STAGES, "the assertion sites reached, in order");
    for (stage, thread) in seen.iter().filter(|(stage, _)| ["the shutdown marker read", "the loopback secret"].contains(stage)) {
        assert_ne!(*thread, test_thread, "{stage} was asked on the async side, not inside its blocking job");
    }
    assert!(progress.home_cleared() && !progress.home_refused());
    assert_eq!(names_in(&scene.stamp), ["loom.db", REACH], "the control wrote into the protected home");
    assert!(scene.claimed.join(KEY_FILE).exists(), "the control: the secret is created in the claimed home");
    prepared.store.close().await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_before_ensure_dirs_is_refused() {
    swap_test("p-dirs", "EnsureDirs", true).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_skill_seed_is_refused() {
    swap_test("p-seed", "SeedGlobalSkills", true).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_backup_is_refused() {
    swap_test("p-backup", "the backup", true).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_after_the_backup_source_opens_is_refused() {
    swap_test("p-source", "the backup source", true).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_db_open_is_refused() {
    swap_test("p-open", "the DB open", true).await;
}

/// The swap lands AFTER the open's own assertion passed and STAYS: the open itself reaches the protected `loom.db`, and the check right after it
/// ("the DB opened", card f7c02809: the path assertion first, then the opened file) must refuse before any statement (the protected file stays empty,
/// with no write-ahead log beside it). A swap that is undone before that check is the away-and-back tests below.
#[tokio::test]
async fn a_swap_that_stays_in_place_through_the_db_open_is_refused_before_any_statement() {
    swap_at_moment("p-during-open", Moment::After, "the DB open", "the DB opened", true, &[]).await;
}

/// The swap lands between the open and the first statement.
#[tokio::test]
async fn a_swap_to_the_protected_home_after_the_db_open_is_refused_before_any_statement() {
    swap_test("p-migrate", "loom.db migrations", true).await;
}

/// A swap to another PLAIN home, so the real-home predicate has nothing to refuse: the pin does, by name (`HomeMoved`), ahead of the lock compare.
#[tokio::test]
async fn a_swap_to_another_plain_home_is_refused_by_the_pin_before_the_skill_seed() {
    swap_test("m-seed", "SeedGlobalSkills", false).await;
}

#[tokio::test]
async fn a_swap_to_another_plain_home_is_refused_by_the_pin_after_the_db_open() {
    swap_test("m-migrate", "loom.db migrations", false).await;
}

// The two writes after the store is open (card cd5d7990, rows B1 and B2 of d13d92cd): the marker's read-and-unlink and the loopback secret. A path
// assertion is all either can have, so the home retargeted away and back before the stage is NOT refused (the write then reaches the claimed home);
// what is refused is a home still retargeted when the stage asks. Each test plants the file the write would touch in the swapped-to home.

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_marker_read_leaves_its_marker_alone() {
    swap_test_seeded("p-marker", "the shutdown marker read", true, &[PLANTED_MARKER]).await;
}

#[tokio::test]
async fn a_swap_to_another_plain_home_before_the_marker_read_leaves_its_marker_alone() {
    swap_test_seeded("m-marker", "the shutdown marker read", false, &[PLANTED_MARKER]).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_loopback_secret_writes_no_key_there() {
    swap_test("p-secret", "the loopback secret", true).await;
}

#[tokio::test]
async fn a_swap_to_another_plain_home_before_the_loopback_secret_writes_no_key_there() {
    swap_test("m-secret", "the loopback secret", false).await;
}

// The same swaps, landing right after the stage BEFORE (so before the job starts): a job that reads, unlinks or writes ahead of its assertion has
// already acted on the swapped-to home when it refuses, which the swaps above (landing at the assertion itself) cannot show.

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_marker_job_leaves_its_marker_alone() {
    swap_at_moment("p-marker-gap", Moment::After, "loom.db migrated", MARKER_STAGE, true, &[PLANTED_MARKER]).await;
}

#[tokio::test]
async fn a_swap_to_another_plain_home_before_the_marker_job_leaves_its_marker_alone() {
    swap_at_moment("m-marker-gap", Moment::After, "loom.db migrated", MARKER_STAGE, false, &[PLANTED_MARKER]).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_secret_job_writes_no_key_there() {
    swap_at_moment("p-secret-gap", Moment::After, MARKER_STAGE, SECRET_STAGE, true, &[]).await;
}

#[tokio::test]
async fn a_swap_to_another_plain_home_before_the_secret_job_writes_no_key_there() {
    swap_at_moment("m-secret-gap", Moment::After, MARKER_STAGE, SECRET_STAGE, false, &[]).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_before_the_secret_job_leaves_its_empty_key_alone() {
    swap_at_moment("p-key-gap", Moment::After, MARKER_STAGE, SECRET_STAGE, true, &[PLANTED_EMPTY_KEY]).await;
}

#[tokio::test]
async fn a_swap_to_another_plain_home_before_the_secret_job_leaves_its_empty_key_alone() {
    swap_at_moment("m-key-gap", Moment::After, MARKER_STAGE, SECRET_STAGE, false, &[PLANTED_EMPTY_KEY]).await;
}

/// The positive side: a home sent away right after the migrations and back before the marker stage is not refused (a path assertion has nothing to
/// refuse, the pin is the same directory again). The marker is then read, and unlinked, from the CLAIMED home; the files planted in the other home stay.
#[tokio::test]
async fn a_home_sent_away_and_back_before_the_marker_stage_reads_the_marker_from_the_claimed_home() {
    let Some(scene) = scene("aba-marker") else { return };
    let marker = shutdown_marker::Marker::for_stop("SIGTERM", 7, "2026-12-18T00:00:00.000Z".into());
    shutdown_marker::write(&scene.claimed, &marker).await;
    for dir in [&scene.stamp, &scene.t2_home] {
        std::fs::write(dir.join(MARKER_FILE), PLANTED).unwrap();
    }
    let (hook, aba) = away_and_back(&scene.x, Shape::Link.moves(&scene), "loom.db migrated", (MARKER_STAGE, SECRET_STAGE));
    let progress = BootProgress::default();
    let outcome = prepare_at_stages(&scene.env, &progress, || {}, hook).await;
    assert!(aba.away.load(Ordering::SeqCst), "the home path never led to the other home: this test proved nothing");
    assert!(aba.back.load(Ordering::SeqCst), "the home path was not back at the claimed home: this test proved nothing");
    let prepared = outcome.unwrap_or_else(|e| unreachable!("a home that was back at its stage was refused: {e:#}"));
    assert_eq!(prepared.shutdown_marker.as_ref().map(|read| read.pid), Some(7), "the marker was not read from the claimed home");
    assert!(!scene.claimed.join(MARKER_FILE).exists(), "the claimed home's marker was not unlinked");
    assert!(!progress.home_refused());
    nothing_written_to(&scene.t2_home, &[PLANTED_MARKER]);
    nothing_written_to(&scene.stamp, &[PLANTED_MARKER]);
    prepared.store.close().await;
}

/// The marker stage's refusal ends the boot before the secret stage: nothing after it ran, so the protected home holds no key either.
#[tokio::test]
async fn a_refusal_at_the_marker_read_stops_the_boot_before_the_loopback_secret() {
    let Some(scene) = scene("marker-then-secret") else { return };
    let (hook, swap) = swap_at(&scene.x, Moment::Before, "the shutdown marker read", scene.scratch.0.join("real"), None);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let hook = move |moment: Moment, stage: &'static str| {
        hook(moment, stage);
        sink.lock().unwrap().push(stage);
    };
    let progress = BootProgress::default();
    let outcome = prepare_at_stages(&scene.env, &progress, || {}, hook).await;
    assert!(swap.fired.load(Ordering::SeqCst) && swap.reached.load(Ordering::SeqCst), "the swap never happened: this test proved nothing");
    assert!(outcome.is_err() && progress.home_refused(), "the swapped home was not refused");
    assert!(!seen.lock().unwrap().contains(&"the loopback secret"), "the boot went on to the secret after a refusal");
    assert!(!scene.stamp.join(KEY_FILE).exists() && !scene.claimed.join(KEY_FILE).exists(), "a key was written after the refusal");
}

/// Runs the boot, then a stop request arrives and the boot never finishes: the stop is the only way out, as with a signal that lands after the
/// boot found the home swapped. A swap at `stage_swap` must have fired and been refused as a protected home. The writer is the real, guarded one:
/// the caller reads what it left on disk. A boot that went through keeps its store open until the stop has been handled.
async fn stop_after_boot(scene: &Scene, stage_swap: Option<&'static str>) {
    let progress = BootProgress::default();
    let coordinator = Coordinator::bounded(MarkerWriter::guarded(scene.env.home.clone(), &progress), std::time::Duration::from_secs(30));
    let probe = Mutex::new(None::<Store>);
    let (stop, mut requests) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (hook, swap) = swap_at(&scene.x, Moment::Before, stage_swap.unwrap_or("never"), scene.scratch.0.join("real"), None);
    let booting = async {
        match prepare_at_stages(&scene.env, &progress, || {}, hook).await {
            Ok(prepared) => {
                assert!(stage_swap.is_none(), "the swapped home was not refused: the boot went on");
                *probe.lock().unwrap() = Some(prepared.store.clone());
            }
            Err(error) => {
                assert!(stage_swap.is_some() && swap.fired.load(Ordering::SeqCst), "refused with no swap: {error:#}");
                let Some(refused) = error.downcast_ref::<RealHomeRefused>() else { unreachable!("refused with something else: {error:#}") };
                assert_eq!((refused.kind, refused.stage), (RefusalKind::RealHome, stage_swap), "{error:#}");
            }
        }
        stop.send("SIGTERM".to_owned()).unwrap();
        std::future::pending::<anyhow::Result<()>>().await
    };
    let stopped = coordinator.boot(booting, &mut requests).await;
    assert!(stopped.is_ok_and(|ran| ran.is_none()), "the stop ended the boot");
    let kept = probe.lock().unwrap().take();
    if let Some(store) = kept {
        store.close().await;
    }
}

#[tokio::test]
async fn a_stop_after_a_clean_boot_writes_the_marker() {
    let Some(scene) = scene("stop-clean") else { return };
    stop_after_boot(&scene, None).await;
    let marker = shutdown_marker::read_and_clear(&scene.claimed).await.expect("the control: a cleared home gets its marker");
    assert_eq!(marker.signal.as_deref(), Some("SIGTERM"));
}

/// The stop arrives after the refusal. Without the flag the home is "locked and cleared" and the writer would write the marker (the home path now
/// reaches the protected home, so the pin alone refuses too: the flag is what keeps the answer a refusal once a swap is reverted).
#[tokio::test]
async fn a_stop_after_a_pin_refusal_writes_no_marker() {
    let Some(scene) = scene("stop-refused") else { return };
    stop_after_boot(&scene, Some("SeedGlobalSkills")).await;
    no_marker_anywhere(&scene);
    assert_eq!(names_in(&scene.stamp), ["loom.db", REACH], "nothing, a marker or a crash.log included, reached the protected home");
}

/// A writer that says when a stop's write has ended, whatever it did.
struct Announcing {
    inner: MarkerWriter,
    recorded: Mutex<std::sync::mpsc::Sender<()>>,
}

impl MarkerSink for Announcing {
    fn record<'a>(&'a self, reason: &'a str) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            self.inner.record(reason).await;
            let _ = self.recorded.lock().unwrap().send(());
        })
    }
}

/// What a stop that lands between two stages did: whether the boot was refused, and which homes hold a marker file.
struct Stopped {
    refused: bool,
    in_claimed_home: bool,
    in_swapped_home: bool,
}

/// The stop arrives right after `EnsureDirs`'s assertion passed (and, with `swap`, after `x` was pointed at another plain home) and BEFORE the next
/// stage's assertion, so no stage has refused yet. The hook, on that stage's own blocking thread, sends the stop and waits for what it does: a
/// refusal, or a marker file in either home. The real marker writer is used, so a marker is a file in a real directory.
async fn stop_between_stages(scene: &Scene, swap: bool) -> Stopped {
    let progress = BootProgress::default();
    let (recorded, answered) = std::sync::mpsc::channel::<()>();
    let coordinator = Coordinator::bounded(
        Announcing { inner: MarkerWriter::guarded(scene.env.home.clone(), &progress), recorded: Mutex::new(recorded) },
        std::time::Duration::from_secs(30),
    );
    let (stop, mut requests) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (claimed_marker, swapped_marker) = (scene.claimed.join(shutdown_marker::FILE_NAME), scene.t2_home.join(shutdown_marker::FILE_NAME));
    let (swapper, swapped) = swap_at(&scene.x, Moment::After, "EnsureDirs", scene.scratch.0.join("t2"), None);
    let (sent, answered) = (AtomicBool::new(false), Mutex::new(answered));
    let hook = move |moment: Moment, stage: &'static str| {
        if moment != Moment::After || stage != "EnsureDirs" || sent.swap(true, Ordering::SeqCst) {
            return;
        }
        if swap {
            swapper(moment, stage);
        }
        stop.send("SIGTERM".to_owned()).unwrap();
        // This job runs on a blocking thread: it waits for the stop's marker write to end, refused or made, before the next stage may assert.
        answered.lock().unwrap().recv_timeout(std::time::Duration::from_secs(20)).expect("the stop was neither refused nor recorded");
    };
    let booting = prepare_at_stages(&scene.env, &progress, || {}, hook);
    let stopped = coordinator.boot(booting, &mut requests).await;
    assert!(stopped.is_ok_and(|ran| ran.is_none()), "the stop ended the boot");
    assert!(
        !swap || (swapped.fired.load(Ordering::SeqCst) && swapped.reached.load(Ordering::SeqCst)),
        "the swap did not happen: this test proved nothing"
    );
    let freed = HomeLock::acquire_once_released(&scene.claimed, HomeLock::RELEASE_BOUND).await;
    assert!(freed.is_ok(), "the stage job still holds the claim: {:?}", freed.err());
    Stopped { refused: progress.home_refused(), in_claimed_home: claimed_marker.exists(), in_swapped_home: swapped_marker.exists() }
}

/// Control: with no swap the pin still holds when the stop lands mid-boot, so the marker is written into the claimed home.
#[tokio::test]
async fn a_stop_between_two_stages_of_an_unswapped_boot_writes_the_marker() {
    let Some(scene) = scene("between-clean") else { return };
    let stopped = stop_between_stages(&scene, false).await;
    assert!(
        stopped.in_claimed_home && !stopped.in_swapped_home && !stopped.refused,
        "the control: the cleared, unswapped home gets its marker"
    );
}

/// The marker write is a boot write: a swap after one stage's assertion and a stop before the next one must not plant a clean-stop marker in the
/// swapped-to home, where it would suppress the crash recovery of that home's next boot.
#[tokio::test]
async fn a_stop_between_two_stages_after_a_swap_writes_no_marker_into_the_swapped_home() {
    let Some(scene) = scene("between-swapped") else { return };
    let stopped = stop_between_stages(&scene, true).await;
    assert!(!stopped.in_swapped_home, "a stop marker was planted in the swapped-to home");
    assert!(stopped.refused && !stopped.in_claimed_home, "the stop was not refused by the boot-phase marker assertion");
}

/// The held lock file is MOVED into another plain home, then the home path is retargeted there (a same-name revert would look the same): the real-home
/// predicate passes, the lock file is a plain file at the new home's `daemon.lock` with one link and the held identity, so only the pin compare refuses.
/// Windows: the lock is opened with `FILE_SHARE_DELETE`, so the move is plausible there; the premise check says whether it happened (unverified until
/// a hosted run).
#[tokio::test]
async fn a_held_lock_moved_along_with_a_retargeted_home_is_refused_by_the_pin_alone() {
    let Some(scene) = scene("carry") else { return };
    let lock = super::tests::LOCK;
    let carry = (scene.claimed.join(lock), scene.t2_home.join(lock));
    let (hook, swap) = swap_at(&scene.x, Moment::Before, "SeedGlobalSkills", scene.scratch.0.join("t2"), Some(carry));
    let progress = BootProgress::default();
    let outcome = prepare_at_stages(&scene.env, &progress, || {}, hook).await;
    assert!(swap.fired.load(Ordering::SeqCst), "the stage was never reached: this test proved nothing");
    assert!(
        swap.reached.load(Ordering::SeqCst),
        "the lock was not moved into the other home, or the link does not reach it: this test proved nothing"
    );
    let error = match outcome {
        Ok(prepared) => {
            prepared.store.close().await;
            unreachable!("a held lock moved along with the retargeted home was not refused: the boot went on")
        }
        Err(error) => error,
    };
    let Some(refused) = error.downcast_ref::<RealHomeRefused>() else { unreachable!("refused with something else: {error:#}") };
    assert_eq!((refused.kind, refused.stage), (RefusalKind::HomeMoved, Some("SeedGlobalSkills")), "{error:#}");
    assert_eq!(names_in(&scene.t2_home), [lock, "loom.db", REACH], "something was written into the swapped-to home");
    assert_eq!(std::fs::metadata(scene.t2_home.join("loom.db")).unwrap().len(), 0, "loom.db in the swapped-to home was written");
}

/// The home DIRECTORY stays, only its lock file is moved aside and replaced by a link to the protected lock (the held file is RENAMED, not unlinked:
/// the carry test above shows a held lock can be renamed on Windows). The pin and the real-home predicate both pass, so only the lock compare inside
/// the assertion can refuse. A host that cannot make a file link skips the case (probed first; `LOOM_TEST_NO_SKIP=1` makes the probe fail instead).
/// Only a refusal to rename the HELD lock fails the test: that is the answer to whether Windows allows it.
#[tokio::test]
async fn a_lock_file_swapped_for_a_link_to_the_protected_lock_is_refused_before_the_skill_seed() {
    let Some(scene) = scene("leaf") else { return };
    let protected_lock = scene.stamp.join(super::tests::LOCK);
    std::fs::write(&protected_lock, b"").unwrap();
    if !loom_contract::test_support::link_file(&protected_lock, &scene.scratch.0.join("probe-link")) {
        return;
    }
    let home_lock = scene.claimed.join(super::tests::LOCK);
    let (moved, swapped) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let (renamed, flag, target, at) = (moved.clone(), swapped.clone(), protected_lock.clone(), home_lock.clone());
    let hook = move |moment: Moment, stage: &'static str| {
        if moment == Moment::Before && stage == "SeedGlobalSkills" {
            let aside = std::fs::rename(&at, at.with_extension("moved")).is_ok();
            renamed.store(aside, Ordering::SeqCst);
            let linked = aside && loom_contract::test_support::link_file(&target, &at);
            let reaches = std::fs::symlink_metadata(&at).is_ok_and(|meta| meta.file_type().is_symlink()) && std::fs::metadata(&at).is_ok();
            flag.store(linked && reaches, Ordering::SeqCst);
        }
    };
    let progress = BootProgress::default();
    let outcome = prepare_at_stages(&scene.env, &progress, || {}, hook).await;
    assert!(moved.load(Ordering::SeqCst), "this host refused to rename the held lock file: the answer to the Windows question, not a skip");
    assert!(
        swapped.load(Ordering::SeqCst),
        "the lock file was not swapped for a link that reaches the protected lock: this test proved nothing"
    );
    let error = match outcome {
        Ok(prepared) => {
            prepared.store.close().await;
            unreachable!("a lock file swapped for a link was not refused: the boot went on")
        }
        Err(error) => error,
    };
    let Some(refused) = error.downcast_ref::<RealHomeRefused>() else { unreachable!("refused with something else: {error:#}") };
    assert_eq!(refused.kind, RefusalKind::LockNotAtHome(crate::real_home::LockProblem::Link), "{error:#}");
    assert_eq!(refused.stage, Some("SeedGlobalSkills"));
    assert_eq!(names_in(&scene.stamp), ["daemon.lock", "loom.db", REACH], "the protected home was written into");
    assert_eq!(std::fs::metadata(&protected_lock).unwrap().len(), 0, "the protected lock file was written");
}

/// There is no await between the claim checks and the pin: they are ONE blocking job (`real_home::claim_and_pin`), so `run` has one await there.
#[test]
fn the_claim_checks_and_the_pin_are_one_awaited_job() {
    let source = include_str!("../boot.rs");
    let from = source.find("after_claim();").unwrap_or_else(|| unreachable!("the claim hook call is gone"));
    let to = source.find("let guard = stage_guard(").unwrap_or_else(|| unreachable!("the guard is built elsewhere"));
    let between = &source[from..to];
    assert_eq!(between.matches(".await").count(), 1, "an await between the claim and the guard: {between}");
    assert!(between.contains("claim_and_pin(env, &lock, progress).await?"), "the pin is not taken by the claim checks' own job");
    assert!(between.find("claim_and_pin").unwrap_or(usize::MAX) < between.find("mark_home_cleared").unwrap_or(0), "cleared before the pin");
}

// The stop and the close after the store is open (card 070dec1a): a stop marker and the store's final close both act on the home's NAME, so each asks
// the pin again, on its own thread, right before it acts.

const COMPANIONS: [&str; 2] = ["loom.db-wal", "loom.db-shm"];

/// How long a test waits for the DB thread or the open job to let go of the claim: an event, not a delay, so the bound only has to outlast a loaded host.
const SETTLE_BOUND: std::time::Duration = std::time::Duration::from_secs(120);

/// Files the protected (or other) home holds that a close through the swapped path would unlink: the write-ahead log and its shared-memory file.
fn plant_companions(dir: &Path) {
    for name in COMPANIONS {
        std::fs::write(dir.join(name), format!("planted {name}")).unwrap();
    }
}

fn assert_left_alone(dir: &Path, what: &str) {
    for name in COMPANIONS {
        assert_eq!(std::fs::read_to_string(dir.join(name)).ok(), Some(format!("planted {name}")), "{what}: {name} was removed or changed");
    }
    assert_eq!(names_in(dir), ["loom.db", "loom.db-shm", "loom.db-wal", REACH], "{what}: something was added or removed");
    assert_eq!(std::fs::metadata(dir.join("loom.db")).unwrap().len(), 0, "{what}: loom.db was written");
}

/// The refused close leaked the connection instead of closing it: the claimed home's write-ahead log is still there (a close removes it, as the
/// control test shows). On POSIX SQLite resolves the home's links when it opens, so a close would unlink THIS file and never the swapped-to home's:
/// this assertion is what is observable there. Where the path is stored unresolved (Windows junctions) the swapped-to home's files are what a close
/// would have unlinked, and `assert_left_alone` sees that.
fn assert_store_left_open(scene: &Scene) {
    assert!(scene.claimed.join("loom.db-wal").exists(), "the store was closed after a swap: its wal is gone");
}

fn no_marker_anywhere(scene: &Scene) {
    for dir in [&scene.claimed, &scene.stamp, &scene.t2_home] {
        assert!(!dir.join(shutdown_marker::FILE_NAME).exists(), "a stop marker was written into {}", dir.display());
    }
}

/// A full boot of the scene's home, no swap.
async fn booted(scene: &Scene, progress: &BootProgress) -> Prepared {
    prepare_at_stages(&scene.env, progress, || {}, |_, _| {})
        .await
        .unwrap_or_else(|error| unreachable!("a plain linked home was refused: {error:#}"))
}

fn swap_now(scene: &Scene, to: &Path) -> bool {
    unlink_dir(&scene.x);
    link_dir(to, &scene.x) && std::fs::metadata(scene.x.join(".loom").join(REACH)).is_ok()
}

/// A full boot, then (with `to`) a swap of the home, then a stop through the real teardown path (`serve`), then the store's close. Returns whether the
/// STOP was refused, read before the close (the close's own check sets the flag too). The swapped-to home holds a planted `-wal` and `-shm`.
async fn teardown_stop(scene: &Scene, to: Option<(PathBuf, &Path)>) -> bool {
    if let Some((_, home)) = &to {
        plant_companions(home);
    }
    let progress = BootProgress::default();
    let prepared = booted(scene, &progress).await;
    if let Some((target, _)) = &to {
        assert!(swap_now(scene, target), "the link does not reach the other home: this test proved nothing");
    }
    let (stop, mut requests) = loom_gateway::Stop::channel();
    stop.request("SIGTERM");
    let serving = {
        let stop = stop.clone();
        async move {
            stop.drained().await;
            Ok(())
        }
    };
    let coordinator = Coordinator::bounded(MarkerWriter::guarded(scene.env.home.clone(), &progress), std::time::Duration::from_secs(30));
    coordinator.serve(serving, &stop, &mut requests).await.unwrap();
    let refused = progress.home_refused();
    assert!(scene.claimed.join("loom.db-wal").exists(), "the wal did not exist before the close: its absence after it proves nothing");
    prepared.store.close().await;
    refused
}

/// Control: no swap, so the teardown stop writes its marker into the claimed home, and the clean close removes the write-ahead log (what the swapped
/// tests below would otherwise find removed in the other home).
#[tokio::test]
async fn a_teardown_stop_on_an_unswapped_home_writes_the_marker_and_the_close_removes_the_wal() {
    let Some(scene) = scene("td-control") else { return };
    let refused = teardown_stop(&scene, None).await;
    assert!(!refused);
    let marker =
        shutdown_marker::read_and_clear(&scene.claimed).await.expect("the control: a cleared, unswapped home gets its teardown marker");
    assert_eq!((marker.kind, marker.signal.as_deref()), (shutdown_marker::Kind::Signal, Some("SIGTERM")));
    assert!(!scene.claimed.join("loom.db-wal").exists(), "the clean close did not remove the wal: the swapped tests prove nothing");
}

/// The swap lands after the boot is over and before the stop: no marker anywhere, and the close leaves the other home's wal alone.
#[tokio::test]
async fn a_teardown_stop_after_a_swap_to_another_plain_home_writes_no_marker_and_leaves_that_home_alone() {
    let Some(scene) = scene("td-plain") else { return };
    let to = (scene.scratch.0.join("t2"), scene.t2_home.as_path());
    let refused = teardown_stop(&scene, Some(to)).await;
    assert!(refused, "the stop was not refused");
    no_marker_anywhere(&scene);
    assert_left_alone(&scene.t2_home, "the swapped-to home");
    assert_store_left_open(&scene);
}

/// The same swap, to the protected home itself.
#[tokio::test]
async fn a_teardown_stop_after_a_swap_to_the_protected_home_writes_no_marker_and_leaves_its_wal_alone() {
    let Some(scene) = scene("td-protected") else { return };
    let to = (scene.scratch.0.join("real"), scene.stamp.as_path());
    let refused = teardown_stop(&scene, Some(to)).await;
    assert!(refused, "the stop was not refused");
    no_marker_anywhere(&scene);
    assert_left_alone(&scene.stamp, "the protected home");
    assert_store_left_open(&scene);
}

/// A stop ends the boot AFTER the store opened, so the boot future (and with it the store handle) is dropped. The refused stop must not let that drop
/// close the connection through the swapped path.
#[tokio::test]
async fn a_refused_stop_after_the_store_opened_does_not_close_the_store() {
    let Some(scene) = scene("cancel") else { return };
    plant_companions(&scene.stamp);
    let progress = BootProgress::default();
    let coordinator = Coordinator::bounded(MarkerWriter::guarded(scene.env.home.clone(), &progress), std::time::Duration::from_secs(30));
    let (stop, mut requests) = tokio::sync::mpsc::unbounded_channel::<String>();
    let booting = async {
        let prepared = booted(&scene, &progress).await;
        assert!(swap_now(&scene, &scene.scratch.0.join("real")), "the link does not reach the protected home: this test proved nothing");
        stop.send("SIGTERM".to_owned()).unwrap();
        let _held = prepared;
        std::future::pending::<anyhow::Result<()>>().await
    };
    let stopped = coordinator.boot(booting, &mut requests).await;
    assert!(stopped.is_ok_and(|ran| ran.is_none()), "the stop ended the boot");
    // No handle survives: the boot dropped the last one, so the DB thread ends on its own and frees the claim when it is done.
    let freed = HomeLock::acquire_once_released(&scene.claimed, SETTLE_BOUND).await;
    assert!(freed.is_ok(), "the DB thread never ended: {:?}", freed.err());
    assert!(progress.home_refused(), "the stop was not refused");
    no_marker_anywhere(&scene);
    assert_left_alone(&scene.stamp, "the protected home");
    assert_store_left_open(&scene);
}

/// The boot is cancelled by a stop while the open job still holds its finished connection (the hook swaps the home and sends the stop right after the
/// migrations ran, at the "loom.db migrated" seam, then holds the job until the stop has been handled and the boot dropped). The migrations ran
/// before the swap, so the swap cannot touch the protected home by SQLite's own by-path WAL (the 86dda757 residual). The job's output, the
/// connection and the claim, is then dropped by nobody's `await`: the connection must be leaked, not closed.
#[tokio::test]
async fn a_boot_cancelled_while_the_migrations_run_leaves_the_connection_open() {
    let Some(scene) = scene("mid-migrate") else { return };
    plant_companions(&scene.stamp);
    let progress = BootProgress::default();
    let coordinator = Coordinator::bounded(MarkerWriter::guarded(scene.env.home.clone(), &progress), std::time::Duration::from_secs(30));
    let (stop, mut requests) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (release, held) = std::sync::mpsc::channel::<()>();
    let (swapper, swapped) = swap_at(&scene.x, Moment::After, "loom.db migrated", scene.scratch.0.join("real"), None);
    let (held, sent) = (Mutex::new(held), AtomicBool::new(false));
    let hook = move |moment: Moment, stage: &'static str| {
        if moment != Moment::After || stage != "loom.db migrated" || sent.swap(true, Ordering::SeqCst) {
            return;
        }
        swapper(moment, stage);
        stop.send("SIGTERM".to_owned()).unwrap();
        held.lock().unwrap().recv_timeout(std::time::Duration::from_secs(20)).expect("the stop was never handled");
    };
    let stopped = coordinator.boot(prepare_at_stages(&scene.env, &progress, || {}, hook), &mut requests).await;
    let handled = stopped.is_ok_and(|ran| ran.is_none());
    release.send(()).unwrap();
    assert!(handled, "the stop ended the boot");
    assert!(
        swapped.fired.load(Ordering::SeqCst) && swapped.reached.load(Ordering::SeqCst),
        "the swap did not happen: this test proved nothing"
    );
    let freed = HomeLock::acquire_once_released(&scene.claimed, SETTLE_BOUND).await;
    assert!(freed.is_ok(), "the open job still holds the claim: {:?}", freed.err());
    assert!(progress.home_refused(), "the stop was not refused");
    no_marker_anywhere(&scene);
    assert_left_alone(&scene.stamp, "the protected home");
    assert_store_left_open(&scene);
}

/// No stop at all: the store is closed by its owner after the swap. The close asks the pin itself, so it never relies on a flag a marker write set.
#[tokio::test]
async fn a_store_closed_after_a_swap_leaves_the_protected_wal_alone_with_no_stop_involved() {
    let Some(scene) = scene("close-alone") else { return };
    plant_companions(&scene.stamp);
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    assert!(swap_now(&scene, &scene.scratch.0.join("real")), "the link does not reach the protected home: this test proved nothing");
    assert!(!progress.home_refused(), "premise: nothing had refused before the close");
    prepared.store.close().await;
    assert_left_alone(&scene.stamp, "the protected home");
    assert_store_left_open(&scene);
}

// A home retargeted away and back during a database open (card f7c02809). Every path assertion passes afterwards, because the path leads home again,
// and only what the handle really holds tells that SQLite opened the file in the other home.

struct Aba {
    away: Arc<AtomicBool>,
    back: Arc<AtomicBool>,
}

/// How the home is retargeted: `away` makes the home path lead to the other home, `back` makes it lead home again.
struct Moves {
    away: Box<dyn Fn() -> bool + Send + Sync>,
    back: Box<dyn Fn() -> bool + Send + Sync>,
}

/// The two ways a home path can be sent away and back: a link retargeted (`x -> t1` to `x -> t2` and back), or, with no link at all, real directories
/// renamed (`a` and `b` trade places through `aside`). SQLite's own canonical path computation is the same for both; only the rename shape defeats a
/// parent-directory compare made against the path SQLite computed before the open.
#[derive(Clone, Copy)]
enum Shape {
    Link,
    #[cfg(unix)]
    Rename,
}

impl Shape {
    fn scene(self, name: &str) -> Option<Scene> {
        match self {
            Self::Link => scene(name),
            #[cfg(unix)]
            Self::Rename => Some(rename_scene(name)),
        }
    }

    fn moves(self, scene: &Scene) -> Moves {
        let root = &scene.scratch.0;
        match self {
            Self::Link => {
                let (x, t1, t2) = (scene.x.clone(), root.join("t1"), root.join("t2"));
                let back_at = x.clone();
                Moves {
                    away: Box::new(move || {
                        unlink_dir(&x);
                        link_dir(&t2, &x)
                    }),
                    back: Box::new(move || {
                        unlink_dir(&back_at);
                        link_dir(&t1, &back_at)
                    }),
                }
            }
            #[cfg(unix)]
            Self::Rename => {
                let (a, b, aside) = (scene.x.clone(), root.join("b"), root.join("aside"));
                let (back_a, back_b, back_aside) = (a.clone(), b.clone(), aside.clone());
                Moves {
                    away: Box::new(move || std::fs::rename(&a, &aside).is_ok() && std::fs::rename(&b, &a).is_ok()),
                    back: Box::new(move || std::fs::rename(&back_a, &back_b).is_ok() && std::fs::rename(&back_aside, &back_a).is_ok()),
                }
            }
        }
    }
}

/// `a/.loom` is the claimed home and `b/.loom` the other one (it holds `reach.txt`); both are real directories, the protected home is `real/.loom`.
#[cfg(unix)]
fn rename_scene(name: &str) -> Scene {
    let scratch = TempHome(std::env::temp_dir().join(format!("loom-pin-{name}-{}", std::process::id())));
    std::fs::remove_dir_all(&scratch.0).unwrap_or_default();
    let (a, b) = (scratch.0.join("a"), scratch.0.join("b"));
    let (stamp, t2_home, claimed) = (scratch.0.join("real").join(".loom"), b.join(".loom"), a.join(".loom"));
    for dir in [&stamp, &t2_home, &claimed] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("loom.db"), b"").unwrap();
    }
    std::fs::write(stamp.join(REACH), b"x").unwrap();
    std::fs::write(t2_home.join(REACH), b"x").unwrap();
    let env = agent_env(&scratch.0, &claimed, &stamp);
    Scene { scratch, env, x: a, stamp, t2_home, claimed }
}

/// Sends the home away right after `swap_after`'s assertion passed and back right before the first of `back_before` (the new check) and
/// `fallback_before` (the next assertion that already existed before the check) is reached, each once, and records that the path really led to the
/// other home (`.loom/reach.txt` under `x`) and then really led home again. With the check removed the home still comes back at the fallback, so a
/// test that stood on `back_before` alone would die at its own premise instead of at the missing refusal.
fn away_and_back(
    x: &Path,
    moves: Moves,
    swap_after: &'static str,
    (back_before, fallback_before): (&'static str, &'static str),
) -> (impl Fn(Moment, &'static str) + Send + Sync + 'static, Aba) {
    let (away, back) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let seen = Aba { away: away.clone(), back: back.clone() };
    let x = x.to_path_buf();
    let reach = move |x: &Path| std::fs::metadata(x.join(".loom").join(REACH)).is_ok();
    let hook = move |moment: Moment, stage: &'static str| {
        let due = moment == Moment::Before && (stage == back_before || stage == fallback_before);
        if moment == Moment::After && stage == swap_after {
            away.store((moves.away)() && reach(&x), Ordering::SeqCst);
        } else if due && away.load(Ordering::SeqCst) && !back.load(Ordering::SeqCst) {
            back.store((moves.back)() && !reach(&x) && std::fs::metadata(x.join(".loom").join("loom.db")).is_ok(), Ordering::SeqCst);
        }
    };
    (hook, seen)
}

/// The stages the store open is guarded at: swap away after the first, back before the second (or the third, which exists without the check).
const STORE_STAGES: (&str, (&str, &str)) = ("the DB open", ("the DB opened", "loom.db migrations"));
const BACKUP_STAGES: (&str, (&str, &str)) = ("the backup", ("the backup source opened", "the backup source"));

/// Boots through the away-and-back hook and returns the scene after the boot was refused at the check's own stage.
async fn aba_refused(shape: Shape, name: &str, stages: (&'static str, (&'static str, &'static str))) -> Option<(Scene, BootProgress)> {
    let (swap_after, (back_before, fallback_before)) = stages;
    let scene = shape.scene(name)?;
    let (hook, aba) = away_and_back(&scene.x, shape.moves(&scene), swap_after, (back_before, fallback_before));
    let progress = BootProgress::default();
    let outcome = prepare_at_stages(&scene.env, &progress, || {}, hook).await;
    assert!(aba.away.load(Ordering::SeqCst), "the home path never led to the other home: this test proved nothing");
    assert!(aba.back.load(Ordering::SeqCst), "the home path was not back at the claimed home: this test proved nothing");
    let error = match outcome {
        Ok(prepared) => {
            prepared.store.close().await;
            unreachable!("a handle opened in the other home was accepted after the link came back")
        }
        Err(error) => error,
    };
    let refused = error.downcast_ref::<RealHomeRefused>();
    assert!(
        refused.is_some_and(|refused| refused.kind == RefusalKind::HomeMoved && refused.stage == Some(back_before)),
        "refused for another reason or at another stage than {back_before}"
    );
    assert!(error.to_string().contains(&format!("(before: {back_before})")), "the refusal does not name {back_before}");
    assert!(progress.home_cleared() && progress.home_refused(), "a refusal past the clearing must stop the shutdown marker");
    let freed = HomeLock::acquire_once_released(&scene.claimed, HomeLock::RELEASE_BOUND).await;
    assert!(freed.is_ok(), "the refused boot kept its claim");
    Some((scene, progress))
}

async fn store_refused(shape: Shape, name: &str) {
    let Some((scene, _)) = aba_refused(shape, name, STORE_STAGES).await else { return };
    nothing_written_to(&scene.t2_home, &[]);
    assert!(std::fs::metadata(scene.claimed.join("loom.db")).is_ok_and(|meta| meta.len() == 0), "the claimed home's loom.db was written");
}

async fn backup_refused(shape: Shape, name: &str) {
    let Some((scene, _)) = aba_refused(shape, name, BACKUP_STAGES).await else { return };
    for home in [&scene.claimed, &scene.t2_home] {
        let leftovers = walk_files(&home.join("backups"));
        assert!(leftovers.is_empty(), "a backup file exists after the refusal: {leftovers:?}");
    }
}

#[tokio::test]
async fn a_store_opened_in_another_home_while_the_link_was_away_is_refused_after_the_link_comes_back() {
    store_refused(Shape::Link, "aba-store").await;
}

/// No link anywhere: real directories renamed away and back. SQLite computes the canonical path before it opens, so a stat of that path's parent after
/// the open leads home again; only SQLite's own `HasMoved` (the held inode against that path now) refuses it.
#[cfg(unix)]
#[tokio::test]
async fn a_store_opened_in_another_home_while_the_directories_were_renamed_is_refused_after_they_come_back() {
    store_refused(Shape::Rename, "aba-store-rename").await;
}

/// The source is opened in the other home and the link is back before the check: the snapshot of the wrong database must not be taken. Creating the
/// backup directory happens by path before the open, so the swapped-to home may hold an empty `backups` tree (the by-path residual of 86dda757);
/// no snapshot or partial file may exist in either home.
#[tokio::test]
async fn a_backup_source_opened_in_another_home_while_the_link_was_away_is_refused_after_the_link_comes_back() {
    backup_refused(Shape::Link, "aba-backup").await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_backup_source_opened_in_another_home_while_the_directories_were_renamed_is_refused_after_they_come_back() {
    backup_refused(Shape::Rename, "aba-backup-rename").await;
}

fn walk_files(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .flat_map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                walk_files(&path)
            } else {
                vec![entry.file_name().to_string_lossy().into_owned()]
            }
        })
        .collect()
}

/// The identity of the home directory `dir` as it stands NOW (taken before a retarget, so it names the directory whatever its path leads to later).
fn home_id(dir: &Path) -> loom_pty::FileIdentity {
    loom_pty::file_stat(dir).unwrap().identity
}

/// Whether `opened` is the database file of the home directory `id` (`dir` on Windows, where the handle is compared with `dir`'s `loom.db`), decided
/// without the code under test (`real_home::opened_in_home`). POSIX needs two facts: the opened path's parent is that directory, and the HELD file is
/// still the file at that path (`has_moved` false). The parent alone goes through the path, which in the rename shape leads to the other home
/// whichever file the handle holds.
fn is_database_of(dir: &Path, id: loom_pty::FileIdentity, opened: &OpenedDb<'_>) -> bool {
    #[cfg(unix)]
    {
        let _ = dir;
        let parent = opened.path().ok().and_then(Path::parent).and_then(|parent| loom_pty::file_stat(parent).ok());
        parent.is_some_and(|parent| parent.identity == id) && opened.has_moved().is_ok_and(|moved| !moved)
    }
    #[cfg(windows)]
    {
        let _ = id;
        let held = opened.file().and_then(loom_pty::handle_stat);
        let there = loom_pty::file_stat(&dir.join("loom.db"));
        matches!((held, there), (Ok(held), Ok(there)) if held.identity == there.identity)
    }
}

/// POSIX: the held file is no longer the file at the canonical path (SQLite's answer). Windows has no such question: false.
fn held_file_moved(opened: &OpenedDb<'_>) -> bool {
    #[cfg(unix)]
    {
        opened.has_moved().is_ok_and(|moved| moved)
    }
    #[cfg(windows)]
    {
        let _ = opened;
        false
    }
}

/// What the premise tests learn from the open check: where the opened database was found when the check ran (the home path still leads to the other
/// home) and whether the held file was moved once the home path led home again.
struct Premise {
    in_other: Arc<AtomicBool>,
    in_claimed: Arc<AtomicBool>,
    moved_once_back: Arc<AtomicBool>,
}

/// The guard and the open check of a premise run: both only drive the away-and-back hook, and the check records where the opened database was.
fn premise_hooks(
    scene: &Scene,
    shape: Shape,
    stages: (&'static str, (&'static str, &'static str)),
) -> (Arc<BootGuard>, Arc<OpenedCheck>, Aba, Premise) {
    let (other_id, claimed_id) = (home_id(&scene.t2_home), home_id(&scene.claimed));
    let (hook, aba) = away_and_back(&scene.x, shape.moves(scene), stages.0, stages.1);
    let hook = Arc::new(hook);
    let (guard_hook, check_hook) = (hook.clone(), hook);
    let guard: Arc<BootGuard> = Arc::new(move |stage| {
        guard_hook(Moment::After, stage);
        Ok(())
    });
    let premise = Premise {
        in_other: Arc::new(AtomicBool::new(false)),
        in_claimed: Arc::new(AtomicBool::new(true)),
        moved_once_back: Arc::new(AtomicBool::new(false)),
    };
    let (other, claimed) = (scene.t2_home.clone(), scene.claimed.clone());
    let (in_other, in_claimed, moved_once_back) = (premise.in_other.clone(), premise.in_claimed.clone(), premise.moved_once_back.clone());
    let opened: Arc<OpenedCheck> = Arc::new(move |stage, opened| {
        in_other.store(is_database_of(&other, other_id, opened), Ordering::SeqCst);
        in_claimed.store(is_database_of(&claimed, claimed_id, opened), Ordering::SeqCst);
        check_hook(Moment::Before, stage);
        moved_once_back.store(held_file_moved(opened), Ordering::SeqCst);
        Ok(())
    });
    (guard, opened, aba, premise)
}

/// The premise assertions both tests share. Rename shape (POSIX): the path is `a/.loom/loom.db` whichever file was opened, so a parent stat cannot
/// tell the files apart; the held file does: found unmoved while the path led to the other home, moved once the path led home again.
fn assert_premise(shape: Shape, aba: &Aba, premise: &Premise, what: &str) {
    assert!(
        aba.away.load(Ordering::SeqCst) && aba.back.load(Ordering::SeqCst),
        "the home path did not go away and back: this test proved nothing"
    );
    assert!(premise.in_other.load(Ordering::SeqCst), "the {what} was not opened in the other home");
    assert!(!premise.in_claimed.load(Ordering::SeqCst), "the {what} was opened in the claimed home: the refusal tests prove nothing");
    #[cfg(unix)]
    if matches!(shape, Shape::Rename) {
        assert!(
            premise.moved_once_back.load(Ordering::SeqCst),
            "the held file is still the file at the home path after the home came back: the {what} was not the other home's file"
        );
    }
    #[cfg(windows)]
    let _ = (shape, &premise.moved_once_back);
}

/// The premise of the refusal tests, with a check that accepts everything: the open really reached the OTHER home although the path leads home again
/// when the check runs. The home goes away right after the "the DB open" assertion and comes back right before the check's own stage (or the next
/// assertion). If SQLite stopped resolving where it opened a file, this fails and the refusal tests would be passing for another reason. Where the
/// store still boots on that handle (the link shape) it is closed and the other home's `loom.db` must hold the schema while the claimed home's is
/// still empty: an oracle that does not use the handle shim at all. In the rename shape SQLite itself may refuse the later writes (database moved).
async fn store_premise(shape: Shape, name: &str) {
    let Some(scene) = shape.scene(name) else { return };
    let (guard, opened, aba, premise) = premise_hooks(&scene, shape, STORE_STAGES);
    let lock = HomeLock::acquire(&scene.env.home).await.unwrap_or_else(|e| unreachable!("{e}"));
    let booted = Store::boot_locked_guarded(lock, guard, Arc::new(|| true), opened).await;
    assert_premise(shape, &aba, &premise, "database");
    if matches!(shape, Shape::Link) {
        let store = booted.unwrap_or_else(|e| unreachable!("{e}"));
        store.close().await;
        let len = |home: &Path| std::fs::metadata(home.join("loom.db")).map_or(0, |meta| meta.len());
        assert!(len(&scene.t2_home) > 0, "the other home's loom.db holds no schema: the open did not reach it");
        assert!(len(&scene.claimed) == 0, "the claimed home's loom.db was written");
    } else if let Ok(store) = booted {
        store.close().await;
    }
}

#[tokio::test]
async fn a_store_opened_while_the_link_was_away_really_holds_the_other_homes_file() {
    store_premise(Shape::Link, "aba-premise-store").await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_store_opened_while_the_directories_were_renamed_really_holds_the_other_homes_file() {
    store_premise(Shape::Rename, "aba-premise-store-rename").await;
}

/// The same premise for the backup source, which opens read-only: the snapshot of the wrong database completes under the claimed home's backups.
#[allow(clippy::disallowed_methods, reason = "the premise test calls the boot's snapshot entry with its own hooks")]
async fn backup_premise(shape: Shape, name: &str) {
    let Some(scene) = shape.scene(name) else { return };
    std::fs::create_dir_all(scene.claimed.join("backups").join("auto")).unwrap();
    let (guard, opened, aba, premise) = premise_hooks(&scene, shape, BACKUP_STAGES);
    let home_dir = &scene.env.home;
    let taken =
        loom_store::take_backup_guarded(home_dir.join("loom.db"), home_dir.join("backups").join("auto"), 48, "boot", (), guard, opened)
            .await;
    assert_premise(shape, &aba, &premise, "source");
    assert!(taken.is_ok_and(|taken| taken.is_some()), "the accepted snapshot was not taken: the control does not show the hole");
}

#[tokio::test]
async fn a_backup_source_opened_while_the_link_was_away_really_holds_the_other_homes_file() {
    backup_premise(Shape::Link, "aba-premise-backup").await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_backup_source_opened_while_the_directories_were_renamed_really_holds_the_other_homes_file() {
    backup_premise(Shape::Rename, "aba-premise-backup-rename").await;
}

/// `<home>/loom.db` is itself a link (card f7c02809; TS refuses it on POSIX only): refused on every OS, with its own reason and the remedy in the text,
/// at the first open (the backup source), before anything is copied or opened for writing.
#[tokio::test]
async fn a_loom_db_that_is_a_link_is_refused_with_its_own_reason() {
    let Some(scene) = scene("db-link") else { return };
    let (db, target) = (scene.claimed.join("loom.db"), scene.t2_home.join("loom.db"));
    std::fs::remove_file(&db).unwrap();
    if !loom_contract::test_support::link_file(&target, &db) {
        return;
    }
    let progress = BootProgress::default();
    let outcome = prepare_at_stages(&scene.env, &progress, || {}, |_, _| {}).await;
    let error = match outcome {
        Ok(prepared) => {
            prepared.store.close().await;
            unreachable!("a loom.db that is a link was accepted")
        }
        Err(error) => error,
    };
    let refused = error.downcast_ref::<RealHomeRefused>();
    assert!(
        refused.is_some_and(|refused| refused.kind == RefusalKind::DatabaseIsLink && refused.stage == Some("the backup source opened")),
        "refused for another reason or at another stage than the link at the backup source"
    );
    assert!(error.to_string().contains("Link or relocate the whole LOOM_HOME directory instead"), "the refusal does not carry the remedy");
    assert!(progress.home_refused(), "a refusal past the clearing must stop the shutdown marker");
    nothing_written_to(&scene.t2_home, &[]);
}
