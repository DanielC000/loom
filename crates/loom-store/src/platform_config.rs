//! The daemon-global config override blob: one row, `platform_config` with `id = 1`.
//!
//! TS: `getPlatformConfig`, `isPlatformConfigCorrupt`, `setPlatformConfig` and the PATCH route's write-and-record sequence
//! (db.ts 5383 to 5432; gateway/server.ts ~6131). The typed read is lenient (`config_read`); a boot that needs the
//! stored override calls `Store::platform_config_override`.
//!
//! Decision 7f6c1cbb (KEEP): a retired key (`operatorEnabled`) is never seen by a caller of the write path. TS strips it
//! in `getPlatformConfig`; here the closure of `platform_config_replace` receives `Before::config` already stripped, and
//! what it returns is stripped again before it is written, so the first write after upgrade drops the key and a strict
//! validator never meets it. `ConfigRead::raw` stays faithful to what is stored.

use loom_contract::config::PlatformConfigOverride;
use rusqlite::{named_params, Connection, OptionalExtension, Transaction};
use serde_json::Value;

use crate::config_history::Scope;
use crate::config_read::{read_config, replace_in_tx, Before, ConfigRead, ConfigReplace, Slot, ROOT_KEY};
use crate::time::iso_now;
use crate::{Store, StoreError};

pub(crate) fn read(conn: &Connection) -> Result<ConfigRead<PlatformConfigOverride>, StoreError> {
    let stored = conn.query_row("SELECT override_json FROM platform_config WHERE id = 1", [], |r| r.get::<_, String>(0)).optional()?;
    Ok(read_config(stored, "platform"))
}

/// Keys removed from the platform blob: retired settings no code reads (TS `RETIRED_PLATFORM_CONFIG_KEYS`).
const RETIRED_KEYS: [&str; 1] = ["operatorEnabled"];

fn without_retired(mut blob: Value) -> Value {
    if let Some(map) = blob.as_object_mut() {
        RETIRED_KEYS.iter().for_each(|key| {
            map.shift_remove(*key);
        });
    }
    blob
}

fn store_blob(conn: &Connection, json: &str) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, @json, @now)
         ON CONFLICT(id) DO UPDATE SET override_json = @json, updated_at = @now",
        named_params! {"@json": json, "@now": iso_now()},
    )?;
    Ok(())
}

/// Writes the stored blob back without its retired keys, when it is a JSON object that still holds one: a blob that does not parse to an
/// object (or no row) is never overwritten. A plain write with no history row, as `setPlatformConfig` is. True iff it wrote.
pub(crate) fn strip_retired_keys(conn: &Connection) -> Result<bool, StoreError> {
    let stored = conn.query_row("SELECT override_json FROM platform_config WHERE id = 1", [], |r| r.get::<_, String>(0)).optional()?;
    let Some(text) = stored else { return Ok(false) };
    let Ok(Value::Object(map)) = serde_json::from_str(if text.is_empty() { "{}" } else { &text }) else { return Ok(false) };
    if !RETIRED_KEYS.iter().any(|key| map.contains_key(*key)) {
        return Ok(false);
    }
    store_blob(conn, &serde_json::to_string(&without_retired(Value::Object(map)))?)?;
    Ok(true)
}

pub(crate) fn replace<R>(
    conn: &Connection,
    actor: &str,
    f: impl FnOnce(&Transaction<'_>, &Before) -> Result<Value, R>,
) -> Result<ConfigReplace<R>, StoreError> {
    let slot = Slot {
        scope: Scope::Platform,
        load: &|tx| Ok(tx.query_row("SELECT override_json FROM platform_config WHERE id = 1", [], |r| r.get::<_, String>(0)).optional()?),
        store: &|tx, json| store_blob(tx, json),
        absent_is_empty: true,
        strip: without_retired,
    };
    replace_in_tx(conn, &slot, actor, |tx, before| f(tx, before).map(|next| (next, ())), |_, _, _, ()| Ok(()))
}

impl<T> ConfigRead<T> {
    /// The row exists but is not a JSON object: reading it as empty is right, overwriting it blindly is not.
    pub fn is_corrupt(&self) -> bool {
        self.bad_keys.iter().any(|k| k == ROOT_KEY)
    }
}

impl Store {
    /// The stored platform override, read field by field: a field of the wrong type resolves as unset and is named in
    /// `bad_keys`, the rest are kept, and `raw` is the stored text for a write that must preserve it.
    pub async fn platform_config_override(&self) -> Result<ConfigRead<PlatformConfigOverride>, StoreError> {
        self.call(read).await
    }

    /// The stored override as TS `getPlatformConfig` returns it (the JSON object with retired keys removed, `{}` when there is no row or
    /// it is not an object) and its typed read, both from the one row read, so the two cannot describe different states.
    pub async fn platform_config_view(&self) -> Result<(Value, PlatformConfigOverride), StoreError> {
        self.call(|conn| {
            let read = read(conn)?;
            let stored = match serde_json::from_str::<Value>(&read.raw) {
                Ok(blob @ Value::Object(_)) => without_retired(blob),
                _ => Value::Object(serde_json::Map::new()),
            };
            Ok((stored, read.typed))
        })
        .await
    }

    /// Replaces the stored platform override with what `f` returns and records the change, as ONE transaction (see
    /// `project_config_replace`, including that `f` must not call back into the `Store`). `Before::config` has retired keys
    /// stripped, so a validator never sees `operatorEnabled`.
    pub async fn platform_config_replace<R: Send + 'static>(
        &self,
        actor: String,
        f: impl FnOnce(&Transaction<'_>, &Before) -> Result<Value, R> + Send + 'static,
    ) -> Result<ConfigReplace<R>, StoreError> {
        self.call(move |conn| replace(conn, &actor, f)).await
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{booted, mem};

    fn replaced(conn: &Connection, next: Value) -> ConfigReplace<()> {
        replace(conn, "human", |_, _| Ok(next)).unwrap()
    }

    #[test]
    fn no_row_reads_as_an_empty_override_and_a_replace_round_trips() {
        let conn = mem();
        let r = read(&conn).unwrap();
        assert!(r.bad_keys.is_empty() && r.raw == "{}" && r.typed == PlatformConfigOverride::default());
        let first = replaced(&conn, json!({"schedulerEnabled": false, "backup": {"keep": 3}}));
        assert_eq!(
            first,
            ConfigReplace::Replaced { before: json!({}), after: json!({"schedulerEnabled": false, "backup": {"keep": 3}}), out: () }
        );
        replaced(&conn, json!({"schedulerEnabled": false, "backup": {"keep": 4}}));
        let r = read(&conn).unwrap();
        assert_eq!(r.typed.scheduler_enabled, Some(false));
        assert_eq!(r.typed.backup.and_then(|b| b.keep).map(|n| n.0), Some(4.0));
        let history = crate::config_history::list(&conn, Scope::Platform, 10).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(
            (history[0].changed_keys.clone(), history[0].prior.clone()),
            (vec!["backup".to_owned()], json!({"backup": {"keep": 3}}))
        );
    }

    /// Decision 7f6c1cbb: a retired key is dropped from the base and from what is written.
    #[test]
    fn a_retired_key_is_dropped_on_the_first_replace_and_never_recorded() {
        let conn = mem();
        conn.execute(
            "INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, ?, 'x')",
            [r#"{"operatorEnabled":true,"schedulerEnabled":true}"#],
        )
        .unwrap();
        assert!(read(&conn).unwrap().raw.contains("operatorEnabled"));
        let out = replaced(&conn, json!({"operatorEnabled": true, "schedulerEnabled": false}));
        assert_eq!(
            out,
            ConfigReplace::Replaced { before: json!({"schedulerEnabled": true}), after: json!({"schedulerEnabled": false}), out: () }
        );
        assert!(!read(&conn).unwrap().raw.contains("operatorEnabled"));
        assert_eq!(crate::config_history::list(&conn, Scope::Platform, 10).unwrap()[0].changed_keys, ["schedulerEnabled"]);
        replaced(&conn, json!({"operatorEnabled": true, "schedulerEnabled": false}));
        assert_eq!(crate::config_history::list(&conn, Scope::Platform, 10).unwrap().len(), 1);
    }

    #[test]
    fn a_replace_over_a_corrupt_row_is_refused_and_writes_nothing() {
        let conn = mem();
        for corrupt in ["[1,2]", "not json", "null"] {
            conn.execute("DELETE FROM platform_config", []).unwrap();
            conn.execute("INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, ?, 'x')", [corrupt]).unwrap();
            assert_eq!(replaced(&conn, json!({"schedulerEnabled": true})), ConfigReplace::Corrupt, "{corrupt}");
            assert_eq!(read(&conn).unwrap().raw, corrupt);
        }
        assert!(crate::config_history::list(&conn, Scope::Platform, 10).unwrap().is_empty());
    }

    /// Review M2, write-back: replacing one field from the stored raw blob keeps a wrong-typed field.
    #[test]
    fn replacing_one_field_keeps_a_wrong_typed_field_it_cannot_read() {
        let conn = mem();
        conn.execute(
            "INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, ?, 'x')",
            [r#"{"backup":{"keep":"all"},"schedulerEnabled":true}"#],
        )
        .unwrap();
        replace::<()>(&conn, "human", |_, before| {
            let mut next = before.config.clone();
            next["schedulerEnabled"] = json!(false);
            Ok(next)
        })
        .unwrap();
        assert_eq!(read(&conn).unwrap().raw, r#"{"backup":{"keep":"all"},"schedulerEnabled":false}"#);
    }

    /// Review M1, atomicity: concurrent replaces each record the value the previous one left.
    #[tokio::test]
    async fn concurrent_replaces_record_a_consistent_chain() {
        let (store, _home) = booted("platform-replace-race").await;
        let outcomes = crate::testing::race(12, |i| {
            let s = store.clone();
            async move { s.platform_config_replace(format!("a{i}"), move |_, _| Ok::<_, ()>(json!({"n": i}))).await.unwrap() }
        })
        .await;
        assert!(outcomes.iter().all(|o| matches!(o, ConfigReplace::Replaced { .. })));
        let mut history = store.platform_config_history(100).await.unwrap();
        history.reverse();
        assert_eq!(history.len(), 12);
        assert_eq!(history[0].prior, json!({}));
        for pair in history.windows(2) {
            assert_eq!(pair[1].prior, pair[0].next, "a record built on a stale before");
        }
    }

    /// Triage note on card 50d631bd: one wrong-typed stored field must neither fail the read nor reset the others.
    #[tokio::test]
    async fn a_wrong_typed_stored_field_is_named_and_does_not_reset_the_rest() {
        let (store, _home) = booted("platform-lenient").await;
        let stored = r#"{"schedulerEnabled":"yes","maxConcurrentGates":3,"backup":{"keep":"all","enabled":false},"retiredKey":1}"#;
        store
            .call(move |conn| Ok(conn.execute("INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, ?, 'x')", [stored])?))
            .await
            .unwrap();
        let r = store.platform_config_override().await.unwrap();
        let mut bad = r.bad_keys.clone();
        bad.sort();
        assert_eq!(bad, ["backup.keep", "schedulerEnabled"]);
        assert_eq!(r.typed.max_concurrent_gates.map(|n| n.0), Some(3.0));
        assert_eq!(r.typed.backup.as_ref().and_then(|b| b.enabled), Some(false));
        assert_eq!(r.typed.scheduler_enabled, None);
        assert_eq!(r.raw, stored);
        assert!(!r.is_corrupt());
    }

    #[tokio::test]
    async fn a_row_that_is_not_an_object_is_corrupt_and_reads_empty() {
        let (store, _home) = booted("platform-corrupt").await;
        store
            .call(|conn| Ok(conn.execute("INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, '[1,2]', 'x')", [])?))
            .await
            .unwrap();
        let r = store.platform_config_override().await.unwrap();
        assert!(r.is_corrupt());
        assert_eq!(r.typed, PlatformConfigOverride::default());
    }

    /// 7f6c1cbb: the closure sees the stored config without the retired key (and the faithful raw text), so a strict
    /// validator never rejects an upgraded database.
    #[test]
    fn the_closure_sees_the_config_without_the_retired_key_and_the_faithful_raw() {
        let conn = mem();
        let stored = r#"{"operatorEnabled":true,"schedulerEnabled":true}"#;
        conn.execute("INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, ?, 'x')", [stored]).unwrap();
        let out = replace(&conn, "human", |_, before| {
            assert_eq!(before.config, json!({"schedulerEnabled": true}));
            if before.config.get("operatorEnabled").is_some() {
                return Err("strict validator: unknown key operatorEnabled");
            }
            Ok(json!({"schedulerEnabled": false}))
        })
        .unwrap();
        assert!(matches!(out, ConfigReplace::Replaced { .. }), "{out:?}");
    }

    #[test]
    fn a_refusal_from_the_closure_writes_nothing() {
        let conn = mem();
        replaced(&conn, json!({"schedulerEnabled": true}));
        let out = replace(&conn, "human", |_, _| Err("no")).unwrap();
        assert_eq!(out, ConfigReplace::Refused("no"));
        assert_eq!(read(&conn).unwrap().raw, r#"{"schedulerEnabled":true}"#);
        assert_eq!(crate::config_history::list(&conn, Scope::Platform, 10).unwrap().len(), 1);
    }

    /// Review M1: two callers each merge one key. Merged inside the closure both survive; merged from a read made
    /// before the transaction (the split shape) the first key is lost and the history records a reversion.
    #[tokio::test]
    async fn two_concurrent_merges_both_survive_and_a_split_read_loses_one() {
        let (store, _home) = booted("platform-lost-update").await;
        store.platform_config_replace("seed".into(), |_, _| Ok::<_, ()>(json!({"schedulerEnabled": true}))).await.unwrap();
        let merge = |key: &'static str, value: Value| {
            let s = store.clone();
            async move {
                s.platform_config_replace(key.into(), move |_, before| {
                    let mut next = before.config.clone();
                    next[key] = value;
                    Ok::<_, ()>(next)
                })
                .await
                .unwrap()
            }
        };
        crate::testing::race(2, |i| if i == 0 { merge("a", json!(1)) } else { merge("b", json!(2)) }).await;
        let raw: Value = serde_json::from_str(&store.platform_config_override().await.unwrap().raw).unwrap();
        assert_eq!(raw, json!({"schedulerEnabled": true, "a": 1, "b": 2}));

        // The split shape as two explicit phases (both reads, then both writes) so the interleave never depends on scheduling.
        let read = || async { serde_json::from_str::<Value>(&store.platform_config_override().await.unwrap().raw).unwrap() };
        let (mut c, mut d) = (read().await, read().await);
        c["c"] = json!(3);
        d["d"] = json!(4);
        for next in [c, d] {
            store.platform_config_replace("split".into(), move |_, _| Ok::<_, ()>(next)).await.unwrap();
        }
        let raw: Value = serde_json::from_str(&store.platform_config_override().await.unwrap().raw).unwrap();
        assert!(raw.get("c").is_none() != raw.get("d").is_none(), "the split shape must lose exactly one update: {raw}");
    }
}
