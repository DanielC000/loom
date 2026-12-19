use super::*;
use crate::meta;
use crate::testing::{booted, mem, race};

const T1: &str = "2026-01-01T00:00:00.000Z";
const T2: &str = "2026-01-02T00:00:00.000Z";
const T3: &str = "2026-01-03T00:00:00.000Z";

fn entry(path: &str, first: &str, last: &str, attempts: u64, needs_human: bool) -> WedgedWorktree {
    WedgedWorktree {
        worktree_path: path.into(),
        repo_path: format!("repo-of-{path}"),
        first_wedged_at: first.into(),
        last_attempt_at: last.into(),
        attempts,
        reason: format!("reason-of-{first}"),
        needs_human,
    }
}

fn seed(conn: &Connection, rows: &[WedgedWorktree]) {
    meta_blob::store(conn, rows).unwrap();
}

fn stored(conn: &Connection) -> Vec<WedgedWorktree> {
    meta_blob::load(conn).unwrap()
}

#[test]
fn a_first_sighting_creates_the_entry_and_a_repeat_bumps_it_keeping_the_first_time() {
    let (next, first) = with_attempt(Vec::new(), "/wt/a", "/repo", "killed", T1);
    assert_eq!(
        first,
        WedgedWorktree {
            worktree_path: "/wt/a".into(),
            repo_path: "/repo".into(),
            first_wedged_at: T1.into(),
            last_attempt_at: T1.into(),
            attempts: 1,
            reason: "killed".into(),
            needs_human: false,
        }
    );
    let (next, second) = with_attempt(next, "/wt/a", "/repo2", "timed out", T2);
    assert_eq!((second.attempts, second.first_wedged_at.as_str(), second.last_attempt_at.as_str()), (2, T1, T2));
    assert_eq!((second.repo_path.as_str(), second.reason.as_str()), ("/repo2", "timed out"));
    assert_eq!(next, [second]);
}

#[test]
fn a_repeat_never_unparks_an_entry() {
    let parked = entry("/wt/a", T1, T1, 9, true);
    let (_, updated) = with_attempt(vec![parked], "/wt/a", "/repo", "again", T2);
    assert!(updated.needs_human);
    assert_eq!(updated.attempts, 10);
}

#[test]
fn the_stored_blob_has_the_reference_keys() {
    let conn = mem();
    record_attempt(&conn, "/wt/a", "/repo", "killed").unwrap();
    let raw = meta::get(&conn, "worktree_wedged").unwrap().unwrap();
    let rows: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let mut keys: Vec<&str> = rows[0].as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["attempts", "firstWedgedAt", "lastAttemptAt", "needsHuman", "reason", "repoPath", "worktreePath"]);
}

#[test]
fn two_spellings_of_one_directory_are_one_entry_that_keeps_its_first_spelling() {
    let conn = mem();
    record_attempt(&conn, "/wt/a/", "/repo", "one").unwrap();
    let again = record_attempt(&conn, "/wt/./a", "/repo", "two").unwrap();
    assert_eq!((again.attempts, again.worktree_path.as_str()), (2, "/wt/a/"));
    assert_eq!(stored(&conn).len(), 1);
    assert_eq!(get(&conn, "/wt//a").unwrap().map(|e| e.attempts), Some(2));
    assert_eq!(get(&conn, "/wt/b").unwrap(), None);
}

#[cfg(not(windows))]
#[test]
fn a_directory_that_differs_only_in_case_is_another_one_off_windows() {
    let conn = mem();
    record_attempt(&conn, "/wt/A", "/repo", "x").unwrap();
    record_attempt(&conn, "/wt/a", "/repo", "x").unwrap();
    assert_eq!(stored(&conn).len(), 2);
}

#[cfg(windows)]
#[test]
fn a_directory_that_differs_only_in_case_or_separator_is_the_same_one_on_windows() {
    let conn = mem();
    record_attempt(&conn, r"C:\Wt\A", "/repo", "x").unwrap();
    let again = record_attempt(&conn, "c:/wt/a/", "/repo", "x").unwrap();
    assert_eq!((again.attempts, again.worktree_path.as_str()), (2, r"C:\Wt\A"));
    assert_eq!(stored(&conn).len(), 1);
    assert_eq!(get(&conn, r"\\?\C:\WT\a").unwrap().map(|e| e.attempts), Some(2));
}

fn duplicate_pair() -> Vec<WedgedWorktree> {
    vec![entry("/wt/a/", T2, T2, 3, false), entry("/wt/a", T1, T3, 5, true), entry("/wt/other", T1, T1, 1, false)]
}

#[test]
fn a_read_folds_a_duplicate_pair_fail_closed_with_the_earliest_provenance() {
    let folded = collapse_by_identity(duplicate_pair());
    assert_eq!(folded.len(), 2);
    assert_eq!(
        folded[0],
        WedgedWorktree {
            worktree_path: "/wt/a".into(),
            repo_path: "repo-of-/wt/a".into(),
            first_wedged_at: T1.into(),
            last_attempt_at: T3.into(),
            attempts: 5,
            reason: format!("reason-of-{T1}"),
            needs_human: true,
        }
    );
    assert_eq!(folded[1].worktree_path, "/wt/other");
}

#[test]
fn a_fold_prefers_the_first_listed_entry_on_equal_times() {
    let a = entry("/wt/a/", T1, T1, 1, false);
    let b = WedgedWorktree { reason: "second".into(), ..entry("/wt/a", T1, T1, 1, false) };
    assert_eq!(collapse_by_identity(vec![a.clone(), b]), [a]);
}

#[test]
fn a_write_replaces_every_raw_row_of_the_identity() {
    let conn = mem();
    seed(&conn, &duplicate_pair());
    let updated = record_attempt(&conn, "/wt/./a", "/repo", "again").unwrap();
    assert_eq!((updated.attempts, updated.needs_human), (6, true));
    let rows = stored(&conn);
    assert_eq!(rows.iter().filter(|e| e.worktree_path.starts_with("/wt/a")).count(), 1);
    assert_eq!(rows.len(), 2);
}

#[test]
fn parking_an_already_parked_pair_still_heals_the_duplicate_and_says_nothing_flipped() {
    let conn = mem();
    seed(&conn, &duplicate_pair());
    assert!(!mark_needs_human(&conn, "/wt/a").unwrap());
    assert_eq!(stored(&conn).len(), 2);
    assert!(stored(&conn).iter().all(|e| e.worktree_path != "/wt/a/"));
}

#[test]
fn parking_flips_once_and_an_untracked_directory_writes_nothing() {
    let conn = mem();
    assert!(!mark_needs_human(&conn, "/wt/none").unwrap());
    assert_eq!(meta::get(&conn, "worktree_wedged").unwrap(), None);
    record_attempt(&conn, "/wt/a", "/repo", "x").unwrap();
    assert!(mark_needs_human(&conn, "/wt/a").unwrap());
    assert!(!mark_needs_human(&conn, "/wt/a").unwrap());
    assert!(get(&conn, "/wt/a").unwrap().unwrap().needs_human);
}

#[test]
fn clearing_drops_every_spelling_and_an_untracked_clear_writes_nothing() {
    let conn = mem();
    clear(&conn, "/wt/a").unwrap();
    assert_eq!(meta::get(&conn, "worktree_wedged").unwrap(), None);
    seed(&conn, &duplicate_pair());
    clear(&conn, "/wt/a//").unwrap();
    assert_eq!(stored(&conn).iter().map(|e| e.worktree_path.as_str()).collect::<Vec<_>>(), ["/wt/other"]);
}

#[test]
fn a_blob_a_reference_daemon_wrote_reads_back() {
    let conn = mem();
    let raw = r#"[{"worktreePath":"/wt/a","repoPath":"/r","firstWedgedAt":"2026-01-01T00:00:00.000Z","lastAttemptAt":"2026-01-01T00:00:00.000Z","attempts":2,"reason":"x","needsHuman":false},{"worktreePath":"/wt/bad"}]"#;
    meta::set(&conn, "worktree_wedged", raw).unwrap();
    assert_eq!(list(&conn).unwrap().len(), 1);
}

/// Atomicity: N concurrent attempts against one directory leave exactly N attempts, none lost.
#[tokio::test]
async fn racing_attempts_on_one_directory_are_all_counted() {
    let (store, _home) = booted("wedge-wt-same").await;
    race(16, |_| {
        let s = store.clone();
        async move { s.worktree_wedge_record_attempt("/wt/a".into(), "/r".into(), "x".into()).await.unwrap() }
    })
    .await;
    let rows = store.worktree_wedges().await.unwrap();
    assert_eq!(rows.iter().map(|e| e.attempts).collect::<Vec<_>>(), [16]);
}

/// Atomicity: N concurrent attempts against N directories leave N entries.
#[tokio::test]
async fn racing_attempts_on_distinct_directories_are_all_kept() {
    let (store, _home) = booted("wedge-wt-distinct").await;
    race(16, |i| {
        let s = store.clone();
        async move { s.worktree_wedge_record_attempt(format!("/wt/{i}"), "/r".into(), "x".into()).await.unwrap() }
    })
    .await;
    assert_eq!(store.worktree_wedges().await.unwrap().len(), 16);
}

/// Atomicity: of N racing parkings exactly one answers true.
#[tokio::test]
async fn racing_parkings_have_exactly_one_flipper() {
    let (store, _home) = booted("wedge-wt-park").await;
    store.worktree_wedge_record_attempt("/wt/a".into(), "/r".into(), "x".into()).await.unwrap();
    let flips = race(16, |_| {
        let s = store.clone();
        async move { s.worktree_wedge_mark_needs_human("/wt/a".into()).await.unwrap() }
    })
    .await;
    assert_eq!(flips.iter().filter(|f| **f).count(), 1);
    assert!(store.worktree_wedge("/wt/a".into()).await.unwrap().unwrap().needs_human);
}

/// Atomicity: N clears of one directory racing N attempts on other directories drop that one and lose none of the others.
#[tokio::test]
async fn racing_clears_never_lose_another_directorys_attempt() {
    let (store, _home) = booted("wedge-wt-clear").await;
    store.worktree_wedge_record_attempt("/wt/x".into(), "/r".into(), "x".into()).await.unwrap();
    race(16, |i| {
        let s = store.clone();
        async move {
            if i % 2 == 0 {
                s.worktree_wedge_clear("/wt/x".into()).await.unwrap();
            } else {
                s.worktree_wedge_record_attempt(format!("/wt/y{i}"), "/r".into(), "x".into()).await.unwrap();
            }
        }
    })
    .await;
    let rows = store.worktree_wedges().await.unwrap();
    assert_eq!(rows.len(), 8);
    assert!(rows.iter().all(|e| e.worktree_path != "/wt/x"));
}
