use super::*;
use crate::questions::{seed, seed_store};
use crate::testing::{booted, count, mem, released_together};

const AT: &str = "2026-02-01T00:00:00.000Z";
const BLOB: &str = "v1:AAAA:BBBB:SECRET-CIPHERTEXT-MARKER";

fn state(conn: &Connection, id: &str) -> String {
    conn.query_row("SELECT state FROM questions WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

fn human_answer() -> Answer {
    Answer { chosen_option: Some("authorize".into()), answered_at: AT.into(), answered_via: Some(AnsweredVia::Human), ..Answer::default() }
}

fn sealed() -> AnswerCredential {
    AnswerCredential::Sealed { secret_blob: BLOB.into(), answered_at: AT.into() }
}

#[test]
fn only_a_human_answered_permission_with_the_authorize_option_is_claimed() {
    let conn = mem();
    seed(&conn, "ok", &[("type", "permission"), ("state", "answered"), ("answered_via", "human"), ("chosen_option", "authorize")]);
    seed(&conn, "agent", &[("type", "permission"), ("state", "answered"), ("chosen_option", "authorize")]);
    seed(&conn, "deny", &[("type", "permission"), ("state", "answered"), ("answered_via", "human"), ("chosen_option", "deny")]);
    seed(&conn, "decision", &[("state", "answered"), ("answered_via", "human"), ("chosen_option", "authorize")]);
    assert!(!claim_approved(&conn, "agent", "authorize", AT).unwrap());
    assert!(!claim_approved(&conn, "deny", "authorize", AT).unwrap());
    assert!(!claim_approved(&conn, "decision", "authorize", AT).unwrap());
    assert!(claim_approved(&conn, "ok", "authorize", AT).unwrap());
    assert!(!claim_approved(&conn, "ok", "authorize", AT).unwrap(), "a claim is one-shot");
    assert_eq!(state(&conn, "ok"), "consumed");
}

async fn seed_claimable(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            seed(c, "q", &[("type", "permission"), ("state", "answered"), ("answered_via", "human"), ("chosen_option", "authorize")]);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[tokio::test]
async fn racing_claims_of_one_approval_have_exactly_one_winner() {
    let (store, _home) = seed_claimable("claim-race").await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.question_claim_approved("q".into(), "authorize".into(), AT.into()).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 1);
}

/// The control: the claim split into a read and an unguarded write lets every racer win. Red here is what the one-statement claim prevents.
#[tokio::test]
async fn the_claim_split_into_check_then_write_is_won_by_every_racer() {
    let (store, _home) = seed_claimable("claim-split").await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let still_answered = store.question_get("q".into()).await.unwrap().is_some_and(|q| q.state == "answered");
            gate.wait().await;
            still_answered
                && store
                    .call(|c| Ok(c.execute("UPDATE questions SET state = 'consumed', consumed_at = 'x' WHERE id = 'q'", [])? == 1))
                    .await
                    .unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 8);
}

#[tokio::test]
async fn racing_acknowledgements_of_one_answer_have_exactly_one_winner() {
    let (store, _home) = booted("ack-race").await;
    seed_store(&store, "q", &[("state", "answered")]).await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.question_acknowledge_answered("q".into(), AT.into()).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 1);
}

#[test]
fn clearing_an_ssh_approval_cancels_only_an_answered_or_consumed_ssh_hold() {
    let conn = mem();
    for (id, state, action) in [
        ("a", "answered", "ssh_exec connection=c cmd"),
        ("c", "consumed", "ssh_exec connection=c cmd"),
        ("p", "pending", "ssh_exec connection=c cmd"),
        ("other", "answered", "run something"),
    ] {
        seed(&conn, id, &[("type", "permission"), ("state", state), ("permission_action", action)]);
    }
    assert!(clear_ssh_approval(&conn, "a", AT).unwrap() && clear_ssh_approval(&conn, "c", AT).unwrap());
    assert!(!clear_ssh_approval(&conn, "p", AT).unwrap() && !clear_ssh_approval(&conn, "other", AT).unwrap());
    let q = get(&conn, "a").unwrap().unwrap();
    assert_eq!(
        (q.state.as_str(), q.cancelled_reason.as_deref(), q.cancelled_by.as_deref(), q.cancelled_at.as_deref()),
        ("cancelled", Some("cleared by owner"), Some("human"), Some(AT))
    );
}

#[tokio::test]
async fn racing_clears_of_one_ssh_approval_have_exactly_one_winner() {
    let (store, _home) = booted("clear-race").await;
    seed_store(&store, "q", &[("type", "permission"), ("state", "answered"), ("permission_action", "ssh_exec connection=c x")]).await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.question_clear_ssh_approval("q".into(), AT.into()).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 1);
}

#[test]
fn an_answer_writes_its_fields_and_refuses_a_credential_or_a_non_pending_request() {
    let conn = mem();
    seed(&conn, "d", &[]);
    seed(&conn, "cred", &[("type", "credential")]);
    seed(&conn, "done", &[("state", "answered")]);
    let answer = Answer {
        decided_scope: Some("standing".into()),
        decided_expires_at: Some("2026-03-01T00:00:00.000Z".into()),
        note: Some("fine".into()),
        ..human_answer()
    };
    let q = super::answer(&conn, "d", &answer).unwrap().unwrap();
    assert_eq!(
        (q.state.as_str(), q.chosen_option.as_deref(), q.note.as_deref(), q.answered_at.as_deref(), q.answered_via.as_deref()),
        ("answered", Some("authorize"), Some("fine"), Some(AT), Some("human"))
    );
    assert_eq!((q.decided_scope.as_deref(), q.decided_expires_at.as_deref()), (Some("standing"), Some("2026-03-01T00:00:00.000Z")));
    assert_eq!(
        super::answer(&conn, "cred", &human_answer()).unwrap(),
        None,
        "a credential's answer is a sealed secret, never a plain option"
    );
    assert_eq!(state(&conn, "cred"), "pending");
    assert_eq!(super::answer(&conn, "done", &human_answer()).unwrap(), None);
    assert_eq!(super::answer(&conn, "d", &human_answer()).unwrap(), None, "answering twice is a no-op, not an overwrite");
    assert_eq!(super::answer(&conn, "nope", &human_answer()).unwrap(), None);
}

#[tokio::test]
async fn racing_answers_of_one_request_have_exactly_one_winner_and_the_first_answer_stands() {
    let (store, _home) = booted("answer-race").await;
    seed_store(&store, "q", &[]).await;
    let results = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            let answer = Answer { chosen_option: Some(format!("opt{i}")), answered_at: AT.into(), ..Answer::default() };
            store.question_answer("q".into(), answer).await.unwrap()
        }
    })
    .await;
    let winners: Vec<_> = results.iter().flatten().collect();
    assert_eq!(winners.len(), 1);
    let stored = store.question_get("q".into()).await.unwrap().unwrap();
    assert_eq!(stored.chosen_option, winners[0].chosen_option);
}

/// The control: an answer that checks `pending` and then writes without the guard is accepted by every racer, and the last write wins.
#[tokio::test]
async fn the_answer_split_into_check_then_write_is_accepted_by_every_racer() {
    let (store, _home) = booted("answer-split").await;
    seed_store(&store, "q", &[]).await;
    let accepted = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let pending = store.question_get("q".into()).await.unwrap().is_some_and(|q| q.state == "pending");
            gate.wait().await;
            pending
                && store
                    .call(move |c| {
                        Ok(c.execute("UPDATE questions SET state = 'answered', chosen_option = ? WHERE id = 'q'", [format!("opt{i}")])?
                            == 1)
                    })
                    .await
                    .unwrap()
        }
    })
    .await;
    assert_eq!(accepted.iter().filter(|a| **a).count(), 8);
}

#[test]
fn a_credential_answer_seals_into_the_question_and_one_delivered_row() {
    let conn = mem();
    seed(&conn, "q", &[("type", "credential"), ("credential_env_var", "DB_PASSWORD")]);
    let q = answer_credential(&conn, "q", &sealed()).unwrap().unwrap();
    assert_eq!((q.state.as_str(), q.answered_via.as_deref(), q.provision_binding_state.as_str()), ("answered", Some("human"), "none"));
    assert_eq!((q.chosen_option, q.note), (None, None), "the secret never lands in the plain answer columns");
    let delivered: (String, String, String, String, String) = conn
        .query_row(
            "SELECT project_id, credential_env_var, secret_blob, source_question_id, delivered_at FROM delivered_credentials",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap();
    assert_eq!(delivered, ("p".into(), "DB_PASSWORD".into(), BLOB.into(), "q".into(), AT.into()));
    assert_eq!(answer_credential(&conn, "q", &sealed()).unwrap(), None, "answering twice is refused");
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 1);
}

#[test]
fn a_provisioned_credential_answer_keeps_no_copy_of_the_secret() {
    let conn = mem();
    // The row has an env var name, the one thing that makes a sealed answer deliver: the variant alone must decide that nothing is stored or delivered.
    seed(&conn, "q", &[("type", "credential"), ("credential_env_var", "API_KEY"), ("provision_target", "{}")]);
    let provision = Provision { connection_id: "conn".into(), binding_state: "pending".into() };
    let answer = AnswerCredential::Provisioned { provision, answered_at: AT.into() };
    let q = answer_credential(&conn, "q", &answer).unwrap().unwrap();
    assert_eq!(
        (q.state.as_str(), q.provision_connection_id.as_deref(), q.provision_binding_state.as_str()),
        ("answered", Some("conn"), "pending")
    );
    assert_eq!(count(&conn, "SELECT count(*) FROM questions WHERE secret_blob IS NOT NULL"), 0);
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 0);
}

#[test]
fn a_credential_answer_of_the_wrong_route_is_refused_without_a_write_or_a_delivery() {
    let conn = mem();
    seed(&conn, "target", &[("type", "credential"), ("credential_env_var", "K"), ("provision_target", "{}")]);
    seed(&conn, "plain", &[("type", "credential"), ("credential_env_var", "K")]);
    let provisioned = AnswerCredential::Provisioned {
        provision: Provision { connection_id: "conn".into(), binding_state: "pending".into() },
        answered_at: AT.into(),
    };
    assert_eq!(answer_credential(&conn, "target", &sealed()).unwrap(), None, "a sealed answer to a Connection-only Request");
    assert_eq!(answer_credential(&conn, "plain", &provisioned).unwrap(), None, "a provisioned answer to a Request with no target");
    assert_eq!(count(&conn, "SELECT count(*) FROM questions WHERE state = 'answered' OR secret_blob IS NOT NULL"), 0);
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 0);
}

#[test]
fn a_credential_answer_without_an_env_var_name_delivers_nothing() {
    let conn = mem();
    seed(&conn, "q", &[("type", "credential")]);
    assert!(answer_credential(&conn, "q", &sealed()).unwrap().is_some());
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 0);
}

#[test]
fn a_secret_is_never_written_onto_a_request_that_is_not_a_pending_credential() {
    let conn = mem();
    seed(&conn, "decision", &[]);
    seed(&conn, "done", &[("type", "credential"), ("state", "answered"), ("credential_env_var", "K")]);
    for id in ["decision", "done", "nope"] {
        assert_eq!(answer_credential(&conn, id, &sealed()).unwrap(), None, "{id}");
    }
    assert_eq!(count(&conn, "SELECT count(*) FROM questions WHERE secret_blob IS NOT NULL"), 0);
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 0);
}

#[test]
fn the_secret_appears_in_exactly_the_two_ciphertext_columns_and_in_no_debug_output_or_event() {
    let conn = mem();
    seed(&conn, "q", &[("type", "credential"), ("credential_env_var", "K")]);
    let answer = sealed();
    let q = answer_credential(&conn, "q", &answer).unwrap().unwrap();
    for shown in [format!("{answer:?}"), format!("{q:?}")] {
        assert!(!shown.contains("SECRET-CIPHERTEXT-MARKER"), "{shown}");
    }
    assert_eq!(count(&conn, "SELECT count(*) FROM orchestration_events"), 0, "an answer files no event row");
    let holders: i64 = conn
        .query_row(
            "SELECT (SELECT count(*) FROM questions WHERE secret_blob = ?1) + (SELECT count(*) FROM delivered_credentials WHERE secret_blob = ?1)",
            [BLOB],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(holders, 2);
    let elsewhere = conn
        .query_row(
            "SELECT count(*) FROM questions WHERE ?1 IN (title, body, note, chosen_option, options_json, recommendation, cancelled_reason)",
            [BLOB],
            |r| r.get::<_, i64>(0),
        )
        .unwrap();
    assert_eq!(elsewhere, 0);
}

#[tokio::test]
async fn racing_credential_answers_have_exactly_one_winner_and_one_delivered_row() {
    let (store, _home) = booted("cred-race").await;
    seed_store(&store, "q", &[("type", "credential"), ("credential_env_var", "K")]).await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.question_answer_credential("q".into(), sealed()).await.unwrap().is_some()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 1);
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM delivered_credentials"))).await.unwrap(), 1);
}

/// The control: check `pending`, then write the answer and its delivery unguarded. Every racer delivers, so a rotated secret is delivered 8 times.
#[tokio::test]
async fn the_credential_answer_split_into_check_then_write_delivers_once_per_racer() {
    let (store, _home) = booted("cred-split").await;
    seed_store(&store, "q", &[("type", "credential"), ("credential_env_var", "K")]).await;
    released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let pending = store.question_get("q".into()).await.unwrap().is_some_and(|q| q.state == "pending");
            gate.wait().await;
            if pending {
                store
                    .call(|c| {
                        c.execute(
                            "INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, source_question_id, delivered_at)
                             VALUES (?, 'p', 'K', 'b', 'q', 't')",
                            [migrate::new_id()],
                        )?;
                        Ok(())
                    })
                    .await
                    .unwrap();
            }
        }
    })
    .await;
    assert_eq!(store.call(|c| Ok(count(c, "SELECT count(*) FROM delivered_credentials"))).await.unwrap(), 8);
}

#[test]
fn a_failed_delivery_insert_rolls_the_answer_back() {
    let conn = mem();
    seed(&conn, "q", &[("type", "credential"), ("credential_env_var", "K")]);
    conn.execute_batch("CREATE TRIGGER refuse BEFORE INSERT ON delivered_credentials BEGIN SELECT RAISE(ABORT, 'refused'); END;").unwrap();
    assert!(answer_credential(&conn, "q", &sealed()).is_err());
    assert_eq!(state(&conn, "q"), "pending");
    assert_eq!(count(&conn, "SELECT count(*) FROM questions WHERE secret_blob IS NOT NULL"), 0);
}

#[test]
fn cancel_stamps_a_pending_request_and_names_the_real_state_of_any_other() {
    let conn = mem();
    seed(&conn, "p", &[]);
    seed(&conn, "a", &[("state", "answered")]);
    let Transition::Done(q) = cancel(&conn, "p", Some("moot"), CancelledBy::Human).unwrap() else { panic!("pending request must cancel") };
    assert_eq!((q.state.as_str(), q.cancelled_reason.as_deref(), q.cancelled_by.as_deref()), ("cancelled", Some("moot"), Some("human")));
    let at = q.cancelled_at.as_deref().unwrap();
    assert!(at.ends_with('Z') && at.len() == 24, "the store stamps the time itself, in the one ISO format: {at}");
    assert_eq!(cancel(&conn, "p", None, CancelledBy::Human).unwrap(), Transition::Already("cancelled".into()));
    assert_eq!(cancel(&conn, "a", None, CancelledBy::Human).unwrap(), Transition::Already("answered".into()));
    assert_eq!(cancel(&conn, "nope", None, CancelledBy::Human).unwrap(), Transition::Missing);
}

#[tokio::test]
async fn racing_cancels_of_one_request_have_exactly_one_winner_and_the_rest_name_cancelled() {
    let (store, _home) = booted("cancel-race").await;
    seed_store(&store, "q", &[]).await;
    let outcomes = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.question_cancel("q".into(), None, CancelledBy::Human).await.unwrap()
        }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| matches!(o, Transition::Done(_))).count(), 1);
    assert_eq!(outcomes.iter().filter(|o| **o == Transition::Already("cancelled".into())).count(), 7);
}

#[tokio::test]
async fn the_cancel_split_into_check_then_write_is_won_by_every_racer() {
    let (store, _home) = booted("cancel-split").await;
    seed_store(&store, "q", &[]).await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let pending = store.question_get("q".into()).await.unwrap().is_some_and(|q| q.state == "pending");
            gate.wait().await;
            pending && store.call(|c| Ok(c.execute("UPDATE questions SET state = 'cancelled' WHERE id = 'q'", [])? == 1)).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 8);
}

#[test]
fn amend_edits_only_the_given_fields_of_a_pending_request() {
    let conn = mem();
    seed(&conn, "q", &[("title", "t"), ("body", "b"), ("options_json", "[\"a\",\"b\"]")]);
    seed(&conn, "done", &[("state", "answered")]);
    let Transition::Done(q) = amend(&conn, "q", &Amend { title: Some("T2".into()), ..Amend::default() }).unwrap() else { panic!() };
    assert_eq!((q.title.as_str(), q.body.as_str(), q.options_json.as_deref()), ("T2", "b", Some("[\"a\",\"b\"]")));
    let Transition::Done(q) = amend(&conn, "q", &Amend { options: Some(Some(vec!["x".into(), "y".into()])), ..Amend::default() }).unwrap()
    else {
        panic!()
    };
    assert_eq!(q.options_json.as_deref(), Some("[\"x\",\"y\"]"), "a list is stored as compact JSON");
    for cleared in [Some(None), Some(Some(Vec::new()))] {
        let Transition::Done(q) = amend(&conn, "q", &Amend { options: cleared, ..Amend::default() }).unwrap() else { panic!() };
        assert_eq!(q.options_json, None, "an explicit null and an empty list both clear it to NULL");
        amend(&conn, "q", &Amend { options: Some(Some(vec!["x".into()])), ..Amend::default() }).unwrap();
    }
    let kept = amend(&conn, "q", &Amend::default()).unwrap();
    assert!(matches!(kept, Transition::Done(q) if q.options_json.as_deref() == Some("[\"x\"]")), "an omitted list keeps the stored one");
    assert_eq!(amend(&conn, "done", &Amend::default()).unwrap(), Transition::Already("answered".into()));
    assert_eq!(amend(&conn, "nope", &Amend::default()).unwrap(), Transition::Missing);
}

#[tokio::test]
async fn racing_escalations_of_one_request_have_exactly_one_winner() {
    let (store, _home) = booted("escalate-race").await;
    seed_store(&store, "q", &[]).await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.question_mark_escalated("q".into(), AT.into()).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 1);
}

#[tokio::test]
async fn the_escalation_split_into_check_then_stamp_is_won_by_every_racer() {
    let (store, _home) = booted("escalate-split").await;
    seed_store(&store, "q", &[]).await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let fresh = store.question_get("q".into()).await.unwrap().is_some_and(|q| q.escalated_at.is_none());
            gate.wait().await;
            fresh && store.call(|c| Ok(c.execute("UPDATE questions SET escalated_at = 'x' WHERE id = 'q'", [])? == 1)).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|w| **w).count(), 8);
}

#[test]
fn escalation_needs_a_pending_unescalated_request() {
    let conn = mem();
    seed(&conn, "p", &[]);
    seed(&conn, "a", &[("state", "answered")]);
    assert!(
        !mark_escalated(&conn, "a", AT).unwrap()
            && mark_escalated(&conn, "p", AT).unwrap()
            && !mark_escalated(&conn, "p", "later").unwrap()
    );
    assert_eq!(get(&conn, "p").unwrap().unwrap().escalated_at.as_deref(), Some(AT));
}

#[test]
fn a_snooze_does_not_touch_state_and_clears_with_none() {
    let conn = mem();
    seed(&conn, "q", &[("state", "answered")]);
    let q = acknowledge(&conn, "q", Some("2026-05-01T00:00:00.000Z")).unwrap().unwrap();
    assert_eq!((q.state.as_str(), q.acknowledged_until.as_deref()), ("answered", Some("2026-05-01T00:00:00.000Z")));
    assert_eq!(acknowledge(&conn, "q", None).unwrap().unwrap().acknowledged_until, None);
    assert_eq!(acknowledge(&conn, "nope", None).unwrap(), None);
}

#[test]
fn read_keeps_the_first_stamp_and_dismiss_touches_only_undismissed_notices() {
    let conn = mem();
    seed(&conn, "n1", &[("state", "notice")]);
    seed(&conn, "n2", &[("state", "notice"), ("dismissed_at", "before")]);
    seed(&conn, "p", &[]);
    let ids = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    assert_eq!(mark_read(&conn, &ids(&["n1", "p", "nope"]), "first").unwrap(), ["n1", "p"]);
    assert_eq!(mark_read(&conn, &ids(&["n1"]), "second").unwrap(), Vec::<String>::new());
    assert_eq!(get(&conn, "n1").unwrap().unwrap().read_at.as_deref(), Some("first"));
    assert_eq!(dismiss_notices(&conn, &ids(&["n1", "n2", "p", "nope"]), AT).unwrap(), ["n1"]);
    assert_eq!(state(&conn, "p"), "pending");
    assert_eq!(get(&conn, "n2").unwrap().unwrap().dismissed_at.as_deref(), Some("before"));
    assert_eq!(mark_read(&conn, &[], AT).unwrap(), Vec::<String>::new());
}

#[tokio::test]
async fn racing_dismissals_of_one_notice_stamp_it_once() {
    let (store, _home) = booted("dismiss-race").await;
    seed_store(&store, "n", &[("state", "notice")]).await;
    let stamped = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.questions_dismiss_notices(vec!["n".into()], AT.into()).await.unwrap().len()
        }
    })
    .await;
    assert_eq!(stamped.iter().sum::<usize>(), 1);
}
