//! The stored attachment list of a Request. TS: `Db.getQuestionAttachmentRecord` (db.ts:11890) and `Db.markQuestionAttachmentOpened` (db.ts:11910).
//!
//! The list is one JSON column, `questions.attachments_json`. A reader never trusts its shape past "an array whose element has this `id`": the column is
//! parsed to `serde_json::Value`s first, the matched element alone is deserialized, and a stamp rewrites the whole array from those values. The workspace
//! enables serde_json's `preserve_order`, so the rewritten column keeps every entry's key order and any field this crate does not model.
//! Only the daemon writes the column, and the public projection (`available`, no paths) is not here.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::repo::in_tx;
use crate::{Store, StoreError};

/// Pixel size of an image attachment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageDimensions {
    pub width: u32,
    pub height: u32,
}

/// One entry of `attachments_json`: the INTERNAL shape, with the asker's absolute `original_path` and the copy's `stored_filename`, neither of which any
/// public surface may carry. The field order is the TS object's, so the stored text matches what TS writes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAttachment {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub size_bytes: u64,
    pub image_dimensions: Option<ImageDimensions>,
    pub stored_filename: String,
    pub original_path: String,
    pub opened_at: Option<String>,
}

/// The column as a JSON array, or `None` for a missing question, a NULL or empty column, text that is not JSON, or JSON that is not an array.
fn stored_array(conn: &Connection, question_id: &str) -> Result<Option<Vec<Value>>, StoreError> {
    let text: Option<Option<String>> =
        conn.query_row("SELECT attachments_json FROM questions WHERE id = ?", [question_id], |r| r.get(0)).optional()?;
    let Some(text) = text.flatten().filter(|t| !t.is_empty()) else { return Ok(None) };
    Ok(match serde_json::from_str::<Value>(&text) {
        Ok(Value::Array(items)) => Some(items),
        _ => None,
    })
}

fn has_id(item: &Value, id: &str) -> bool {
    item.get("id").and_then(Value::as_str) == Some(id)
}

/// JavaScript truthiness, which is what TS tests `openedAt` with: an empty string is "never opened".
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// The first entry with this id. An entry that does not deserialize is `None`: TS would return it as a loose object.
pub(crate) fn record(conn: &Connection, question_id: &str, attachment_id: &str) -> Result<Option<StoredAttachment>, StoreError> {
    let Some(items) = stored_array(conn, question_id)? else { return Ok(None) };
    Ok(items.into_iter().find(|a| has_id(a, attachment_id)).and_then(|a| serde_json::from_value(a).ok()))
}

/// Stamps `opened_at` on the first open only, and answers the entry as it now stands: a stamped one keeps its stamp, whatever `opened_at` this call
/// brings. The read, the stamp and the write of the whole column are one transaction, so two opens can neither both stamp nor lose each other's write.
pub(crate) fn mark_opened(
    conn: &Connection,
    question_id: &str,
    attachment_id: &str,
    opened_at: &str,
) -> Result<Option<StoredAttachment>, StoreError> {
    in_tx(conn, |tx| {
        let Some(mut items) = stored_array(tx, question_id)? else { return Ok(None) };
        let Some(item) = items.iter_mut().find(|a| has_id(a, attachment_id)) else { return Ok(None) };
        if item.get("openedAt").is_some_and(truthy) {
            return Ok(serde_json::from_value(item.clone()).ok());
        }
        let Some(fields) = item.as_object_mut() else { return Ok(None) };
        fields.insert("openedAt".to_owned(), Value::String(opened_at.to_owned()));
        let Ok(stamped) = serde_json::from_value::<StoredAttachment>(item.clone()) else { return Ok(None) };
        tx.execute("UPDATE questions SET attachments_json = ? WHERE id = ?", params![serde_json::to_string(&items)?, question_id])?;
        Ok(Some(stamped))
    })
}

impl Store {
    pub async fn question_attachment_record(
        &self,
        question_id: String,
        attachment_id: String,
    ) -> Result<Option<StoredAttachment>, StoreError> {
        self.call(move |conn| record(conn, &question_id, &attachment_id)).await
    }

    pub async fn question_attachment_mark_opened(
        &self,
        question_id: String,
        attachment_id: String,
        opened_at: String,
    ) -> Result<Option<StoredAttachment>, StoreError> {
        self.call(move |conn| mark_opened(conn, &question_id, &attachment_id, &opened_at)).await
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod truthy_tests {
    use super::truthy;
    use serde_json::json;

    #[test]
    fn truthiness_is_javascripts() {
        for falsy in [json!(0), json!(-0.0), json!(0.0), json!(false), json!(null), json!("")] {
            assert!(!truthy(&falsy), "{falsy} is falsy in JS");
        }
        for truthy_value in [json!(1), json!(-1), json!(true), json!("x"), json!("0"), json!([]), json!({})] {
            assert!(truthy(&truthy_value), "{truthy_value} is truthy in JS");
        }
    }
}
