//! The two board reads and writes a project-config PATCH needs inside its own transaction: the project's card ids, and the re-key that
//! keeps every card on a column that still exists (TS `listTasks` ids, `applyBoardColumnLayout`, db.ts 10310).

use rusqlite::{params_from_iter, Connection};
use serde_json::Value;

use crate::repo::query_all;
use crate::time::iso_now;
use crate::StoreError;

/// The ids of the project's own cards in board order, so a prefix that matches two reports them as the reference does.
pub fn project_task_ids(conn: &Connection, project_id: &str) -> Result<Vec<String>, StoreError> {
    query_all(conn, "SELECT id FROM tasks WHERE project_id = ?1 ORDER BY column_key, position", [project_id], |r| r.get(0))
}

/// Moves each `rekeys` card to its new column, sweeps any card still on a column the new layout lacks onto `landing`, stores `columns`
/// onto `config` and asserts no card is left orphaned. The caller's transaction is the atomicity: a refusal here leaves nothing written.
pub(crate) fn apply_board_columns(
    conn: &Connection,
    project_id: &str,
    config: &Value,
    columns: &[Value],
    rekeys: &[(String, String)],
    landing: &str,
) -> Result<(), StoreError> {
    let keys: Vec<&str> = columns.iter().filter_map(|c| c.get("key").and_then(Value::as_str)).collect();
    if !keys.contains(&landing) {
        return Err(StoreError::Invariant("defaultLandingKey must be one of the new columns"));
    }
    let now = iso_now();
    for (from, to) in rekeys {
        conn.execute(
            "UPDATE tasks SET column_key = ?, updated_at = ? WHERE project_id = ? AND column_key = ?",
            [to.as_str(), now.as_str(), project_id, from.as_str()],
        )?;
    }
    let marks = keys.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sweep = format!("UPDATE tasks SET column_key = ?, updated_at = ? WHERE project_id = ? AND column_key NOT IN ({marks})");
    conn.execute(&sweep, params_from_iter([landing, now.as_str(), project_id].into_iter().chain(keys.iter().copied())))?;
    let mut stored = config.as_object().cloned().unwrap_or_default();
    stored.insert("kanbanColumns".into(), Value::Array(columns.to_vec()));
    conn.execute(
        "UPDATE projects SET config_json = ? WHERE id = ?",
        [serde_json::to_string(&Value::Object(stored))?.as_str(), project_id],
    )?;
    let count = format!("SELECT COUNT(*) FROM tasks WHERE project_id = ? AND column_key NOT IN ({marks})");
    let orphans: i64 = conn.query_row(&count, params_from_iter(std::iter::once(project_id).chain(keys.iter().copied())), |r| r.get(0))?;
    if orphans > 0 {
        return Err(StoreError::Invariant("the column layout would orphan cards"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{count, insert_project, mem};

    fn card(conn: &Connection, id: &str, column: &str, position: &str) {
        conn.execute(
            "INSERT INTO tasks (id, project_id, title, body, column_key, position, created_at, updated_at) VALUES (?1, 'p', 't', '', ?2, ?3, 't', 't')",
            [id, column, position],
        )
        .unwrap();
    }

    fn columns(keys: &[&str]) -> Vec<Value> {
        keys.iter().map(|k| json!({"key": k, "label": k})).collect()
    }

    #[test]
    fn ids_come_back_in_board_order_for_the_one_project() {
        let conn = mem();
        insert_project(&conn, "p");
        card(&conn, "b", "todo", "2");
        card(&conn, "a", "todo", "1");
        card(&conn, "c", "backlog", "9");
        assert_eq!(project_task_ids(&conn, "p").unwrap(), ["c", "a", "b"]);
        assert!(project_task_ids(&conn, "other").unwrap().is_empty());
    }

    #[test]
    fn a_removed_column_re_keys_its_cards_and_a_pre_existing_orphan_lands_too() {
        let conn = mem();
        insert_project(&conn, "p");
        card(&conn, "a", "old", "1");
        card(&conn, "b", "keep", "1");
        card(&conn, "c", "ghost", "1");
        apply_board_columns(&conn, "p", &json!({"docLint": true}), &columns(&["keep", "land"]), &[("old".into(), "land".into())], "land")
            .unwrap();
        let on = |id: &str| conn.query_row("SELECT column_key FROM tasks WHERE id = ?", [id], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!((on("a"), on("b"), on("c")), ("land".into(), "keep".into(), "land".into()));
        let stored: String = conn.query_row("SELECT config_json FROM projects WHERE id = 'p'", [], |r| r.get(0)).unwrap();
        assert_eq!(stored, r#"{"docLint":true,"kanbanColumns":[{"key":"keep","label":"keep"},{"key":"land","label":"land"}]}"#);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks WHERE column_key NOT IN ('keep','land')"), 0);
    }

    #[test]
    fn a_landing_column_the_layout_lacks_is_refused() {
        let conn = mem();
        insert_project(&conn, "p");
        let refused = apply_board_columns(&conn, "p", &json!({}), &columns(&["a"]), &[], "zzz");
        assert!(matches!(refused, Err(StoreError::Invariant(_))));
    }
}
