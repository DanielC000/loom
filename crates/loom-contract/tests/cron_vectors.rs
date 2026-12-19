//! The cron next-fire against cron-parser 5.5.0. `cron_vectors.json` is what the real library answered (`gen-cron-vectors.mjs`): every row is
//! asserted, in six zones over both DST changes, so a deviation in the day rule, `L`, `#`, Sunday 7 or a gap/overlap shows as the row it breaks.

mod cron_support;

use std::collections::BTreeSet;

use cron_support::{row_problems, vectors, zones};
use loom_contract::cron::{next_fire_times, validate_cron, CronError, FixedOffsetTable, LocalZone, OsLocalZone};

#[test]
fn every_row_matches_what_cron_parser_answered() {
    let vectors = vectors();
    assert_eq!(vectors["meta"]["cronParser"], "5.5.0");
    assert_eq!(vectors["meta"]["luxon"], "3.7.2");
    let zones = zones(&vectors);
    assert_eq!(zones.len(), 6, "six zones in the fixture");
    let rows = vectors["rows"].as_array().cloned().unwrap_or_default();
    let mut bad_rows = BTreeSet::new();
    let mut problems: Vec<String> = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let found = row_problems(row, &zones[row["z"].as_str().unwrap_or_default()]);
        if !found.is_empty() {
            bad_rows.insert(index);
            problems.extend(found);
        }
    }
    eprintln!("rows differing: {} (failed checks: {})", bad_rows.len(), problems.len());
    assert!(problems.is_empty(), "rows differ from cron-parser; the first failed checks: {:#?}", &problems[..problems.len().min(12)]);
    let errors = rows.iter().filter(|r| r.get("e").is_some()).count();
    assert!(rows.len() > 9000 && errors > 400, "the fixture matrix is intact");
    assert!(rows.iter().any(|r| r["e"] == "from"), "the Date-range edge rows that luxon refuses are there");
}

#[test]
fn a_hashed_h_slot_is_refused_where_cron_parser_draws_a_random_one() {
    for cron in ["H * * * *", "H/5 * * * *", "H(0-29) * * * *", "0 H * * *", "0 0 H * *", "0 0 * * H"] {
        let error: CronError = validate_cron(cron).expect_err(cron);
        assert!(!error.to_string().is_empty(), "{cron}");
        assert!(loom_contract::cron::next_fire_at(cron, 0, &FixedOffsetTable::default()).is_err(), "{cron}");
    }
}

/// An expression that can never fire is accepted, and the walk's 9999-step cap answers with the date it stopped on: cron-parser's own guard
/// never throws. The rows above pin the value; this names the shape.
#[test]
fn an_expression_that_never_fires_still_answers() {
    let utc = FixedOffsetTable::default();
    assert!(validate_cron("0 0 31 4,6 *").is_ok());
    assert!(loom_contract::cron::next_fire_at("0 0 31 4,6 *", 1_767_225_600_000, &utc).is_ok());
    assert!(validate_cron("0 0 31 2 *").is_err(), "a single month that cannot hold the day is refused at parse");
}

/// The count is how many fires to compute, never a size to reserve: a count no vector could hold ends at the Date limit, not in a panic.
#[test]
fn a_huge_count_is_not_a_reservation() {
    let near_the_limit = 8_640_000_000_000_000 - 5 * 60_000;
    assert!(next_fire_times("* * * * *", near_the_limit, usize::MAX, &FixedOffsetTable::default()).is_err());
}

fn sampled(zone: &impl LocalZone, from: i64, to: i64) -> FixedOffsetTable {
    let hour = 3_600_000;
    let mut transitions = Vec::new();
    let mut previous = zone.offset_minutes(from);
    let mut at = from + hour;
    while at <= to {
        let offset = zone.offset_minutes(at);
        if offset != previous {
            let (mut lo, mut hi) = (at - hour, at);
            while hi - lo > 1 {
                let mid = lo + (hi - lo) / 2;
                if zone.offset_minutes(mid) == previous {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            transitions.push((hi, offset));
            previous = offset;
        }
        at += hour;
    }
    FixedOffsetTable::new(zone.offset_minutes(from), transitions)
}

/// The smoke test every platform runs: the OS zone answers sane offsets, and the fire times through it equal those through a table read from it.
/// It compares the OS zone with itself, so it cannot tell a flipped sign from a right one: `cron_os_zone.rs` checks it against the fixture's own tables
/// (Unix only, where `TZ` pins the zone; chrono's `Local` on Windows reads the Win32 settings and ignores `TZ`, and there is no `tzutil` to set it).
#[test]
fn the_os_zone_is_sane_and_agrees_with_a_table_read_from_it() {
    let os = OsLocalZone;
    let (start, end) = (1_735_689_600_000_i64, 1_830_297_600_000_i64); // 2025-01-01 .. 2028-01-01
    for at in [start, 1_750_000_000_000, 1_767_225_600_000, end] {
        assert!(os.offset_minutes(at).abs() <= 14 * 60, "{at}");
    }
    let table = sampled(&os, start, end);
    let rows = [
        ("0 2 * * *", 1_774_000_000_000),
        ("30 2 * * *", 1_774_000_000_000),
        ("0 3 * * 0", 1_790_000_000_000),
        ("*/30 1-4 * * *", 1_792_000_000_000),
        ("0 0 L * *", start),
        ("0 12 * * mon-fri", 1_800_000_000_000),
        ("0 1 * * *", 1_793_900_000_000),
    ];
    for (cron, from) in rows {
        assert_eq!(next_fire_times(cron, from, 3, &os), next_fire_times(cron, from, 3, &table), "{cron} from {from}");
    }
}
