//! `project_merge_gate_state`: one row per (project, repo), created lazily by the landing recorder (a later card). TS `Db.getMergeGateState`,
//! `listMergeGateStates`, `putMergeGateState` (db.ts 12362 to 12379) and `SessionService.clearMergeGateOwedOnCadenceChange`
//! (sessions/service.ts 27862). The pure transitions are `loom_contract::config::merge_gate_state`.

use loom_contract::config::merge_gate_state::{apply_cadence_cleared, MergeGateState};
use rusqlite::types::Value;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::repo::query_all;
use crate::time::iso_now;
use crate::StoreError;

/// A column as TS reads it: `Number(x) || 0`, so text or a real never errors and an unparsable value is 0.
fn number_or_zero(v: Value) -> i64 {
    match v {
        Value::Integer(n) => n,
        Value::Real(f) if f.is_finite() => f as i64,
        Value::Text(t) => t.trim().parse::<f64>().ok().filter(|f| f.is_finite()).map_or(0, |f| f as i64),
        _ => 0,
    }
}

/// JavaScript truthiness of a stored value (`!!x`).
fn truthy(v: &Value) -> bool {
    match v {
        Value::Integer(n) => *n != 0,
        Value::Real(f) => *f != 0.0 && !f.is_nan(),
        Value::Text(t) => !t.is_empty(),
        Value::Blob(_) => true,
        Value::Null => false,
    }
}

fn text(v: Value) -> Option<String> {
    match v {
        Value::Text(t) => Some(t),
        _ => None,
    }
}

/// The row as TS `toMergeGateState` reads it: a malformed ring or failure blob degrades to its default, and so does any column of the
/// wrong type, so a hand-corrupted row can never block the owner's cadence PATCH. A valid-JSON ring that is not an array also degrades
/// to empty here, where TS would throw.
fn state(r: &Row<'_>) -> rusqlite::Result<(String, MergeGateState)> {
    let json = |col: &str| -> rusqlite::Result<Option<serde_json::Value>> {
        Ok(text(r.get::<_, Value>(col)?).and_then(|raw| serde_json::from_str(&raw).ok()))
    };
    let recent = match json("recent_json")? {
        Some(serde_json::Value::Array(rows)) => rows,
        _ => Vec::new(),
    };
    Ok((
        r.get("repo_key")?,
        MergeGateState {
            ungated_since_last_pass: number_or_zero(r.get("ungated_since_last_pass")?),
            gate_owed: truthy(&r.get("gate_owed")?),
            last_pass_at: text(r.get("last_pass_at")?),
            last_pass_sha: text(r.get("last_pass_sha")?),
            recent,
            last_failure: json("last_failure_json")?.filter(|v| !v.is_null()),
        },
    ))
}

/// Every stored (repo, state) row of a project, ordered by repo key.
pub(crate) fn list(conn: &Connection, project_id: &str) -> Result<Vec<(String, MergeGateState)>, StoreError> {
    query_all(conn, "SELECT * FROM project_merge_gate_state WHERE project_id = ?1 ORDER BY repo_key", [project_id], state)
}

/// A (project, repo)'s state; all zero when it has no row yet.
pub(crate) fn get(conn: &Connection, project_id: &str, repo_key: &str) -> Result<MergeGateState, StoreError> {
    let row = conn
        .query_row("SELECT * FROM project_merge_gate_state WHERE project_id = ?1 AND repo_key = ?2", [project_id, repo_key], state)
        .optional()?;
    Ok(row.map(|(_, s)| s).unwrap_or_default())
}

/// Upserts the whole state, stamping `updated_at` now.
pub(crate) fn put(conn: &Connection, project_id: &str, repo_key: &str, st: &MergeGateState) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO project_merge_gate_state (project_id, repo_key, ungated_since_last_pass, gate_owed, last_pass_at, last_pass_sha, recent_json, last_failure_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(project_id, repo_key) DO UPDATE SET ungated_since_last_pass = excluded.ungated_since_last_pass, gate_owed = excluded.gate_owed,
           last_pass_at = excluded.last_pass_at, last_pass_sha = excluded.last_pass_sha, recent_json = excluded.recent_json,
           last_failure_json = excluded.last_failure_json, updated_at = excluded.updated_at",
        params![
            project_id,
            repo_key,
            st.ungated_since_last_pass,
            i64::from(st.gate_owed),
            st.last_pass_at,
            st.last_pass_sha,
            serde_json::to_string(&st.recent)?,
            st.last_failure.as_ref().map(serde_json::to_string).transpose()?,
            iso_now(),
        ],
    )?;
    Ok(())
}

/// A human cadence change: clears `gate_owed` on every repo of the project that owes a gate, all with the one `at`. Returns the repo keys
/// cleared. Runs inside the caller's transaction (TS runs it after the config write; here a failure rolls the config back too).
pub(crate) fn clear_owed_at(conn: &Connection, project_id: &str, at: &str) -> Result<Vec<String>, StoreError> {
    let mut cleared = Vec::new();
    for (repo_key, st) in list(conn, project_id)? {
        if let Some(next) = apply_cadence_cleared(&st, at) {
            put(conn, project_id, &repo_key, &next)?;
            cleared.push(repo_key);
        }
    }
    Ok(cleared)
}

/// [`clear_owed_at`] stamped now. Public for the gateway's `MergeGateCadenceSink`, which only holds the write's `Transaction`.
pub fn clear_owed_on_cadence_change(tx: &rusqlite::Transaction<'_>, project_id: &str) -> Result<Vec<String>, StoreError> {
    clear_owed_at(tx, project_id, &iso_now())
}

impl crate::Store {
    pub async fn merge_gate_state_get(&self, project_id: String, repo_key: String) -> Result<MergeGateState, StoreError> {
        self.call(move |conn| get(conn, &project_id, &repo_key)).await
    }

    pub async fn merge_gate_state_put(&self, project_id: String, repo_key: String, st: MergeGateState) -> Result<(), StoreError> {
        self.call(move |conn| put(conn, &project_id, &repo_key, &st)).await
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{insert_project, mem};

    const AT: &str = "2026-12-05T10:00:00.000Z";

    fn owed(n: i64) -> MergeGateState {
        MergeGateState { ungated_since_last_pass: n, gate_owed: true, ..MergeGateState::default() }
    }

    fn raw(conn: &Connection, project: &str, repo: &str) -> (i64, i64, String, String) {
        conn.query_row(
            "SELECT ungated_since_last_pass, gate_owed, recent_json, updated_at FROM project_merge_gate_state WHERE project_id = ?1 AND repo_key = ?2",
            [project, repo],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap()
    }

    #[test]
    fn a_state_round_trips_and_a_missing_row_reads_as_all_zero() {
        let conn = mem();
        insert_project(&conn, "p");
        assert_eq!(get(&conn, "p", "primary").unwrap(), MergeGateState::default());
        assert!(list(&conn, "p").unwrap().is_empty(), "a get never creates a row");
        let st = MergeGateState {
            ungated_since_last_pass: 2,
            gate_owed: true,
            last_pass_at: Some("t".into()),
            last_pass_sha: Some("s".into()),
            recent: vec![json!({"result": "pass", "extra": [1]})],
            last_failure: Some(json!({"result": "fail"})),
        };
        put(&conn, "p", "primary", &st).unwrap();
        assert_eq!(get(&conn, "p", "primary").unwrap(), st);
    }

    #[test]
    fn a_malformed_ring_or_failure_blob_degrades_to_its_default() {
        let conn = mem();
        insert_project(&conn, "p");
        conn.execute(
            "INSERT INTO project_merge_gate_state (project_id, repo_key, recent_json, last_failure_json, updated_at) VALUES ('p', 'primary', '{nope', 'null', 't')",
            [],
        )
        .unwrap();
        assert_eq!(get(&conn, "p", "primary").unwrap(), MergeGateState::default());
    }

    #[test]
    fn a_column_of_the_wrong_type_reads_as_ts_number_or_zero_and_never_errors() {
        let conn = mem();
        insert_project(&conn, "p");
        for (repo, counter, owed) in [("real", "2.9", "1.5"), ("junk", "'abc'", "''")] {
            conn.execute(
                &format!("INSERT INTO project_merge_gate_state (project_id, repo_key, ungated_since_last_pass, gate_owed, last_pass_at, recent_json, updated_at) VALUES ('p', '{repo}', {counter}, {owed}, 5, 7, 't')"),
                [],
            )
            .unwrap();
        }
        let read = |repo: &str| get(&conn, "p", repo).unwrap();
        assert_eq!((read("real").ungated_since_last_pass, read("real").gate_owed), (2, true));
        assert_eq!((read("junk").ungated_since_last_pass, read("junk").gate_owed), (0, false));
        assert_eq!(
            (read("junk").last_pass_at, read("junk").recent),
            (Some("5".to_owned()), Vec::new()),
            "SQLite stores the numbers as text; a number ring is valid JSON but no array, so it reads as empty"
        );
        assert_eq!(list(&conn, "p").unwrap().len(), 2, "the whole list reads, so a cadence PATCH is never blocked");
    }

    #[test]
    fn a_valid_json_ring_that_is_not_an_array_degrades_to_empty() {
        let conn = mem();
        insert_project(&conn, "p");
        conn.execute("INSERT INTO project_merge_gate_state (project_id, repo_key, recent_json, updated_at) VALUES ('p', 'primary', '{\"a\":1}', 't')", []).unwrap();
        assert!(get(&conn, "p", "primary").unwrap().recent.is_empty());
    }

    #[test]
    fn the_clear_writes_the_ts_ring_row_byte_for_byte() {
        let conn = mem();
        insert_project(&conn, "p");
        put(&conn, "p", "primary", &owed(3)).unwrap();
        clear_owed_at(&conn, "p", AT).unwrap();
        // JSON.stringify of the literal `{ at, result: "cleared", opId: null, fromSha: null, toSha: null, reason: "cadence-changed" }`
        // (merge-gate-interval.ts:173), inside the array JSON.stringify(st.recent) writes (db.ts:12378).
        let ts =
            r#"[{"at":"2026-12-05T10:00:00.000Z","result":"cleared","opId":null,"fromSha":null,"toSha":null,"reason":"cadence-changed"}]"#;
        let (counter, gate_owed, recent, _) = raw(&conn, "p", "primary");
        assert_eq!((counter, gate_owed, recent.as_str()), (3, 0, ts), "owed cleared, counter kept, ring row exactly as TS stringifies it");
    }

    #[test]
    fn only_the_repos_that_owe_a_gate_are_written_and_they_share_one_at() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_project(&conn, "other");
        put(&conn, "p", "primary", &owed(1)).unwrap();
        put(&conn, "p", "docs", &owed(2)).unwrap();
        put(&conn, "p", "quiet", &MergeGateState { ungated_since_last_pass: 5, ..MergeGateState::default() }).unwrap();
        put(&conn, "other", "primary", &owed(9)).unwrap();
        conn.execute("UPDATE project_merge_gate_state SET updated_at = 'old'", []).unwrap();

        let cleared = clear_owed_at(&conn, "p", AT).unwrap();

        assert_eq!(cleared, ["docs", "primary"]);
        let at_of = |repo: &str| get(&conn, "p", repo).unwrap().recent[0]["at"].clone();
        assert_eq!((at_of("docs"), at_of("primary")), (json!(AT), json!(AT)), "one `at` for every cleared repo");
        let quiet = raw(&conn, "p", "quiet");
        assert_eq!((quiet.0, quiet.1, quiet.2.as_str(), quiet.3.as_str()), (5, 0, "[]", "old"), "a repo owing nothing is not written");
        let other = raw(&conn, "other", "primary");
        assert_eq!((other.1, other.2.as_str(), other.3.as_str()), (1, "[]", "old"), "another project is untouched");
        assert_ne!(raw(&conn, "p", "primary").3, "old", "updated_at is the store's now");
    }

    #[test]
    fn a_project_with_no_rows_stays_without_rows() {
        let conn = mem();
        insert_project(&conn, "p");
        assert!(clear_owed_at(&conn, "p", AT).unwrap().is_empty());
        assert!(list(&conn, "p").unwrap().is_empty());
    }
}
