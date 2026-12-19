//! The writers, the bounded read and the predicates over a real home. Expected record text is what `JSON.stringify(state, null, 2)` writes.

use std::fs;
use std::sync::{Arc, Barrier};

use super::*;
use crate::testing::Tmp;

const HIT: &str = "2026-12-15T09:00:00.000Z";
const HIT_2: &str = "2026-12-15T09:30:00.000Z";
const RESET: &str = "2026-12-15T12:00:00.000Z";
const RESET_2: &str = "2026-12-15T14:00:00.000Z";
/// The same instants as numbers: what `record` takes (ms for the hit, seconds for the reset).
const HIT_MS: i64 = 1_797_325_200_000;
const HIT_2_MS: i64 = 1_797_327_000_000;
const RESET_S: f64 = 1_797_336_000.0;
const RESET_2_S: f64 = 1_797_343_200.0;
/// What `record` returns for those resets: whole epoch seconds, an integer (the producer's event writes `1797336000`, never `1797336000.0`).
const RESET_I: i64 = 1_797_336_000;
const RESET_2_I: i64 = 1_797_343_200;
/// 2026-12-15T10:00:00Z.
const NOW: f64 = 1_797_328_800_000.0;
const WINDOW: f64 = 21_600_000.0;

fn file(home: &Tmp) -> ClaudeUsageFile {
    ClaudeUsageFile::new(home.path(), 12)
}

fn text(usage: &ClaudeUsageFile) -> String {
    fs::read_to_string(usage.path()).unwrap()
}

fn members(usage: &ClaudeUsageFile) -> Value {
    serde_json::from_str(&text(usage)).unwrap()
}

#[test]
fn a_record_writes_the_exact_text_node_writes() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    assert_eq!(
        text(&usage),
        "{\n  \"lastRateLimitAt\": \"2026-12-15T09:00:00.000Z\",\n  \"lastResetsAt\": \"2026-12-15T12:00:00.000Z\"\n}",
        "two-space indent, no trailing newline"
    );
}

#[test]
fn a_record_with_no_reset_writes_only_the_hit() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, None).unwrap();
    assert_eq!(text(&usage), "{\n  \"lastRateLimitAt\": \"2026-12-15T09:00:00.000Z\"\n}");
}

// The writer's merge rule is primary's db96cfe2 (71f33c042) and 66a904b1 (002172660); usage-limit-record-merge.mjs A1-A4, B1-B4 and
// usage-limit-hold-window-merge.mjs C1-C4 are the TS cases. The clock is `record`'s own `now_ms`.
const DAY_MS: i64 = 86_400_000;
const CEILING_MS: i64 = 8 * DAY_MS;

#[test]
fn a_hit_with_no_reset_keeps_a_still_future_reset_the_record_already_had() {
    let home = Tmp::new();
    let usage = file(&home);
    assert_eq!(usage.record(HIT_MS, Some(RESET_S)).unwrap(), Some(RESET_I));
    assert_eq!(usage.record(HIT_2_MS, None).unwrap(), Some(RESET_I), "A4: the stored reset is returned");
    let state = members(&usage);
    assert_eq!(state["lastRateLimitAt"], HIT_2, "the hit is always the newest");
    assert_eq!(state["lastResetsAt"], RESET, "a hit that knows no reset leaves the known, still-future one");
}

#[test]
fn a_later_reset_replaces_a_still_future_one() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    assert_eq!(usage.record(HIT_2_MS, Some(RESET_2_S)).unwrap(), Some(RESET_2_I));
    let state = members(&usage);
    assert_eq!((state["lastRateLimitAt"].as_str(), state["lastResetsAt"].as_str()), (Some(HIT_2), Some(RESET_2)), "A2");
    usage.record(HIT_2_MS, Some(RESET_2_S)).unwrap();
    assert_eq!(members(&usage)["lastResetsAt"], RESET_2, "A3: an equal reset is stable");
}

#[test]
fn an_earlier_reset_never_shortens_a_still_future_one() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_2_S)).unwrap();
    assert_eq!(usage.record(HIT_2_MS, Some(RESET_S)).unwrap(), Some(RESET_2_I), "A1: the weekly reset survives a later 5h hit");
    let state = members(&usage);
    assert_eq!(state["lastResetsAt"], RESET_2);
    assert_eq!(state["lastRateLimitAt"], HIT_2, "the hit still advances");
}

#[test]
fn a_passed_earlier_reset_is_dropped_so_the_new_hits_window_governs() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    let after_reset = (RESET_S as i64) * 1000 + 3_600_000;
    assert_eq!(usage.record(after_reset, None).unwrap(), None, "B1: the passed reset is dropped on write");
    assert!(members(&usage).get("lastResetsAt").is_none());
    let read = Snapshot::Text(text(&usage));
    assert!(read.is_limited(after_reset as f64 + 1_000.0, WINDOW), "limited inside the new hit's window");
    assert!(!read.is_limited(after_reset as f64 + WINDOW, WINDOW), "free once it ends");
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    assert_eq!(
        usage.record(after_reset, Some(RESET_2_S + 10_000.0)).unwrap(),
        Some(RESET_2_I + 10_000),
        "B2: a passed reset is replaced by the new one"
    );
}

#[test]
fn an_unreadable_earlier_reset_is_dropped() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json", r#"{"lastRateLimitAt":"2026-12-15T08:00:00.000Z","lastResetsAt":"not a date"}"#);
    assert_eq!(usage.record(HIT_MS, None).unwrap(), None, "B3");
    assert!(members(&usage).get("lastResetsAt").is_none());
}

#[test]
fn a_record_is_written_whole_and_drops_the_other_members_of_an_earlier_one() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json", r#"{"note":1,"lastRateLimitAt":"old","z":true}"#);
    usage.record(HIT_MS, None).unwrap();
    assert_eq!(
        text(&usage),
        "{\n  \"lastRateLimitAt\": \"2026-12-15T09:00:00.000Z\"\n}",
        "TS writes {{lastRateLimitAt, lastResetsAt?}} and spreads nothing"
    );
}

#[test]
fn a_reset_beyond_the_ceiling_is_ignored_and_one_at_it_is_kept() {
    let home = Tmp::new();
    let usage = file(&home);
    let at_ceiling = (HIT_MS + CEILING_MS) as f64 / 1000.0;
    assert_eq!(usage.record(HIT_MS, Some(at_ceiling)).unwrap(), Some(at_ceiling as i64), "C3: exactly the ceiling is kept");
    assert_eq!(
        usage.record(HIT_MS, Some(HIT_MS as f64 / 1000.0 + 9.0 * 86_400.0)).unwrap(),
        Some(at_ceiling as i64),
        "C1: a 9-day reset is ignored, the kept one stays"
    );
    let fresh_home = Tmp::new();
    let fresh = file(&fresh_home);
    assert_eq!(
        fresh.record(HIT_MS, Some(HIT_MS as f64 / 1000.0 + 9.0 * 86_400.0)).unwrap(),
        None,
        "C1: with nothing else the hit's own window holds"
    );
    assert_eq!(
        fresh.record(HIT_MS, Some(HIT_MS as f64 / 1000.0 + 7.0 * 86_400.0)).unwrap(),
        Some(HIT_MS / 1000 + 7 * 86_400),
        "C2: a weekly reset is kept"
    );
    assert_eq!(
        fresh.record(HIT_MS, Some(at_ceiling + 1.0)).unwrap(),
        Some(HIT_MS / 1000 + 7 * 86_400),
        "one second past the ceiling is ignored"
    );
}

#[test]
fn an_earlier_reset_beyond_the_ceiling_is_ignored_by_the_merge() {
    let home = Tmp::new();
    let usage = file(&home);
    let bogus = format!(r#"{{"lastRateLimitAt":"2026-12-15T08:00:00.000Z","lastResetsAt":"{}"}}"#, iso_from_millis(HIT_MS + 9 * DAY_MS));
    home.write("tmp/claude-usage.json", &bogus);
    assert_eq!(usage.record(HIT_MS, Some(RESET_S)).unwrap(), Some(RESET_I), "C4: the correct later reset replaces the bogus one");
    home.write("tmp/claude-usage.json", &bogus);
    assert_eq!(usage.record(HIT_MS, None).unwrap(), None, "C4: and a no-reset hit drops it");
}

#[test]
fn a_record_over_a_corrupt_or_non_object_file_starts_fresh() {
    for old in ["{not json", "[1,2]", "null", "\"text\"", ""] {
        let home = Tmp::new();
        let usage = file(&home);
        home.write("tmp/claude-usage.json", old);
        usage.record(HIT_MS, None).unwrap();
        assert_eq!(text(&usage), "{\n  \"lastRateLimitAt\": \"2026-12-15T09:00:00.000Z\"\n}", "over {old:?}");
    }
}

#[test]
fn a_record_creates_the_missing_tmp_directory_and_leaves_no_temp_file_behind() {
    let home = Tmp::new();
    let usage = file(&home);
    assert!(!home.join("tmp").exists());
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    let names: Vec<_> = fs::read_dir(home.join("tmp")).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(names, ["claude-usage.json"]);
}

#[test]
fn a_record_over_a_directory_fails_and_leaves_the_directory_and_no_temp_file() {
    let home = Tmp::new();
    let usage = file(&home);
    fs::create_dir_all(usage.path()).unwrap();
    assert!(usage.record(HIT_MS, None).is_err());
    assert!(usage.path().is_dir());
    assert_eq!(fs::read_dir(home.join("tmp")).unwrap().count(), 1, "only the directory is left in tmp");
}

#[test]
fn concurrent_records_never_lose_a_reset() {
    // Each round races a record that knows a reset with a record that does not. Without one lock around the read-modify-write the second can
    // read the file before the first wrote it and overwrite it afterwards, losing the reset. A bounded number of trials, not a proof.
    for round in 0..150 {
        let home = Tmp::new();
        let usage = Arc::new(file(&home));
        let start = Arc::new(Barrier::new(4));
        let threads: Vec<_> = (0..4)
            .map(|n| {
                let (usage, start) = (Arc::clone(&usage), Arc::clone(&start));
                std::thread::spawn(move || {
                    start.wait();
                    for _ in 0..4 {
                        usage.record(HIT_MS, (n == 0).then_some(RESET_S)).unwrap();
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let state = members(&usage);
        assert_eq!(state["lastResetsAt"], RESET, "round {round}: a record that knew the reset was overwritten by one that did not");
        let leftovers = fs::read_dir(home.join("tmp")).unwrap().count();
        assert_eq!(leftovers, 1, "round {round}: a temp file was left behind");
    }
}

#[test]
fn clear_removes_the_record_and_a_legacy_temp_and_nothing_else() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    home.write("tmp/claude-usage.json.tmp", "{}");
    home.write("tmp/other.json", "{}");
    usage.clear().unwrap();
    assert!(!usage.path().exists());
    assert!(!home.join("tmp/claude-usage.json.tmp").exists());
    assert!(home.join("tmp/other.json").exists(), "a sibling is never touched");
    assert_eq!(usage.read(), Snapshot::Missing);
}

#[test]
fn clear_of_nothing_is_fine() {
    let home = Tmp::new();
    file(&home).clear().unwrap();
    fs::create_dir_all(home.join("tmp")).unwrap();
    file(&home).clear().unwrap();
}

#[test]
fn clear_refuses_a_directory_and_leaves_it_and_its_contents() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json/inside.txt", "keep");
    let error = usage.clear().unwrap_err();
    assert!(error.to_string().contains("directory"), "{error}");
    assert!(home.join("tmp/claude-usage.json/inside.txt").exists());
}

#[test]
fn clear_still_removes_the_legacy_temp_when_the_record_is_a_directory() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json/inside.txt", "keep");
    home.write("tmp/claude-usage.json.tmp", "{}");
    assert!(usage.clear().is_err());
    assert!(!home.join("tmp/claude-usage.json.tmp").exists(), "the first error does not skip the second path");
}

#[cfg(unix)]
fn make_fifo(path: &std::path::Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let made = std::process::Command::new("mkfifo").arg(path).status().unwrap();
    assert!(made.success(), "mkfifo is needed for this test");
}

#[cfg(unix)]
#[test]
fn clear_unlinks_a_fifo() {
    let home = Tmp::new();
    let usage = file(&home);
    make_fifo(usage.path());
    usage.clear().unwrap();
    assert!(!usage.path().exists());
}

#[test]
fn a_missing_record_reads_as_missing() {
    let home = Tmp::new();
    assert_eq!(file(&home).read(), Snapshot::Missing);
    fs::create_dir_all(home.join("tmp")).unwrap();
    assert_eq!(file(&home).read(), Snapshot::Missing);
}

#[test]
fn a_directory_at_the_path_is_held() {
    let home = Tmp::new();
    let usage = file(&home);
    fs::create_dir_all(usage.path()).unwrap();
    assert_eq!(usage.read(), Snapshot::Held(Hold::NotRegular));
}

#[test]
fn a_record_one_byte_over_the_cap_is_held_and_one_at_the_cap_is_read() {
    let home = Tmp::new();
    let usage = file(&home);
    let body = r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z"}"#;
    let cap = usize::try_from(MAX_RECORD_BYTES).unwrap();
    home.write("tmp/claude-usage.json", &format!("{body}{}", " ".repeat(cap - body.len())));
    assert!(matches!(usage.read(), Snapshot::Text(read) if read.len() == cap), "exactly the cap is read whole");
    home.write("tmp/claude-usage.json", &format!("{body}{}", " ".repeat(cap - body.len() + 1)));
    assert_eq!(usage.read(), Snapshot::Held(Hold::Oversize));
}

#[test]
fn an_oversize_record_is_limited_and_armed_never_read_as_empty() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json", &" ".repeat(usize::try_from(MAX_RECORD_BYTES).unwrap() + 1));
    let read = usage.read();
    assert!(read.is_limited(NOW, WINDOW));
    assert!(read.is_hold_armed(NOW, WINDOW));
}

#[cfg(unix)]
#[test]
fn a_fifo_at_the_path_is_held_and_the_read_returns() {
    let home = Tmp::new();
    let usage = file(&home);
    make_fifo(usage.path());
    let (sender, receiver) = std::sync::mpsc::channel();
    let path = usage.path().to_path_buf();
    std::thread::spawn(move || {
        let _ = sender.send(read_bounded(&path));
    });
    let read = receiver.recv_timeout(std::time::Duration::from_secs(20)).expect("the read of a FIFO blocked");
    assert_eq!(read, Snapshot::Held(Hold::NotRegular));
}

#[cfg(unix)]
#[test]
fn a_symlink_to_a_record_is_followed_like_node_does() {
    let home = Tmp::new();
    let usage = file(&home);
    let target = home.write("elsewhere.json", r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z"}"#);
    fs::create_dir_all(home.join("tmp")).unwrap();
    std::os::unix::fs::symlink(&target, usage.path()).unwrap();
    assert!(matches!(usage.read(), Snapshot::Text(_)));
}

#[cfg(unix)]
#[test]
fn a_path_that_cannot_be_inspected_is_held_not_missing() {
    let home = Tmp::new();
    let blocker = home.write("blocker", "a file where the home directory should be");
    let usage = ClaudeUsageFile::new(&blocker, 12);
    assert!(matches!(usage.read(), Snapshot::Held(Hold::Unreadable(_))), "{:?}", usage.read());
}

#[test]
fn a_held_record_is_limited_armed_and_has_no_retry_after() {
    let held = Snapshot::Held(Hold::NotRegular);
    assert!(held.is_limited(NOW, WINDOW));
    assert!(held.is_hold_armed(NOW, WINDOW));
    assert_eq!(held.retry_after_ms(NOW, WINDOW), None);
}

#[test]
fn a_missing_record_is_not_limited_armed_or_retrying() {
    assert!(!Snapshot::Missing.is_limited(NOW, WINDOW));
    assert!(!Snapshot::Missing.is_hold_armed(NOW, WINDOW));
    assert_eq!(Snapshot::Missing.retry_after_ms(NOW, WINDOW), None);
}

fn text_of(body: &str) -> Snapshot {
    Snapshot::Text(body.to_owned())
}

#[test]
fn a_corrupt_or_non_object_record_is_not_limited_but_is_armed_so_it_can_be_cleared() {
    for (body, armed) in [("{not json", true), ("null", true), ("\"x\"", true), ("0", true), ("", true), ("{}", false), ("[]", false)] {
        let read = text_of(body);
        assert!(!read.is_limited(NOW, WINDOW), "{body:?} is not limited");
        assert_eq!(read.is_hold_armed(NOW, WINDOW), armed, "{body:?} armed");
        assert_eq!(read.retry_after_ms(NOW, WINDOW), None, "{body:?} retry-after");
    }
}

#[test]
fn the_retry_after_is_the_later_of_the_binding_reset_and_the_end_of_the_hits_window() {
    let hit = parse_iso_ms(HIT).unwrap();
    let far = "2026-12-16T16:00:00.000Z";
    let reset = parse_iso_ms(far).unwrap();
    let with_reset = text_of(&format!(r#"{{"lastRateLimitAt":"{HIT}","lastResetsAt":"{far}"}}"#));
    assert_eq!(
        with_reset.retry_after_ms(NOW, WINDOW),
        Some(reset),
        "U1: a reset past the window's end is the retry-after, not shortened to the window"
    );
    let inside = text_of(&format!(r#"{{"lastRateLimitAt":"{HIT}","lastResetsAt":"{RESET}"}}"#));
    assert_eq!(inside.retry_after_ms(NOW, WINDOW), Some(hit + WINDOW), "G1: a reset inside the hit's window does not release it early");
    let no_reset = text_of(&format!(r#"{{"lastRateLimitAt":"{HIT}"}}"#));
    assert_eq!(no_reset.retry_after_ms(NOW, WINDOW), Some(hit + WINDOW), "no reset: the hit plus the window");
    assert_eq!(no_reset.retry_after_ms(hit + WINDOW, WINDOW), None, "the end of the window is already clear");
}

#[test]
fn a_passed_reset_has_no_retry_after_once_the_hits_window_has_ended_and_a_reset_at_now_still_holds() {
    let stale = "2026-12-15T02:00:00.000Z";
    let read = text_of(&format!(r#"{{"lastRateLimitAt":"{stale}","lastResetsAt":"2026-12-15T09:59:59.999Z"}}"#));
    assert_eq!(read.retry_after_ms(NOW, WINDOW), None);
    assert!(!read.is_limited(NOW, WINDOW));
    let at_reset = text_of(&format!(r#"{{"lastRateLimitAt":"{stale}","lastResetsAt":"2026-12-15T10:00:00.000Z"}}"#));
    assert_eq!(at_reset.retry_after_ms(NOW, WINDOW), Some(NOW), "N1/N2: now == reset is still limited, and the retry-after is the reset");
    assert!(at_reset.is_limited(NOW, WINDOW));
}

#[test]
fn a_reset_that_passed_inside_a_fresh_hits_window_no_longer_releases_it() {
    // The old rule read this record (hit 09:00, reset 09:59:59.999, now 10:00) as clear; TS now holds to hit + window (002172660, `limitedUntil`).
    let read = text_of(&format!(r#"{{"lastRateLimitAt":"{HIT}","lastResetsAt":"2026-12-15T09:59:59.999Z"}}"#));
    let end = parse_iso_ms(HIT).unwrap() + WINDOW;
    assert!(read.is_limited(NOW, WINDOW));
    assert!(read.is_limited(end - 1.0, WINDOW), "G2: strictly before the window end is still limited");
    assert!(!read.is_limited(end, WINDOW), "G2: released at the window end (a window is exclusive)");
    assert_eq!(read.retry_after_ms(NOW, WINDOW), Some(end));
}

#[test]
fn a_reset_older_than_the_hit_is_ignored_by_every_reader() {
    // L0-L4: a legacy record shaped {hit 09:00, reset 08:00} (a no-reset hit written over a stale reset by the old spread).
    let read = text_of(&format!(r#"{{"lastRateLimitAt":"{HIT}","lastResetsAt":"2026-12-15T08:00:00.000Z"}}"#));
    let end = parse_iso_ms(HIT).unwrap() + WINDOW;
    assert!(read.is_limited(NOW, WINDOW) && read.is_hold_armed(NOW, WINDOW), "the recency window governs: limited");
    assert_eq!(read.retry_after_ms(NOW, WINDOW), Some(end));
    assert!(!read.is_limited(end, WINDOW));
    assert!(!text_of(r#"{"lastRateLimitAt":"2026-12-15T02:00:00.000Z","lastResetsAt":"2026-12-15T01:00:00.000Z"}"#).is_limited(NOW, WINDOW));
}

#[test]
fn an_unusable_hit_leaves_a_binding_reset_deciding_alone() {
    // F2: with a hit the readers cannot parse, only the reset can hold the account; with no reset there is nothing to hold it.
    let reset = parse_iso_ms(RESET).unwrap();
    let read = text_of(&format!(r#"{{"lastRateLimitAt":"junk","lastResetsAt":"{RESET}"}}"#));
    assert!(read.is_limited(NOW, WINDOW) && read.is_hold_armed(NOW, WINDOW));
    assert_eq!(read.retry_after_ms(NOW, WINDOW), Some(reset));
    assert!(read.is_limited(reset, WINDOW), "inclusive at the reset");
    assert!(!read.is_limited(reset + 1.0, WINDOW), "free the millisecond after it");
    assert!(!text_of(r#"{"lastRateLimitAt":"junk"}"#).is_limited(NOW, WINDOW));
}

#[test]
fn the_binding_reset_is_the_reset_unless_the_hit_is_strictly_newer() {
    let at = |ms: f64| Stamp::At(ms);
    assert_eq!(binding_reset(&at(100.0), &at(100.0)), Some(100.0), "a hit at the reset instant leaves it binding (not strictly newer)");
    assert_eq!(binding_reset(&at(101.0), &at(100.0)), None);
    assert_eq!(binding_reset(&at(99.0), &at(100.0)), Some(100.0));
    assert_eq!(binding_reset(&Stamp::Unusable, &at(100.0)), Some(100.0), "F2: an unusable hit leaves a parseable reset binding");
    assert_eq!(binding_reset(&Stamp::Absent, &at(100.0)), Some(100.0));
    assert_eq!(binding_reset(&at(1.0), &Stamp::Unusable), None);
    assert_eq!(binding_reset(&at(1.0), &Stamp::Absent), None);
}

#[test]
fn an_unusable_reset_falls_to_the_recency_window_for_the_retry_after_too() {
    let hit = parse_iso_ms(HIT).unwrap();
    let read = text_of(&format!(r#"{{"lastRateLimitAt":"{HIT}","lastResetsAt":"not a date"}}"#));
    assert_eq!(read.retry_after_ms(NOW, WINDOW), Some(hit + WINDOW));
}

#[test]
fn a_record_with_no_hit_or_an_unusable_hit_has_no_retry_after() {
    for body in [r#"{"lastResetsAt":"2026-12-15T12:00:00.000Z"}"#, r#"{"lastRateLimitAt":"nope"}"#, r#"{"lastRateLimitAt":""}"#] {
        assert_eq!(text_of(body).retry_after_ms(NOW, WINDOW), None, "{body}");
    }
}

#[test]
fn the_retry_after_exists_exactly_when_a_record_with_a_hit_is_limited() {
    let hits = ["2026-12-15T09:00:00.000Z", "2026-12-14T10:00:00.000Z", "2026-12-15T04:00:00.000Z"];
    let resets = [None, Some("2026-12-16T16:00:00.000Z"), Some("2026-12-15T09:59:59.999Z"), Some("junk")];
    for hit in hits {
        for reset in resets {
            let body = match reset {
                Some(reset) => format!(r#"{{"lastRateLimitAt":"{hit}","lastResetsAt":"{reset}"}}"#),
                None => format!(r#"{{"lastRateLimitAt":"{hit}"}}"#),
            };
            let read = text_of(&body);
            assert_eq!(read.retry_after_ms(NOW, WINDOW).is_some(), read.is_limited(NOW, WINDOW), "{body}");
        }
    }
}

#[test]
fn a_reset_that_is_not_a_finite_number_keeps_the_known_one_and_still_records_the_hit() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        usage.record(HIT_2_MS, Some(bad)).unwrap();
        let state = members(&usage);
        assert_eq!((state["lastRateLimitAt"].as_str(), state["lastResetsAt"].as_str()), (Some(HIT_2), Some(RESET)), "{bad}");
    }
}

#[test]
fn a_reset_beyond_the_time_range_is_ignored_like_any_reset_past_the_ceiling() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    assert_eq!(usage.record(HIT_2_MS, Some(1e20)).unwrap(), Some(RESET_I), "the known reset stays and the hit is recorded");
    assert_eq!(members(&usage)["lastRateLimitAt"], HIT_2);
    usage.record(HIT_2_MS, Some(8.64e12)).unwrap();
    assert_eq!(members(&usage)["lastResetsAt"], RESET, "the last representable instant is far past the ceiling: ignored");
}

#[test]
fn a_hit_at_the_edge_of_the_time_range_drops_a_reset_the_range_cannot_hold() {
    let home = Tmp::new();
    let usage = file(&home);
    assert_eq!(
        usage.record(8_640_000_000_000_000, Some(8.64e12 + 1.0)).unwrap(),
        None,
        "TS: the merged date is invalid, so no reset is stored"
    );
    assert!(members(&usage).get("lastResetsAt").is_none());
    assert_eq!(
        usage.record(8_640_000_000_000_000, Some(8.64e12)).unwrap(),
        Some(8_640_000_000_000),
        "the last representable instant is stored"
    );
    assert_eq!(members(&usage)["lastResetsAt"], "+275760-09-13T00:00:00.000Z");
}

#[test]
fn a_fractional_reset_is_cut_to_whole_milliseconds_like_a_date() {
    let home = Tmp::new();
    let usage = file(&home);
    let stored = usage.record(HIT_MS, Some(1_797_336_000.123_9)).unwrap();
    assert_eq!(members(&usage)["lastResetsAt"], "2026-12-15T12:00:00.123Z");
    assert_eq!(stored, Some(1_797_336_000), "the returned reset is whole seconds, floored: Math.floor(time / 1000)");
}

#[cfg(unix)]
#[test]
fn a_record_over_a_file_that_cannot_be_read_is_refused_and_the_known_reset_survives() {
    use std::os::unix::fs::PermissionsExt;
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    let before = text(&usage);
    fs::set_permissions(usage.path(), fs::Permissions::from_mode(0o000)).unwrap();
    let held = usage.read();
    let refused = usage.record(HIT_2_MS, None);
    fs::set_permissions(usage.path(), fs::Permissions::from_mode(0o600)).unwrap();
    assert!(matches!(held, Snapshot::Held(Hold::Unreadable(_))), "this test needs a user the mode applies to (not root): {held:?}");
    let refused = refused.unwrap_err();
    assert_eq!(refused.kind(), io::ErrorKind::PermissionDenied, "the read error is the record's error");
    assert_eq!(refused.label(), "held", "an unreadable record already holds the account, which is what the label says");
    assert_eq!(text(&usage), before, "the record, with its reset, is untouched");
}

#[cfg(unix)]
#[test]
fn a_record_replaces_a_fifo_in_the_way() {
    let home = Tmp::new();
    let usage = file(&home);
    make_fifo(usage.path());
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    assert!(matches!(usage.read(), Snapshot::Text(_)), "a regular record is where the FIFO was");
}

#[test]
fn a_record_replaces_an_oversize_file_in_the_way() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json", &" ".repeat(usize::try_from(MAX_RECORD_BYTES).unwrap() + 1));
    usage.record(HIT_MS, None).unwrap();
    assert_eq!(members(&usage)["lastRateLimitAt"], HIT);
}

#[test]
fn clear_reports_the_record_removed_when_only_the_legacy_temp_cannot_be_removed() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, None).unwrap();
    home.write("tmp/claude-usage.json.tmp/inside.txt", "keep");
    usage.clear().unwrap();
    assert!(!usage.path().exists(), "the record is gone");
    assert!(home.join("tmp/claude-usage.json.tmp/inside.txt").exists(), "the directory is left alone");
}

#[test]
fn a_held_record_is_named_once_and_again_after_it_clears_or_changes_kind() {
    let home = Tmp::new();
    let usage = file(&home);
    let directory = Snapshot::Held(Hold::NotRegular);
    let oversize = Snapshot::Held(Hold::Oversize);
    assert_eq!(usage.new_hold(&directory), Some(Hold::NotRegular), "the first held read is named");
    assert_eq!(usage.new_hold(&directory), None, "the same hold is not named again");
    assert_eq!(usage.new_hold(&oversize), Some(Hold::Oversize), "a different kind is");
    assert_eq!(usage.new_hold(&Snapshot::Text("{}".to_owned())), None, "a good read is not named");
    assert_eq!(usage.new_hold(&oversize), Some(Hold::Oversize), "and the next hold after it is named afresh");
    assert_eq!(usage.new_hold(&Snapshot::Missing), None);
}

#[cfg(unix)]
#[test]
fn opening_a_fifo_returns_without_a_writer() {
    let home = Tmp::new();
    let usage = file(&home);
    make_fifo(usage.path());
    let (sender, receiver) = std::sync::mpsc::channel();
    let path = usage.path().to_path_buf();
    std::thread::spawn(move || {
        let _ = sender.send(open_nonblocking(&path).is_ok());
    });
    let opened = receiver.recv_timeout(std::time::Duration::from_secs(20)).expect("the open of a FIFO with no writer blocked");
    assert!(opened);
}

#[cfg(windows)]
#[test]
fn a_symlink_at_the_path_is_held_on_windows_even_when_it_points_at_a_regular_file() {
    let home = Tmp::new();
    let usage = file(&home);
    let target = home.write("elsewhere.json", r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z"}"#);
    fs::create_dir_all(home.join("tmp")).unwrap();
    if !loom_contract::test_support::link_file(&target, usage.path()) {
        return;
    }
    assert_eq!(usage.read(), Snapshot::Held(Hold::Symlink));
}

#[cfg(windows)]
#[test]
fn a_dangling_symlink_is_held_on_windows_and_a_record_over_a_symlink_is_refused_and_its_target_untouched() {
    let home = Tmp::new();
    let usage = file(&home);
    let target = home.join("elsewhere.json");
    fs::create_dir_all(home.join("tmp")).unwrap();
    if !loom_contract::test_support::link_file(&target, usage.path()) {
        return;
    }
    assert_eq!(usage.read(), Snapshot::Held(Hold::Symlink), "a link to nothing is held, not missing");
    assert!(usage.record(HIT_MS, None).is_err(), "no file is created through a dangling link");
    assert!(!target.exists());
    let body = r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z","lastResetsAt":"2999-01-01T00:00:00.000Z"}"#;
    fs::write(&target, body).unwrap();
    assert!(usage.record(HIT_2_MS, None).is_err(), "a link whose target carries a reset is not overwritten");
    assert_eq!(fs::read_to_string(&target).unwrap(), body, "the target keeps its reset");
    assert!(fs::symlink_metadata(usage.path()).unwrap().file_type().is_symlink(), "and the link is still a link");
}

#[test]
fn a_record_has_a_hit_only_when_it_carries_one_and_a_held_record_counts() {
    let text = |body: &str| Snapshot::Text(body.to_owned());
    assert!(!Snapshot::Missing.has_hit());
    assert!(Snapshot::Held(Hold::NotRegular).has_hit(), "clearing a held record lifts a real hold");
    assert!(text(r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z"}"#).has_hit());
    assert!(text(r#"{"lastRateLimitAt":7}"#).has_hit(), "any non-null member: TS `!= null`");
    assert!(!text(r#"{"lastRateLimitAt":null}"#).has_hit());
    assert!(!text(r#"{"lastResetsAt":"2026-12-15T09:00:00.000Z"}"#).has_hit());
    assert!(!text("not json").has_hit(), "TS reads an unparseable record as empty");
    assert!(!text("[1]").has_hit());
}

#[test]
fn a_write_blocked_by_a_directory_is_named_held_because_the_directory_already_holds_the_account() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json/inside.txt", "keep");
    let error = usage.record(HIT_MS, Some(RESET_S)).unwrap_err();
    assert!(matches!(error, RecordError::Unreadable(_)), "{error:?}");
    assert_eq!(error.label(), "held", "{error}");
    assert!(usage.read().is_limited(HIT_MS as f64, 0.0), "the account really is held");
    assert!(home.join("tmp/claude-usage.json/inside.txt").exists());
}

#[test]
fn an_empty_directory_at_the_record_path_is_removed_by_the_clear() {
    let home = Tmp::new();
    let usage = file(&home);
    fs::create_dir_all(usage.path()).unwrap();
    assert_eq!(usage.read(), Snapshot::Held(Hold::NotRegular), "a directory holds the account");
    usage.clear().unwrap();
    assert_eq!(usage.read(), Snapshot::Missing);
}

#[test]
fn a_directory_with_contents_is_refused_with_a_message_that_says_so_and_nothing_is_removed() {
    let home = Tmp::new();
    let usage = file(&home);
    home.write("tmp/claude-usage.json/inside.txt", "keep");
    let error = usage.clear().unwrap_err();
    assert!(error.to_string().contains("a directory with contents"), "{error}");
    assert!(
        !error.to_string().contains(home.join("tmp").to_string_lossy().as_ref()),
        "the text reaches a remote client, so it names no path: {error}"
    );
    assert!(home.join("tmp/claude-usage.json/inside.txt").exists());
}

/// A link at the record path is removed itself and what it points at is never touched. On Windows this is the directory symlink and the junction
/// (`remove_file` cannot remove either); elsewhere it is a symlink to a directory.
fn assert_a_link_to_a_directory_is_removed_and_its_target_survives(make_link: impl FnOnce(&std::path::Path, &std::path::Path) -> bool) {
    let home = Tmp::new();
    let usage = file(&home);
    let target = home.join("elsewhere");
    home.write("elsewhere/inside.txt", "keep");
    fs::create_dir_all(home.join("tmp")).unwrap();
    if !make_link(&target, usage.path()) {
        return;
    }
    usage.clear().unwrap();
    assert!(fs::symlink_metadata(usage.path()).is_err(), "the link itself is gone");
    assert_eq!(fs::read_to_string(target.join("inside.txt")).unwrap(), "keep", "its target directory and contents survive");
}

#[test]
fn a_directory_link_at_the_path_is_removed_and_its_target_survives() {
    assert_a_link_to_a_directory_is_removed_and_its_target_survives(loom_contract::test_support::link_dir);
}

#[cfg(windows)]
#[test]
fn a_directory_symlink_at_the_path_is_removed_and_its_target_survives_on_windows() {
    assert_a_link_to_a_directory_is_removed_and_its_target_survives(|target, link| {
        let made = std::os::windows::fs::symlink_dir(target, link).is_ok();
        if !made {
            loom_contract::test_support::skip("no directory symlink");
        }
        made
    });
}

#[cfg(windows)]
#[test]
fn a_held_directory_link_reads_as_held_and_the_clear_lifts_it_on_windows() {
    let home = Tmp::new();
    let usage = file(&home);
    let target = home.join("elsewhere");
    home.write("elsewhere/inside.txt", "keep");
    fs::create_dir_all(home.join("tmp")).unwrap();
    if !loom_contract::test_support::link_dir(&target, usage.path()) {
        return;
    }
    assert_eq!(usage.read(), Snapshot::Held(Hold::Symlink), "a junction holds the account");
    usage.clear().unwrap();
    assert_eq!(usage.read(), Snapshot::Missing, "the human's clear lifted the hold");
    assert!(target.join("inside.txt").exists());
}

#[test]
fn only_a_record_that_cannot_be_read_or_is_a_link_refuses_a_new_record() {
    let link = prior_reset(Snapshot::Held(Hold::Symlink));
    assert!(matches!(link, Err(RecordError::Refused(_))), "a link's target may carry a reset, and a retry cannot change a link: {link:?}");
    let unreadable = prior_reset(Snapshot::Held(Hold::Unreadable(io::ErrorKind::PermissionDenied)));
    assert!(
        matches!(unreadable, Err(RecordError::Unreadable(ref error)) if error.kind() == io::ErrorKind::PermissionDenied),
        "{unreadable:?}"
    );
    for replaced in [Snapshot::Missing, Snapshot::Held(Hold::NotRegular), Snapshot::Held(Hold::Oversize)] {
        assert_eq!(prior_reset(replaced.clone()).unwrap(), None, "{replaced:?} starts a new record");
    }
    let readable = prior_reset(Snapshot::Text(r#"{"lastResetsAt":"2026-12-15T12:00:00.000Z","other":1}"#.to_owned())).unwrap();
    assert_eq!(readable, parse_iso_ms(RESET), "a readable record's reset is the one the merge starts from");
    for text in [r#"{"lastResetsAt":"x"}"#, "[1]", "{not json", r#"{"lastResetsAt":0}"#] {
        assert_eq!(prior_reset(Snapshot::Text(text.to_owned())).unwrap(), None, "{text}");
    }
}

#[test]
fn a_hit_beyond_the_time_range_is_refused_and_the_record_is_left_as_it_was() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, Some(RESET_S)).unwrap();
    let before = text(&usage);
    for beyond in [8_640_000_000_000_001, -8_640_000_000_000_001, i64::MAX, i64::MIN] {
        let refused = usage.record(beyond, None).unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::InvalidInput, "{beyond}");
        assert_eq!(refused.label(), "write", "the old record stands and the gate is as open as it was: {beyond}");
        assert_eq!(text(&usage), before);
    }
    usage.record(8_640_000_000_000_000, None).unwrap();
    assert_eq!(members(&usage)["lastRateLimitAt"], "+275760-09-13T00:00:00.000Z", "the last representable instant is written");
}

#[test]
fn a_limited_record_is_armed() {
    let read = text_of(&format!(r#"{{"lastRateLimitAt":"{HIT}"}}"#));
    assert!(read.is_limited(NOW, WINDOW) && read.is_hold_armed(NOW, WINDOW));
    let stale = text_of(r#"{"lastRateLimitAt":"2026-12-14T09:00:00.000Z"}"#);
    assert!(!stale.is_hold_armed(NOW, WINDOW), "a stale hit in a well-formed record is not armed");
}

// The compare-and-clear is primary's 0c871994 (991fc98c8) and the window-ahead keep of 66a904b1 (002172660); usage-limit-resume-keeps-newer-record.mjs
// S1-S6, W1-W2 and usage-limit-hold-window-merge.mjs G3-G5 are the TS cases, over the pure decision with an injected clock.
fn ms(iso: &str) -> f64 {
    parse_iso_ms(iso).unwrap()
}

fn decide(body: &str, now: &str, cap: Option<&str>) -> ClearReason {
    resolve_clear(body, ms(now), cap, WINDOW)
}

fn record_of(hit: &str, reset: Option<&str>) -> String {
    match reset {
        Some(reset) => format!(r#"{{"lastRateLimitAt":"{hit}","lastResetsAt":"{reset}"}}"#),
        None => format!(r#"{{"lastRateLimitAt":"{hit}"}}"#),
    }
}

#[test]
fn a_binding_reset_still_ahead_is_kept_and_one_at_now_is_cleared() {
    let body = record_of("2026-12-15T09:00:00.000Z", Some("2026-12-15T10:00:00.000Z"));
    assert_eq!(
        decide(&body, "2026-12-15T10:00:00.000Z", Some("2026-12-15T09:00:00.000Z")),
        ClearReason::ResetPassed,
        "S6: reset == now clears"
    );
    assert_eq!(
        decide(&body, "2026-12-15T09:59:59.999Z", Some("2026-12-15T09:00:00.000Z")),
        ClearReason::ResetInFuture,
        "S6: one ms before keeps"
    );
    let weekly = record_of("2026-12-15T09:00:00.000Z", Some("2026-12-20T09:00:00.000Z"));
    assert_eq!(
        decide(&weekly, "2026-12-15T14:00:00.000Z", Some("2026-12-15T09:00:00.000Z")),
        ClearReason::ResetInFuture,
        "S1: a weekly reset survives a 5h resume"
    );
}

#[test]
fn a_no_reset_record_is_cleared_only_for_the_sessions_own_hit_with_the_slack_inclusive() {
    let cap = "2026-12-15T09:00:00.000Z";
    let now = "2026-12-15T10:00:00.000Z";
    assert_eq!(decide(&record_of(cap, None), now, Some(cap)), ClearReason::HitNotNewer, "S3: the own hit is cleared");
    assert_eq!(decide(&record_of("2026-12-15T09:00:05.000Z", None), now, Some(cap)), ClearReason::HitNotNewer, "S4: cap + 5s is still own");
    assert_eq!(
        decide(&record_of("2026-12-15T09:00:05.001Z", None), now, Some(cap)),
        ClearReason::NewerHit,
        "S4: cap + 5s + 1ms is another session's"
    );
    assert_eq!(decide(&record_of("2026-12-15T09:30:00.000Z", None), now, Some(cap)), ClearReason::NewerHit, "S2");
    assert_eq!(decide(&record_of("2026-12-15T08:00:00.000Z", None), now, Some(cap)), ClearReason::HitNotNewer, "an older hit is not newer");
}

#[test]
fn an_unknown_park_instant_or_an_unreadable_member_keeps_the_record() {
    let now = "2026-12-15T10:00:00.000Z";
    let hit = "2026-12-15T09:00:00.000Z";
    assert_eq!(decide(&record_of(hit, None), now, None), ClearReason::ParkInstantUnknown, "S5");
    assert_eq!(decide(&record_of(hit, None), now, Some("")), ClearReason::ParkInstantUnknown, "an empty cap instant is unknown");
    assert_eq!(decide(&record_of(hit, None), now, Some("junk")), ClearReason::ParkInstantUnknown);
    assert_eq!(decide(&record_of(hit, Some("junk")), now, Some(hit)), ClearReason::Unparseable, "F1: an unparseable reset");
    for body in [
        "{}",
        r#"{"lastRateLimitAt":"junk"}"#,
        r#"{"lastRateLimitAt":5}"#,
        "{not json",
        "[1]",
        "null",
        r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z","lastResetsAt":null}"#,
        r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z","lastResetsAt":1797336000000}"#,
        r#"{"lastRateLimitAt":"2026-12-15T09:00:00.000Z","lastResetsAt":""}"#,
    ] {
        assert_eq!(decide(body, now, Some(hit)), ClearReason::Unparseable, "{body}");
    }
}

#[test]
fn a_no_reset_hit_merged_under_an_earlier_reset_is_held_until_its_window_ends() {
    // The reset (11:30) passed; the hit (11:00) is another session's and its window runs to 17:00.
    let body = record_of("2026-12-15T11:00:00.000Z", Some("2026-12-15T11:30:00.000Z"));
    let other = Some("2026-12-15T09:00:00.000Z");
    assert_eq!(decide(&body, "2026-12-15T12:00:00.000Z", other), ClearReason::WindowAhead, "G3");
    assert_eq!(decide(&body, "2026-12-15T12:00:00.000Z", None), ClearReason::WindowAhead, "G3: an unknown park instant fails closed");
    assert_eq!(
        decide(&body, "2026-12-15T12:00:00.000Z", Some("2026-12-15T11:00:00.000Z")),
        ClearReason::ResetPassed,
        "G4: the hit's own session clears"
    );
    assert_eq!(decide(&body, "2026-12-15T16:59:59.999Z", other), ClearReason::WindowAhead, "W2: one ms before the window end keeps");
    assert_eq!(decide(&body, "2026-12-15T17:00:00.000Z", other), ClearReason::ResetPassed, "G5/W2: at the window end it clears");
    let at_slack = Some("2026-12-15T10:59:55.000Z");
    assert_eq!(decide(&body, "2026-12-15T12:00:00.000Z", at_slack), ClearReason::ResetPassed, "W2: hit == cap + slack is own");
    let past_slack = Some("2026-12-15T10:59:54.999Z");
    assert_eq!(decide(&body, "2026-12-15T12:00:00.000Z", past_slack), ClearReason::WindowAhead, "W2: hit == cap + slack + 1ms is foreign");
}

#[test]
fn a_stale_reset_is_ignored_and_the_no_reset_rule_decides() {
    let stale = record_of("2026-12-15T09:00:00.000Z", Some("2026-12-15T08:00:00.000Z"));
    let now = "2026-12-15T10:00:00.000Z";
    assert_eq!(decide(&stale, now, Some("2026-12-15T08:30:00.000Z")), ClearReason::NewerHit, "L5");
    assert_eq!(decide(&stale, now, Some("2026-12-15T09:00:00.000Z")), ClearReason::HitNotNewer, "L6");
    let normal = record_of("2026-12-15T09:00:00.000Z", Some("2026-12-15T09:30:00.000Z"));
    assert_eq!(decide(&normal, now, Some("2026-12-15T09:00:00.000Z")), ClearReason::ResetPassed, "L7");
}

fn clear_over(home: &Tmp, body: &str, now: &str, cap: Option<&str>) -> (ClearOutcome, bool) {
    let usage = file(home);
    home.write("tmp/claude-usage.json", body);
    let outcome = usage.clear_if_resolved(ms(now), cap, WINDOW).unwrap();
    (outcome, usage.path().exists())
}

#[test]
fn a_cleared_record_is_removed_with_its_legacy_temp_and_a_kept_one_is_left_alone() {
    let home = Tmp::new();
    let cap = "2026-12-15T09:00:00.000Z";
    home.write("tmp/claude-usage.json.tmp", "{}");
    let (outcome, exists) = clear_over(&home, &record_of(cap, None), "2026-12-15T10:00:00.000Z", Some(cap));
    assert_eq!(outcome, ClearOutcome { cleared: true, reason: ClearReason::HitNotNewer });
    assert!(!exists && !home.join("tmp/claude-usage.json.tmp").exists(), "S3: the record and its legacy temp are gone");
    let kept = Tmp::new();
    let weekly = record_of(cap, Some("2026-12-20T09:00:00.000Z"));
    let (outcome, exists) = clear_over(&kept, &weekly, "2026-12-15T10:00:00.000Z", Some(cap));
    assert_eq!(outcome, ClearOutcome { cleared: false, reason: ClearReason::ResetInFuture });
    assert!(exists, "S1: the record survives");
    assert_eq!(fs::read_to_string(kept.join("tmp/claude-usage.json")).unwrap(), weekly);
}

#[test]
fn no_record_is_a_no_op() {
    let home = Tmp::new();
    let outcome = file(&home).clear_if_resolved(NOW, Some(HIT), WINDOW).unwrap();
    assert_eq!(outcome, ClearOutcome { cleared: false, reason: ClearReason::NoRecord });
}

#[test]
fn a_record_that_cannot_be_read_within_bounds_is_kept_never_cleared() {
    // Where the outcome differs from TS: an oversize file that is valid JSON. TS reads it whole and, for the session's own hit, clears it; here it is HELD,
    // because a record that cannot be read within bounds may carry a reset a resume must not clear. (TS also keeps a directory, as unparseable.)
    let big = Tmp::new();
    let padding = "x".repeat(usize::try_from(MAX_RECORD_BYTES).unwrap() + 1);
    big.write("tmp/claude-usage.json", &format!(r#"{{"lastRateLimitAt":"{HIT}","pad":"{padding}"}}"#));
    let outcome = file(&big).clear_if_resolved(NOW, Some(HIT), WINDOW).unwrap();
    assert_eq!(outcome, ClearOutcome { cleared: false, reason: ClearReason::Held }, "an oversize record is held, not read and cleared");
    assert!(file(&big).path().exists(), "and left in place");
    let dir = Tmp::new();
    fs::create_dir_all(file(&dir).path()).unwrap();
    let result = file(&dir).clear_if_resolved(NOW, Some(HIT), WINDOW);
    assert!(
        matches!(result, Ok(ClearOutcome { cleared: false, reason: ClearReason::Held })),
        "a directory is neither removed nor an error: {result:?}"
    );
    assert!(file(&dir).path().is_dir());
}

#[cfg(windows)]
#[test]
fn a_symlink_at_the_path_is_kept_by_the_compare_and_clear_and_its_target_untouched() {
    // TS follows the link and, for the session's own hit, clears it; here the link is HELD (the one platform where a held record is a link).
    let home = Tmp::new();
    let usage = file(&home);
    let target = home.write("elsewhere.json", &record_of(HIT, None));
    fs::create_dir_all(home.join("tmp")).unwrap();
    if !loom_contract::test_support::link_file(&target, usage.path()) {
        return;
    }
    let result = usage.clear_if_resolved(NOW, Some(HIT), WINDOW);
    assert!(matches!(result, Ok(ClearOutcome { cleared: false, reason: ClearReason::Held })), "{result:?}");
    assert!(fs::symlink_metadata(usage.path()).unwrap().file_type().is_symlink(), "the link is still a link");
    assert_eq!(fs::read_to_string(&target).unwrap(), record_of(HIT, None), "and its target untouched");
}

#[test]
fn every_clear_reason_has_a_distinct_name_and_only_two_clear() {
    let all = [
        ClearReason::NoRecord,
        ClearReason::ResetPassed,
        ClearReason::HitNotNewer,
        ClearReason::ResetInFuture,
        ClearReason::WindowAhead,
        ClearReason::NewerHit,
        ClearReason::Unparseable,
        ClearReason::ParkInstantUnknown,
        ClearReason::Held,
    ];
    let names: std::collections::HashSet<_> = all.iter().map(|reason| reason.as_str()).collect();
    assert_eq!(names.len(), all.len());
    let clearing: Vec<_> = all.iter().filter(|reason| reason.clears()).collect();
    assert_eq!(clearing, [&ClearReason::ResetPassed, &ClearReason::HitNotNewer]);
}

// The home check (card c477750e): every writer asks it first, and a refusal writes, reads and removes nothing.

use std::sync::atomic::{AtomicBool, Ordering};

/// A check that passes while `open` is set, and records the stage and whether the record's path existed at the moment it was asked. The share it hands out
/// records whether the path existed at the moment the share was dropped.
struct Probe {
    open: AtomicBool,
    asked: Mutex<Vec<(&'static str, bool)>>,
    released: Mutex<Vec<bool>>,
}

/// The share a passing [`Probe`] hands out.
struct Witness {
    probe: Arc<Probe>,
    path: PathBuf,
}

impl Drop for Witness {
    fn drop(&mut self) {
        self.probe.released.lock().unwrap().push(self.path.exists());
    }
}

impl Probe {
    fn guarded(home: &Tmp, open: bool) -> (Arc<Self>, ClaudeUsageFile) {
        let probe = Arc::new(Self { open: AtomicBool::new(open), asked: Mutex::new(Vec::new()), released: Mutex::new(Vec::new()) });
        let path = file(home).path().to_path_buf();
        let seen = Arc::clone(&probe);
        let check: Arc<HomeCheck> = Arc::new(move |stage| {
            seen.asked.lock().unwrap().push((stage, path.exists()));
            if seen.open.load(Ordering::SeqCst) {
                Ok(Box::new(Witness { probe: Arc::clone(&seen), path: path.clone() }) as HomeShare)
            } else {
                Err(HomeRefusal("the home moved".into()))
            }
        });
        (probe, ClaudeUsageFile::guarded(home.path(), 12, check))
    }

    fn asked(&self) -> Vec<(&'static str, bool)> {
        self.asked.lock().unwrap().clone()
    }

    fn released(&self) -> Vec<bool> {
        self.released.lock().unwrap().clone()
    }
}

fn armed(home: &Tmp) {
    file(home).record(HIT_MS, None).unwrap();
}

#[test]
fn a_record_in_a_refused_home_writes_nothing_and_says_so_and_a_clean_record_stays_absent() {
    let home = Tmp::new();
    let (probe, usage) = Probe::guarded(&home, false);
    let error = usage.record(HIT_MS, Some(RESET_S)).unwrap_err();
    assert!(matches!(error, RecordError::HomeRefused(_)), "{error:?}");
    assert_eq!((error.label(), error.kind(), error.to_string().as_str()), ("home", io::ErrorKind::PermissionDenied, "the home moved"));
    assert!(!usage.path().exists(), "a refused record created the file");

    probe.open.store(true, Ordering::SeqCst);
    assert_eq!(usage.record(HIT_MS, Some(RESET_S)).unwrap(), Some(RESET_I), "control: the same record in the right home lands");
    assert!(usage.path().exists());
}

#[test]
fn a_record_in_a_refused_home_leaves_an_existing_record_byte_for_byte() {
    let home = Tmp::new();
    let plain = file(&home);
    plain.record(HIT_MS, Some(RESET_S)).unwrap();
    let before = text(&plain);
    let (_probe, usage) = Probe::guarded(&home, false);
    assert!(matches!(usage.record(HIT_2_MS, Some(RESET_2_S)), Err(RecordError::HomeRefused(_))));
    assert_eq!(text(&plain), before, "a refused record rewrote the hold");
}

#[test]
fn a_resume_clear_in_a_refused_home_removes_nothing_and_the_control_clears() {
    let home = Tmp::new();
    armed(&home);
    let (probe, usage) = Probe::guarded(&home, false);
    let error = usage.clear_if_resolved(NOW, Some(HIT), WINDOW).unwrap_err();
    assert_eq!((error.kind(), error.to_string().as_str()), (io::ErrorKind::PermissionDenied, "the home moved"));
    assert!(usage.path().exists(), "a refused clear removed the hold");

    probe.open.store(true, Ordering::SeqCst);
    let outcome = usage.clear_if_resolved(NOW, Some(HIT), WINDOW).unwrap();
    assert!(outcome.cleared, "control: the record was clearable, so the refusal is what kept it ({:?})", outcome.reason);
    assert!(!usage.path().exists());
}

#[test]
fn a_human_clear_in_a_refused_home_removes_the_record_and_its_legacy_temp_file_never() {
    let home = Tmp::new();
    armed(&home);
    let legacy = home.write("tmp/claude-usage.json.tmp", "{}");
    let (probe, usage) = Probe::guarded(&home, false);
    let error = usage.clear().unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(usage.path().exists() && legacy.exists(), "a refused clear removed something");

    probe.open.store(true, Ordering::SeqCst);
    usage.clear().unwrap();
    assert!(!usage.path().exists() && !legacy.exists(), "control: the clear in the right home did not clear");
}

/// The check is the first thing each writer does, once: the record's path is still as it was when the check is asked (a check asked after the effect
/// sees it done).
#[test]
fn each_writer_asks_the_home_check_once_before_touching_the_record() {
    let home = Tmp::new();
    let (probe, usage) = Probe::guarded(&home, true);
    usage.record(HIT_MS, None).unwrap();
    assert_eq!(probe.asked(), [("the usage record", false)], "record: asked once, before the file existed");

    usage.clear_if_resolved(NOW, Some(HIT), WINDOW).unwrap();
    assert_eq!(probe.asked()[1..], [("the usage record clear", true)], "clear_if_resolved: asked once, while the record was still there");

    armed(&home);
    usage.clear().unwrap();
    assert_eq!(probe.asked()[2..], [("the usage record clear", true)], "clear: asked once, while the record was still there");
}

/// The share the check hands back lives until the writer returns: dropped at the end it sees the effect done (the record written, the record gone); dropped
/// early it sees the file as it was before.
#[test]
fn a_record_holds_the_share_until_the_record_is_written() {
    let home = Tmp::new();
    let (probe, usage) = Probe::guarded(&home, true);
    usage.record(HIT_MS, None).unwrap();
    assert_eq!(probe.released(), [true], "the share was dropped before the record was written");
}

#[test]
fn a_resume_clear_holds_the_share_until_the_record_is_removed() {
    let home = Tmp::new();
    armed(&home);
    let (probe, usage) = Probe::guarded(&home, true);
    assert!(usage.clear_if_resolved(NOW, Some(HIT), WINDOW).unwrap().cleared, "premise: the record was clearable");
    assert_eq!(probe.released(), [false], "the share was dropped before the record was removed");
}

#[test]
fn a_human_clear_holds_the_share_until_the_record_is_removed() {
    let home = Tmp::new();
    armed(&home);
    let (probe, usage) = Probe::guarded(&home, true);
    usage.clear().unwrap();
    assert_eq!(probe.released(), [false], "the share was dropped before the record was removed");
}

/// A file built with `new` asks nothing (a reader, or a test with no home to guard).
#[test]
fn a_file_with_no_home_check_writes_as_before() {
    let home = Tmp::new();
    let usage = file(&home);
    usage.record(HIT_MS, None).unwrap();
    usage.clear().unwrap();
    assert!(!usage.path().exists());
}
