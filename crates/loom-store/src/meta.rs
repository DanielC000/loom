//! The daemon-global key/value table (`app_meta`): fire-exactly-once boot markers and small daemon state. This is the
//! worked example of a repository module; see `repo.rs` for the pattern.
//!
//! TS: `Db.getMeta`/`claimMeta`/`setMeta`/`compareAndSetMeta`/`listMetaByPrefix`/`deleteMeta` (db.ts 5485 to 5520).
//! `deleteMetaPrefix` is `delete_prefix`; the session cascade (`cascade.rs`) is its caller.

use rusqlite::{named_params, Connection, OptionalExtension};

use crate::time::iso_now;
use crate::{Store, StoreError};

pub(crate) fn get(conn: &Connection, key: &str) -> Result<Option<String>, StoreError> {
    Ok(conn.query_row("SELECT value FROM app_meta WHERE key = ?", [key], |r| r.get(0)).optional()?)
}

pub(crate) fn set(conn: &Connection, key: &str, value: &str) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO app_meta (key, value, updated_at) VALUES (@key, @value, @now)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        named_params! {"@key": key, "@value": value, "@now": iso_now()},
    )?;
    Ok(())
}

/// One conditional upsert: writes only when the key is absent or holds a different value. True iff this call changed
/// the row, i.e. the caller won the claim.
pub(crate) fn claim(conn: &Connection, key: &str, value: &str) -> Result<bool, StoreError> {
    let changed = conn.execute(
        "INSERT INTO app_meta (key, value, updated_at) VALUES (@key, @value, @now)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         WHERE app_meta.value <> excluded.value",
        named_params! {"@key": key, "@value": value, "@now": iso_now()},
    )?;
    Ok(changed > 0)
}

/// One statement: replaces the value only while it still equals `expected`. True iff this caller won.
pub(crate) fn compare_and_set(conn: &Connection, key: &str, expected: &str, next: &str) -> Result<bool, StoreError> {
    let changed = conn.execute(
        "UPDATE app_meta SET value = @next, updated_at = @now WHERE key = @key AND value = @expected",
        named_params! {"@key": key, "@expected": expected, "@next": next, "@now": iso_now()},
    )?;
    Ok(changed == 1)
}

/// The LIKE pattern matching exactly the keys that start with `prefix` (use with `ESCAPE '\'`).
fn prefix_pattern(prefix: &str) -> String {
    let escaped = prefix.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    format!("{escaped}%")
}

pub(crate) fn list_by_prefix(conn: &Connection, prefix: &str) -> Result<Vec<(String, String)>, StoreError> {
    let mut stmt = conn.prepare("SELECT key, value FROM app_meta WHERE key LIKE ? ESCAPE '\\'")?;
    let rows = stmt.query_map([prefix_pattern(prefix)], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
    Ok(rows)
}

/// Rows removed.
pub(crate) fn delete_prefix(conn: &Connection, prefix: &str) -> Result<usize, StoreError> {
    Ok(conn.execute("DELETE FROM app_meta WHERE key LIKE ? ESCAPE '\\'", [prefix_pattern(prefix)])?)
}

pub(crate) fn delete(conn: &Connection, key: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM app_meta WHERE key = ?", [key])?;
    Ok(())
}

impl Store {
    pub async fn meta_get(&self, key: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| get(conn, &key)).await
    }

    pub async fn meta_set(&self, key: String, value: String) -> Result<(), StoreError> {
        self.call(move |conn| set(conn, &key, &value)).await
    }

    /// True when this call wrote `value` over an absent or different one.
    pub async fn meta_claim(&self, key: String, value: String) -> Result<bool, StoreError> {
        self.call(move |conn| claim(conn, &key, &value)).await
    }

    pub async fn meta_compare_and_set(&self, key: String, expected: String, next: String) -> Result<bool, StoreError> {
        self.call(move |conn| compare_and_set(conn, &key, &expected, &next)).await
    }

    pub async fn meta_list_by_prefix(&self, prefix: String) -> Result<Vec<(String, String)>, StoreError> {
        self.call(move |conn| list_by_prefix(conn, &prefix)).await
    }

    pub async fn meta_delete(&self, key: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &key)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{booted, mem, race};

    #[test]
    fn set_get_delete_round_trip_and_an_unset_key_is_none() {
        let conn = mem();
        assert_eq!(get(&conn, "k").unwrap(), None);
        set(&conn, "k", "1").unwrap();
        set(&conn, "k", "2").unwrap();
        assert_eq!(get(&conn, "k").unwrap().as_deref(), Some("2"));
        delete(&conn, "k").unwrap();
        delete(&conn, "k").unwrap();
        assert_eq!(get(&conn, "k").unwrap(), None);
    }

    #[test]
    fn claim_wins_on_absent_or_different_and_loses_on_the_same_value() {
        let conn = mem();
        assert!(claim(&conn, "k", "a").unwrap());
        assert!(!claim(&conn, "k", "a").unwrap());
        assert!(claim(&conn, "k", "b").unwrap());
        assert_eq!(get(&conn, "k").unwrap().as_deref(), Some("b"));
    }

    #[test]
    fn compare_and_set_needs_the_expected_value_and_never_creates_a_key() {
        let conn = mem();
        assert!(!compare_and_set(&conn, "k", "a", "b").unwrap());
        assert_eq!(get(&conn, "k").unwrap(), None);
        set(&conn, "k", "a").unwrap();
        assert!(!compare_and_set(&conn, "k", "x", "b").unwrap());
        assert!(compare_and_set(&conn, "k", "a", "b").unwrap());
        assert!(!compare_and_set(&conn, "k", "a", "c").unwrap());
        assert_eq!(get(&conn, "k").unwrap().as_deref(), Some("b"));
    }

    #[test]
    fn a_prefix_scan_treats_like_wildcards_in_the_prefix_literally() {
        let conn = mem();
        for key in ["board:s1:a", "board:s1:b", "board:s2:a", "boardXs1:a", "100%_done", "100xxdone"] {
            set(&conn, key, "v").unwrap();
        }
        let mut keys: Vec<String> = list_by_prefix(&conn, "board:s1:").unwrap().into_iter().map(|(k, _)| k).collect();
        keys.sort();
        assert_eq!(keys, ["board:s1:a", "board:s1:b"]);
        let literal = list_by_prefix(&conn, "100%_").unwrap();
        assert_eq!(literal.len(), 1);
    }

    /// Atomicity, gap inventory 3.1 (claim-style methods): of N racing claimers of one marker exactly one wins.
    #[tokio::test]
    async fn racing_claims_have_exactly_one_winner() {
        let (store, _home) = booted("meta-claim").await;
        let wins = race(16, |_| {
            let s = store.clone();
            async move { s.meta_claim("first-run".into(), "done".into()).await.unwrap_or(false) }
        })
        .await;
        assert_eq!(wins.iter().filter(|w| **w).count(), 1);
        assert_eq!(store.meta_get("first-run".into()).await.unwrap().as_deref(), Some("done"));
    }

    /// Atomicity: of N racing compare-and-set calls from the same expected value exactly one wins.
    #[tokio::test]
    async fn racing_compare_and_sets_have_exactly_one_winner() {
        let (store, _home) = booted("meta-cas").await;
        store.meta_set("slot".into(), "free".into()).await.unwrap();
        let wins = race(16, |i| {
            let s = store.clone();
            async move { s.meta_compare_and_set("slot".into(), "free".into(), format!("taken-{i}")).await.unwrap_or(false) }
        })
        .await;
        assert_eq!(wins.iter().filter(|w| **w).count(), 1);
        let held = store.meta_get("slot".into()).await.unwrap().unwrap_or_default();
        let winner = wins.iter().position(|w| *w).unwrap();
        assert_eq!(held, format!("taken-{winner}"));
    }
}
