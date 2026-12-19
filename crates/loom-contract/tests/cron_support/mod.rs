//! The cron vector fixture and the one row check, shared by the vector test and the OS-zone test.
//! A helper here never panics: a fixture that fails to read comes back as `Null` and fails the caller's own shape assertions.

use std::collections::BTreeMap;

use loom_contract::cron::{next_fire_at, next_fire_times, validate_cron, FixedOffsetTable, LocalZone};
use serde_json::Value;

pub fn vectors() -> Value {
    serde_json::from_str(include_str!("../cron_vectors.json")).unwrap_or_default()
}

pub fn zones(vectors: &Value) -> BTreeMap<String, FixedOffsetTable> {
    let offset = |v: &Value| v.as_i64().and_then(|o| i32::try_from(o).ok()).unwrap_or(i32::MAX);
    vectors["zones"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(name, zone)| {
            let transitions =
                zone["transitions"].as_array().into_iter().flatten().map(|t| (t[0].as_i64().unwrap_or(i64::MAX), offset(&t[1]))).collect();
            (name.clone(), FixedOffsetTable::new(offset(&zone["initial"]), transitions))
        })
        .collect()
}

/// How the answers `zone` gives for one fixture row differ from what cron-parser did; empty when it matches. `e` says where cron-parser threw:
/// `parse` (the expression), `from` (the start date, which luxon refuses) or `next` (during the walk, after the fires in `n`).
pub fn row_problems(row: &Value, zone: &impl LocalZone) -> Vec<String> {
    let (cron, from) = (row["c"].as_str().unwrap_or_default(), row["f"].as_i64().unwrap_or_default());
    let expect: Vec<String> = row["n"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect();
    let thrown = row.get("e").and_then(Value::as_str);
    let at = format!("{cron:?} from {from} in {}", row["z"]);
    let mut problems = Vec::new();
    if validate_cron(cron).is_err() != (thrown == Some("parse")) {
        problems.push(format!("parse boundary: {at}"));
    }
    let chain = next_fire_times(cron, from, 3, zone);
    if thrown.is_none() && chain.as_ref() != Ok(&expect) || thrown.is_some() && chain.is_ok() {
        problems.push(format!("chain: {at}: got {chain:?}, expected {expect:?} (thrown {thrown:?})"));
    }
    let first = next_fire_at(cron, from, zone);
    if first.as_ref().ok() != expect.first() {
        problems.push(format!("next_fire_at: {at}: got {first:?}, expected {:?}", expect.first()));
    }
    problems
}
