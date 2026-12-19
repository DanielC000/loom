use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, count, insert_row, mem, race};

const N: usize = 12;

fn fresh(outcome: Suggested) -> PresetPromptSuggestion {
    match outcome {
        Suggested::Fresh(s) => s,
        other => panic!("expected a fresh suggestion, got {other:?}"),
    }
}

fn seed_preset(conn: &Connection, id: &str, prompt: &str, position: &str) {
    insert_row(conn, "preset_prompts", &[("id", id), ("prompt", prompt), ("position", position)]);
}

fn seed_suggestion(conn: &Connection, id: &str, prompt: &str, status: &str) {
    insert_row(conn, "preset_prompt_suggestions", &[("id", id), ("prompt", prompt), ("status", status)]);
}

fn positions(presets: &[PresetPrompt]) -> Vec<f64> {
    presets.iter().map(|p| p.position.0).collect()
}

#[test]
fn a_new_preset_goes_at_the_end_and_the_first_is_zero() {
    let conn = mem();
    let a = create(&conn, "A", "pa").unwrap();
    let b = create(&conn, "B", "pb").unwrap();
    assert_eq!((a.position, b.position), (JsNumber(0.0), JsNumber(1.0)));
    assert_eq!((a.label.as_str(), a.prompt.as_str()), ("A", "pa"));
    assert_eq!(a.created_at, a.updated_at);
    assert_eq!(list(&conn).unwrap(), vec![a.clone(), b.clone()]);
    assert_eq!(get(&conn, &a.id).unwrap(), Some(a.clone()));
    assert_eq!(get(&conn, "nope").unwrap(), None);
    delete(&conn, &a.id).unwrap();
    delete(&conn, &b.id).unwrap();
    assert_eq!(create(&conn, "C", "pc").unwrap().position, JsNumber(0.0));
}

#[test]
fn the_next_position_is_the_highest_plus_one_whatever_the_gaps_and_fractions() {
    let conn = mem();
    seed_preset(&conn, "far", "p1", "7");
    assert_eq!(create(&conn, "A", "pa").unwrap().position, JsNumber(8.0));
    update(&conn, "far", PresetPatch { position: Some(1.5), ..PresetPatch::default() }).unwrap();
    update(&conn, &list(&conn).unwrap()[1].id, PresetPatch { position: Some(2.0), ..PresetPatch::default() }).unwrap();
    assert_eq!(create(&conn, "B", "pb").unwrap().position, JsNumber(3.0));
}

#[test]
fn deleting_a_preset_leaves_the_other_positions_alone() {
    let conn = mem();
    let [a, b, c] = ["a", "b", "c"].map(|n| create(&conn, n, n).unwrap());
    delete(&conn, &a.id).unwrap();
    delete(&conn, &a.id).unwrap();
    assert_eq!(positions(&list(&conn).unwrap()), vec![1.0, 2.0]);
    assert_eq!(create(&conn, "d", "d").unwrap().position, JsNumber(3.0));
    assert_eq!(get(&conn, &b.id).unwrap().map(|p| p.position), Some(JsNumber(1.0)));
    assert_eq!(get(&conn, &c.id).unwrap().map(|p| p.position), Some(JsNumber(2.0)));
}

#[test]
fn presets_list_by_position_then_insertion_order() {
    let conn = mem();
    seed_preset(&conn, "z-first", "p1", "2");
    seed_preset(&conn, "a-second", "p2", "2");
    seed_preset(&conn, "low", "p3", "-1");
    let ids: Vec<String> = list(&conn).unwrap().into_iter().map(|p| p.id).collect();
    assert_eq!(ids, ["low", "z-first", "a-second"]);
}

#[test]
fn an_update_writes_only_the_given_fields_and_an_empty_patch_writes_nothing() {
    let conn = mem();
    insert_row(
        &conn,
        "preset_prompts",
        &[("id", "p"), ("label", "L"), ("prompt", "P"), ("position", "1"), ("created_at", "old"), ("updated_at", "old")],
    );
    update(&conn, "p", PresetPatch::default()).unwrap();
    assert_eq!(get(&conn, "p").unwrap().map(|p| p.updated_at), Some("old".into()));
    update(&conn, "p", PresetPatch { label: Some("L2".into()), ..PresetPatch::default() }).unwrap();
    let after = get(&conn, "p").unwrap().unwrap();
    assert_eq!((after.label.as_str(), after.prompt.as_str(), after.position, after.created_at.as_str()), ("L2", "P", JsNumber(1.0), "old"));
    assert_ne!(after.updated_at, "old");
    update(&conn, "p", PresetPatch { prompt: Some("P2".into()), position: Some(-3.0), ..PresetPatch::default() }).unwrap();
    let after = get(&conn, "p").unwrap().unwrap();
    assert_eq!((after.label.as_str(), after.prompt.as_str(), after.position), ("L2", "P2", JsNumber(-3.0)));
    update(&conn, "missing", PresetPatch { label: Some("x".into()), ..PresetPatch::default() }).unwrap();
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM preset_prompts"), 1);
}

#[test]
fn a_prompt_already_a_preset_is_deduped_with_the_preset_reason() {
    let conn = mem();
    create(&conn, "A", "hello").unwrap();
    let outcome = suggest(&conn, "L", "hello", None).unwrap();
    assert_eq!(outcome, Suggested::Deduped { reason: "a preset prompt with this text already exists" });
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM preset_prompt_suggestions"), 0);
}

#[test]
fn a_prompt_already_suggested_in_any_status_is_deduped_with_the_suggestion_reason() {
    for status in ["pending", "adopted", "dismissed"] {
        let conn = mem();
        seed_suggestion(&conn, "s", "hello", status);
        let outcome = suggest(&conn, "L", "hello", None).unwrap();
        assert_eq!(outcome, Suggested::Deduped { reason: "this prompt has already been suggested" }, "{status}");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM preset_prompt_suggestions"), 1, "{status}");
    }
}

#[test]
fn the_preset_reason_wins_when_both_sources_match() {
    let conn = mem();
    create(&conn, "A", "hello").unwrap();
    seed_suggestion(&conn, "s", "hello", "pending");
    assert_eq!(suggest(&conn, "L", "hello", None).unwrap(), Suggested::Deduped { reason: DEDUPED_BY_PRESET });
}

#[test]
fn the_incoming_prompt_is_trimmed_like_javascript_and_the_stored_one_like_sqlite() {
    let conn = mem();
    create(&conn, "A", "hello").unwrap();
    for padded in ["  hello  ", "\n\thello\r\n", "\u{feff}hello\u{a0}", "\u{2028}hello\u{3000}"] {
        assert_eq!(suggest(&conn, "L", padded, None).unwrap(), Suggested::Deduped { reason: DEDUPED_BY_PRESET }, "{padded:?}");
    }
    let next_line_is_not_js_space = fresh(suggest(&conn, "L", "\u{85}hello", None).unwrap());
    assert_eq!(next_line_is_not_js_space.prompt, "\u{85}hello");

    let spaces = mem();
    seed_preset(&spaces, "p", "  hello  ", "0");
    assert_eq!(suggest(&spaces, "L", "hello", None).unwrap(), Suggested::Deduped { reason: DEDUPED_BY_PRESET });
    let newline = mem();
    seed_preset(&newline, "p", "hello\n", "0");
    assert!(
        matches!(suggest(&newline, "L", "hello", None).unwrap(), Suggested::Fresh(_)),
        "TS parity: SQLite TRIM strips spaces only, so a stored prompt with a trailing newline never matches"
    );
}

#[test]
fn a_fresh_suggestion_is_pending_keeps_its_text_untrimmed_and_goes_after_every_status() {
    let conn = mem();
    seed_suggestion(&conn, "old", "adopted text", "adopted");
    let first = fresh(suggest(&conn, "L1", "  first  ", Some("why")).unwrap());
    let second = fresh(suggest(&conn, "L2", "second", None).unwrap());
    assert_eq!((first.position, second.position), (JsNumber(1.0), JsNumber(2.0)));
    assert_eq!(
        (first.status.clone(), first.prompt.as_str(), first.rationale.as_deref()),
        (SuggestionStatus::Pending, "  first  ", Some("why"))
    );
    assert_eq!(second.rationale, None);
    assert_eq!(first.created_at, first.updated_at);
    assert_eq!(list_suggestions(&conn).unwrap(), vec![first.clone(), second]);
    assert_eq!(get_suggestion(&conn, "old").unwrap().map(|s| s.status), Some(SuggestionStatus::Adopted));
    assert_eq!(get_suggestion(&conn, "nope").unwrap(), None);
}

#[test]
fn adopting_mints_a_preset_at_the_end_marks_the_suggestion_adopted_and_keeps_it_for_the_dedupe() {
    let conn = mem();
    seed_preset(&conn, "existing", "other", "4");
    let s = fresh(suggest(&conn, "Label", "  Prompt text  ", Some("why")).unwrap());
    let Adopt::Adopted(made) = adopt(&conn, &s.id).unwrap() else { panic!("adopt did not adopt") };
    assert_eq!((made.label.as_str(), made.prompt.as_str(), made.position), ("Label", "  Prompt text  ", JsNumber(5.0)));
    assert_eq!(get(&conn, &made.id).unwrap(), Some(made));
    let kept = get_suggestion(&conn, &s.id).unwrap().unwrap();
    assert_eq!(kept.status, SuggestionStatus::Adopted);
    assert!(list_suggestions(&conn).unwrap().is_empty());
    assert_eq!(suggest(&conn, "L", "Prompt text", None).unwrap(), Suggested::Deduped { reason: DEDUPED_BY_PRESET });
}

#[test]
fn adopting_or_dismissing_a_suggestion_that_is_not_pending_names_its_status_and_changes_nothing() {
    let conn = mem();
    let adopted = fresh(suggest(&conn, "L", "one", None).unwrap());
    let dismissed = fresh(suggest(&conn, "L", "two", None).unwrap());
    assert!(matches!(adopt(&conn, &adopted.id).unwrap(), Adopt::Adopted(_)));
    assert_eq!(dismiss(&conn, &dismissed.id).unwrap(), Dismiss::Done);
    let presets_before = count(&conn, "SELECT COUNT(*) FROM preset_prompts");
    assert_eq!(adopt(&conn, &adopted.id).unwrap(), Adopt::NotPending(SuggestionStatus::Adopted));
    assert_eq!(adopt(&conn, &dismissed.id).unwrap(), Adopt::NotPending(SuggestionStatus::Dismissed));
    assert_eq!(dismiss(&conn, &adopted.id).unwrap(), Dismiss::NotPending(SuggestionStatus::Adopted));
    assert_eq!(dismiss(&conn, &dismissed.id).unwrap(), Dismiss::NotPending(SuggestionStatus::Dismissed));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM preset_prompts"), presets_before);
    assert_eq!(get_suggestion(&conn, &adopted.id).unwrap().map(|s| s.status), Some(SuggestionStatus::Adopted));
    assert_eq!(get_suggestion(&conn, &dismissed.id).unwrap().map(|s| s.status), Some(SuggestionStatus::Dismissed));
    assert_eq!(adopt(&conn, "nope").unwrap(), Adopt::NotFound);
    assert_eq!(dismiss(&conn, "nope").unwrap(), Dismiss::NotFound);
}

#[test]
fn dismissing_keeps_the_row_for_the_dedupe_and_mints_no_preset() {
    let conn = mem();
    let s = fresh(suggest(&conn, "L", "text", None).unwrap());
    assert_eq!(dismiss(&conn, &s.id).unwrap(), Dismiss::Done);
    assert_eq!(get_suggestion(&conn, &s.id).unwrap().map(|s| s.status), Some(SuggestionStatus::Dismissed));
    assert!(list_suggestions(&conn).unwrap().is_empty());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM preset_prompts"), 0);
    assert_eq!(suggest(&conn, "L", "text", None).unwrap(), Suggested::Deduped { reason: DEDUPED_BY_SUGGESTION });
}

#[test]
fn a_failure_after_the_claim_leaves_the_suggestion_pending_and_no_preset() {
    let conn = mem();
    let s = fresh(suggest(&conn, "L", "text", None).unwrap());
    conn.execute_batch("CREATE TRIGGER no_presets BEFORE INSERT ON preset_prompts BEGIN SELECT RAISE(ABORT, 'boom'); END").unwrap();
    assert!(adopt(&conn, &s.id).is_err());
    assert_eq!(get_suggestion(&conn, &s.id).unwrap().map(|s| s.status), Some(SuggestionStatus::Pending));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM preset_prompts"), 0);
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("presets-api").await;
    let made = store.preset_create("A".into(), "pa".into()).await.unwrap();
    store.preset_update(made.id.clone(), PresetPatch { label: Some("A2".into()), ..PresetPatch::default() }).await.unwrap();
    assert_eq!(store.preset_get(made.id.clone()).await.unwrap().map(|p| p.label), Some("A2".into()));
    assert_eq!(store.preset_list().await.unwrap().len(), 1);
    let s = fresh(store.suggestion_suggest("L".into(), "text".into(), None).await.unwrap());
    assert_eq!(store.suggestion_get(s.id.clone()).await.unwrap(), Some(s.clone()));
    assert_eq!(store.suggestion_list().await.unwrap(), vec![s.clone()]);
    assert!(matches!(store.suggestion_adopt(s.id.clone()).await.unwrap(), Adopt::Adopted(_)));
    assert_eq!(store.suggestion_dismiss(s.id).await.unwrap(), Dismiss::NotPending(SuggestionStatus::Adopted));
    store.preset_delete(made.id).await.unwrap();
    assert_eq!(store.preset_list().await.unwrap().len(), 1);
}

/// Atomicity: of N racing suggestions of one prompt, one is stored and the rest are deduped.
#[tokio::test]
async fn racing_suggestions_of_one_prompt_have_exactly_one_fresh_and_the_rest_deduped() {
    let (store, _home) = booted("presets-suggest").await;
    let outcomes = race(N, |i| {
        let s = store.clone();
        async move { s.suggestion_suggest(format!("L{i}"), "same".into(), None).await.unwrap() }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| matches!(o, Suggested::Fresh(_))).count(), 1);
    assert_eq!(outcomes.iter().filter(|o| **o == Suggested::Deduped { reason: DEDUPED_BY_SUGGESTION }).count(), N - 1);
    assert_eq!(store.suggestion_list().await.unwrap().len(), 1);
}

/// The TS shape, a check in one call and the insert in another, run as two phases so the interleave does not depend on
/// scheduling: every racer passes the check, then every racer inserts.
#[tokio::test]
async fn the_split_check_then_insert_of_a_suggestion_stores_one_row_per_racer() {
    let (store, _home) = booted("presets-suggest-split").await;
    let checks = race(N, |_| {
        let s = store.clone();
        async move { s.call(|c| duplicate_of(c, "same")).await.unwrap() }
    })
    .await;
    assert!(checks.iter().all(Option::is_none));
    race(N, |_| {
        let s = store.clone();
        async move { s.call(|c| insert_suggestion(c, "L", "same", None)).await.unwrap() }
    })
    .await;
    assert_eq!(store.suggestion_list().await.unwrap().len(), N);
}

/// Atomicity: of N racing adopts of one suggestion, one adopts, the rest see it adopted, and one preset exists.
#[tokio::test]
async fn racing_adopts_have_exactly_one_winner_and_one_preset() {
    let (store, _home) = booted("presets-adopt").await;
    let s = fresh(store.suggestion_suggest("L".into(), "text".into(), None).await.unwrap());
    let outcomes = race(N, |_| {
        let (store, id) = (store.clone(), s.id.clone());
        async move { store.suggestion_adopt(id).await.unwrap() }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| matches!(o, Adopt::Adopted(_))).count(), 1);
    assert_eq!(outcomes.iter().filter(|o| **o == Adopt::NotPending(SuggestionStatus::Adopted)).count(), N - 1);
    assert_eq!(store.preset_list().await.unwrap().len(), 1);
}

/// Split: every racer reads the suggestion as pending, then every racer writes, so each one mints a preset.
#[tokio::test]
async fn the_split_read_then_write_of_an_adopt_mints_a_preset_per_racer() {
    let (store, _home) = booted("presets-adopt-split").await;
    let s = fresh(store.suggestion_suggest("L".into(), "text".into(), None).await.unwrap());
    let gate = barrier(N);
    let adopted = race(N, |_| {
        let (store, id, gate) = (store.clone(), s.id.clone(), gate.clone());
        async move {
            let pending = store.suggestion_get(id.clone()).await.unwrap().map(|s| s.status) == Some(SuggestionStatus::Pending);
            gate.wait().await;
            if pending {
                store
                    .call(move |c| {
                        c.execute("UPDATE preset_prompt_suggestions SET status = 'adopted' WHERE id = ?", [&id])?;
                        create(c, "L", "text")
                    })
                    .await
                    .unwrap();
            }
            pending
        }
    })
    .await;
    assert!(adopted.iter().all(|pending| *pending), "every racer's check passed");
    assert_eq!(store.preset_list().await.unwrap().len(), N);
}

/// Atomicity: of N racing dismissals of one suggestion, one is done and the rest see it dismissed.
#[tokio::test]
async fn racing_dismissals_have_exactly_one_winner() {
    let (store, _home) = booted("presets-dismiss").await;
    let s = fresh(store.suggestion_suggest("L".into(), "text".into(), None).await.unwrap());
    let outcomes = race(N, |_| {
        let (store, id) = (store.clone(), s.id.clone());
        async move { store.suggestion_dismiss(id).await.unwrap() }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| **o == Dismiss::Done).count(), 1);
    assert_eq!(outcomes.iter().filter(|o| **o == Dismiss::NotPending(SuggestionStatus::Dismissed)).count(), N - 1);
}

/// Split: every racer reads the suggestion as pending, then every racer dismisses it, and each is told it was done.
#[tokio::test]
async fn the_split_read_then_write_of_a_dismissal_reports_done_to_every_racer() {
    let (store, _home) = booted("presets-dismiss-split").await;
    let s = fresh(store.suggestion_suggest("L".into(), "text".into(), None).await.unwrap());
    let gate = barrier(N);
    let outcomes = race(N, |_| {
        let (store, id, gate) = (store.clone(), s.id.clone(), gate.clone());
        async move {
            let pending = store.suggestion_get(id.clone()).await.unwrap().map(|s| s.status) == Some(SuggestionStatus::Pending);
            gate.wait().await;
            if !pending {
                return None;
            }
            let changed = store
                .call(move |c| Ok(c.execute("UPDATE preset_prompt_suggestions SET status = 'dismissed' WHERE id = ?", [&id])?))
                .await
                .unwrap();
            Some(changed)
        }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| **o == Some(1)).count(), N, "every racer saw it pending and was told it dismissed it");
}

/// Atomicity: adopts and dismissals racing for one suggestion have exactly one winner between them.
#[tokio::test]
async fn adopts_and_dismissals_racing_for_one_suggestion_have_one_winner_between_them() {
    let (store, _home) = booted("presets-mixed").await;
    let s = fresh(store.suggestion_suggest("L".into(), "text".into(), None).await.unwrap());
    let wins = race(N, |i| {
        let (store, id) = (store.clone(), s.id.clone());
        async move {
            if i % 2 == 0 {
                matches!(store.suggestion_adopt(id).await.unwrap(), Adopt::Adopted(_))
            } else {
                store.suggestion_dismiss(id).await.unwrap() == Dismiss::Done
            }
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|won| **won).count(), 1);
    let presets = store.preset_list().await.unwrap().len();
    let adopted = store.suggestion_get(s.id).await.unwrap().map(|s| s.status) == Some(SuggestionStatus::Adopted);
    assert_eq!(presets, usize::from(adopted));
}

/// Atomicity: N racing creates take N distinct positions, 0 to N-1. TS cannot race here (one thread); the one-statement
/// insert keeps that.
#[tokio::test]
async fn racing_creates_take_distinct_positions() {
    let (store, _home) = booted("presets-create").await;
    race(N, |i| {
        let s = store.clone();
        async move { s.preset_create(format!("L{i}"), format!("p{i}")).await.unwrap() }
    })
    .await;
    let mut found = positions(&store.preset_list().await.unwrap());
    found.sort_by(f64::total_cmp);
    assert_eq!(found, (0..N).map(|n| n as f64).collect::<Vec<_>>());
}

/// Split: every racer reads the highest position, then every racer inserts one past it, so all take the same position.
#[tokio::test]
async fn the_split_read_then_insert_of_a_create_repeats_one_position() {
    let (store, _home) = booted("presets-create-split").await;
    let gate = barrier(N);
    let reads = race(N, |i| {
        let (s, gate) = (store.clone(), gate.clone());
        async move {
            let max = s
                .call(|c| Ok(c.query_row("SELECT COALESCE(MAX(position), -1) FROM preset_prompts", [], |r| r.get::<_, f64>(0))?))
                .await
                .unwrap();
            gate.wait().await;
            s.call(move |c| {
                c.execute(
                    "INSERT INTO preset_prompts (id, label, prompt, position, created_at, updated_at) VALUES (?1, 'L', 'p', ?2, 't', 't')",
                    rusqlite::params![format!("id{i}"), max + 1.0],
                )?;
                Ok(())
            })
            .await
            .unwrap();
            max
        }
    })
    .await;
    assert!(reads.iter().all(|max| *max == -1.0), "every racer read the same highest position");
    let found = positions(&store.preset_list().await.unwrap());
    assert_eq!(found.len(), N);
    assert!(found.iter().all(|p| *p == 0.0));
}

/// Atomicity: N racing suggestions of distinct prompts take N distinct positions.
#[tokio::test]
async fn racing_suggestions_of_distinct_prompts_take_distinct_positions() {
    let (store, _home) = booted("presets-suggest-positions").await;
    race(N, |i| {
        let s = store.clone();
        async move { s.suggestion_suggest("L".into(), format!("prompt {i}"), None).await.unwrap() }
    })
    .await;
    let mut found: Vec<f64> = store.suggestion_list().await.unwrap().iter().map(|s| s.position.0).collect();
    found.sort_by(f64::total_cmp);
    assert_eq!(found, (0..N).map(|n| n as f64).collect::<Vec<_>>());
}
