use super::*;
use crate::questions::{seed, seed_store};
use crate::testing::{booted, mem, released_together};

fn att(id: &str, opened_at: Option<&str>) -> StoredAttachment {
    StoredAttachment {
        id: id.into(),
        label: format!("{id}.png"),
        kind: "image".into(),
        size_bytes: 12,
        image_dimensions: Some(ImageDimensions { width: 2, height: 3 }),
        stored_filename: format!("{id}-stored.png"),
        original_path: format!("/asker/{id}.png"),
        opened_at: opened_at.map(Into::into),
    }
}

fn column(items: &[StoredAttachment]) -> String {
    serde_json::to_string(items).unwrap()
}

fn stored(conn: &Connection, id: &str) -> Option<String> {
    conn.query_row("SELECT attachments_json FROM questions WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

fn with_column(conn: &Connection, text: &str) {
    seed(conn, "q", &[("attachments_json", text)]);
}

#[test]
fn a_stored_attachment_reads_back_whole_by_question_and_attachment_id() {
    let conn = mem();
    with_column(&conn, &column(&[att("0", None), att("1", Some("2026-02-01T00:00:00.000Z"))]));
    assert_eq!(record(&conn, "q", "0").unwrap(), Some(att("0", None)));
    assert_eq!(record(&conn, "q", "1").unwrap(), Some(att("1", Some("2026-02-01T00:00:00.000Z"))));
}

#[test]
fn every_shape_of_no_record_reads_as_absent() {
    let conn = mem();
    seed(&conn, "null-column", &[]);
    seed(&conn, "empty-column", &[("attachments_json", "")]);
    seed(&conn, "not-json", &[("attachments_json", "{oops")]);
    seed(&conn, "not-an-array", &[("attachments_json", r#"{"id":"0"}"#)]);
    seed(&conn, "other-ids", &[("attachments_json", column(&[att("1", None)]).as_str())]);
    seed(&conn, "bad-element", &[("attachments_json", r#"[{"id":"0","label":"only a label"}]"#)]);
    for question in ["null-column", "empty-column", "not-json", "not-an-array", "other-ids", "bad-element", "no-such-question"] {
        assert_eq!(record(&conn, question, "0").unwrap(), None, "{question}");
    }
    assert!(record(&conn, "other-ids", "1").unwrap().is_some(), "the control: the same lookup finds an id the column holds");
}

#[test]
fn a_duplicate_id_resolves_to_the_first_entry() {
    let conn = mem();
    let mut second = att("0", None);
    second.label = "second".into();
    with_column(&conn, &column(&[att("0", None), second.clone()]));
    assert_eq!(record(&conn, "q", "0").unwrap().unwrap().label, "0.png");
    assert_eq!(mark_opened(&conn, "q", "0", "t").unwrap().unwrap().label, "0.png");
    assert_eq!(stored(&conn, "q"), Some(column(&[att("0", Some("t")), second])), "only the first entry is stamped");
}

#[test]
fn the_first_open_stamps_and_a_later_open_keeps_that_stamp_and_writes_nothing() {
    let conn = mem();
    with_column(&conn, &column(&[att("0", None), att("1", None)]));
    let first = mark_opened(&conn, "q", "0", "2026-02-01T00:00:00.000Z").unwrap();
    assert_eq!(first, Some(att("0", Some("2026-02-01T00:00:00.000Z"))));
    let after_first = stored(&conn, "q");
    assert_eq!(after_first, Some(column(&[att("0", Some("2026-02-01T00:00:00.000Z")), att("1", None)])));
    let later = mark_opened(&conn, "q", "0", "2027-01-01T00:00:00.000Z").unwrap();
    assert_eq!(later, first, "the first stamp is what a later open sees");
    assert_eq!(stored(&conn, "q"), after_first, "and the column is byte-identical");
    assert_eq!(record(&conn, "q", "1").unwrap().unwrap().opened_at, None, "the other attachment is not stamped");
}

/// TS tests `existing.openedAt` for truthiness, and `""` is falsy: an empty stamp is a never-opened attachment.
#[test]
fn an_empty_opened_at_counts_as_never_opened_and_is_stamped() {
    let conn = mem();
    with_column(&conn, &column(&[att("0", Some(""))]));
    let stamped = mark_opened(&conn, "q", "0", "2026-02-01T00:00:00.000Z").unwrap();
    assert_eq!(stamped.unwrap().opened_at.as_deref(), Some("2026-02-01T00:00:00.000Z"));
    assert_eq!(stored(&conn, "q"), Some(column(&[att("0", Some("2026-02-01T00:00:00.000Z"))])));
}

#[test]
fn every_shape_of_no_record_stamps_nothing_and_writes_nothing() {
    let conn = mem();
    let others = column(&[att("1", None)]);
    let bad_element = r#"[{"id":"0","label":"only a label","openedAt":null}]"#;
    seed(&conn, "null-column", &[]);
    seed(&conn, "not-json", &[("attachments_json", "{oops")]);
    seed(&conn, "not-an-array", &[("attachments_json", r#"{"id":"0"}"#)]);
    seed(&conn, "other-ids", &[("attachments_json", others.as_str())]);
    seed(&conn, "bad-element", &[("attachments_json", bad_element)]);
    for question in ["null-column", "not-json", "not-an-array", "other-ids", "bad-element", "no-such-question"] {
        assert_eq!(mark_opened(&conn, question, "0", "t").unwrap(), None, "{question}");
    }
    assert_eq!(stored(&conn, "other-ids"), Some(others));
    assert_eq!(
        stored(&conn, "bad-element"),
        Some(bad_element.to_owned()),
        "a matched element that does not deserialize fails closed: not stamped"
    );
    assert_eq!(stored(&conn, "not-json").as_deref(), Some("{oops"));
}

/// The stamp rewrites the whole column, so every entry must keep its key order and any field this crate does not model (`preserve_order`).
#[test]
fn a_stamp_rewrites_the_column_keeping_every_entrys_key_order_and_unknown_fields() {
    let conn = mem();
    let before = r#"[{"openedAt":null,"id":"0","zeta":{"b":1,"a":2},"label":"l","kind":"file","sizeBytes":5,"imageDimensions":null,"storedFilename":"f","originalPath":"/p"},{"id":"1","extra":[3,1,2],"label":"m","kind":"file","sizeBytes":6,"imageDimensions":null,"storedFilename":"g","originalPath":"/q","openedAt":"keep"}]"#;
    with_column(&conn, before);
    mark_opened(&conn, "q", "0", "T").unwrap().unwrap();
    let after = r#"[{"openedAt":"T","id":"0","zeta":{"b":1,"a":2},"label":"l","kind":"file","sizeBytes":5,"imageDimensions":null,"storedFilename":"f","originalPath":"/p"},{"id":"1","extra":[3,1,2],"label":"m","kind":"file","sizeBytes":6,"imageDimensions":null,"storedFilename":"g","originalPath":"/q","openedAt":"keep"}]"#;
    assert_eq!(stored(&conn, "q").as_deref(), Some(after));
}

#[tokio::test]
async fn racing_opens_of_one_attachment_stamp_it_once_and_every_racer_sees_that_stamp() {
    let (store, _home) = booted("attach-same").await;
    seed_store(&store, "q", &[("attachments_json", column(&[att("0", None)]).as_str())]).await;
    let seen = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.question_attachment_mark_opened("q".into(), "0".into(), format!("stamp-{i}")).await.unwrap().unwrap().opened_at.unwrap()
        }
    })
    .await;
    assert!(seen.windows(2).all(|w| w[0] == w[1]), "every racer got the same stamp: {seen:?}");
    let winner = seen[0].clone();
    assert!((0..8).any(|i| winner == format!("stamp-{i}")), "the stamp is one racer's own");
    assert_eq!(store.question_attachment_record("q".into(), "0".into()).await.unwrap().unwrap().opened_at, Some(winner));
}

#[tokio::test]
async fn racing_opens_of_two_attachments_of_one_question_lose_neither_stamp() {
    let (store, _home) = booted("attach-two").await;
    seed_store(&store, "q", &[("attachments_json", column(&[att("0", None), att("1", None)]).as_str())]).await;
    let seen = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            let id = (i % 2).to_string();
            let stamped = store.question_attachment_mark_opened("q".into(), id.clone(), format!("stamp-{i}")).await.unwrap().unwrap();
            (id, stamped.opened_at.unwrap())
        }
    })
    .await;
    for id in ["0", "1"] {
        let mine: Vec<_> = seen.iter().filter(|(a, _)| a == id).map(|(_, s)| s.as_str()).collect();
        assert_eq!(mine.len(), 4);
        assert!(mine.windows(2).all(|w| w[0] == w[1]), "attachment {id}: one stamp for every racer: {mine:?}");
        let kept = store.question_attachment_record("q".into(), id.into()).await.unwrap().unwrap().opened_at;
        assert_eq!(kept.as_deref(), Some(mine[0]), "attachment {id} keeps the stamp its racers saw");
    }
}

/// The control: read the column in one DB job and write the whole stamped column in another, and the racer that writes last erases the other's stamp.
#[tokio::test]
async fn the_stamp_split_into_load_then_store_loses_the_other_attachments_stamp() {
    let (store, _home) = booted("attach-split").await;
    seed_store(&store, "q", &[("attachments_json", column(&[att("0", None), att("1", None)]).as_str())]).await;
    released_together(2, |i, gate| {
        let store = store.clone();
        async move {
            let loaded: Option<String> =
                store.call(|c| Ok(c.query_row("SELECT attachments_json FROM questions WHERE id = 'q'", [], |r| r.get(0))?)).await.unwrap();
            gate.wait().await;
            let mut items: Vec<StoredAttachment> = serde_json::from_str(&loaded.unwrap()).unwrap();
            items[i].opened_at = Some(format!("stamp-{i}"));
            let text = serde_json::to_string(&items).unwrap();
            store.call(move |c| Ok(c.execute("UPDATE questions SET attachments_json = ? WHERE id = 'q'", [text])?)).await.unwrap();
        }
    })
    .await;
    let stamped = [
        store.question_attachment_record("q".into(), "0".into()).await.unwrap().unwrap().opened_at,
        store.question_attachment_record("q".into(), "1".into()).await.unwrap().unwrap().opened_at,
    ];
    assert_eq!(stamped.iter().flatten().count(), 1, "one stamp was lost: {stamped:?}");
}
