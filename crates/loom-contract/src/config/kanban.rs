//! The board's column layout: the platform default and the one project override that changes it.
//!
//! A column is passed through exactly as stored (it may carry `accentColor`, `wipLimit`, `excludeFromIdleWatchdog` and an absent `role`);
//! only `key` and `role` are ever read from it.

use serde_json::{json, Value};

fn column(key: &str, label: &str, role: &str) -> Value {
    json!({ "key": key, "label": label, "role": role })
}

pub fn default_kanban_columns() -> Vec<Value> {
    vec![
        column("inbox", "Inbox", "intake"),
        column("backlog", "Backlog", "defaultLanding"),
        column("todo", "To Do", "workReady"),
        column("in_progress", "In Progress", "active"),
        column("waiting", "Waiting", "parked"),
        column("review", "Review", "review"),
        column("done", "Done", "terminal"),
    ]
}

/// A column whose `key` is a string and whose `role`, when present, is a string or null.
fn is_usable(column: &Value) -> bool {
    column.get("key").is_some_and(Value::is_string) && column.get("role").is_none_or(|r| r.is_null() || r.is_string())
}

/// A project's own `kanbanColumns` replaces the platform default wholesale. A stored value that is not a list of usable columns is an
/// error, never a silent fall back to the default. An absent or explicit-null value is unset (TS `override.kanbanColumns ?? defaults`).
pub fn resolve_kanban_columns(project_override: Option<&Value>) -> Result<Vec<Value>, String> {
    match project_override {
        None | Some(Value::Null) => Ok(default_kanban_columns()),
        Some(Value::Array(cols)) if cols.iter().all(is_usable) => Ok(cols.clone()),
        Some(_) => Err("the project's kanbanColumns is not a list of columns with a string key and a string or null role".into()),
    }
}

/// The key of the column carrying `role`; a board with none falls back to its last column for `terminal`
/// and its first for `defaultLanding`, and has no column for any other role.
pub fn column_key_for_role<'a>(columns: &'a [Value], role: &str) -> Option<&'a str> {
    let key = |c: &'a Value| c.get("key").and_then(Value::as_str);
    if let Some(c) = columns.iter().find(|c| c.get("role").and_then(Value::as_str) == Some(role)) {
        return key(c);
    }
    match role {
        "terminal" => columns.last().and_then(key),
        "defaultLanding" => columns.first().and_then(key),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_is_the_role_column_when_present() {
        assert_eq!(column_key_for_role(&default_kanban_columns(), "terminal"), Some("done"));
    }

    #[test]
    fn terminal_falls_back_to_the_last_column_and_a_role_less_column_is_fine() {
        let cols = vec![json!({ "key": "a", "label": "A" }), json!({ "key": "b", "label": "B", "role": null })];
        assert_eq!(column_key_for_role(&cols, "terminal"), Some("b"));
        assert_eq!(column_key_for_role(&cols, "workReady"), None);
    }

    #[test]
    fn an_override_is_returned_verbatim_with_every_stored_key() {
        let cols = json!([{ "key": "x", "label": "X", "accentColor": "#fff", "wipLimit": 3, "excludeFromIdleWatchdog": true }, { "key": "y", "label": "Y" }]);
        assert_eq!(resolve_kanban_columns(Some(&cols)).unwrap(), cols.as_array().unwrap().clone());
        assert_eq!(resolve_kanban_columns(None).unwrap().len(), 7);
    }

    #[test]
    fn an_explicit_null_override_is_the_default_board() {
        assert_eq!(resolve_kanban_columns(Some(&Value::Null)).unwrap(), default_kanban_columns());
    }

    #[test]
    fn an_override_that_does_not_parse_is_refused_not_replaced_by_the_default() {
        for bad in [json!("done"), json!([{ "label": "no key" }]), json!([{ "key": "a", "role": 5 }]), json!({ "key": "a" })] {
            assert!(resolve_kanban_columns(Some(&bad)).is_err(), "{bad}");
        }
    }
}
