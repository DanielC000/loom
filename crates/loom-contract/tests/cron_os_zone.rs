//! `OsLocalZone` against the fixture's OWN zone tables (which Node and ICU wrote), not against itself. A zone is pinned the only way the host allows: the
//! test re-runs this same binary as a child, filtered to one test, with `TZ` set to each fixture zone in turn, and the child compares the OS offsets
//! (every fixture transition at -1, 0 and +1 ms) and every row of that zone with what cron-parser answered.
//! Unix only: chrono's `Local` on Windows reads the Win32 time-zone settings and ignores `TZ`, and a hosted runner has no `tzutil` to change them, so
//! the Windows leg keeps the self-consistency smoke test in `cron_vectors.rs` and the zone itself is a named gap there.
#![cfg(unix)]
#![expect(
    clippy::disallowed_methods,
    reason = "the test re-runs its own binary as a child under a pinned TZ and reads one marker variable"
)]

mod cron_support;

use std::process::Command;

use cron_support::{row_problems, vectors, zones};
use loom_contract::cron::{LocalZone, OsLocalZone};

const MARKER: &str = "LOOM_CRON_OS_ZONE_UNDER_TEST";
const CHILD: &str = "child_checks_the_os_zone_against_the_fixture";

#[test]
fn the_os_zone_is_each_fixture_zone_when_tz_pins_it() {
    let zones = zones(&vectors());
    assert_eq!(zones.len(), 6, "six zones in the fixture");
    let exe = std::env::current_exe().expect("the test binary");
    for zone in zones.keys() {
        let out = Command::new(&exe)
            .args(["--exact", CHILD, "--nocapture", "--test-threads=1"])
            .env("TZ", zone)
            .env(MARKER, zone)
            .output()
            .expect("the child test process starts");
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        // a filter that matched nothing also exits 0, so the one test having run is part of the check
        assert!(out.status.success() && text.contains("1 passed"), "{zone}: {text}");
    }
}

/// Runs only as the child of the test above (it returns at once without the marker): the OS zone under `TZ=<marker>` against that zone's fixture table.
#[test]
fn child_checks_the_os_zone_against_the_fixture() {
    let Some(zone) = std::env::var_os(MARKER) else { return };
    let zone = zone.to_string_lossy().into_owned();
    let vectors = vectors();
    let tables = zones(&vectors);
    let table = &tables[&zone];
    let os = OsLocalZone;

    let mut wrong_offsets = Vec::new();
    for transition in vectors["zones"][zone.as_str()]["transitions"].as_array().into_iter().flatten() {
        let at = transition[0].as_i64().unwrap_or_default();
        for instant in [at - 1, at, at + 1] {
            if os.offset_minutes(instant) != table.offset_minutes(instant) {
                wrong_offsets.push((instant, os.offset_minutes(instant), table.offset_minutes(instant)));
            }
        }
    }
    eprintln!(
        "{zone}: offsets differing from the fixture table (instant, os, fixture): {:?}",
        &wrong_offsets[..wrong_offsets.len().min(6)]
    );
    assert!(wrong_offsets.is_empty(), "{zone}: the OS offsets differ from the fixture table");

    let mut problems = Vec::new();
    for row in vectors["rows"].as_array().into_iter().flatten().filter(|r| r["z"] == zone.as_str()) {
        problems.extend(row_problems(row, &os));
    }
    eprintln!("{zone}: failed row checks (first): {:#?}", &problems[..problems.len().min(6)]);
    assert!(problems.is_empty(), "{zone}: rows differ from cron-parser through the OS zone");
}
