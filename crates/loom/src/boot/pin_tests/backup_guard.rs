//! The periodic and the pre-purge backups assert the boot's pin (card a2a7ad2a): after the home was sent away and back they copy and rotate nothing, a
//! refused one says so in runtime wording, and a job's claim on the home lives as long as the job does, past the store's close.
#![allow(
    clippy::disallowed_methods,
    reason = "the wrapper delegates inside the backup job's own spawn_blocking; the rest is a test on its own thread"
)]

use std::path::PathBuf;

use loom_store::{
    auto_backup_dir, take_pre_purge_backup, BackupWatcher, GuardRefused, HomeAssert, HomeClaim, HomeJobError, OpenedDb, WatcherConfig,
};

use super::home_guard::refusal;
use super::*;
use crate::backup::Periodic;
use crate::home_guard::HomeGuard;
use crate::spawn::testing::capture;

const AFTER_ASSERT: &str = "the backup";
const AT_OPEN: (&str, &str) = ("the backup source opened", "the backup source");

/// The boot's real guard with a hook around each assertion, so the test can send the home path away and back while a backup job runs.
struct Hooked {
    inner: HomeGuard,
    hook: Box<dyn Fn(Moment, &'static str) + Send + Sync>,
}

impl HomeAssert for Hooked {
    fn claim(&self) -> Option<HomeClaim> {
        self.inner.claim()
    }

    fn assert(&self, stage: &'static str) -> Result<(), GuardRefused> {
        (self.hook)(Moment::Before, stage);
        let verdict = self.inner.assert(stage);
        (self.hook)(Moment::After, stage);
        verdict
    }

    fn assert_opened(&self, stage: &'static str, opened: &OpenedDb<'_>) -> Result<(), GuardRefused> {
        (self.hook)(Moment::Before, stage);
        let verdict = self.inner.assert_opened(stage, opened);
        (self.hook)(Moment::After, stage);
        verdict
    }
}

fn away_and_back_home(scene: &Scene, shape: Shape, guard: &HomeGuard) -> (Arc<dyn HomeAssert>, Aba) {
    let (hook, aba) = away_and_back(&scene.x, shape.moves(scene), AFTER_ASSERT, AT_OPEN);
    (Arc::new(Hooked { inner: guard.clone(), hook: Box::new(hook) }), aba)
}

fn periodic(scene: &Scene, home: Arc<dyn HomeAssert>, retain: i64) -> Periodic {
    Periodic { home, src: scene.env.home.join("loom.db"), dir: auto_backup_dir(&scene.env.home), retain }
}

/// One tick through the watcher, as the ticker runs it, and what the snapshot answered.
async fn tick(job: Periodic) -> Result<Option<PathBuf>, HomeJobError> {
    let watcher = BackupWatcher::new(WatcherConfig { enabled: true, interval_minutes: 1.0, interval_ms: None });
    let answer = Arc::new(Mutex::new(None));
    let slot = answer.clone();
    watcher
        .tick(|held| async move {
            let taken = job.attempt(held).await;
            let path = taken.as_ref().ok().and_then(Clone::clone);
            *slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(taken);
            path
        })
        .await;
    let taken = answer.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
    taken.unwrap_or_else(|| unreachable!("the watcher did not run the tick"))
}

fn sorted_files(dir: &Path) -> Vec<String> {
    let mut names = walk_files(dir);
    names.sort();
    names
}

fn assert_runtime_refusal(refused: &GuardRefused, kind: RefusalKind, stage: &'static str) {
    let seen = refusal(refused);
    assert_eq!((seen.kind, seen.stage), (kind, Some(stage)), "{refused}");
    let text = refused.to_string();
    assert!(text.starts_with("[run] "), "the refusal is not worded for a running daemon: {text}");
    assert!(!text.contains("[boot]") && !text.contains("Start again"), "the refusal carries the boot's wording: {text}");
}

/// A first tick that is not refused leaves at least two snapshots (the boot's and its own) and the older ones are the product's own.
async fn two_snapshots(scene: &Scene, home: &Arc<dyn HomeAssert>) -> Vec<String> {
    let taken = tick(periodic(scene, home.clone(), 5)).await;
    assert!(taken.is_ok_and(|taken| taken.is_some()), "the control tick of an unswapped home took no snapshot");
    let names = sorted_files(&scene.claimed.join("backups").join("auto"));
    assert!(names.len() >= 2, "premise: the boot's snapshot and the tick's are two files: {names:?}");
    names
}

async fn periodic_refused(shape: Shape, name: &str) {
    let Some(scene) = shape.scene(name) else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let plain: Arc<dyn HomeAssert> = Arc::new(prepared.home_guard.clone());
    let auto = scene.claimed.join("backups").join("auto");
    let before = two_snapshots(&scene, &plain).await;

    let (swapping, aba) = away_and_back_home(&scene, shape, &prepared.home_guard);
    let (log, _capture) = capture();
    let refused = tick(periodic(&scene, swapping, 1)).await;
    assert!(
        aba.away.load(Ordering::SeqCst) && aba.back.load(Ordering::SeqCst),
        "the home path did not go away and back: this test proved nothing"
    );
    let Err(HomeJobError::Refused(refused)) = refused else { unreachable!("a snapshot of a handle opened in the other home was accepted") };
    assert_runtime_refusal(&refused, RefusalKind::HomeMoved, AT_OPEN.0);
    assert_eq!(log.text().matches("snapshot refused").count(), 1, "a refusal is logged once: {}", log.text());
    assert_eq!(sorted_files(&auto), before, "a refused tick copied or rotated");
    assert!(walk_files(&scene.t2_home.join("backups")).is_empty(), "a refused tick wrote a backup into the other home");

    let control = tick(periodic(&scene, plain, 1)).await;
    assert!(control.is_ok_and(|taken| taken.is_some()), "the control tick after the home came back took no snapshot");
    assert_eq!(sorted_files(&auto).len(), 1, "the control tick did not rotate: this test could not have seen a refused tick rotate");
    prepared.store.close().await;
}

#[tokio::test]
async fn a_periodic_tick_after_the_home_went_away_and_back_copies_and_rotates_nothing() {
    periodic_refused(Shape::Link, "bg-tick-link").await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_periodic_tick_after_the_directories_were_renamed_and_back_copies_and_rotates_nothing() {
    periodic_refused(Shape::Rename, "bg-tick-rename").await;
}

async fn pre_purge_refused(shape: Shape, name: &str) {
    let Some(scene) = shape.scene(name) else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let (src, dir) = (scene.env.home.join("loom.db"), scene.env.home.join("backups").join("pre-purge"));
    let physical = scene.claimed.join("backups").join("pre-purge");

    let (swapping, aba) = away_and_back_home(&scene, shape, &prepared.home_guard);
    let (log, _capture) = capture();
    let refused = take_pre_purge_backup(swapping, src.clone(), dir.clone()).await;
    assert!(
        aba.away.load(Ordering::SeqCst) && aba.back.load(Ordering::SeqCst),
        "the home path did not go away and back: this test proved nothing"
    );
    let Err(HomeJobError::Refused(refused)) = refused else {
        unreachable!("a pre-purge backup of a handle opened in the other home was accepted")
    };
    assert_runtime_refusal(&refused, RefusalKind::HomeMoved, AT_OPEN.0);
    assert_eq!(log.text().matches("snapshot refused").count(), 1, "a refusal is logged once: {}", log.text());
    assert!(walk_files(&physical).is_empty(), "a refused pre-purge backup wrote a file");
    assert!(walk_files(&scene.t2_home.join("backups")).is_empty(), "a refused pre-purge backup wrote into the other home");

    let plain: Arc<dyn HomeAssert> = Arc::new(prepared.home_guard.clone());
    let control = take_pre_purge_backup(plain, src, dir).await;
    assert!(control.is_ok_and(|taken| taken.is_some()), "the control pre-purge backup of an unswapped home was not taken");
    assert_eq!(walk_files(&physical).len(), 1);
    prepared.store.close().await;
}

#[tokio::test]
async fn a_pre_purge_backup_after_the_home_went_away_and_back_is_refused_and_writes_nothing() {
    pre_purge_refused(Shape::Link, "bg-purge-link").await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_pre_purge_backup_after_the_directories_were_renamed_and_back_is_refused_and_writes_nothing() {
    pre_purge_refused(Shape::Rename, "bg-purge-rename").await;
}

/// The home path leads to another home when the tick runs (it never comes back): the first assertion refuses, before the destination directory.
#[tokio::test]
async fn a_periodic_tick_while_the_home_leads_elsewhere_is_refused_at_the_first_assertion() {
    let Some(scene) = scene("bg-tick-away") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let plain: Arc<dyn HomeAssert> = Arc::new(prepared.home_guard.clone());
    let before = two_snapshots(&scene, &plain).await;
    assert!(swap_now(&scene, &scene.scratch.0.join("t2")), "the link does not reach the other home: this test proved nothing");
    let Err(HomeJobError::Refused(refused)) = tick(periodic(&scene, plain, 1)).await else {
        unreachable!("a tick of a swapped home passed")
    };
    assert_runtime_refusal(&refused, RefusalKind::HomeMoved, AFTER_ASSERT);
    assert_eq!(sorted_files(&scene.claimed.join("backups").join("auto")), before);
    assert!(!scene.t2_home.join("backups").exists(), "the first assertion came after a write into the other home");
    prepared.store.close().await;
}

/// The store's close released the pin: a tick that comes after it is refused as released, copies and rotates nothing.
#[tokio::test]
async fn a_periodic_tick_after_the_store_closed_is_refused_as_a_released_pin() {
    let Some(scene) = scene("bg-tick-closed") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let guard = prepared.home_guard.clone();
    let plain: Arc<dyn HomeAssert> = Arc::new(guard);
    let before = two_snapshots(&scene, &plain).await;
    prepared.store.close().await;
    let Err(HomeJobError::Refused(refused)) = tick(periodic(&scene, plain, 1)).await else { unreachable!("a tick after the close passed") };
    assert_runtime_refusal(&refused, RefusalKind::PinReleased, AFTER_ASSERT);
    assert_eq!(sorted_files(&scene.claimed.join("backups").join("auto")), before);
    assert!(!progress.home_refused(), "a tick after the close marked the home refused");
}

/// A claim taken before the store closed is a real share of the home claim: the home stays locked after the close released the pin, and is free once
/// the claim is dropped. A guard handing out a dummy would let the first acquire succeed.
#[tokio::test]
async fn a_claim_taken_before_the_store_closed_keeps_the_home_locked_until_it_is_dropped() {
    let Some(scene) = scene("bg-claim") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let claim = prepared.home_guard.claim().unwrap_or_else(|| unreachable!("a booted home gave no claim"));
    prepared.store.close().await;
    assert!(prepared.home_guard.claim().is_none(), "the guard still hands out a claim after the store closed");
    assert!(
        matches!(HomeLock::acquire(&scene.claimed).await, Err(loom_store::StoreError::HomeLocked(_))),
        "the claim did not hold the home"
    );
    drop(claim);
    let freed = HomeLock::acquire_once_released(&scene.claimed, HomeLock::RELEASE_BOUND).await;
    assert!(freed.is_ok(), "the home stayed claimed after the claim was dropped");
}
