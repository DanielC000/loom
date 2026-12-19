//! Whether a project config change drops board columns, and where the cards on them go (TS `setProjectConfigSafe`, tasks/columns.ts).
//! Pure: it reads two configs and plans; the store applies the plan inside the transaction that holds them.

use serde_json::Value;

use super::{column_key_for_role, default_kanban_columns, resolve_kanban_columns};

/// The cards that must move because the board lost columns.
#[derive(Debug, PartialEq)]
pub struct Rekey {
    pub columns: Vec<Value>,
    pub moves: Vec<(String, String)>,
    pub landing: String,
}

fn column_keys(config: &Value) -> Vec<String> {
    let columns = resolve_kanban_columns(config.get("kanbanColumns")).unwrap_or_else(|_| default_kanban_columns());
    let mut keys: Vec<String> = Vec::new();
    for key in columns.iter().filter_map(|c| c.get("key").and_then(Value::as_str)) {
        if !keys.iter().any(|k| k == key) {
            keys.push(key.to_owned());
        }
    }
    keys
}

/// A change to the column KEY SET is the only thing that can orphan a card; anything else is stored as is (`None`).
pub fn board_change(before: &Value, merged: &Value) -> Result<Option<Rekey>, String> {
    let (current, wanted) = (column_keys(before), column_keys(merged));
    let changed = current.len() != wanted.len() || wanted.iter().any(|k| !current.contains(k));
    if !changed {
        return Ok(None);
    }
    let columns = resolve_kanban_columns(merged.get("kanbanColumns")).unwrap_or_else(|_| default_kanban_columns());
    if columns.is_empty() {
        return Err("a board must keep at least one column".into());
    }
    let landing = column_key_for_role(&columns, "defaultLanding").ok_or("the board has no landing column")?.to_owned();
    let moves = current.iter().filter(|k| !wanted.contains(k)).map(|from| (from.clone(), landing.clone())).collect();
    Ok(Some(Rekey { columns, moves, landing }))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn board(keys: &[(&str, &str)]) -> Value {
        json!({"kanbanColumns": keys.iter().map(|(k, role)| json!({"key": k, "label": k, "role": role})).collect::<Vec<_>>()})
    }

    #[test]
    fn a_dropped_column_moves_its_cards_to_the_landing_lane() {
        let before = board(&[("a", "defaultLanding"), ("b", "terminal")]);
        let merged = board(&[("a", "defaultLanding"), ("c", "terminal")]);
        let rekey = board_change(&before, &merged).unwrap().unwrap();
        assert_eq!((rekey.moves, rekey.landing), (vec![("b".to_owned(), "a".to_owned())], "a".to_owned()));
    }

    #[test]
    fn only_a_change_of_the_key_set_plans_anything() {
        let before = board(&[("a", "defaultLanding"), ("b", "terminal")]);
        let relabelled = json!({"kanbanColumns": [{"key": "a", "label": "Z", "role": "defaultLanding"}, {"key": "b", "label": "B", "role": "terminal"}]});
        assert_eq!(board_change(&before, &relabelled), Ok(None));
        assert!(board_change(&before, &json!({"docLint": true})).unwrap().is_some(), "no kanbanColumns means the default board");
    }

    #[test]
    fn an_explicit_null_board_is_the_default_board() {
        let before = json!({"kanbanColumns": null});
        assert_eq!(board_change(&before, &json!({})), Ok(None));
        let merged = board(&[("a", "defaultLanding")]);
        let rekey = board_change(&before, &merged).unwrap().unwrap();
        assert!(rekey.moves.iter().all(|(_, to)| to == "a") && rekey.moves.len() == 7);
    }

    #[test]
    fn an_added_column_alone_plans_a_rekey_with_no_moves() {
        let before = board(&[("a", "defaultLanding")]);
        let merged = board(&[("a", "defaultLanding"), ("b", "terminal")]);
        let rekey = board_change(&before, &merged).unwrap().unwrap();
        assert!(rekey.moves.is_empty() && rekey.landing == "a");
    }
}
