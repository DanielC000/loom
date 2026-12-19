//! How a repository module is written. Copy `meta.rs`, the worked example.
//!
//! One module per aggregate (`meta.rs`, `projects.rs`, `memory.rs`, ...), in two layers:
//!
//! 1. **Free functions over `&Connection`.** They hold the SQL and the rules, are synchronous, never `.await`, and are
//!    tested on an in-memory database (`testing::mem`). A method that reads and then writes does both inside one
//!    function, in [`in_tx`] when it writes more than one statement.
//! 2. **An `impl Store` block in the same module** with one `async` method per public operation. Each is a single
//!    `self.call(|conn| ...)`: one call is one closure on the DB thread, so a check and the write that depends on it
//!    can never be split across two calls (the one-closure rule; `db_thread.rs` states it). A sibling module adds its
//!    own `impl Store` block; `lib.rs` only declares the module.
//!
//! Rules every repository follows:
//! - Times are ISO-8601 UTC strings from `time::iso_now`; ids are UUIDv4 from `migrate::new_id`.
//! - A read-check-write that TS does in one synchronous sequence (a config PATCH and its history row) is ONE
//!   closure and ONE `in_tx`: read before, merge and validate, write, post-write step, read after, record. The merge,
//!   the validation and the post-write step are the CALLER's closures, run inside the transaction on what is stored at
//!   that moment (`config_read::replace_in_tx`): `f(&Transaction, &Before) -> Result<(next, payload), Refusal>` and
//!   `post(&Transaction, &Before, &next, payload)`. They get the transaction for their own reads and writes and the old
//!   config for a diff; they must never call back into the `Store`, whose one DB thread is the one running them (it
//!   would deadlock). A `Store` method never takes a finished `next` built from an earlier read. Two `Store` calls with
//!   logic between them are a bug whatever the test says.
//! - A claim (check-then-write) is one SQL statement when it can be, otherwise one `in_tx`. Its atomicity test races
//!   many `Store` calls and asserts exactly one winner (`testing::race`), and has been shown to fail when the method
//!   is rewritten as two calls.
//! - A stored JSON column is read leniently: a malformed value degrades to its default and never fails the read.
//!   Config blobs go through `config_read`, which also reports which keys it could not read.
//! - The DB thread is the only writer, so blocking work stays inside the closure and nothing else touches the
//!   connection.
//! - A repository takes plain values and returns `loom-contract` types; it never reaches for config or the clock of
//!   another aggregate.

use loom_contract::maybe::Maybe;
use rusqlite::{Connection, OptionalExtension, Params, Row, ToSql, Transaction, TransactionBehavior};

use crate::StoreError;

/// Runs `f` in one write transaction (`BEGIN IMMEDIATE`, so a second writer fails fast instead of deadlocking on
/// the lock upgrade). `f` returning an error rolls back. Refuses to start inside an open transaction instead of letting
/// SQLite fail with a less specific error (or a caller assume it joined the outer one).
pub(crate) fn in_tx<T>(conn: &Connection, f: impl FnOnce(&Transaction<'_>) -> Result<T, StoreError>) -> Result<T, StoreError> {
    if !conn.is_autocommit() {
        return Err(StoreError::NestedTransaction);
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let out = f(&tx)?;
    tx.commit()?;
    Ok(out)
}

/// Runs `f` in the savepoint `name` of the caller's transaction, best-effort: a failure is logged and undone alone (nothing `f` wrote survives) and
/// the transaction carries on. Only a failure of the savepoint statements themselves is an error. `name` is a compile-time literal.
pub(crate) fn best_effort(
    conn: &Connection,
    name: &'static str,
    what: &str,
    f: impl FnOnce(&Connection) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    conn.execute_batch(&format!("SAVEPOINT {name}"))?;
    match f(conn) {
        Ok(()) => conn.execute_batch(&format!("RELEASE {name}"))?,
        Err(error) => {
            tracing::error!(%error, "{what}");
            conn.execute_batch(&format!("ROLLBACK TO {name}; RELEASE {name}"))?;
        }
    }
    Ok(())
}

/// Prepares `sql`, runs it with `params` and maps every row.
pub(crate) fn query_all<T>(
    conn: &Connection,
    sql: &str,
    params: impl Params,
    map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>, StoreError> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params, map)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// A partial `UPDATE`: only the columns pushed are written, so an absent patch field keeps its stored value. Column
/// names are compile-time literals, never caller text.
#[derive(Default)]
pub(crate) struct Sets {
    cols: Vec<&'static str>,
    vals: Vec<Box<dyn ToSql>>,
}

impl Sets {
    pub(crate) fn set(&mut self, col: &'static str, value: impl ToSql + 'static) -> &mut Self {
        self.cols.push(col);
        self.vals.push(Box::new(value));
        self
    }

    pub(crate) fn set_opt<T: ToSql + 'static>(&mut self, col: &'static str, value: Option<T>) -> &mut Self {
        if let Some(v) = value {
            self.set(col, v);
        }
        self
    }

    /// Absent leaves the column, `null` clears it, a value writes it.
    pub(crate) fn set_maybe<T: ToSql + 'static>(&mut self, col: &'static str, value: Maybe<T>) -> &mut Self {
        match value {
            Maybe::Absent => self,
            Maybe::Null => self.set(col, Option::<T>::None),
            Maybe::Value(v) => self.set(col, v),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.cols.is_empty()
    }

    /// Rows changed; zero without touching the database when nothing was pushed.
    pub(crate) fn run(self, conn: &Connection, table: &str, id: &str) -> Result<usize, StoreError> {
        if self.is_empty() {
            return Ok(0);
        }
        let assignments = self.cols.iter().map(|c| format!("{c} = ?")).collect::<Vec<_>>().join(", ");
        let mut params: Vec<&dyn ToSql> = self.vals.iter().map(|v| v.as_ref()).collect();
        params.push(&id);
        Ok(conn.execute(&format!("UPDATE {table} SET {assignments} WHERE id = ?"), params.as_slice())?)
    }
}

/// Runs one write and says whether it changed a row: the value a setter hands the caller, who emits the session-changed
/// event only when it is true.
pub(crate) fn changed(conn: &Connection, sql: &str, params: impl Params) -> Result<bool, StoreError> {
    Ok(conn.execute(sql, params)? > 0)
}

/// Whether `sql` (a query that selects anything) finds a row.
pub(crate) fn exists(conn: &Connection, sql: &str, params: impl Params) -> Result<bool, StoreError> {
    Ok(conn.query_row(sql, params, |_| Ok(())).optional()?.is_some())
}

/// `n` comma-separated `?`, for an `IN (...)` list whose values are bound, never interpolated.
pub(crate) fn marks(n: usize) -> String {
    vec!["?"; n].join(",")
}

pub(crate) fn flag(b: bool) -> i64 {
    i64::from(b)
}

/// A JSON column as it is written: `null` is SQL NULL, anything else its compact text.
pub(crate) fn json_text(v: &serde_json::Value) -> Option<String> {
    (!v.is_null()).then(|| v.to_string())
}

/// A stored JSON column as `JSON.parse` reads it (TS `parseJsonOrNull`): absent, empty or malformed reads as `null`.
pub(crate) fn json_or_null(raw: Option<String>) -> serde_json::Value {
    raw.filter(|s| !s.is_empty()).and_then(|s| loom_contract::js_json::parse_js_value(&s)).unwrap_or(serde_json::Value::Null)
}

/// A stored JSON column read leniently: absent, empty or malformed reads as `fallback`, never as an error.
pub(crate) fn json_column<T: serde::de::DeserializeOwned>(raw: Option<String>, fallback: impl FnOnce() -> T) -> T {
    raw.filter(|s| !s.is_empty()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(fallback)
}
