use super::*;
use crate::testing::{booted, insert_project, mem, race};

const P: &str = "p1";

fn conn_with_project() -> Connection {
    let conn = mem();
    insert_project(&conn, P);
    insert_project(&conn, "p2");
    conn
}

fn note(key: &str, text: &str) -> MemoryInput {
    MemoryInput { key: key.into(), text: text.into(), ..MemoryInput::default() }
}

fn write(conn: &Connection, input: &MemoryInput, base: Option<i64>) -> MemoryWrite {
    write_checked(conn, P, input, 0, base).unwrap()
}

fn written(w: MemoryWrite) -> ProjectMemoryEntry {
    match w {
        MemoryWrite::Written(e) => e,
        other => panic!("expected a write, got {other:?}"),
    }
}

fn keys(entries: Vec<ProjectMemoryEntry>) -> Vec<String> {
    entries.into_iter().map(|e| e.key).collect()
}

#[test]
fn a_new_note_starts_at_version_one_with_the_create_defaults() {
    let conn = conn_with_project();
    let e = written(write(&conn, &note("k", "hello world"), None));
    assert_eq!((e.version, e.pinned, e.title.as_str(), e.retrieval_count), (1, false, "", 0));
    assert_eq!((e.tags, e.request_ids, e.trigger_glob, e.expires_at, e.last_retrieved_at), (vec![], None, None, None, None));
}

#[test]
fn an_update_bumps_the_version_and_an_omitted_field_survives() {
    let conn = conn_with_project();
    let first = MemoryInput {
        title: Some("T".into()),
        pinned: Some(true),
        tags: Some(vec!["a".into()]),
        request_ids: Some(vec!["r1".into()]),
        trigger_glob: Some("src/**".into()),
        expires_at: Some("2999-01-01T00:00:00.000Z".into()),
        ..note("k", "one")
    };
    written(write(&conn, &first, None));
    let e = written(write(&conn, &note("k", "two"), Some(1)));
    assert_eq!((e.version, e.text.as_str(), e.title.as_str(), e.pinned), (2, "two", "T", true));
    assert_eq!((e.tags, e.request_ids), (vec!["a".to_owned()], Some(vec!["r1".to_owned()])));
    assert_eq!((e.trigger_glob.as_deref(), e.expires_at.as_deref()), (Some("src/**"), Some("2999-01-01T00:00:00.000Z")));
}

#[test]
fn an_explicit_empty_value_clears_a_field() {
    let conn = conn_with_project();
    let first = MemoryInput {
        title: Some("T".into()),
        pinned: Some(true),
        tags: Some(vec!["a".into()]),
        trigger_glob: Some("x".into()),
        ..note("k", "one")
    };
    written(write(&conn, &first, None));
    let clear = MemoryInput {
        title: Some(String::new()),
        pinned: Some(false),
        tags: Some(vec![]),
        trigger_glob: Some(String::new()),
        ..note("k", "one")
    };
    let e = written(write(&conn, &clear, Some(1)));
    assert_eq!((e.title.as_str(), e.pinned, e.tags, e.trigger_glob), ("", false, vec![], None));
}

/// TS `upsertProjectMemoryChecked` outcomes (card a5f98bb4, 42e9caf9).
#[test]
fn the_version_gate_has_four_outcomes() {
    let conn = conn_with_project();
    assert_eq!(write(&conn, &note("k", "a"), Some(3)), MemoryWrite::NotFound);
    assert_eq!(get_by_key(&conn, P, "k").unwrap(), None);
    let v1 = written(write(&conn, &note("k", "a"), None));
    let MemoryWrite::VersionConflict { current } = write(&conn, &note("k", "b"), None) else {
        panic!("no base on an existing key must conflict")
    };
    assert_eq!(current, v1);
    let MemoryWrite::VersionConflict { current } = write(&conn, &note("k", "b"), Some(9)) else { panic!("a stale base must conflict") };
    assert_eq!(current.version, 1);
    assert_eq!(written(write(&conn, &note("k", "b"), Some(1))).version, 2);
}

/// TS card ea5fb00a: control bytes are refused in every free-text field, nothing is written.
#[test]
fn a_control_byte_is_rejected_by_field_and_nothing_is_written() {
    let conn = conn_with_project();
    let cases = [
        (MemoryInput { title: Some("a\u{1b}b".into()), ..note("k", "x") }, "title", ByteClass::Esc, 1),
        (note("k", "ok\u{0}"), "text", ByteClass::C0, 2),
        (MemoryInput { tags: Some(vec!["fine".into(), "t\u{85}".into()]), ..note("k", "x") }, "tags", ByteClass::C1, 1),
        (MemoryInput { request_ids: Some(vec!["\u{7}".into()]), ..note("k", "x") }, "requestIds", ByteClass::C0, 0),
        (MemoryInput { trigger_glob: Some("\u{1}".into()), ..note("k", "x") }, "triggerGlob", ByteClass::C0, 0),
        (MemoryInput { expires_at: Some("\u{1}".into()), ..note("k", "x") }, "expiresAt", ByteClass::C0, 0),
        (note("k\u{1b}", "x"), "key", ByteClass::Esc, 1),
    ];
    for (input, field, class, index) in cases {
        let MemoryWrite::Rejected(r) = write(&conn, &input, None) else { panic!("{field} was not rejected") };
        assert_eq!((r.field, r.class, r.index), (field, class, index));
        assert!(r.error.contains(&format!("\"{field}\"")) && !r.error.contains('\u{1b}'));
    }
    assert!(list(&conn, P).unwrap().is_empty());
    written(write(&conn, &note("k", "tab\tnewline\nreturn\r"), None));
}

#[test]
fn history_is_written_only_when_the_text_changes_and_forgetting_purges_it() {
    let conn = conn_with_project();
    written(write(&conn, &note("k", "v1"), None));
    written(write(&conn, &MemoryInput { title: Some("t".into()), ..note("k", "v1") }, Some(1)));
    assert!(history(&conn, P, "k", 50).unwrap().is_empty());
    written(write(&conn, &note("k", "v2"), Some(2)));
    let rows = history(&conn, P, "k", 50).unwrap();
    assert_eq!((rows.len(), rows[0].version, rows[0].old_text.as_str(), rows[0].new_text.as_str()), (1, 3, "v1", "v2"));
    assert!(forget(&conn, P, "k").unwrap());
    assert!(!forget(&conn, P, "k").unwrap());
    assert!(history(&conn, P, "k", 50).unwrap().is_empty());
    assert_eq!(written(write(&conn, &note("k", "again"), None)).version, 1);
}

#[test]
fn history_keeps_the_newest_fifty_rows_per_key() {
    let conn = conn_with_project();
    written(write(&conn, &note("k", "t0"), None));
    for v in 1..=55 {
        written(write(&conn, &note("k", &format!("t{v}")), Some(v)));
    }
    let rows = history(&conn, P, "k", 1000).unwrap();
    assert_eq!(rows.len(), 50);
    assert_eq!(rows[0].new_text, "t55");
    assert_eq!(rows[49].version, 7);
}

#[test]
fn notes_of_another_project_are_invisible() {
    let conn = conn_with_project();
    written(write(&conn, &note("k", "mine"), None));
    assert_eq!(get_by_key(&conn, "p2", "k").unwrap(), None);
    assert!(list(&conn, "p2").unwrap().is_empty() && list_keys(&conn, "p2").unwrap().is_empty());
    assert!(!forget(&conn, "p2", "k").unwrap());
    assert_eq!(list_keys(&conn, P).unwrap(), ["k"]);
}

fn fill(conn: &Connection, keys: &[&str], max_notes: i64) {
    for key in keys {
        written(write_checked(conn, P, &note(key, &format!("text of {key}")), max_notes, None).unwrap());
    }
}

fn stamp(conn: &Connection, key: &str, last_retrieved: Option<&str>, created: &str) {
    conn.execute(
        "UPDATE project_memory SET last_retrieved_at = ?, created_at = ? WHERE project_id = ? AND key = ?",
        params![last_retrieved, created, P, key],
    )
    .unwrap();
}

/// TS eviction order (card ec0be17e): never-retrieved first (oldest created first), then least recently retrieved.
#[test]
fn eviction_removes_never_retrieved_oldest_first_then_the_least_recently_retrieved() {
    let conn = conn_with_project();
    fill(&conn, &["old-never", "new-never", "retrieved-early", "retrieved-late"], 0);
    stamp(&conn, "old-never", None, "2026-01-01T00:00:00.000Z");
    stamp(&conn, "new-never", None, "2026-02-01T00:00:00.000Z");
    stamp(&conn, "retrieved-early", Some("2026-03-01T00:00:00.000Z"), "2025-01-01T00:00:00.000Z");
    stamp(&conn, "retrieved-late", Some("2026-04-01T00:00:00.000Z"), "2025-01-01T00:00:00.000Z");
    assert_eq!(eviction_rank(&conn, P, "old-never").unwrap(), Some((0, 4)));
    assert_eq!(eviction_rank(&conn, P, "retrieved-late").unwrap(), Some((3, 4)));
    written(write_checked(&conn, P, &note("fresh", "x"), 3, None).unwrap());
    let mut left = list_keys(&conn, P).unwrap();
    left.sort();
    assert_eq!(left, ["fresh", "retrieved-early", "retrieved-late"]);
}

#[test]
fn eviction_never_removes_pinned_or_the_row_just_written_and_a_zero_cap_disables_it() {
    let conn = conn_with_project();
    written(write_checked(&conn, P, &MemoryInput { pinned: Some(true), ..note("pin-a", "a") }, 1, None).unwrap());
    written(write_checked(&conn, P, &MemoryInput { pinned: Some(true), ..note("pin-b", "b") }, 1, None).unwrap());
    written(write_checked(&conn, P, &note("only", "o"), 1, None).unwrap());
    written(write_checked(&conn, P, &note("newest", "n"), 1, None).unwrap());
    let mut left = list_keys(&conn, P).unwrap();
    left.sort();
    assert_eq!(left, ["newest", "pin-a", "pin-b"]);
    assert_eq!(eviction_rank(&conn, P, "pin-a").unwrap(), None);
    assert_eq!(eviction_rank(&conn, P, "nope").unwrap(), None);
    fill(&conn, &["u1", "u2", "u3"], 0);
    assert_eq!(list_keys(&conn, P).unwrap().len(), 6);
}

#[test]
fn pinned_notes_skip_the_expired_and_come_newest_first() {
    let conn = conn_with_project();
    let pin =
        |key: &str, expires: Option<&str>| MemoryInput { pinned: Some(true), expires_at: expires.map(String::from), ..note(key, key) };
    written(write(&conn, &pin("live", None), None));
    written(write(&conn, &pin("future", Some("2999-01-01T00:00:00.000Z")), None));
    written(write(&conn, &pin("expired", Some("2000-01-01T00:00:00.000Z")), None));
    written(write(&conn, &note("loose", "loose"), None));
    conn.execute("UPDATE project_memory SET updated_at = '2026-01-01T00:00:00.000Z' WHERE key = 'live'", []).unwrap();
    assert_eq!(keys(list_pinned(&conn, P).unwrap()), ["future", "live"]);
    assert_eq!(keys(list(&conn, P).unwrap()).last().map(String::as_str), Some("loose"));
}

#[test]
fn search_matches_title_and_text_and_follows_edits_and_deletes() {
    let conn = conn_with_project();
    written(write(&conn, &MemoryInput { title: Some("Gateway tokens".into()), ..note("a", "rotate the secrets nightly") }, None));
    written(write(&conn, &note("b", "unrelated gardening notes"), None));
    assert_eq!(keys(search(&conn, P, "how do I rotate secrets?", 5).unwrap()), ["a"]);
    assert_eq!(keys(search(&conn, P, "gateway", 5).unwrap()), ["a"]);
    written(write(&conn, &note("a", "now about databases"), Some(1)));
    assert!(search(&conn, P, "rotate secrets", 5).unwrap().is_empty());
    assert_eq!(keys(search(&conn, P, "databases", 5).unwrap()), ["a"]);
    forget(&conn, P, "a").unwrap();
    assert!(search(&conn, P, "databases", 5).unwrap().is_empty());
    assert!(search(&conn, "p2", "gardening", 5).unwrap().is_empty());
}

#[test]
fn search_survives_fts_syntax_in_the_query_and_an_empty_query() {
    let conn = conn_with_project();
    written(write(&conn, &note("a", "quote handling and hyphen-words"), None));
    for query in ["\"unbalanced", "AND OR NOT", "col:umn NEAR(", "hyphen-words \"quote\"", "", "ab", "  "] {
        assert!(search(&conn, P, query, 5).is_ok(), "{query}");
    }
    assert_eq!(keys(search(&conn, P, "\"hyphen-words\" AND (x", 5).unwrap()), ["a"]);
    assert!(search(&conn, P, "handling", 0).unwrap().is_empty());
}

/// TS cards aeec1880 and 57a91801: an ordinary pinned note rides the pinned tier only, a pinned note with a trigger glob
/// stays searchable, and an expired note is dropped in SQL so it cannot use up a result slot.
#[test]
fn search_excludes_ordinary_pinned_and_expired_notes_but_keeps_a_triggered_pinned_one() {
    let conn = conn_with_project();
    written(write(&conn, &MemoryInput { pinned: Some(true), ..note("pinned", "shared topic alpha") }, None));
    written(write(
        &conn,
        &MemoryInput { pinned: Some(true), trigger_glob: Some("src/**".into()), ..note("triggered", "shared topic beta") },
        None,
    ));
    written(write(
        &conn,
        &MemoryInput { expires_at: Some("2000-01-01T00:00:00.000Z".into()), ..note("expired", "shared topic gamma") },
        None,
    ));
    written(write(&conn, &note("plain", "shared topic delta"), None));
    let mut found = keys(search(&conn, P, "shared topic", 10).unwrap());
    found.sort();
    assert_eq!(found, ["plain", "triggered"]);
    assert_eq!(search(&conn, P, "shared topic", 1).unwrap().len(), 1);
}

#[test]
fn a_retrieval_touch_bumps_the_stamp_and_leaves_the_index_alone() {
    let conn = conn_with_project();
    let e = written(write(&conn, &note("a", "indexed words here"), None));
    touch_retrieved(&conn, std::slice::from_ref(&e.id)).unwrap();
    touch_retrieved(&conn, std::slice::from_ref(&e.id)).unwrap();
    touch_retrieved(&conn, &[]).unwrap();
    let after = get_by_key(&conn, P, "a").unwrap().unwrap();
    assert_eq!(after.retrieval_count, 2);
    assert!(after.last_retrieved_at.is_some());
    assert_eq!(after.version, 1);
    assert_eq!(keys(search(&conn, P, "indexed", 5).unwrap()), ["a"]);
    conn.execute("INSERT INTO project_memory_fts(project_memory_fts) VALUES ('integrity-check')", []).unwrap();
}

#[test]
fn the_near_duplicate_is_the_best_hit_with_its_token_coverage() {
    let conn = conn_with_project();
    written(write(
        &conn,
        &MemoryInput { title: Some("Deploy checklist".into()), ..note("deploy", "run the build then restart the daemon") },
        None,
    ));
    written(write(&conn, &note("other", "completely different gardening subject"), None));
    let hit = find_near_duplicate(&conn, P, "Deploy checklist", "run the build then restart the daemon", None).unwrap().unwrap();
    assert_eq!(hit.key, "deploy");
    assert!((hit.coverage - 1.0).abs() < f64::EPSILON && hit.score < 0.0);
    let partial = find_near_duplicate(&conn, P, "daemon", "unrelated filler words entirely", None).unwrap().unwrap();
    assert!(partial.coverage < 1.0);
    assert_eq!(find_near_duplicate(&conn, P, "Deploy checklist", "run the build then restart the daemon", Some("deploy")).unwrap(), None);
    assert_eq!(find_near_duplicate(&conn, P, "ab", "to be", None).unwrap(), None);
    assert_eq!(find_near_duplicate(&conn, "p2", "Deploy checklist", "run the build", None).unwrap(), None);
}

#[test]
fn tokens_follow_the_javascript_rules() {
    assert_eq!(tokens("Hello, hello WORLD! a bc d_e naïve 日本語"), ["hello", "world", "d_e", "naïve", "日本語"]);
    assert_eq!(tokens(&(0..40).map(|i| format!("word{i}")).collect::<Vec<_>>().join(" ")).len(), 32);
    assert_eq!(quote_tokens(&["a\"b".to_owned(), "cd".to_owned()]), "\"a\"\"b\" OR \"cd\"");
}

/// Expected values come from the TS tokenizer run in node v22.16.0:
/// `node -e 'const tok=t=>{const m=(t.match(/[\p{L}\p{N}_]+/gu)??[]).filter(x=>x.length>=3).slice(0,32);return [...new Set(m.map(x=>x.toLowerCase()))]}'`
/// over each sample below. Review finding: a combining mark is not a letter in JavaScript.
#[test]
fn tokens_match_the_javascript_tokenizer_on_marks_cjk_and_numbers() {
    let cases: [(&str, &[&str]); 5] = [
        ("हिन्दी नमस्ते दुनिया", &["नमस"]),
        ("café naïve école résumé ṩtop", &["café", "nai", "cole", "sume", "ṩtop"]),
        ("日本語 中文 한국어 ab 𠮷野家", &["日本語", "한국어", "𠮷野家"]),
        ("x²y ３４５ ⅧⅧⅧ ½½½", &["x²y", "３４５", "ⅷⅷⅷ", "½½½"]),
        ("ǅungla ʰabc ábc", &["ǆungla", "ʰabc"]),
    ];
    for (text, want) in cases {
        assert_eq!(tokens(text), want, "{text:?}");
    }
}

#[test]
fn an_empty_exclude_key_is_no_exclusion() {
    let conn = conn_with_project();
    written(write(&conn, &note("deploy", "run the build then restart the daemon"), None));
    let hit = find_near_duplicate(&conn, P, "", "run the build then restart the daemon", Some("")).unwrap();
    assert_eq!(hit.map(|h| h.key).as_deref(), Some("deploy"));
}

/// Atomicity, gap inventory 3.1: N writers who all read version 1 race to write version 2; exactly one wins and the rest
/// get the winner's note back as the conflict.
#[tokio::test]
async fn racing_writes_from_one_base_version_have_exactly_one_winner() {
    let (store, _home) = booted("memory-cas").await;
    store
        .call(|conn| {
            insert_project(conn, P);
            Ok(())
        })
        .await
        .unwrap();
    store.memory_write(P.into(), note("k", "v1"), 0, None).await.unwrap();
    let outcomes = race(16, |i| {
        let s = store.clone();
        async move { s.memory_write(P.into(), note("k", &format!("from-{i}")), 0, Some(1)).await.unwrap() }
    })
    .await;
    let winners: Vec<&ProjectMemoryEntry> =
        outcomes.iter().filter_map(|o| if let MemoryWrite::Written(e) = o { Some(e) } else { None }).collect();
    assert_eq!(winners.len(), 1);
    assert_eq!(
        outcomes.iter().filter(|o| matches!(o, MemoryWrite::VersionConflict { current } if current.text == winners[0].text)).count(),
        15
    );
    let stored = store.memory_get(P.into(), "k".into()).await.unwrap().unwrap();
    assert_eq!((stored.version, stored.text.as_str()), (2, winners[0].text.as_str()));
    assert_eq!(store.memory_history(P.into(), "k".into(), 10).await.unwrap().len(), 1);
}

/// Atomicity: N creators of one new key all send no base version; exactly one creates it.
#[tokio::test]
async fn racing_creates_of_one_key_have_exactly_one_winner() {
    let (store, _home) = booted("memory-create").await;
    store
        .call(|conn| {
            insert_project(conn, P);
            Ok(())
        })
        .await
        .unwrap();
    let outcomes = race(16, |i| {
        let s = store.clone();
        async move { s.memory_write(P.into(), note("k", &format!("from-{i}")), 0, None).await.unwrap() }
    })
    .await;
    assert_eq!(outcomes.iter().filter(|o| matches!(o, MemoryWrite::Written(_))).count(), 1);
    assert_eq!(outcomes.iter().filter(|o| matches!(o, MemoryWrite::VersionConflict { .. })).count(), 15);
    assert_eq!(store.memory_get(P.into(), "k".into()).await.unwrap().unwrap().version, 1);
}
