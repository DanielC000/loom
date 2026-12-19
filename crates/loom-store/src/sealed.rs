//! Does any stored row hold envelope ciphertext? The answer `encrypt_secret` needs before it may create the secret key (primary 6ad95cfe).
//!
//! The five sealed columns were found by mapping every encrypt caller to the table it writes: `connections.secret_blob`,
//! `webhook_endpoints.secret_blob`, `companion_config.bot_token_blob` (`""` is a tokenless companion), `questions.secret_blob` (NULL until
//! answered, or when provisioned) and `delivered_credentials.secret_blob`. A new sealed column must join the query below.

use std::collections::HashSet;

use loom_contract::secret::{ProbeFailed, SealedProbe};
use loom_contract::secret_key::{KeyStoreFault, SealedKind, SealedRow, SecretKeyStore};
use rusqlite::{Connection, OptionalExtension};

use crate::{meta, Store, StoreError};

const ANY_SEALED: &str = "SELECT EXISTS(SELECT 1 FROM connections WHERE secret_blob IS NOT NULL AND secret_blob != '')
        OR EXISTS(SELECT 1 FROM webhook_endpoints WHERE secret_blob IS NOT NULL AND secret_blob != '')
        OR EXISTS(SELECT 1 FROM companion_config WHERE bot_token_blob IS NOT NULL AND bot_token_blob != '')
        OR EXISTS(SELECT 1 FROM questions WHERE secret_blob IS NOT NULL AND secret_blob != '')
        OR EXISTS(SELECT 1 FROM delivered_credentials WHERE secret_blob IS NOT NULL AND secret_blob != '')";

/// The probe over a connection the caller already holds, so the answer is read inside the same transaction that writes the sealed row.
pub struct SealedRows<'a>(pub(crate) &'a Connection);

impl SealedProbe for SealedRows<'_> {
    fn has_sealed_secret_rows(&self) -> Result<bool, ProbeFailed> {
        self.0.query_row(ANY_SEALED, [], |r| r.get::<_, bool>(0)).map_err(|_| ProbeFailed)
    }
}

/// Every sealed row, from the SAME five sources `ANY_SEALED` probes, in the reference's order: connections, webhooks, companion tokens,
/// delivered credentials, then credential requests with no delivered copy (`source_question_id`), so one secret is never listed twice.
/// A new sealed column must join this list AND `ANY_SEALED`. @decision 6ad95cfe
pub(crate) fn list_sealed_secret_rows(conn: &Connection) -> Result<Vec<SealedRow>, StoreError> {
    let mut out = Vec::new();
    let mut collect = |sql: &str, read: &dyn Fn(&rusqlite::Row<'_>) -> rusqlite::Result<SealedRow>| -> Result<(), StoreError> {
        let mut stmt = conn.prepare(sql)?;
        for row in stmt.query_map([], |r| read(r))? {
            out.push(row?);
        }
        Ok(())
    };
    collect(
        "SELECT id, name, project_id, secret_blob FROM connections WHERE secret_blob IS NOT NULL AND secret_blob != '' ORDER BY created_at, rowid",
        &|r| {
            Ok(SealedRow {
                kind: SealedKind::Connection,
                id: r.get(0)?,
                name: r.get(1)?,
                project_id: r.get(2)?,
                blob: r.get::<_, String>(3)?.into(),
                revoked: false,
            })
        },
    )?;
    collect(
        "SELECT id, name, secret_blob FROM webhook_endpoints WHERE secret_blob IS NOT NULL AND secret_blob != '' ORDER BY created_at, rowid",
        &|r| {
            Ok(SealedRow {
                kind: SealedKind::Webhook,
                id: r.get(0)?,
                name: r.get(1)?,
                project_id: None,
                blob: r.get::<_, String>(2)?.into(),
                revoked: false,
            })
        },
    )?;
    collect(
        "SELECT session_id, name, bot_token_blob FROM companion_config WHERE bot_token_blob IS NOT NULL AND bot_token_blob != '' ORDER BY created_at, rowid",
        &|r| {
            let id: String = r.get(0)?;
            let name: Option<String> = r.get(1)?;
            Ok(SealedRow {
                kind: SealedKind::Companion,
                name: name.filter(|n| !n.is_empty()).unwrap_or_else(|| id.clone()),
                id,
                project_id: None,
                blob: r.get::<_, String>(2)?.into(),
                revoked: false,
            })
        },
    )?;
    collect(
        "SELECT id, project_id, credential_env_var, secret_blob, revoked_at FROM delivered_credentials WHERE secret_blob IS NOT NULL AND secret_blob != '' ORDER BY delivered_at, id",
        &|r| {
            Ok(SealedRow {
                kind: SealedKind::Delivered,
                id: r.get(0)?,
                project_id: r.get(1)?,
                name: r.get(2)?,
                blob: r.get::<_, String>(3)?.into(),
                revoked: r.get::<_, Option<String>>(4)?.is_some(),
            })
        },
    )?;
    collect(
        "SELECT q.id, q.project_id, q.credential_env_var, q.secret_blob FROM questions q
         WHERE q.secret_blob IS NOT NULL AND q.secret_blob != ''
           AND NOT EXISTS (SELECT 1 FROM delivered_credentials d WHERE d.source_question_id = q.id)
         ORDER BY q.created_at, q.id",
        &|r| {
            Ok(SealedRow {
                kind: SealedKind::Question,
                id: r.get(0)?,
                project_id: r.get(1)?,
                name: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                blob: r.get::<_, String>(3)?.into(),
                revoked: false,
            })
        },
    )?;
    Ok(out)
}

/// The secret-key health store over the connection a store job already holds, so every decision and its write share ONE job.
pub struct ConnSecretKeyStore<'a>(&'a Connection);

fn fault(e: impl std::fmt::Display) -> KeyStoreFault {
    KeyStoreFault(e.to_string())
}

impl SecretKeyStore for ConnSecretKeyStore<'_> {
    fn meta_get(&self, key: &str) -> Result<Option<String>, KeyStoreFault> {
        meta::get(self.0, key).map_err(fault)
    }

    fn meta_set(&self, key: &str, value: &str) -> Result<(), KeyStoreFault> {
        meta::set(self.0, key, value).map_err(fault)
    }

    fn meta_delete(&self, key: &str) -> Result<(), KeyStoreFault> {
        meta::delete(self.0, key).map_err(fault)
    }

    fn has_sealed_secret_rows(&self) -> Result<bool, KeyStoreFault> {
        SealedRows(self.0).has_sealed_secret_rows().map_err(|_| KeyStoreFault("the sealed-row probe could not be answered".to_owned()))
    }

    fn sealed_rows(&self) -> Result<Vec<SealedRow>, KeyStoreFault> {
        list_sealed_secret_rows(self.0).map_err(fault)
    }

    fn effective_delivered_ids(&self) -> Result<HashSet<String>, KeyStoreFault> {
        effective_delivered_ids(self.0).map_err(fault)
    }

    fn project_name(&self, project_id: &str) -> Result<Option<String>, KeyStoreFault> {
        self.0.query_row("SELECT name FROM projects WHERE id = ?", [project_id], |r| r.get(0)).optional().map_err(fault)
    }
}

/// The delivered credentials that are the newest LIVE row of their (project, env var): the one a spawn is actually handed. The same order
/// as the delivery read (`delivered_at`, then `id`, as plain text), so the two cannot disagree about which row wins.
fn effective_delivered_ids(conn: &Connection) -> Result<HashSet<String>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT d.id FROM delivered_credentials d WHERE d.revoked_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM delivered_credentials o
           WHERE o.project_id = d.project_id AND o.credential_env_var = d.credential_env_var AND o.revoked_at IS NULL
             AND (o.delivered_at > d.delivered_at OR (o.delivered_at = d.delivered_at AND o.id > d.id)))",
    )?;
    let ids = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<HashSet<_>, _>>()?;
    Ok(ids)
}

impl Store {
    /// Runs `f` over the secret-key store as ONE job: the file read, the meta read and the meta write of a decision cannot interleave with
    /// another observer's. Never await between them. @decision 832463ae
    pub async fn secret_key_job<T, F>(&self, f: F) -> Result<T, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&dyn SecretKeyStore) -> T + Send + 'static,
    {
        self.call(move |conn| Ok(f(&ConnSecretKeyStore(conn)))).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{insert_project, insert_row, mem};

    fn mem_without_foreign_keys() -> Connection {
        let conn = mem();
        conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        conn
    }

    fn sealed(conn: &Connection) -> bool {
        SealedRows(conn).has_sealed_secret_rows().unwrap()
    }

    #[test]
    fn an_empty_database_has_nothing_sealed() {
        assert!(!sealed(&mem()));
    }

    #[test]
    fn each_of_the_five_columns_alone_counts_and_empty_or_null_does_not() {
        type Case<'a> = (&'a str, &'a str, &'a [(&'a str, &'a str)]);
        let cases: [Case; 5] = [
            ("connections", "secret_blob", &[("id", "c1"), ("name", "c"), ("host", "h"), ("auth_scheme", "bearer")]),
            (
                "webhook_endpoints",
                "secret_blob",
                &[("id", "w1"), ("path", "/p"), ("name", "w"), ("source_type", "generic"), ("mode", "wake")],
            ),
            ("companion_config", "bot_token_blob", &[("session_id", "s1"), ("allowed_chat_id", "1")]),
            ("questions", "secret_blob", &[("id", "q1"), ("title", "t")]),
            (
                "delivered_credentials",
                "secret_blob",
                &[("id", "d1"), ("credential_env_var", "K"), ("delivered_at", "2026-01-01T00:00:00.000Z")],
            ),
        ];
        for (table, column, extra) in cases {
            for (blob, want) in [("", false), ("v1:iv:tag:ct", true)] {
                let conn = mem_without_foreign_keys();
                insert_project(&conn, "p");
                let mut set: Vec<(&str, &str)> = extra.to_vec();
                set.push((column, blob));
                insert_row(&conn, table, &set);
                assert_eq!(sealed(&conn), want, "{table}.{column} = {blob:?}");
                let listed = list_sealed_secret_rows(&conn).unwrap();
                assert_eq!(listed.len(), usize::from(want), "the list and the probe read the same column: {table}.{column} = {blob:?}");
            }
        }
    }

    #[test]
    fn the_list_has_the_reference_order_names_and_never_lists_one_secret_twice() {
        let conn = mem_without_foreign_keys();
        insert_project(&conn, "p");
        insert_row(&conn, "questions", &[("id", "q-copied"), ("title", "t"), ("secret_blob", "v1:a"), ("credential_env_var", "COPIED")]);
        insert_row(&conn, "questions", &[("id", "q-lone"), ("title", "t"), ("secret_blob", "v1:b")]);
        insert_row(
            &conn,
            "delivered_credentials",
            &[
                ("id", "d1"),
                ("credential_env_var", "K"),
                ("delivered_at", "2026-01-01T00:00:00.000Z"),
                ("secret_blob", "v1:c"),
                ("source_question_id", "q-copied"),
                ("project_id", "p"),
            ],
        );
        insert_row(&conn, "companion_config", &[("session_id", "s1"), ("allowed_chat_id", "1"), ("bot_token_blob", "v1:d")]);
        insert_row(
            &conn,
            "connections",
            &[("id", "c1"), ("name", "conn"), ("host", "h"), ("auth_scheme", "bearer"), ("secret_blob", "v1:e")],
        );
        insert_row(
            &conn,
            "webhook_endpoints",
            &[("id", "w1"), ("path", "/p"), ("name", "hook"), ("source_type", "generic"), ("mode", "wake"), ("secret_blob", "v1:f")],
        );
        let listed: Vec<_> = list_sealed_secret_rows(&conn).unwrap().into_iter().map(|r| (r.kind, r.id, r.name)).collect();
        assert_eq!(
            listed,
            vec![
                (SealedKind::Connection, "c1".to_owned(), "conn".to_owned()),
                (SealedKind::Webhook, "w1".to_owned(), "hook".to_owned()),
                (SealedKind::Companion, "s1".to_owned(), "s1".to_owned()),
                (SealedKind::Delivered, "d1".to_owned(), "K".to_owned()),
                (SealedKind::Question, "q-lone".to_owned(), String::new()),
            ],
            "the question that has a delivered copy is not listed again"
        );
    }

    #[test]
    fn the_effective_delivered_row_is_the_newest_live_one_of_its_project_and_variable() {
        let conn = mem_without_foreign_keys();
        insert_project(&conn, "p");
        insert_project(&conn, "q");
        let at = |id: &'static str, project: &'static str, var: &'static str, delivered: &'static str| {
            insert_row(
                &conn,
                "delivered_credentials",
                &[("id", id), ("project_id", project), ("credential_env_var", var), ("delivered_at", delivered), ("secret_blob", "v1:x")],
            );
        };
        at("old", "p", "A", "2026-01-01T00:00:00.000Z");
        at("new", "p", "A", "2026-01-02T00:00:00.000Z");
        at("tie-a", "p", "B", "2026-01-01T00:00:00.000Z");
        at("tie-b", "p", "B", "2026-01-01T00:00:00.000Z");
        at("other-project", "q", "A", "2026-01-01T00:00:00.000Z");
        at("revoked-newest", "p", "C", "2026-01-03T00:00:00.000Z");
        at("live-older", "p", "C", "2026-01-02T00:00:00.000Z");
        conn.execute("UPDATE delivered_credentials SET revoked_at = '2026-02-01T00:00:00.000Z' WHERE id = 'revoked-newest'", []).unwrap();
        let mut got: Vec<_> = effective_delivered_ids(&conn).unwrap().into_iter().collect();
        got.sort();
        assert_eq!(
            got,
            ["live-older", "new", "other-project", "tie-b"],
            "newest live per (project, variable); ties go to the larger id; revoked never wins"
        );
    }

    #[test]
    fn a_project_name_reads_through_the_store_and_an_unknown_project_has_none() {
        let conn = mem_without_foreign_keys();
        insert_project(&conn, "p");
        let store = ConnSecretKeyStore(&conn);
        assert_eq!(store.project_name("p").unwrap().as_deref(), Some("p"));
        assert_eq!(store.project_name("gone").unwrap(), None);
    }

    #[tokio::test]
    async fn the_job_runs_the_closure_over_the_real_store_in_one_call() {
        let dir = std::env::temp_dir().join(format!("sealed-job-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::boot(&dir).await.unwrap();
        let seen = store
            .secret_key_job(|s| {
                s.meta_set("secret-key:t", "v").unwrap();
                (s.meta_get("secret-key:t").unwrap(), s.has_sealed_secret_rows().unwrap())
            })
            .await
            .unwrap();
        assert_eq!(seen, (Some("v".to_owned()), false));
        store.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_null_question_blob_is_not_sealed() {
        let conn = mem_without_foreign_keys();
        insert_project(&conn, "p");
        insert_row(&conn, "questions", &[("title", "unanswered")]);
        let null_blobs: i64 = conn.query_row("SELECT COUNT(*) FROM questions WHERE secret_blob IS NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(null_blobs, 1, "the fixture row really has a NULL blob");
        assert!(!sealed(&conn));
    }

    #[test]
    fn a_failed_read_is_an_unanswered_probe_never_a_no() {
        let conn = mem();
        conn.execute_batch("DROP TABLE delivered_credentials").unwrap();
        assert_eq!(SealedRows(&conn).has_sealed_secret_rows(), Err(ProbeFailed));
    }
}
