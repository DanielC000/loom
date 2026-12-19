use std::path::Path;
use std::sync::atomic::AtomicUsize;
use std::sync::{Condvar, Mutex};

use super::*;

/// A scan the test steers by the last component of the worktree path: `hang` blocks until `release`, `none` fails, `boom` panics, `meet` waits until
/// `MEET` scans are in flight at once, anything else finds one tracked file.
struct Fake {
    started: AtomicUsize,
    flight: Mutex<(usize, usize)>,
    changed: Condvar,
    released: Mutex<bool>,
    released_changed: Condvar,
}

const MEET: usize = 3;
/// How long a scan waits for the other lanes to meet it, and how long a hung scan holds if nobody releases it: bounds a failing test, never a passing one.
const MEET_LIMIT: Duration = Duration::from_secs(2);
const HANG_LIMIT: Duration = Duration::from_secs(5);

impl Fake {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            started: AtomicUsize::new(0),
            flight: Mutex::new((0, 0)),
            changed: Condvar::new(),
            released: Mutex::new(false),
            released_changed: Condvar::new(),
        })
    }

    fn release(&self) {
        *self.released.lock().unwrap() = true;
        self.released_changed.notify_all();
    }

    /// The most scans that were ever in flight together.
    fn peak(&self) -> usize {
        self.flight.lock().unwrap().1
    }

    fn meet(&self) {
        let mut flight = self.flight.lock().unwrap();
        flight.0 += 1;
        flight.1 = flight.1.max(flight.0);
        self.changed.notify_all();
        let (mut flight, _) = self.changed.wait_timeout_while(flight, MEET_LIMIT, |f| f.1 < MEET).unwrap();
        flight.0 -= 1;
    }
}

impl WorktreeScan for Fake {
    fn scan(&self, worktree: &Path) -> Option<NulScan> {
        self.started.fetch_add(1, Ordering::SeqCst);
        match worktree.file_name().and_then(|n| n.to_str()).unwrap_or("") {
            "hang" => {
                let released = self.released.lock().unwrap();
                drop(self.released_changed.wait_timeout_while(released, HANG_LIMIT, |r| !*r).unwrap());
                None
            }
            "none" => None,
            "boom" => panic!("the scan failed"),
            "meet" => {
                self.meet();
                Some(NulScan { count: 1, tracked_count: 1, ..NulScan::default() })
            }
            _ => Some(NulScan { count: 1, tracked_count: 1, ..NulScan::default() }),
        }
    }
}

fn candidates(names: &[&str]) -> Vec<Candidate> {
    names.iter().enumerate().map(|(i, name)| (format!("w{i}"), Some(PathBuf::from("/wt").join(name)))).collect()
}

fn ids(map: &HashMap<String, NulScan>) -> Vec<String> {
    let mut ids: Vec<String> = map.keys().cloned().collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn every_candidate_with_a_worktree_is_scanned_and_one_without_is_left_out() {
    let fake = Fake::new();
    let mut all = candidates(&["a", "b", "c", "d", "e"]);
    all.push(("nowhere".to_owned(), None));
    let found = scan_worktrees(all, fake.clone(), NUL_SCAN_TOTAL_BUDGET, NUL_SCAN_PARALLELISM).await;
    assert_eq!(ids(&found), ["w0", "w1", "w2", "w3", "w4"]);
    assert_eq!(fake.started.load(Ordering::SeqCst), 5, "the one with no worktree was never scanned");
}

#[tokio::test]
async fn a_scan_that_answered_nothing_or_panicked_is_absent_and_the_others_are_kept() {
    let found = scan_worktrees(candidates(&["a", "none", "boom", "b"]), Fake::new(), NUL_SCAN_TOTAL_BUDGET, 1).await;
    assert_eq!(ids(&found), ["w0", "w3"]);
}

#[tokio::test]
async fn the_scans_run_in_exactly_the_lanes_asked_for() {
    let fake = Fake::new();
    let found = scan_worktrees(candidates(&["meet"; 7]), fake.clone(), NUL_SCAN_TOTAL_BUDGET, NUL_SCAN_PARALLELISM).await;
    assert_eq!(found.len(), 7);
    assert_eq!(fake.peak(), NUL_SCAN_PARALLELISM, "all lanes were busy at once, and never more than the lanes");
}

#[tokio::test]
async fn a_lane_count_of_zero_still_scans_one_at_a_time_and_more_lanes_than_candidates_is_harmless() {
    let zero = scan_worktrees(candidates(&["a", "b"]), Fake::new(), NUL_SCAN_TOTAL_BUDGET, 0).await;
    let wide = scan_worktrees(candidates(&["a"]), Fake::new(), NUL_SCAN_TOTAL_BUDGET, 50).await;
    assert_eq!((zero.len(), wide.len()), (2, 1));
    assert!(scan_worktrees(Vec::new(), Fake::new(), NUL_SCAN_TOTAL_BUDGET, 3).await.is_empty());
}

/// Real time, not a paused clock: a blocking job keeps tokio's paused clock from advancing, so the wall is measured on the wall clock. The hung scan
/// would hold for `HANG_LIMIT` (5 s) if the pre-pass waited for it, so an answer inside `SLACK` proves it did not.
const BUDGET: Duration = Duration::from_millis(300);
const SLACK: Duration = Duration::from_secs(3);

#[tokio::test]
async fn a_scan_that_never_finishes_ends_at_the_budget_and_the_rest_are_never_started() {
    let fake = Fake::new();
    let begun = std::time::Instant::now();
    let found = scan_worktrees(candidates(&["hang", "a", "b"]), fake.clone(), BUDGET, 1).await;
    let elapsed = begun.elapsed();
    fake.release();
    assert!(elapsed >= BUDGET, "the pre-pass waited out its budget: {elapsed:?}");
    assert!(elapsed < SLACK, "the pre-pass did not wait for the hung scan: {elapsed:?}");
    assert!(found.is_empty());
    assert_eq!(fake.started.load(Ordering::SeqCst), 1, "a lane out of budget starts nothing more");
}

#[tokio::test]
async fn one_hung_lane_does_not_hold_back_the_scans_the_other_lanes_finish() {
    let fake = Fake::new();
    let begun = std::time::Instant::now();
    let found = scan_worktrees(candidates(&["hang", "a", "b", "c"]), fake.clone(), BUDGET, 3).await;
    let elapsed = begun.elapsed();
    fake.release();
    assert!(elapsed >= BUDGET && elapsed < SLACK, "{elapsed:?}");
    assert_eq!(ids(&found), ["w1", "w2", "w3"], "what finished inside the budget is kept; the hung worker is simply not scanned");
}

/// The budget is blamed only for what it cut off or never started: a scan that failed, panicked or had no worktree is a different line.
#[tokio::test]
async fn the_report_blames_the_budget_only_for_the_scans_it_cut_off_or_never_started() {
    let fake = Fake::new();
    let mut all = vec![("nowhere".to_owned(), None)];
    all.extend(candidates(&["a", "none", "boom", "hang", "b"]));
    let (found, report) = run(all, fake.clone(), BUDGET, 1).await;
    fake.release();
    assert_eq!(ids(&found), ["w0"]);
    assert_eq!(report, Report { with_worktree: 5, settled: 3, scanned: 1 });
    assert_eq!(
        (report.out_of_budget(), report.could_not_run()),
        (2, 2),
        "hang was cut off and b never started; none and boom could not run"
    );
}

#[tokio::test]
async fn a_run_where_everything_answers_blames_nothing() {
    let (found, report) = run(candidates(&["a", "b", "c"]), Fake::new(), NUL_SCAN_TOTAL_BUDGET, 3).await;
    assert_eq!(found.len(), 3);
    assert_eq!((report.out_of_budget(), report.could_not_run()), (0, 0));
}

#[tokio::test]
async fn a_budget_that_is_already_spent_scans_nothing() {
    let fake = Fake::new();
    let found = scan_worktrees(candidates(&["a", "b"]), fake.clone(), Duration::ZERO, 3).await;
    assert!(found.is_empty());
    assert_eq!(fake.started.load(Ordering::SeqCst), 0);
}

#[test]
fn each_worker_is_paired_with_its_rows_worktree_and_a_missing_or_empty_one_is_none() {
    let worker = |id: &str| CrashOrphanedWorker {
        worker_session_id: id.to_owned(),
        manager_session_id: "m".to_owned(),
        reported_state: None,
        awaiting_review: false,
    };
    let rows = HashMap::from([("w1", "/wt/one"), ("w2", "")]);
    let got = super::candidates(&[worker("w1"), worker("w2"), worker("w3")], |id| rows.get(id).map(|p| (*p).to_owned()));
    assert_eq!(got, [("w1".to_owned(), Some(PathBuf::from("/wt/one"))), ("w2".to_owned(), None), ("w3".to_owned(), None)]);
}

#[test]
fn a_scan_is_started_only_after_an_unclean_stop_and_only_for_a_boot_with_workers() {
    assert!(should_scan(false, 1));
    assert!(!should_scan(true, 1), "a clean-stop marker means no crash-shaped recovery: nothing to scan for");
    assert!(!should_scan(false, 0));
    assert!(!should_scan(true, 0));
}
