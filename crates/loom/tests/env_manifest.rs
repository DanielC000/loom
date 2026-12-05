//! `env-vars.tsv` holds every `LOOM_*` name in the TS reference. This test keeps it equal to a fresh scan of that source
//! and to what `Env` actually reads, and holds every non-read row to a stated reason.

#![allow(clippy::disallowed_methods, reason = "a test reads the TS reference source and its manifest synchronously")]

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use loom::env::Env;

const STATUSES: [&str; 7] = ["read", "later", "dropped", "child-output", "internal", "comment-only", "ts-test-seam"];
const SCANNED: [&str; 2] = ["packages/daemon/src", "packages/shared/src"];

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..")
}

fn ts_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            ts_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "ts") {
            out.push(path);
        }
    }
}

/// Every maximal run of `[A-Z0-9_]` that starts `LOOM_` once wrapping underscores are trimmed. A run that ends in a
/// single trailing `_` is a prefix fragment (`"LOOM_CODEX_" + x`), not a name.
fn scan_names(text: &str, names: &mut BTreeSet<String>) {
    let is_name_byte = |b: u8| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_';
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !is_name_byte(bytes[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && is_name_byte(bytes[i]) {
            i += 1;
        }
        let run = &text[start..i];
        if run.ends_with('_') && !run.starts_with('_') {
            continue;
        }
        let core = run.trim_matches('_');
        if core.starts_with("LOOM_") && core.len() > "LOOM_".len() {
            names.insert(core.to_owned());
        }
    }
}

fn reference_names() -> BTreeSet<String> {
    let mut files = Vec::new();
    for dir in SCANNED {
        ts_files(&repo_root().join(dir), &mut files);
    }
    assert!(!files.is_empty(), "no TS reference under {SCANNED:?}");
    let mut names = BTreeSet::new();
    for file in files {
        scan_names(&fs::read_to_string(&file).unwrap_or_default(), &mut names);
    }
    names
}

struct Row {
    name: String,
    status: String,
    reason: String,
}

fn manifest() -> Vec<Row> {
    let text = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("env-vars.tsv")).unwrap_or_default();
    text.lines()
        .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
        .map(|l| {
            let mut cols = l.splitn(3, '\t');
            Row {
                name: cols.next().unwrap_or_default().to_owned(),
                status: cols.next().unwrap_or_default().to_owned(),
                reason: cols.next().unwrap_or_default().to_owned(),
            }
        })
        .collect()
}

fn consulted_by_env() -> BTreeSet<String> {
    let asked = RefCell::new(BTreeSet::new());
    let get = |name: &str| {
        asked.borrow_mut().insert(name.to_owned());
        (name == "LOOM_HOME").then(|| "/h".to_owned())
    };
    assert!(Env::from_lookup(&get).is_ok());
    asked.into_inner().into_iter().filter(|n| n.starts_with("LOOM_")).collect()
}

#[test]
fn the_manifest_names_exactly_the_loom_variables_in_the_ts_reference() {
    let listed: BTreeSet<String> = manifest().into_iter().map(|r| r.name).collect();
    let found = reference_names();
    let unlisted: Vec<_> = found.difference(&listed).collect();
    let stale: Vec<_> = listed.difference(&found).collect();
    assert!(
        unlisted.is_empty() && stale.is_empty(),
        "in the TS but not the manifest: {unlisted:?}; in the manifest but not the TS: {stale:?}"
    );
}

#[test]
fn every_row_has_a_known_status_and_a_reason_and_names_are_unique() {
    let rows = manifest();
    let mut seen = BTreeSet::new();
    for row in &rows {
        assert!(STATUSES.contains(&row.status.as_str()), "{}: unknown status {:?}", row.name, row.status);
        assert!(!row.reason.trim().is_empty(), "{}: no reason", row.name);
        assert!(seen.insert(row.name.clone()), "{}: listed twice", row.name);
    }
}

#[test]
fn a_later_or_dropped_row_cites_its_scope_row_or_porting_step() {
    let cites = |reason: &str| {
        let word = reason.split(|c: char| !c.is_ascii_alphanumeric() && c != '-').next().unwrap_or_default();
        let row_id = word.len() == 3 && word.starts_with(|c: char| c.is_ascii_uppercase()) && word[1..].bytes().all(|b| b.is_ascii_digit());
        row_id || word.strip_prefix("P8-").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    for row in manifest().iter().filter(|r| r.status == "later" || r.status == "dropped") {
        assert!(cites(&row.reason), "{}: reason must start with a scope-table row id (H02) or a step (P8-10): {:?}", row.name, row.reason);
    }
}

#[test]
fn the_read_rows_are_exactly_the_variables_env_consults() {
    let read: BTreeSet<String> = manifest().into_iter().filter(|r| r.status == "read").map(|r| r.name).collect();
    let consulted = consulted_by_env();
    let unlisted: Vec<_> = consulted.difference(&read).collect();
    let unread: Vec<_> = read.difference(&consulted).collect();
    assert!(
        unlisted.is_empty() && unread.is_empty(),
        "Env reads but the manifest does not say read: {unlisted:?}; marked read but Env never asks: {unread:?}"
    );
}

#[test]
fn the_scanner_finds_names_and_skips_prefix_fragments() {
    let mut names = BTreeSet::new();
    scan_names("a(process.env.LOOM_HOME) \"LOOM_CODEX_\" __LOOM_X__ BASH_LOOM_Y LOOM_Z2", &mut names);
    assert_eq!(names.into_iter().collect::<Vec<_>>(), ["LOOM_HOME", "LOOM_X", "LOOM_Z2"]);
}
