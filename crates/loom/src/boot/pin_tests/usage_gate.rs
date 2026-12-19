//! The usage gate (the schedule runner's and the wake ticker's read of the account record) holds while the home is not the one the daemon claimed
//! (card d2651e9e): the record's path then leads to another home, so a cap this daemon hit could not be recorded and the record read is not this account's.
#![allow(clippy::disallowed_methods, reason = "a test on its own thread; the gate and the writers' assertions are blocking fs checks")]

use loom_engine::RecordError;

use super::*;
use tokio::runtime::Handle;

use crate::orchestration::Orchestration;
use crate::usage::{ClaudeUsage, TestWindow};

/// 2026-12-15T10:00:00Z, and the six-hour recency window.
const NOW: f64 = 1_797_328_800_000.0;
const WINDOW: f64 = 21_600_000.0;
const HIT_FRESH: &str = r#"{"lastRateLimitAt":"2026-12-15T09:00:00Z"}"#;
const HIT_STALE: &str = r#"{"lastRateLimitAt":"2026-12-15T02:00:00Z"}"#;
const HIT_MS: i64 = 1_797_325_200_000;

fn write_record(home: &Path, text: &str) {
    let record = home.join("tmp").join("claude-usage.json");
    std::fs::create_dir_all(record.parent().unwrap()).unwrap();
    std::fs::write(record, text).unwrap();
}

/// The daemon's gate over the scene's home path, asked the way `main` builds it.
fn gate(scene: &Scene, prepared: &Prepared, window: Result<f64, String>) -> ClaudeUsage {
    ClaudeUsage::guarded(&scene.env.home, Arc::new(TestWindow(window)), prepared.home_guard.gate_check())
}

fn swap_away(scene: &Scene) {
    assert!(swap_now(scene, &scene.scratch.0.join("t2")), "the link does not reach the other home: this test proved nothing");
}

fn swap_back(scene: &Scene) {
    unlink_dir(&scene.x);
    let (t1, x) = (scene.scratch.0.join("t1"), scene.x.clone());
    assert!(
        link_dir(&t1, &x) && std::fs::metadata(x.join(".loom").join(REACH)).is_err(),
        "the home path did not come back: this test proved nothing"
    );
}

/// A home that never moved: the gate answers exactly what the record and the window say, and nothing is marked refused.
#[tokio::test]
async fn an_unswapped_home_leaves_the_gate_as_the_record_and_the_window_say() {
    let Some(scene) = scene("ugate-same") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let usage = gate(&scene, &prepared, Ok(WINDOW));
    assert_eq!(usage.try_is_limited_at(NOW), Ok(false), "no record");
    write_record(&scene.claimed, HIT_FRESH);
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "a fresh hit holds");
    write_record(&scene.claimed, HIT_STALE);
    assert_eq!(usage.try_is_limited_at(NOW), Ok(false), "a stale hit releases");
    let unknown = gate(&scene, &prepared, Err("the store is closed".to_owned()));
    assert_eq!(unknown.try_is_limited_at(NOW), Err("the store is closed".to_owned()), "an unknown window is still the caller's to skip on");
    assert!(!progress.home_refused(), "reading the gate marked the home refused");
    prepared.store.close().await;
}

/// No assertion has refused yet (the flag is unset), the home path leads elsewhere, and the claimed home's record is stale: the gate must hold, and the
/// refusal is the pin's own, so the flag is set by it. Mutant m8767 (the gate skips the home check) reads the other home's empty record instead.
#[tokio::test]
async fn a_swap_no_assertion_has_seen_yet_holds_the_gate_and_marks_the_home_refused() {
    let Some(scene) = scene("ugate-unseen") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let usage = gate(&scene, &prepared, Ok(WINDOW));
    write_record(&scene.claimed, HIT_STALE);
    swap_away(&scene);
    assert!(!progress.home_refused(), "premise: nothing had refused before the gate read");
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "a swapped home left the gate open");
    assert!(progress.home_refused(), "the gate's refusal did not go through the pin's own refusal");
    prepared.store.close().await;
}

/// A cap's record is refused over a swapped home, so nothing was recorded for it: the gate holds, and still holds once the path leads home again, where
/// the claimed home's record is stale. Mutant m8764 (the gate does not ask the flag) lets the second read through.
#[tokio::test]
async fn a_refused_cap_record_holds_the_gate_and_the_hold_outlives_the_swap() {
    let Some(scene) = scene("ugate-refused") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let usage = gate(&scene, &prepared, Ok(WINDOW));
    write_record(&scene.claimed, HIT_STALE);
    swap_away(&scene);
    let recorded = prepared.usage.record(HIT_MS, None);
    assert!(matches!(recorded, Err(RecordError::HomeRefused(_))), "the cap's record was not refused: {recorded:?}");
    assert!(progress.home_refused(), "premise: the refused record marked the home refused");
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "the gate was open while a cap's record was refused");
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "and asked again");
    swap_back(&scene);
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "the refusal is sticky until a restart, like the stop marker's");
    prepared.store.close().await;
}

/// The gate the daemon really builds: `Orchestration::new` over the boot's `HomeGuard`. It must ask the guard's `gate_check` (the sticky flag included), not the bare
/// `usage_check`, which has the same type: the refusal outlives the swap only through the former. Mutant m8780 wires `usage_check`.
#[tokio::test(flavor = "multi_thread")]
async fn the_gate_the_orchestration_builds_stays_held_after_a_refused_swap_and_is_open_on_an_untouched_home() {
    let Some(scene) = scene("ugate-wired") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let orchestration = Orchestration::new(&scene.env, prepared.store.clone(), Handle::current(), &prepared.home_guard);
    let read = || {
        let usage = orchestration.usage_gate();
        async move { tokio::task::spawn_blocking(move || usage.try_is_limited()).await.unwrap() }
    };
    write_record(&scene.claimed, r#"{"lastRateLimitAt":"2020-01-01T00:00:00Z"}"#);
    assert_eq!(read().await, Ok(false), "control: a stale hit over an untouched home holds the daemon's gate");
    swap_away(&scene);
    let recorded = prepared.usage.record(HIT_MS, None);
    assert!(matches!(recorded, Err(RecordError::HomeRefused(_))), "the cap's record was not refused: {recorded:?}");
    assert_eq!(read().await, Ok(true), "the daemon's gate was open while a cap's record was refused");
    swap_back(&scene);
    assert_eq!(read().await, Ok(true), "the daemon's gate reopened when the path led home again: it is not wired to the sticky check");
    // The gate's window holds a clone of the store: the close waits for every clone.
    drop(orchestration);
    prepared.store.close().await;
}

/// The store's close released the pin: the gate holds, and a released pin is not a swap, so the flag stays down (decision 300fcdd7).
#[tokio::test]
async fn a_gate_read_after_the_store_closed_holds_and_does_not_mark_the_home_refused() {
    let Some(scene) = scene("ugate-closed") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let usage = gate(&scene, &prepared, Ok(WINDOW));
    prepared.store.close().await;
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "a released pin left the gate open");
    assert!(!progress.home_refused(), "a gate read after the close marked the home refused");
}
