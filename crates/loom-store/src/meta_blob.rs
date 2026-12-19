//! A JSON array of records kept in one `app_meta` row: the shape of the worktree-wedge, merge-reconcile-wedge and stale-generation
//! records (TS `Db.rawWedgedWorktrees`, `listMergeReconcileWedges`, `listStaleGenerationUnresolved`, db.ts 6054 to 6285).
//!
//! A read is lenient: a blob that is missing, empty, malformed or not an array reads as no rows, and a row that fails its type's shape is dropped, so
//! the next write removes it. A write goes through [`update`], which loads, transforms and stores in ONE write transaction: two callers can never
//! both start from the same list, which is the lost update the reference's synchronous methods could not have.

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;

use crate::repo::{in_tx, json_or_null};
use crate::{meta, StoreError};

/// One record type of a blob: the row it lives in and how a stored element is read back.
pub(crate) trait BlobRow: Serialize + Sized {
    const KEY: &'static str;

    /// The record a stored element is, or `None` when it fails the type's shape check.
    fn parse(row: &Value) -> Option<Self>;
}

pub(crate) fn load<T: BlobRow>(conn: &Connection) -> Result<Vec<T>, StoreError> {
    Ok(match json_or_null(meta::get(conn, T::KEY)?) {
        Value::Array(rows) => rows.iter().filter_map(T::parse).collect(),
        _ => Vec::new(),
    })
}

pub(crate) fn store<T: BlobRow>(conn: &Connection, rows: &[T]) -> Result<(), StoreError> {
    meta::set(conn, T::KEY, &serde_json::to_string(rows)?)
}

/// Loads the rows, hands them to `f` and writes back the list `f` returns, if it returns one (a no-op leaves the row, and its `updated_at`, alone).
/// The second half of `f`'s answer is the caller's result.
pub(crate) fn update<T: BlobRow, R>(conn: &Connection, f: impl FnOnce(Vec<T>) -> (Option<Vec<T>>, R)) -> Result<R, StoreError> {
    in_tx(conn, |tx| {
        let (next, out) = f(load(tx)?);
        if let Some(rows) = next {
            store(tx, &rows)?;
        }
        Ok(out)
    })
}

pub(crate) fn str_field(row: &Value, key: &str) -> Option<String> {
    row.get(key)?.as_str().map(str::to_owned)
}

pub(crate) fn bool_field(row: &Value, key: &str) -> Option<bool> {
    row.get(key)?.as_bool()
}

/// A count as the writers store it: a non-negative integer. TS accepts any JSON number; no writer stores another.
pub(crate) fn count_field(row: &Value, key: &str) -> Option<u64> {
    row.get(key)?.as_u64()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::mem;

    #[derive(Debug, PartialEq, Serialize)]
    struct Row {
        n: u64,
    }

    impl BlobRow for Row {
        const KEY: &'static str = "blob-test";

        fn parse(row: &Value) -> Option<Self> {
            Some(Row { n: count_field(row, "n")? })
        }
    }

    #[test]
    fn a_missing_empty_malformed_or_non_array_blob_reads_as_no_rows() {
        let conn = mem();
        assert!(load::<Row>(&conn).unwrap().is_empty());
        for raw in ["", "{", "null", "7", r#"{"n":1}"#] {
            meta::set(&conn, Row::KEY, raw).unwrap();
            assert!(load::<Row>(&conn).unwrap().is_empty(), "{raw}");
        }
    }

    #[test]
    fn a_row_that_fails_its_shape_is_dropped_and_the_next_write_removes_it() {
        let conn = mem();
        meta::set(&conn, Row::KEY, r#"[{"n":1},{"n":"x"},5,null,{"n":-1},{"n":2}]"#).unwrap();
        assert_eq!(load::<Row>(&conn).unwrap(), [Row { n: 1 }, Row { n: 2 }]);
        update::<Row, _>(&conn, |rows| (Some(rows), ())).unwrap();
        assert_eq!(meta::get(&conn, Row::KEY).unwrap().as_deref(), Some(r#"[{"n":1},{"n":2}]"#));
    }

    #[test]
    fn a_transform_that_answers_no_list_writes_nothing() {
        let conn = mem();
        assert!(!update::<Row, _>(&conn, |_| (None, false)).unwrap());
        assert_eq!(meta::get(&conn, Row::KEY).unwrap(), None);
    }

    #[test]
    fn an_update_inside_an_open_transaction_is_refused() {
        let conn = mem();
        conn.execute_batch("BEGIN").unwrap();
        assert!(matches!(update::<Row, _>(&conn, |rows| (Some(rows), ())), Err(StoreError::NestedTransaction)));
    }
}
