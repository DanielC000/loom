//! The predicate over the record's text, then the gate over a real home and a real store. Expected values follow Node's `new Date(x)`
//! (judge/runs/582f6763/node-date-measure.txt).

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use loom_engine::near_usage_limit;
use serde_json::json;

use super::*;

/// 2026-12-15T10:00:00Z.
const NOW: f64 = 1_797_328_800_000.0;
const WINDOW: f64 = 21_600_000.0;
const HIT_FRESH: &str = "2026-12-15T09:00:00Z";
const HIT_STALE: &str = "2026-12-15T02:00:00Z";
const HIT_VERY_STALE: &str = "2026-12-14T10:00:00Z";

fn record(hit: &str, reset: Option<&str>) -> String {
    match reset {
        Some(reset) => json!({ "lastRateLimitAt": hit, "lastResetsAt": reset }).to_string(),
        None => json!({ "lastRateLimitAt": hit }).to_string(),
    }
}

fn limited(text: &str) -> bool {
    near_usage_limit(text, NOW, WINDOW)
}

#[test]
fn a_fresh_hit_with_no_reset_is_limited_and_a_stale_one_is_not() {
    assert!(limited(&record(HIT_FRESH, None)), "an hour ago is inside the six-hour window");
    assert!(!limited(&record(HIT_STALE, None)), "eight hours ago is outside it");
}

#[test]
fn the_recency_window_is_strict_a_hit_exactly_one_window_old_is_clear() {
    assert!(!limited(&record("2026-12-15T04:00:00Z", None)), "now - hit == window is NOT inside the window");
    assert!(limited(&record("2026-12-15T04:00:00.001Z", None)), "one millisecond younger is");
}

#[test]
fn a_known_future_reset_is_authoritative_however_far_out_and_however_old_the_hit() {
    assert!(limited(&record(HIT_VERY_STALE, Some("2026-12-16T16:00:00Z"))), "a reset 30h ahead outlasts the 6h window and a 24h-old hit");
}

#[test]
fn a_reset_exactly_now_is_still_limited_and_one_millisecond_past_is_clear_only_once_the_hits_window_has_ended() {
    assert!(limited(&record(HIT_FRESH, Some("2026-12-15T10:00:00Z"))), "now <= reset is inclusive");
    assert!(
        limited(&record(HIT_FRESH, Some("2026-12-15T09:59:59.999Z"))),
        "a reset that passed inside a fresh hit's window no longer releases it (c075805d)"
    );
    assert!(!limited(&record(HIT_STALE, Some("2026-12-15T09:59:59.999Z"))), "a passed reset clears a hit whose own window has ended");
}

#[test]
fn an_unusable_reset_falls_through_to_the_recency_window() {
    for reset in ["not a date", "2026-13-01T00:00:00Z", " ", "2026-12-15T09:00:00", "Dec 15 2026"] {
        assert!(limited(&record(HIT_FRESH, Some(reset))), "{reset:?} with a fresh hit");
        assert!(!limited(&record(HIT_STALE, Some(reset))), "{reset:?} with a stale hit");
    }
}

#[test]
fn an_empty_or_falsy_reset_is_no_reset() {
    for reset in [json!(""), json!(0), json!(null), json!(false)] {
        let text = json!({ "lastRateLimitAt": HIT_FRESH, "lastResetsAt": reset }).to_string();
        assert!(limited(&text), "{reset} falls to recency, and the hit is fresh");
    }
    assert!(limited(r#"{"lastRateLimitAt":"2026-12-15T09:00:00Z","lastResetsAt":-0.0}"#), "a negative zero is falsy too");
}

#[test]
fn no_hit_is_never_limited_even_with_a_future_reset_and_an_unusable_hit_only_counts_through_a_reset() {
    let future = "2026-12-16T16:00:00Z";
    assert!(!limited(&json!({ "lastResetsAt": future }).to_string()), "a reset with no hit says nothing");
    for hit in [json!(""), json!(0), json!(null), json!(false)] {
        let text = json!({ "lastRateLimitAt": hit, "lastResetsAt": future }).to_string();
        assert!(!limited(&text), "a falsy hit {hit} is no hit");
    }
    for hit in [json!("garbage"), json!([]), json!({})] {
        assert!(
            !limited(&json!({ "lastRateLimitAt": hit }).to_string()),
            "an unusable hit {hit} has no age, so the recency window cannot hold it"
        );
        let text = json!({ "lastRateLimitAt": hit, "lastResetsAt": future }).to_string();
        assert!(
            limited(&text),
            "but the reference only tests that a hit is TRUTHY before it trusts the reset, so {hit} with a future reset is limited"
        );
    }
}

#[test]
fn time_members_that_are_json_numbers_are_epoch_milliseconds() {
    let fresh = json!({ "lastRateLimitAt": NOW - 3_600_000.0 }).to_string();
    assert!(limited(&fresh), "a number hit an hour old");
    let reset = json!({ "lastRateLimitAt": HIT_STALE, "lastResetsAt": NOW + 1.0 }).to_string();
    assert!(limited(&reset), "a number reset one millisecond ahead");
    let past = json!({ "lastRateLimitAt": HIT_FRESH, "lastResetsAt": NOW - 1.0 }).to_string();
    assert!(limited(&past), "a number reset one millisecond behind, inside the fresh hit's window");
    let past_stale = json!({ "lastRateLimitAt": HIT_STALE, "lastResetsAt": NOW - 1.0 }).to_string();
    assert!(!limited(&past_stale), "and clear once the hit's own window has ended");
    let out_of_range = json!({ "lastRateLimitAt": HIT_FRESH, "lastResetsAt": 1.0e16 }).to_string();
    assert!(limited(&out_of_range), "a number past the ECMAScript range is NaN there: unusable, so the recency window decides");
}

#[test]
fn a_date_only_a_year_month_and_an_offset_reset_read_as_node_reads_them() {
    assert!(limited(&record(HIT_STALE, Some("2026-12-16"))), "date-only is UTC midnight, 14h ahead");
    assert!(
        !limited(&record(HIT_STALE, Some("2026-12-15"))),
        "date-only is UTC midnight, 10h behind, older than the hit: ignored, and the hit's window has ended"
    );
    assert!(
        limited(&record(HIT_STALE, Some("2026-12-15T11:00:00+01:00"))),
        "11:00+01:00 is 10:00Z, exactly now, and the reset is inclusive"
    );
    assert!(limited(&record(HIT_STALE, Some("2026-12-15T04:30:00-05:30"))), "04:30-05:30 is 10:00Z too");
    assert!(
        !limited(&record(HIT_STALE, Some("2026-12-15T10:30:00+01:00"))),
        "10:30+01:00 is 09:30Z, behind now: a passed reset clears a hit whose window has ended"
    );
}

#[test]
fn a_missing_empty_malformed_or_non_object_record_is_not_limited() {
    for text in [
        "",
        "   ",
        "{",
        "null",
        "[]",
        "5",
        "\"x\"",
        "true",
        "{\"lastRateLimitAt\":",
        "\u{feff}{\"lastRateLimitAt\":\"2026-12-15T09:00:00Z\"}",
    ] {
        assert!(!limited(text), "{text:?}");
    }
}

#[test]
fn a_record_with_crlf_line_endings_reads_like_one_without() {
    let text = "{\r\n  \"lastRateLimitAt\": \"2026-12-15T09:00:00Z\"\r\n}\r\n";
    assert!(limited(text));
}

#[test]
fn the_window_is_a_parameter_the_same_record_flips_with_it() {
    let text = record(HIT_STALE, None);
    assert!(!near_usage_limit(&text, NOW, WINDOW));
    assert!(near_usage_limit(&text, NOW, WINDOW * 2.0), "an eight-hour-old hit is inside a twelve-hour window");
    assert!(!near_usage_limit(&record(HIT_FRESH, None), NOW, 1_000.0), "and an hour-old one outside a one-second window");
}

static HOMES: AtomicUsize = AtomicUsize::new(0);

struct Home(PathBuf);

impl Home {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("lu-{tag}-{}-{}", std::process::id(), HOMES.fetch_add(1, Ordering::SeqCst)));
        std::fs::remove_dir_all(&dir).unwrap_or_default();
        std::fs::create_dir_all(dir.join("tmp")).unwrap();
        Self(dir)
    }

    fn write(&self, text: &str) {
        std::fs::write(self.0.join("tmp").join("claude-usage.json"), text).unwrap();
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

fn gate(home: &Home, window: Result<f64, String>) -> ClaudeUsage {
    open_gate(&home.0, Arc::new(TestWindow(window)))
}

#[test]
fn the_trait_method_reads_the_real_clock() {
    let home = Home::new("clock");
    let usage = gate(&home, Ok(WINDOW));
    home.write(&record(&loom_store::iso_now(), None));
    assert!(UsageGate::is_limited(&usage), "a hit filed this instant is inside any window");
    home.write(&record("2020-01-01T00:00:00Z", None));
    assert!(!UsageGate::is_limited(&usage), "a hit from 2020 is long outside it");
}

#[test]
fn the_gate_reads_tmp_claude_usage_json_under_the_home_it_was_given() {
    let home = Home::new("path");
    let usage = gate(&home, Ok(WINDOW));
    assert!(!usage.is_limited_at(NOW), "no file yet");
    home.write(&record(HIT_FRESH, None));
    assert!(usage.is_limited_at(NOW), "the file under <home>/tmp is the one read");
    let elsewhere = Home::new("elsewhere");
    assert!(!gate(&elsewhere, Ok(WINDOW)).is_limited_at(NOW), "another home's file is not");
}

#[test]
fn the_gate_rereads_the_file_on_every_call_so_a_clear_or_a_new_hit_lands_at_once() {
    let home = Home::new("reread");
    let usage = gate(&home, Ok(WINDOW));
    home.write(&record(HIT_FRESH, None));
    assert!(usage.is_limited_at(NOW));
    std::fs::remove_file(home.0.join("tmp").join("claude-usage.json")).unwrap();
    assert!(!usage.is_limited_at(NOW), "the file was cleared");
    home.write(&record(HIT_FRESH, None));
    assert!(usage.is_limited_at(NOW), "and written again");
}

#[test]
fn an_unparsable_record_is_not_limited_a_bom_included_and_crlf_is_json_whitespace() {
    let home = Home::new("unreadable");
    let usage = gate(&home, Ok(WINDOW));
    home.write(&format!("\u{feff}{}", record(HIT_FRESH, None)));
    assert!(!usage.is_limited_at(NOW), "JSON.parse refuses a BOM, so the record is empty");
    home.write("{\r\n  \"lastRateLimitAt\": \"2026-12-15T09:00:00Z\"\r\n}\r\n");
    assert!(usage.is_limited_at(NOW), "CRLF is JSON whitespace");
}

/// Deliberate deviation from TS (card 43808cfa, Lead ruling): TS reads a directory, a FIFO or any unreadable file as an empty record (not limited);
/// the record gates spend, so here a record that exists and cannot be read within bounds holds the gate.
#[test]
fn a_record_that_cannot_be_read_within_bounds_holds_the_gate_a_directory_and_an_oversize_file() {
    let home = Home::new("held");
    let usage = gate(&home, Ok(WINDOW));
    let path = home.0.join("tmp").join("claude-usage.json");
    std::fs::create_dir(&path).unwrap();
    assert!(usage.is_limited_at(NOW), "a directory at the path holds");
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true));
    std::fs::remove_dir(&path).unwrap();
    home.write(&" ".repeat(usize::try_from(loom_engine::MAX_RECORD_BYTES).unwrap() + 1));
    assert!(usage.is_limited_at(NOW), "an oversize file holds");
    home.write(&record(HIT_STALE, None));
    assert!(!usage.is_limited_at(NOW), "a normal stale record releases it");
}

#[test]
fn an_unreadable_window_holds_the_gate_closed_even_with_no_record() {
    let home = Home::new("nowindow");
    let usage = gate(&home, Err("the store is closed".to_owned()));
    assert!(usage.is_limited_at(NOW), "an unknown window holds, as a tick that throws on its config read starts nothing");
    assert_eq!(
        usage.try_is_limited_at(NOW),
        Err("the store is closed".to_owned()),
        "the caller that skips its pass sees the window as unknown"
    );
}

fn refusing() -> Arc<HomeCheck> {
    Arc::new(|_| Err(loom_engine::HomeRefusal("the home moved".into())))
}

#[test]
fn a_refused_home_check_holds_the_gate_before_the_window_or_the_record_is_read() {
    let home = Home::new("refused");
    let usage = ClaudeUsage::guarded(&home.0, Arc::new(TestWindow(Err("the store is closed".to_owned()))), refusing());
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "a window that cannot be read came before the home check");
    assert!(usage.is_limited_at(NOW));
    let usage = ClaudeUsage::guarded(&home.0, Arc::new(TestWindow(Ok(WINDOW))), refusing());
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "no record and a known window: the refusal alone holds");
}

/// The check runs before the record is read: a check that files a hit as it is asked is seen by the read that follows it. Mutant m8766 reads first.
#[test]
fn the_home_check_is_asked_before_the_record_is_read() {
    let home = Home::new("order");
    let record = home.0.join("tmp").join("claude-usage.json");
    let (asked, path) = (Arc::new(AtomicUsize::new(0)), record.clone());
    let counted = Arc::clone(&asked);
    let check: Arc<HomeCheck> = Arc::new(move |_| {
        counted.fetch_add(1, Ordering::SeqCst);
        std::fs::write(&path, record_text()).unwrap();
        Ok(Box::new(()) as loom_engine::HomeShare)
    });
    let usage = ClaudeUsage::guarded(&home.0, Arc::new(TestWindow(Ok(WINDOW))), check);
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "the record was read before the home check was asked");
    assert_eq!(asked.load(Ordering::SeqCst), 1, "one gate read asks the check once");
    std::fs::remove_file(&record).unwrap();
    assert_eq!(usage.try_is_limited_at(NOW), Ok(true), "the answer is asked again on every read, never remembered");
    assert_eq!(asked.load(Ordering::SeqCst), 2);
}

fn record_text() -> String {
    record(HIT_FRESH, None)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_window_is_read_live_from_the_platform_config_on_every_call() {
    let home = Home::new("window");
    let store = Store::boot(&home.0).await.unwrap();
    let window = Arc::new(PlatformWindow::new(store.clone(), EnvLayer::default(), Handle::current()));
    let read = {
        let window = Arc::clone(&window);
        move || {
            let window = Arc::clone(&window);
            async move { tokio::task::spawn_blocking(move || window.window_ms()).await.unwrap().unwrap() }
        }
    };
    assert_eq!(read().await, 21_600_000.0, "no stored override reads the six-hour default");
    store
        .platform_config_replace("human".into(), |_, _| Ok::<_, String>(json!({ "rateLimit": { "recencyWindowMs": 7200000 } })))
        .await
        .unwrap();
    assert_eq!(read().await, 7_200_000.0, "an override stored after the first read is the next call's window");
    store.platform_config_replace("human".into(), |_, _| Ok::<_, String>(json!({}))).await.unwrap();
    assert_eq!(read().await, 21_600_000.0, "and removing it returns to the default");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stored_window_decides_the_gate_end_to_end() {
    let home = Home::new("e2e");
    let store = Store::boot(&home.0).await.unwrap();
    home.write(&record("2026-12-15T08:00:00Z", None));
    let usage = Arc::new(open_gate(&home.0, Arc::new(PlatformWindow::new(store.clone(), EnvLayer::default(), Handle::current()))));
    let check = |usage: Arc<ClaudeUsage>| async move { tokio::task::spawn_blocking(move || usage.is_limited_at(NOW)).await.unwrap() };
    assert!(check(Arc::clone(&usage)).await, "a two-hour-old hit is inside the default six-hour window");
    store
        .platform_config_replace("human".into(), |_, _| Ok::<_, String>(json!({ "rateLimit": { "recencyWindowMs": 3600000 } })))
        .await
        .unwrap();
    assert!(!check(usage).await, "and outside a one-hour window stored since");
}
