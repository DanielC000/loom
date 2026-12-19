//! The claude-usage record's writers assert the boot's pin (card c477750e): while the home path leads to another home they record and clear nothing there,
//! and once it leads home again they work, so a refusal is the pin's and not a broken record.
#![allow(clippy::disallowed_methods, reason = "a test on its own thread; the writers' assertions are blocking fs checks")]

use loom_engine::RecordError;
use loom_gateway::UsageControl;

use super::*;
use crate::rate_limit::{RateLimitHost, UsageClear};

const HIT_MS: i64 = 1_797_325_200_000;
const HIT_2_MS: i64 = 1_797_327_000_000;
const HIT_2: &str = "2026-12-15T09:30:00.000Z";
/// One hour after the second hit, and the recency window of six hours.
const NOW_MS: f64 = 1_797_330_600_000.0;
const WINDOW_MS: f64 = 21_600_000.0;
const OTHER: &str = "the other home's record";

/// A host with no live session: the human clear only needs it to exist.
struct NoHost;

impl RateLimitHost for NoHost {
    fn is_alive(&self, _session_id: &str) -> bool {
        false
    }

    fn is_busy(&self, _session_id: &str) -> bool {
        false
    }

    fn is_held(&self, _session_id: &str) -> bool {
        false
    }

    async fn resume_after_rate_limit(&self, _session_id: &str) -> bool {
        false
    }

    fn enqueue_stdin(&self, _session_id: &str, _text: &str) {}

    fn drain_cap_queue(&self, _manager_session_id: &str) {}
}

fn record_in(home: &Path) -> PathBuf {
    home.join("tmp").join("claude-usage.json")
}

fn assert_runtime_text(text: &str) {
    assert!(text.starts_with("[run] REFUSING to write under LOOM_HOME"), "not worded for a running daemon: {text}");
    assert!(text.ends_with("(before: the usage record)") || text.ends_with("(before: the usage record clear)"), "no stage named: {text}");
    assert!(!text.contains("[boot]"), "the boot's wording: {text}");
}

async fn away_and_back_refused(shape: Shape, name: &str) {
    let Some(scene) = shape.scene(name) else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let usage = Arc::clone(&prepared.usage);
    usage.record(HIT_MS, None).unwrap();
    let (claimed, other) = (record_in(&scene.claimed), record_in(&scene.t2_home));
    let at_home = std::fs::read_to_string(&claimed).unwrap();
    std::fs::create_dir_all(other.parent().unwrap()).unwrap();
    std::fs::write(&other, OTHER).unwrap();

    let moves = shape.moves(&scene);
    assert!(
        (moves.away)() && std::fs::metadata(scene.x.join(".loom").join(REACH)).is_ok(),
        "the home path does not lead away: this test proved nothing"
    );
    let recorded = usage.record(HIT_2_MS, None);
    let Err(RecordError::HomeRefused(refused)) = recorded else {
        unreachable!("a record while the home led elsewhere was accepted: {recorded:?}")
    };
    assert_runtime_text(&refused.to_string());
    let resolved = usage.clear_if_resolved(NOW_MS, Some(HIT_2), WINDOW_MS);
    let Err(refused) = resolved else { unreachable!("a resume clear while the home led elsewhere was accepted: {resolved:?}") };
    assert_runtime_text(&refused.to_string());
    let cleared = usage.clear();
    let Err(refused) = cleared else { unreachable!("a human clear while the home led elsewhere was accepted") };
    assert_runtime_text(&refused.to_string());
    let away = record_in(&scene.env.home);
    assert_eq!(std::fs::read_to_string(&away).unwrap(), OTHER, "a refused writer touched the record of the home the path led to");
    assert!(progress.home_refused(), "a swap found at runtime must stop the shutdown marker");

    assert!(
        (moves.back)() && std::fs::metadata(scene.x.join(".loom").join(REACH)).is_err(),
        "the home path did not come back: this test proved nothing"
    );
    assert_eq!(std::fs::read_to_string(&claimed).unwrap(), at_home, "a refusal changed the claimed home's record");
    assert!(usage.record(HIT_2_MS, None).is_ok(), "control: a record after the home came back was refused");
    assert!(std::fs::read_to_string(&claimed).unwrap().contains(HIT_2), "control: the record did not land in the claimed home");
    let outcome = usage.clear_if_resolved(NOW_MS, Some(HIT_2), WINDOW_MS).unwrap();
    assert!(outcome.cleared && !claimed.exists(), "control: a resume clear after the home came back did not clear ({:?})", outcome.reason);
    assert_eq!(std::fs::read_to_string(&other).unwrap(), OTHER, "a writer after the home came back touched the other home's record");
    prepared.store.close().await;
}

#[tokio::test]
async fn a_record_and_both_clears_while_the_home_led_elsewhere_touch_neither_home_and_work_once_it_is_back() {
    away_and_back_refused(Shape::Link, "ug-link").await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_record_and_both_clears_while_the_directories_were_renamed_touch_neither_home_and_work_once_they_are_back() {
    away_and_back_refused(Shape::Rename, "ug-rename").await;
}

/// The store's close released the pin: a record after it is refused as released and files nothing.
#[tokio::test]
async fn a_record_after_the_store_closed_is_refused_as_a_released_pin_and_does_not_mark_the_home_refused() {
    let Some(scene) = scene("ug-closed") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let usage = Arc::clone(&prepared.usage);
    prepared.store.close().await;
    let recorded = usage.record(HIT_MS, None);
    let Err(RecordError::HomeRefused(refused)) = recorded else { unreachable!("a record after the close was accepted: {recorded:?}") };
    assert_runtime_text(&refused.to_string());
    assert!(!record_in(&scene.claimed).exists(), "a record after the close was written");
    assert!(!progress.home_refused(), "a write after the close marked the home refused");
}

/// The share a passing check hands a writer is a real share of the home claim: the home stays locked after the store's close released the pin, and is free
/// once the share is dropped. A check that drops it, or hands out a dummy, lets the first acquire succeed.
#[tokio::test]
async fn the_share_the_usage_check_hands_out_keeps_the_home_locked_until_it_is_dropped() {
    let Some(scene) = scene("ug-share") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let check = prepared.home_guard.usage_check();
    let share = check("a usage write").unwrap_or_else(|refused| unreachable!("a booted home refused the check: {refused}"));
    prepared.store.close().await;
    assert!(
        matches!(HomeLock::acquire(&scene.claimed).await, Err(loom_store::StoreError::HomeLocked(_))),
        "the share did not hold the home"
    );
    drop(share);
    let freed = HomeLock::acquire_once_released(&scene.claimed, HomeLock::RELEASE_BOUND).await;
    assert!(freed.is_ok(), "the home stayed claimed after the share was dropped");
}

/// The human clear is on the remote tier: after a swap its refusal reaches a client, and must say nothing of where the home is.
#[tokio::test]
async fn a_human_clear_over_a_swapped_home_tells_the_client_nothing_about_the_home() {
    let Some(scene) = scene("ug-leak") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    prepared.usage.record(HIT_MS, None).unwrap();
    assert!(swap_now(&scene, &scene.scratch.0.join("t2")), "the link does not reach the other home: this test proved nothing");
    let control = UsageClear::new(prepared.store.clone(), NoHost, Arc::clone(&prepared.usage));
    let refused = control.clear_hold().await.unwrap_err();
    assert!(refused.contains("no longer the one it started in"), "not the fixed refusal text: {refused}");
    for named in [scene.env.home_raw.to_string_lossy(), scene.scratch.0.to_string_lossy(), "LOOM_HOME".into()] {
        assert!(!refused.contains(&*named), "the refusal shown to the client names `{named}`: {refused}");
    }
    assert!(record_in(&scene.claimed).exists(), "a refused clear removed the record");
    drop(control);
    prepared.store.close().await;
}
