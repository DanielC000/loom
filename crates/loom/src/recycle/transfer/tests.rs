use std::cell::RefCell;
use std::collections::HashMap;

use super::*;

/// A scripted run: each step fails the first `fail_times[step]` calls and then succeeds; every call is recorded.
async fn scripted(fail_times: &[(Step, usize)]) -> (Vec<Step>, Vec<Step>) {
    let calls = RefCell::new(Vec::new());
    let budget: RefCell<HashMap<&'static str, usize>> = RefCell::new(fail_times.iter().map(|(step, n)| (step.name(), *n)).collect());
    let failed = run_with_one_retry(&Step::ALL, |step| {
        calls.borrow_mut().push(step);
        let mut budget = budget.borrow_mut();
        let left = budget.entry(step.name()).or_insert(0);
        let result = if *left > 0 {
            *left -= 1;
            Err("boom")
        } else {
            Ok(())
        };
        async move { result }
    })
    .await;
    (calls.into_inner(), failed)
}

#[tokio::test]
async fn a_clean_pass_runs_each_step_once_in_order() {
    let (calls, failed) = scripted(&[]).await;
    assert_eq!(calls, Step::ALL);
    assert!(failed.is_empty());
}

#[tokio::test]
async fn only_the_steps_that_failed_run_again() {
    let (calls, failed) = scripted(&[(Step::Wakes, 1), (Step::Webhooks, 1)]).await;
    let mut want = Step::ALL.to_vec();
    want.extend([Step::Wakes, Step::Webhooks]);
    assert_eq!(calls, want, "a step that succeeded is never re-run");
    assert!(failed.is_empty(), "both succeeded on their retry");
}

#[tokio::test]
async fn a_step_failing_twice_is_named_and_not_tried_a_third_time() {
    let (calls, failed) = scripted(&[(Step::Questions, 5), (Step::CapQueue, 1)]).await;
    assert_eq!(calls.iter().filter(|s| **s == Step::Questions).count(), 2);
    assert_eq!(calls.iter().filter(|s| **s == Step::CapQueue).count(), 2);
    assert_eq!(failed, [Step::Questions]);
    assert_eq!(failed.iter().map(|s| s.name()).collect::<Vec<_>>(), ["questions"]);
}

#[test]
fn the_step_names_are_the_words_the_reference_files() {
    let names: Vec<&str> = Step::ALL.iter().map(|s| s.name()).collect();
    assert_eq!(names, ["workers", "wakes", "questions", "eventTriggers", "pollJobs", "webhooks", "pendingOwnerMessage", "capQueue"]);
}
