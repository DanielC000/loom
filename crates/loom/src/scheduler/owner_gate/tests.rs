//! The gate over a real store: what makes a project's board "fully gated on an owner Request", and what never does.

use super::*;
use crate::scheduler::testing::{sql, world};

const AT: &str = "2026-01-01T00:00:00.000Z";

async fn question(store: &Store, id: &str, task: Option<&str>) {
    let task = task.map_or("NULL".to_owned(), |task| format!("'{task}'"));
    sql(store, format!("INSERT INTO questions (id, session_id, project_id, title, state, created_at, task_id) VALUES ('{id}', 'm1', 'p', 'ask', 'pending', '{AT}', {task});")).await;
}

async fn card(store: &Store, id: &str, column: &str, extra: &str) {
    sql(
        store,
        format!("INSERT INTO tasks (id, project_id, title, column_key, position, created_at, updated_at) VALUES ('{id}', 'p', 't', '{column}', 1, '{AT}', '{AT}');{extra}"),
    )
    .await;
}

async fn gated(store: &Store) -> bool {
    gated_on_pending_owner_request(store, "p").await
}

#[tokio::test]
async fn a_board_with_no_actionable_card_is_not_gated_without_a_pending_request() {
    let (store, _home) = world("gate-no-request").await;
    assert!(!gated(&store).await, "an empty board with no request: the guardrail, never gate on 0-actionable alone");
    card(&store, "c1", "done", "").await;
    card(&store, "c2", "in_progress", "UPDATE tasks SET held = 1 WHERE id = 'c2';").await;
    assert!(!gated(&store).await, "every open card held, still no request");
    sql(&store, format!("INSERT INTO questions (id, session_id, project_id, title, state, created_at) VALUES ('answered', 'm1', 'p', 'ask', 'answered', '{AT}');")).await;
    assert!(!gated(&store).await, "an answered request gates nothing");
}

#[tokio::test]
async fn a_pending_request_gates_an_empty_board_and_a_board_of_only_waiting_cards() {
    let (store, _home) = world("gate-waiting").await;
    question(&store, "q", None).await;
    assert!(gated(&store).await, "a request that no card links to still gates a project-scoped board with nothing to do");
    card(&store, "done1", "done", "").await;
    assert!(gated(&store).await, "a terminal card is not work");
    card(&store, "held1", "todo", "UPDATE tasks SET held = 1 WHERE id = 'held1';").await;
    card(&store, "deferred1", "todo", "UPDATE tasks SET deferred = 1 WHERE id = 'deferred1';").await;
    assert!(gated(&store).await, "a held card and an ordinarily deferred card are not actionable");
}

#[tokio::test]
async fn one_actionable_card_keeps_the_project_open_and_a_stuck_deferral_counts_as_actionable() {
    let (store, _home) = world("gate-actionable").await;
    question(&store, "q", None).await;
    card(&store, "stuck", "todo", "UPDATE tasks SET deferred = 1, deferred_stuck = 1 WHERE id = 'stuck';").await;
    assert!(!gated(&store).await, "a deferral that can never resolve is something a fresh seat must look at");
    sql(&store, "DELETE FROM tasks WHERE id = 'stuck';").await;
    assert!(gated(&store).await);
    card(&store, "plain", "in_progress", "").await;
    assert!(!gated(&store).await, "an ordinary open card");
}

#[tokio::test]
async fn a_card_in_the_review_lane_is_always_actionable() {
    let (store, _home) = world("gate-review").await;
    question(&store, "q", None).await;
    card(&store, "r", "review", "UPDATE tasks SET held = 1 WHERE id = 'r';").await;
    assert!(!gated(&store).await, "go merge it: a review card opens the project even when it is held");
}

#[tokio::test]
async fn a_card_with_its_own_pending_request_is_waiting_and_a_legacy_prefix_link_matches_on_a_dash_boundary() {
    let (store, _home) = world("gate-linked").await;
    card(&store, "abcdef12-0000-4000-8000-000000000001", "todo", "").await;
    card(&store, "abcdef123456-not-a-uuid", "todo", "").await;
    question(&store, "q1", Some("abcdef12-0000-4000-8000-000000000001")).await;
    assert!(!gated(&store).await, "the second card is linked to nothing");
    question(&store, "q2", Some("abcdef12")).await;
    assert!(!gated(&store).await, "the legacy 8-char link covers the first card only; `abcdef12` is not followed by a dash in the second");
    question(&store, "q3", Some("abcdef123456")).await;
    assert!(!gated(&store).await, "a 12-character link is not a legacy prefix: it does not cover the card that starts with it");
    sql(&store, "DELETE FROM tasks WHERE id = 'abcdef123456-not-a-uuid';").await;
    assert!(gated(&store).await);
}

#[tokio::test]
async fn a_column_excluded_from_the_idle_watchdog_holds_no_actionable_card() {
    let (store, _home) = world("gate-excluded").await;
    sql(
        &store,
        r#"UPDATE projects SET config_json = '{"kanbanColumns":[{"key":"open","label":"Open","role":"defaultLanding"},{"key":"parked","label":"Parked","excludeFromIdleWatchdog":true},{"key":"fin","label":"Fin","role":"terminal"}]}' WHERE id = 'p';"#,
    )
    .await;
    question(&store, "q", None).await;
    card(&store, "c", "parked", "").await;
    assert!(gated(&store).await, "a card in an excluded column, on a board with no review role at all");
    card(&store, "d", "open", "").await;
    assert!(!gated(&store).await);
}

#[tokio::test]
async fn a_card_list_that_cannot_be_read_never_gates() {
    let (store, _home) = world("gate-fault").await;
    question(&store, "q", None).await;
    assert!(gated(&store).await, "the control: this board is gated while it reads");
    card(&store, "bad", "done", "UPDATE tasks SET position = 'not a number' WHERE id = 'bad';").await;
    assert!(!gated(&store).await, "a read fault fails toward starting a manager");
}

#[tokio::test]
async fn a_board_that_cannot_be_read_or_a_missing_project_never_gates() {
    let (store, _home) = world("gate-unreadable").await;
    question(&store, "q", None).await;
    sql(&store, r#"UPDATE projects SET config_json = '{"kanbanColumns":"nope"}' WHERE id = 'p';"#).await;
    assert!(!gated(&store).await, "columns that do not parse: fail toward starting a manager");
    sql(&store, format!("PRAGMA foreign_keys = OFF; INSERT INTO questions (id, session_id, project_id, title, state, created_at) VALUES ('qg', 'm1', 'ghost', 'ask', 'pending', '{AT}');")).await;
    assert!(
        store.question_has_pending_for_project("ghost".to_owned()).await.unwrap(),
        "the request exists, so only the missing project can answer false"
    );
    assert!(!gated_on_pending_owner_request(&store, "ghost").await, "an unknown project is never claimed gated");
}
