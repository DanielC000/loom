//! `setProjectConfigSafe`: the one writer behind the project-config REST PATCH and (later) the three MCP `project_configure` tools. It is
//! the only place the echo rejects and the board re-key run, so no caller can skip them (TS decisions a253cec8, eccd874c, a0cafef2,
//! sha:e9256a4f: the check lives in the writer, never at a handler). The caller supplies the merged config and its own post-write step;
//! everything else is decided here, inside the transaction that holds the stored config.

use rusqlite::Transaction;
use serde_json::Value;

use crate::board_layout::apply_board_columns;
use crate::config_read::{Before, ConfigReplace};
use crate::mask::masked_echo_error;
use crate::projects::replace_config_within;
use crate::repo::in_tx;
use crate::{Store, StoreError};
use loom_contract::config::board_rekey::board_change;

/// Why a safe write stored nothing.
#[derive(Debug, Clone, PartialEq)]
pub enum SafeRefusal<R> {
    /// The write itself is unacceptable: a masked read echoed back, or a board left without a landing column. The text is the reply.
    Invalid(String),
    /// The caller's own closure refused.
    Caller(R),
}

impl Store {
    /// Replaces a project's stored override with the config `f` computes, as ONE transaction (see `project_config_replace`; `f` must
    /// not call back into the `Store`). Past `f`: a value that is a masked read echoed back is refused; a changed column key set moves
    /// the cards on dropped columns to the landing lane in the same write, and `kanbanColumns` is stored by that re-key, last. `post`
    /// then runs inside the transaction, after the re-key and before the history row is recorded, and its result is returned.
    pub async fn project_config_set_safe<R: Send + 'static, P: Send + 'static, Q: Send + 'static>(
        &self,
        id: String,
        actor: String,
        f: impl FnOnce(&Transaction<'_>, &Before) -> Result<(Value, P), R> + Send + 'static,
        post: impl FnOnce(&Transaction<'_>, &Before, &Value, P) -> Result<Q, StoreError> + Send + 'static,
    ) -> Result<ConfigReplace<SafeRefusal<R>, Q>, StoreError> {
        self.call(move |conn| in_tx(conn, |tx| set_safe_within(tx, &id, &actor, f, post))).await
    }
}

/// `project_config_set_safe` for a caller that already holds the write transaction, so it can add writes of its own to the same one.
pub(crate) fn set_safe_within<R, P, Q>(
    tx: &Transaction<'_>,
    id: &str,
    actor: &str,
    f: impl FnOnce(&Transaction<'_>, &Before) -> Result<(Value, P), R>,
    post: impl FnOnce(&Transaction<'_>, &Before, &Value, P) -> Result<Q, StoreError>,
) -> Result<ConfigReplace<SafeRefusal<R>, Q>, StoreError> {
    replace_config_within(
        tx,
        id,
        actor,
        move |tx, before| {
            let (merged, payload) = f(tx, before).map_err(SafeRefusal::Caller)?;
            if let Some(error) = masked_echo_error(&merged, &before.config) {
                return Err(SafeRefusal::Invalid(error));
            }
            let rekey = board_change(&before.config, &merged).map_err(SafeRefusal::Invalid)?;
            let next = match (&rekey, merged) {
                (Some(_), Value::Object(mut map)) => {
                    map.shift_remove("kanbanColumns");
                    Value::Object(map)
                }
                (_, merged) => merged,
            };
            Ok((next, (rekey, payload)))
        },
        move |tx, before, next, (rekey, payload)| {
            if let Some(r) = rekey {
                apply_board_columns(tx, id, next, &r.columns, &r.moves, &r.landing)?;
            }
            post(tx, before, next, payload)
        },
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::booted;
    use crate::testing::TempDir;
    use crate::{ProjectEdit, ProjectEdited, Walks};
    use loom_contract::project::Project;

    async fn store_with(config: Value) -> (Store, TempDir) {
        let (store, home) = booted("safe").await;
        let project = Project {
            id: "p1".into(),
            name: "p1".into(),
            repo_path: "/r".into(),
            vault_path: "/v".into(),
            config,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            archived_at: None,
            reserved: false,
            reference_repos: vec![],
            no_gate_by_design: false,
            deny_globs: vec![],
            repos: vec![],
            vault_only: false,
        };
        store.project_insert(project, Walks::new()).await.unwrap();
        (store, home)
    }

    async fn set(store: &Store, merged: Value) -> ConfigReplace<SafeRefusal<()>, ()> {
        store
            .project_config_set_safe("p1".into(), "human".into(), move |_, _| Ok::<_, ()>((merged, ())), |_, _, _, ()| Ok(()))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_masked_echo_is_refused_before_anything_is_written() {
        let (store, _home) = store_with(json!({"sessionEnv": {"TOKEN": "s3cr3t"}})).await;
        let out = set(&store, json!({"sessionEnv": {"TOKEN": "••••••"}})).await;
        assert!(
            matches!(&out, ConfigReplace::Refused(SafeRefusal::Invalid(m)) if m.starts_with("sessionEnv write rejected: TOKEN")),
            "{out:?}"
        );
        assert_eq!(store.project_get("p1".into()).await.unwrap().unwrap().config, json!({"sessionEnv": {"TOKEN": "s3cr3t"}}));
    }

    /// A legacy non-string stored value is masked to same-length filler on read (`String(value)`), so the filler echoed back must be refused.
    #[tokio::test]
    async fn a_masked_echo_over_a_legacy_numeric_value_is_refused() {
        let (store, _home) = store_with(json!({"sessionEnv": {"K": 123456}})).await;
        let out = set(&store, json!({"sessionEnv": {"K": "••••••"}})).await;
        assert!(
            matches!(&out, ConfigReplace::Refused(SafeRefusal::Invalid(m)) if m.starts_with("sessionEnv write rejected: K")),
            "{out:?}"
        );
        assert_eq!(store.project_get("p1".into()).await.unwrap().unwrap().config, json!({"sessionEnv": {"K": 123456}}));
        let rotated = set(&store, json!({"sessionEnv": {"K": "n3w"}})).await;
        assert!(matches!(rotated, ConfigReplace::Replaced { .. }), "{rotated:?}");
    }

    #[tokio::test]
    async fn a_changed_key_set_re_keys_the_cards_and_stores_the_columns_last() {
        let before = json!({"kanbanColumns": [{"key": "a", "label": "A", "role": "defaultLanding"}, {"key": "b", "label": "B", "role": "terminal"}]});
        let (store, _home) = store_with(before).await;
        store
            .call(|conn| {
                conn.execute("INSERT INTO tasks (id, project_id, title, body, column_key, position, created_at, updated_at) VALUES ('c1', 'p1', 't', '', 'b', 1, 't', 't')", [])?;
                Ok(())
            })
            .await
            .unwrap();
        let cols = json!([{"key": "a", "label": "A", "role": "defaultLanding"}, {"key": "c", "label": "C", "role": "terminal"}]);
        let out = set(&store, json!({"kanbanColumns": cols.clone()})).await;
        assert!(matches!(out, ConfigReplace::Replaced { .. }), "{out:?}");
        let column: String =
            store.call(|c| Ok(c.query_row("SELECT column_key FROM tasks WHERE id = 'c1'", [], |r| r.get(0))?)).await.unwrap();
        assert_eq!(column, "a");
        assert_eq!(store.project_get("p1".into()).await.unwrap().unwrap().config, json!({"kanbanColumns": cols}));
    }

    #[tokio::test]
    async fn the_post_step_result_comes_back_and_a_caller_refusal_is_wrapped() {
        let (store, _home) = store_with(json!({})).await;
        let out = store
            .project_config_set_safe("p1".into(), "human".into(), |_, _| Ok::<_, ()>((json!({"docLint": true}), 7)), |_, _, _, n| Ok(n + 1))
            .await
            .unwrap();
        assert!(matches!(out, ConfigReplace::Replaced { out: 8, .. }));
        let refused = store
            .project_config_set_safe("p1".into(), "human".into(), |_, _| Err::<(Value, ()), _>("no"), |_, _, _, ()| Ok(()))
            .await
            .unwrap();
        assert_eq!(refused, ConfigReplace::Refused(SafeRefusal::Caller("no")));
    }

    #[tokio::test]
    async fn an_edit_reads_the_row_it_decides_on_and_an_unknown_project_never_reaches_the_decision() {
        let (store, _home) = store_with(json!({"docLint": true})).await;
        let seen = store
            .project_update_with_config("p1".into(), "t".into(), |fresh| Err::<ProjectEdit, _>(format!("{}:{}", fresh.name, fresh.config)))
            .await
            .unwrap();
        assert_eq!(seen, ProjectEdited::Refused("p1:{\"docLint\":true}".to_owned()));
        let absent = store
            .project_update_with_config("nope".into(), "t".into(), |_| -> Result<ProjectEdit, ()> { panic!("decided") })
            .await
            .unwrap();
        assert_eq!(absent, ProjectEdited::<()>::NotFound);
    }

    #[tokio::test]
    async fn an_edit_writes_the_config_and_the_fields_together_or_neither_and_records_one_history_row() {
        let stored = json!({"sessionEnv": {"TOKEN": "s3cr3t"}});
        let (store, _home) = store_with(stored.clone()).await;
        let refused = store
            .project_update_with_config("p1".into(), "t".into(), |_| {
                Ok::<_, ()>(ProjectEdit {
                    name: Some("renamed".into()),
                    config: Some(json!({"sessionEnv": {"TOKEN": "••••••"}})),
                    ..ProjectEdit::default()
                })
            })
            .await
            .unwrap();
        assert!(matches!(&refused, ProjectEdited::Invalid(m) if m.starts_with("sessionEnv write rejected: TOKEN")), "{refused:?}");
        let row = store.project_get("p1".into()).await.unwrap().unwrap();
        assert_eq!((row.name.as_str(), &row.config), ("p1", &stored), "a refused config writes not even the name");
        let written = store
            .project_update_with_config("p1".into(), "setup:s".into(), |_| {
                Ok::<_, ()>(ProjectEdit {
                    name: Some("renamed".into()),
                    vault_path: Some("/v2".into()),
                    config: Some(json!({"docLint": true})),
                })
            })
            .await
            .unwrap();
        let ProjectEdited::Written(row) = written else { panic!("{written:?}") };
        assert_eq!((row.name.as_str(), row.vault_path.as_str(), &row.config), ("renamed", "/v2", &json!({"docLint": true})));
        let history = store.project_config_history("p1".into(), 10).await.unwrap();
        assert_eq!(history.iter().map(|h| h.actor.as_str()).collect::<Vec<_>>(), ["setup:s"]);
        let only_fields = store
            .project_update_with_config("p1".into(), "setup:s".into(), |_| {
                Ok::<_, ()>(ProjectEdit { name: Some("again".into()), ..ProjectEdit::default() })
            })
            .await
            .unwrap();
        assert!(matches!(only_fields, ProjectEdited::Written(ref p) if p.name == "again" && p.config == json!({"docLint": true})));
        assert_eq!(store.project_config_history("p1".into(), 10).await.unwrap().len(), 1, "no config given, so no config history row");
    }
}
