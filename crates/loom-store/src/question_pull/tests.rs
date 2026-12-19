use super::*;
use crate::questions::{get, seed};
use crate::testing::{booted, insert_agent_row, insert_session_row, mem, released_together};

const AT: &str = "2026-02-01T00:00:00.000Z";

fn ids(rows: &[QuestionRow]) -> Vec<&str> {
    rows.iter().map(|q| q.id.as_str()).collect()
}

fn state(conn: &Connection, id: &str) -> String {
    conn.query_row("SELECT state FROM questions WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

/// Agent `a` (sessions `s`, `s2`) holds three answered Requests, one of them an ssh hold; agent `b` holds one.
fn world(conn: &Connection) {
    seed(conn, "q1", &[("state", "answered"), ("answered_at", "2026-01-01T00:00:01.000Z")]);
    seed(conn, "q2", &[("state", "answered"), ("answered_at", "2026-01-01T00:00:02.000Z")]);
    seed(
        conn,
        "hold",
        &[
            ("type", "permission"),
            ("state", "answered"),
            ("answered_at", "2026-01-01T00:00:00.000Z"),
            ("permission_action", "ssh_exec connection=c x"),
        ],
    );
    crate::testing::insert_session_row(conn, "p", "a", "s2");
    seed(conn, "q3", &[("session_id", "s2"), ("state", "answered"), ("answered_at", "2026-01-01T00:00:03.000Z")]);
    insert_agent_row(conn, "p", "b");
    insert_session_row(conn, "p", "b", "other");
    seed(conn, "theirs", &[("session_id", "other"), ("state", "answered"), ("answered_at", "2026-01-01T00:00:04.000Z")]);
    seed(conn, "waiting", &[("state", "pending")]);
}

#[test]
fn a_pull_by_agent_takes_the_lineages_answers_oldest_first_and_never_an_ssh_hold() {
    let conn = mem();
    world(&conn);
    assert!(has_pullable_for_agent(&conn, "a").unwrap());
    let pull = pull_for_agent_bounded(&conn, "a", AT, usize::MAX, |_| 1).unwrap();
    let pulled = pull.consumed;
    assert_eq!((ids(&pulled), pull.remaining), (vec!["q1", "q2", "q3"], 0));
    assert!(pulled.iter().all(|q| q.state == "answered"), "the payload is the rows as they were answered");
    assert_eq!(state(&conn, "q1"), "consumed");
    assert_eq!(get(&conn, "q1").unwrap().unwrap().consumed_at.as_deref(), Some(AT));
    assert_eq!(
        (state(&conn, "hold"), state(&conn, "theirs"), state(&conn, "waiting")),
        ("answered".into(), "answered".into(), "pending".into())
    );
    assert!(!has_pullable_for_agent(&conn, "a").unwrap(), "the peek and the pull share one predicate");
    assert!(pull_for_agent_bounded(&conn, "a", AT, usize::MAX, |_| 1).unwrap().consumed.is_empty());
}

#[test]
fn a_bounded_pull_takes_the_oldest_prefix_within_budget_and_always_at_least_one() {
    let conn = mem();
    world(&conn);
    let first = pull_for_agent_bounded(&conn, "a", AT, 15, |_| 10).unwrap();
    assert_eq!((ids(&first.consumed), first.remaining), (vec!["q1"], 2));
    assert_eq!((state(&conn, "q1"), state(&conn, "q2")), ("consumed".into(), "answered".into()));
    let second = pull_for_agent_bounded(&conn, "a", AT, 0, |_| 10).unwrap();
    assert_eq!((ids(&second.consumed), second.remaining), (vec!["q2"], 1), "an oversized answer is delivered, never withheld");
    let last = pull_for_agent_bounded(&conn, "a", AT, 1000, |_| 10).unwrap();
    assert_eq!((ids(&last.consumed), last.remaining), (vec!["q3"], 0));
    let none = pull_for_agent_bounded(&conn, "a", AT, 1000, |_| 10).unwrap();
    assert_eq!((none.consumed.len(), none.remaining), (0, 0));
}

#[test]
fn an_answered_request_is_flipped_once() {
    let conn = mem();
    seed(&conn, "q", &[("state", "answered")]);
    assert!(flip_consumed(&conn, "q", AT).unwrap() && !flip_consumed(&conn, "q", AT).unwrap());
}

async fn seeded(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            world(c);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[tokio::test]
async fn racing_pulls_deliver_each_answer_to_exactly_one_racer() {
    let (store, _home) = seeded("pull-race").await;
    let pulled = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            let pull = store.questions_pull_for_agent_bounded("a".into(), AT.into(), usize::MAX, |_| 1).await.unwrap();
            pull.consumed.into_iter().map(|q| q.id).collect::<Vec<_>>()
        }
    })
    .await;
    let mut all: Vec<_> = pulled.into_iter().flatten().collect();
    all.sort();
    assert_eq!(all, ["q1", "q2", "q3"]);
}

/// The control: read the answered rows in one call and flip them in another, and every racer is handed every answer.
#[tokio::test]
async fn the_pull_split_into_read_then_flip_hands_every_answer_to_every_racer() {
    let (store, _home) = seeded("pull-split").await;
    let pulled = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let rows = store.questions_for_session("s".into()).await.unwrap();
            let answered: Vec<_> = rows.into_iter().filter(|q| q.state == "answered" && q.kind != "permission").map(|q| q.id).collect();
            gate.wait().await;
            for id in &answered {
                let id = id.clone();
                store.call(move |c| Ok(c.execute("UPDATE questions SET state = 'consumed' WHERE id = ?", [id])?)).await.unwrap();
            }
            answered.len()
        }
    })
    .await;
    assert_eq!(pulled.iter().sum::<usize>(), 16);
}

#[tokio::test]
async fn racing_bounded_pulls_never_hand_out_a_row_twice_and_lose_none() {
    let (store, _home) = seeded("bounded-race").await;
    let pulled = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.questions_pull_for_agent_bounded("a".into(), AT.into(), 5, |_| 10).await.unwrap().consumed.len()
        }
    })
    .await;
    assert_eq!(pulled.iter().sum::<usize>(), 3);
    assert!(!store.question_has_pullable_for_agent("a".into()).await.unwrap());
}
