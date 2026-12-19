use rusqlite::Connection;

use loom_contract::companion::is_non_numeric_telegram_chat_id;

use super::{columns, run};

fn booted() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    run(&conn).unwrap();
    conn
}

fn master(conn: &Connection) -> Vec<(String, String, Option<String>)> {
    conn.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn count(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |r| r.get(0)).unwrap()
}

fn marker(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM app_meta WHERE key = ?", [key], |r| r.get(0)).ok()
}

fn project(conn: &Connection) {
    conn.execute("INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p','n','/r','/v','t')", []).unwrap();
}

fn task(conn: &Connection, id: &str, extra: &str) {
    conn.execute(
        &format!(
            "INSERT INTO tasks (id, project_id, title, column_key, created_at, updated_at{}) VALUES ('{id}','p','t','todo','t','t'{})",
            extra.split('|').next().unwrap_or(""),
            extra.split('|').nth(1).unwrap_or("")
        ),
        [],
    )
    .unwrap();
}

#[test]
fn a_fresh_database_gets_every_added_column_and_a_second_boot_changes_nothing() {
    let conn = booted();
    let first = master(&conn);
    for (table, wanted) in [("sessions", columns::SESSIONS), ("tasks", columns::TASKS), ("questions", columns::QUESTIONS)] {
        let have = super::column_names(&conn, table).unwrap();
        assert!(wanted.iter().all(|(name, _)| have.contains(*name)), "{table} is missing a column");
    }
    let changes_before = conn.total_changes();
    run(&conn).unwrap();
    assert_eq!(master(&conn), first);
    assert_eq!(conn.total_changes() - changes_before, 0, "a second boot wrote rows");
}

#[test]
fn merged_stamp_source_is_added_to_the_reference_daemons_older_tasks_table_and_leaves_its_rows_unmarked() {
    let conn = Connection::open_in_memory().unwrap();
    conn.pragma_update(None, "foreign_keys", false).unwrap();
    conn.execute_batch(include_str!("../../../../judge/fixtures/slice/schema.sql")).unwrap();
    assert!(!super::column_names(&conn, "tasks").unwrap().contains("merged_stamp_source"), "the fixture is no longer an older shape");
    project(&conn);
    task(&conn, "a", "|");
    run(&conn).unwrap();
    assert!(super::column_names(&conn, "tasks").unwrap().contains("merged_stamp_source"));
    assert_eq!(count(&conn, "SELECT count(*) FROM tasks WHERE id = 'a' AND merged_stamp_source IS NULL"), 1);
    let before = conn.total_changes();
    run(&conn).unwrap();
    assert_eq!(conn.total_changes() - before, 0, "a second boot wrote rows");
}

#[test]
fn no_index_or_stored_schema_statement_names_merged_stamp_source() {
    let conn = booted();
    let named: Vec<_> = master(&conn)
        .into_iter()
        .filter(|(kind, _, sql)| kind != "table" && sql.as_deref().is_some_and(|s| s.contains("merged_stamp_source")))
        .collect();
    assert!(named.is_empty(), "{named:?}");
}

#[test]
fn held_by_is_backfilled_only_on_the_boot_that_adds_it() {
    let conn = booted();
    project(&conn);
    task(&conn, "a", "|");
    conn.execute_batch("ALTER TABLE tasks DROP COLUMN held_by; UPDATE tasks SET held = 1;").unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM tasks WHERE held_by = 'human'"), 1);
    conn.execute("UPDATE tasks SET held_by = 'agent'", []).unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM tasks WHERE held_by = 'agent'"), 1);
}

#[test]
fn vault_only_is_backfilled_for_a_project_whose_repo_is_its_vault() {
    let conn = booted();
    conn.execute_batch(
        "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('same','n','/x','/x','t'), ('apart','n','/r','/v','t'), ('bare','n','','','t');
         ALTER TABLE projects DROP COLUMN vault_only;",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM projects WHERE vault_only = 1 AND id = 'same'"), 1);
    assert_eq!(count(&conn, "SELECT count(*) FROM projects WHERE vault_only = 1"), 1);
}

#[test]
fn deferral_edges_are_copied_once_with_single_and_array_blockers() {
    let conn = booted();
    project(&conn);
    task(&conn, "one", ", deferred_until_task_id|, 'b1'");
    task(&conn, "many", ", deferred_until_task_id|, '[\"b2\",\"b3\"]'");
    task(&conn, "self", ", deferred_until_task_id|, 'self'");
    conn.execute("DELETE FROM app_meta WHERE key = 'task_deferral_edges_backfill_done'", []).unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations WHERE type = 'blocks' AND gates_deferral = 1"), 3);
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations WHERE from_task_id = 'b2' AND to_task_id = 'many'"), 1);
    conn.execute("UPDATE tasks SET deferred_until_task_id = 'drifted' WHERE id = 'one'", []).unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM task_relations"), 3);
}

#[test]
fn a_legacy_companion_bindings_table_is_rebuilt_without_losing_rows() {
    let conn = booted();
    conn.execute_batch(
        "DROP TABLE companion_bindings;
         CREATE TABLE companion_bindings (session_id TEXT PRIMARY KEY, channel TEXT NOT NULL, chat_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'dm', created_at TEXT);
         INSERT INTO companion_bindings VALUES ('s','telegram','42','dm','t');",
    )
    .unwrap();
    run(&conn).unwrap();
    let pk: i64 =
        conn.query_row("SELECT pk FROM pragma_table_info('companion_bindings') WHERE name = 'session_id'", [], |r| r.get(0)).unwrap();
    assert_eq!(pk, 0);
    assert_eq!(count(&conn, "SELECT count(*) FROM companion_bindings WHERE chat_id = '42' AND flagged_non_private = 0"), 1);
    assert_eq!(count(&conn, "SELECT count(*) FROM sqlite_master WHERE name = 'idx_companion_bindings_session_channel'"), 1);
}

#[test]
fn a_legacy_topics_table_is_renamed_to_agents_before_the_schema_runs() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE topics (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
         CREATE INDEX idx_topics_project ON topics(project_id);
         INSERT INTO topics (id, project_id, name) VALUES ('t1','p','legacy');
         CREATE TABLE sessions (id TEXT PRIMARY KEY, topic_id TEXT, last_activity TEXT);
         CREATE INDEX idx_sessions_topic ON sessions(topic_id);",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM agents WHERE name = 'legacy'"), 1);
    assert_eq!(count(&conn, "SELECT count(*) FROM sqlite_master WHERE name IN ('topics','idx_topics_project','idx_sessions_topic')"), 0);
    assert!(super::column_names(&conn, "sessions").unwrap().contains("agent_id"));
}

#[test]
fn dismissed_at_is_carried_from_read_at_only_when_the_column_is_added() {
    let conn = booted();
    project(&conn);
    conn.execute_batch(
        "PRAGMA foreign_keys = OFF;
         ALTER TABLE questions DROP COLUMN dismissed_at;
         INSERT INTO questions (id, project_id, session_id, title, state, read_at, created_at) VALUES ('q','p','s','?','notice','r','t');",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM questions WHERE dismissed_at = 'r'"), 1);
}

#[test]
fn legacy_cleartext_session_env_and_alert_webhook_history_is_masked_idempotently() {
    let conn = booted();
    project(&conn);
    conn.execute(
        "INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at)
         VALUES ('h','p','[\"sessionEnv\",\"orchestration\"]',
           '{\"sessionEnv\":{\"K\":\"abc\"},\"x\":1}',
           '{\"orchestration\":{\"alertWebhook\":{\"url\":\"https://tok.example.com/h?k=1\",\"events\":[]}},\"sessionEnv\":{}}','human','t')",
        [],
    )
    .unwrap();
    run(&conn).unwrap();
    let (prior, next): (String, String) =
        conn.query_row("SELECT prior_json, next_json FROM project_config_history", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(prior, "{\"sessionEnv\":{\"K\":\"•••\"},\"x\":1}");
    assert_eq!(next, "{\"orchestration\":{\"alertWebhook\":{\"url\":\"https://***\",\"events\":[]}},\"sessionEnv\":{}}");
    run(&conn).unwrap();
    let again: String = conn.query_row("SELECT prior_json FROM project_config_history", [], |r| r.get(0)).unwrap();
    assert_eq!(again, prior);
}

#[test]
fn a_legacy_string_or_array_session_env_in_history_is_masked_too() {
    let conn = booted();
    project(&conn);
    conn.execute(
        "INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at)
         VALUES ('h','p','[\"sessionEnv\"]', '{\"sessionEnv\":\"AB\"}', '{\"sessionEnv\":[\"TOK=abc\"]}','human','t')",
        [],
    )
    .unwrap();
    run(&conn).unwrap();
    let (prior, next): (String, String) =
        conn.query_row("SELECT prior_json, next_json FROM project_config_history", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(prior, "{\"sessionEnv\":{\"0\":\"•\",\"1\":\"•\"}}");
    assert_eq!(next, "{\"sessionEnv\":{\"0\":\"•••••••\"}}");
}

#[test]
fn profile_grants_fan_out_onto_bound_agents_once() {
    let conn = booted();
    project(&conn);
    conn.execute_batch(
        "INSERT INTO connections (id, name, host, auth_scheme, secret_blob, created_at) VALUES ('c-ok','ok','h','bearer','b','t');
         INSERT INTO profiles (id, name, connections, capabilities) VALUES ('pr','prof','[\"c-ok\",\"c-gone\"]','[{\"slug\":\"s1\"}]');
         INSERT INTO agents (id, project_id, name, profile_id, connections) VALUES ('a','p','agent','pr','[\"c-own\"]');",
    )
    .unwrap();
    conn.execute("DELETE FROM app_meta WHERE key = 'profile_credential_grants_fanout_done'", []).unwrap();
    run(&conn).unwrap();
    let (c, k): (String, String) =
        conn.query_row("SELECT connections, capabilities FROM agents WHERE id = 'a'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(c, "[\"c-ok\",\"c-gone\",\"c-own\"]");
    assert_eq!(k, "[{\"slug\":\"s1\"}]");
    assert!(marker(&conn, "profile_credential_grants_fanout_done").is_some());
    conn.execute("UPDATE agents SET connections = '[]'", []).unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM agents WHERE connections = '[]'"), 1);
}

#[test]
fn a_single_companion_inherits_the_legacy_global_home() {
    let conn = booted();
    conn.execute_batch(
        "INSERT INTO companion_config (session_id, bot_token_blob, allowed_chat_id) VALUES ('s','b','1');
         INSERT INTO app_meta (key, value, updated_at) VALUES ('companion_home','{\"channel\":\"telegram\",\"chatId\":\"9\"}','t');",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(marker(&conn, "companion_home:s").as_deref(), Some("{\"channel\":\"telegram\",\"chatId\":\"9\"}"));
    assert_eq!(marker(&conn, "companion_home"), None);
}

#[test]
fn number_finiteness_matches_javascript() {
    let finite = |text: &str| !is_non_numeric_telegram_chat_id("telegram", text);
    for text in ["", "  ", "42", "-1001", "1e3", "0x1f", " 7 ", ".5"] {
        assert!(finite(text), "{text:?}");
    }
    for text in ["\u{FEFF}7", " \u{FEFF}\t7\u{A0}", "\u{2003}7\u{2028}"] {
        assert!(finite(text), "{text:?}");
    }
    for not in ["@chan", "12abc", "Infinity", "-Infinity", "NaN", "0x", "1 2", "inf", "+0x10", "\u{85}7", "7\u{85}"] {
        assert!(!finite(not), "{not:?}");
    }
}

/// The migration's own finiteness check before it moved to `loom_contract::companion`, kept as the oracle for the shared one.
fn legacy_js_number_is_finite(text: &str) -> bool {
    let is_js_whitespace = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}';
    let t = text.trim_matches(is_js_whitespace);
    if t.is_empty() {
        return true;
    }
    let radix_digits = |prefix: &[&str], radix: u32| {
        prefix.iter().find_map(|p| t.strip_prefix(p)).map(|digits| !digits.is_empty() && digits.chars().all(|c| c.is_digit(radix)))
    };
    radix_digits(&["0x", "0X"], 16)
        .or_else(|| radix_digits(&["0o", "0O"], 8))
        .or_else(|| radix_digits(&["0b", "0B"], 2))
        .unwrap_or_else(|| t.parse::<f64>().is_ok_and(f64::is_finite))
}

#[test]
fn the_shared_telegram_predicate_agrees_with_the_migrations_former_finiteness_check() {
    // Radix literals that overflow a double are left out on purpose: the former check called them finite, JavaScript says Infinity.
    // The shared predicate is the corrected one, pinned in `loom_contract::companion` tests.
    let inputs = [
        "",
        "  ",
        "\u{FEFF}5",
        "\u{85}5",
        "5\u{85}",
        "0x1A",
        "0X",
        "0b",
        "0B1",
        "0o7",
        "0O",
        "1e309",
        "-1e309",
        "Infinity",
        "-Infinity",
        "inf",
        "nan",
        "NaN",
        "-12",
        "12.5",
        "+5",
        ".5",
        "5.",
        "1_000",
        "1e3",
        "1E3",
        "-0",
        "+0x10",
        "0x-1",
        "- 5",
        "5 5",
        "\u{2003}7\u{2028}",
        "\u{A0}7",
        "\u{1680}7",
        "\u{180E}7",
        "\u{200B}7",
        "@chan",
        "12abc",
        "0xg",
        "٣",
        "１２",
        "1,5",
        "--5",
        "e5",
        "1e",
        "0x1.8",
        "00012",
        "9007199254740993",
    ];
    for text in inputs {
        assert_eq!(!is_non_numeric_telegram_chat_id("telegram", text), legacy_js_number_is_finite(text), "{text:?}");
    }
}

#[test]
fn a_refused_telegram_seed_is_narrowed_back_to_unseeded_only_when_the_column_is_added() {
    let conn = booted();
    conn.execute_batch(
        "INSERT INTO companion_config (session_id, bot_token_blob, allowed_chat_id, channel, chat_scope) VALUES
           ('refused','b','@chan','telegram','dm'), ('numeric','b','42','telegram','dm'), ('group','b','@chan','telegram','group');
         ALTER TABLE companion_config DROP COLUMN bindings_seeded;",
    )
    .unwrap();
    run(&conn).unwrap();
    let seeded = |id: &str| -> i64 {
        conn.query_row("SELECT bindings_seeded FROM companion_config WHERE session_id = ?", [id], |r| r.get(0)).unwrap()
    };
    assert_eq!((seeded("refused"), seeded("numeric"), seeded("group")), (0, 1, 1));
    conn.execute("UPDATE companion_config SET bindings_seeded = 1", []).unwrap();
    run(&conn).unwrap();
    assert_eq!(seeded("refused"), 1);
}

#[test]
fn a_refused_seed_that_already_has_a_binding_stays_seeded() {
    let conn = booted();
    conn.execute_batch(
        "INSERT INTO companion_config (session_id, bot_token_blob, allowed_chat_id, channel, chat_scope) VALUES ('bound','b','@chan','telegram','dm');
         INSERT INTO companion_bindings (session_id, channel, chat_id, scope) VALUES ('bound','telegram','@chan','dm');
         ALTER TABLE companion_config DROP COLUMN bindings_seeded;",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT bindings_seeded FROM companion_config WHERE session_id = 'bound'"), 1);
}

#[test]
fn the_legacy_policy_tables_are_copied_into_their_v2_tables_once() {
    let conn = booted();
    project(&conn);
    task(&conn, "a", "|");
    conn.execute_batch(
        "INSERT INTO card_policy_matches (task_id, policy_id, recorded_at) VALUES ('a','pol','r');
         INSERT INTO card_policy_waivers (task_id, policy_id, requirement_kind, reason, waived_by, created_at) VALUES ('a','pol','review','why','human','w');
         DELETE FROM app_meta WHERE key LIKE 'card_policy_%_v2_backfill_done';",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(
        count(&conn, "SELECT count(*) FROM card_policy_matches_v2 WHERE task_id = 'a' AND project_id = 'p' AND recorded_at = 'r'"),
        1
    );
    assert_eq!(count(&conn, "SELECT count(*) FROM card_policy_waivers_v2 WHERE task_id = 'a' AND project_id = 'p' AND reason = 'why'"), 1);
    conn.execute_batch("DELETE FROM card_policy_matches_v2; DELETE FROM card_policy_waivers_v2;").unwrap();
    run(&conn).unwrap();
    assert_eq!(
        count(&conn, "SELECT count(*) FROM card_policy_matches_v2") + count(&conn, "SELECT count(*) FROM card_policy_waivers_v2"),
        0
    );
}

#[test]
fn a_session_with_messages_gets_conversation_one_started_at_its_first_message() {
    let conn = booted();
    conn.execute_batch(
        "PRAGMA foreign_keys = OFF;
         INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at) VALUES
           ('m2','s','telegram','1','user','b','2026-02-01'), ('m1','s','telegram','1','user','a','2026-01-01');",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM companion_conversations WHERE session_id = 's' AND seq = 1 AND started_at = '2026-01-01' AND ended_at IS NULL"), 1);
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM companion_conversations"), 1);
}

#[test]
fn answered_credential_questions_become_delivered_credentials_once() {
    let conn = booted();
    project(&conn);
    conn.execute_batch(
        "PRAGMA foreign_keys = OFF;
         INSERT INTO questions (id, session_id, project_id, type, title, state, credential_env_var, secret_blob, answered_at, created_at) VALUES
           ('qa','s','p','credential','t','answered','TOKEN','blob','ans','c'),
           ('qp','s','p','credential','t','pending','TOKEN','blob',NULL,'c'),
           ('qn','s','p','credential','t','answered','','blob','ans','c');",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 1);
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials WHERE source_question_id = 'qa' AND delivered_at = 'ans' AND credential_env_var = 'TOKEN'"), 1);
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM delivered_credentials"), 1);
}

#[test]
fn event_sequence_numbers_follow_rowids_and_the_counter_passes_the_maximum() {
    let conn = booted();
    conn.execute_batch(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, kind) VALUES ('e1','t','m','k'), ('e2','t','m','k'), ('e3','t','m','k');",
    )
    .unwrap();
    conn.execute("UPDATE orchestration_events SET seq = NULL", []).unwrap();
    run(&conn).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM orchestration_events WHERE seq = rowid"), 3);
    conn.execute("INSERT INTO orchestration_event_seq DEFAULT VALUES", []).unwrap();
    assert_eq!(count(&conn, "SELECT max(n) FROM orchestration_event_seq"), 4);
}

#[test]
fn the_fan_out_records_which_grants_a_role_less_profile_moved() {
    let conn = booted();
    project(&conn);
    conn.execute_batch(
        "INSERT INTO connections (id, name, host, auth_scheme, secret_blob, created_at) VALUES ('c-ok','ok','h','bearer','b','t');
         INSERT INTO profiles (id, name, connections, capabilities) VALUES ('pr','prof','[\"c-ok\"]','[{\"slug\":\"s1\"}]');
         INSERT INTO profiles (id, name, role, connections) VALUES ('pr-role','roled','worker','[\"c-ok\"]');
         INSERT INTO agents (id, project_id, name, profile_id, connections) VALUES ('a','p','agent','pr','[\"c-own\"]'), ('b','p','roled','pr-role','[]');
         DELETE FROM app_meta WHERE key = 'profile_credential_grants_fanout_done';",
    )
    .unwrap();
    run(&conn).unwrap();
    assert_eq!(
        marker(&conn, "profile_credential_grants_fanout_exempt").as_deref(),
        Some("{\"v\":1,\"agents\":{\"a\":{\"connections\":[\"c-ok\"],\"capabilities\":[\"s1\"]}}}")
    );
    assert!(marker(&conn, "profile_credential_grants_fanout_summary").is_some());
}

#[test]
fn only_the_profiles_grants_are_filtered_by_slug_an_agents_are_carried_as_stored() {
    let conn = booted();
    project(&conn);
    conn.execute_batch(
        "INSERT INTO profiles (id, name, capabilities) VALUES ('pr','prof','[{\"slug\":\"s1\"},{\"slug\":7},{\"x\":1}]');
         INSERT INTO agents (id, project_id, name, profile_id, capabilities) VALUES ('a','p','agent','pr','[{\"slug\":5},{\"x\":2},{\"slug\":\"own\"}]');
         DELETE FROM app_meta WHERE key = 'profile_credential_grants_fanout_done';",
    )
    .unwrap();
    run(&conn).unwrap();
    let caps: String = conn.query_row("SELECT capabilities FROM agents WHERE id = 'a'", [], |r| r.get(0)).unwrap();
    assert_eq!(caps, "[{\"slug\":\"s1\"},{\"slug\":5},{\"x\":2},{\"slug\":\"own\"}]");
}

fn history_row(conn: &Connection, id: &str, keys: &str, prior: &str, next: &str) {
    conn.execute(
        "INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at) VALUES (?, 'p', ?, ?, ?, 'human', 't')",
        [id, keys, prior, next],
    )
    .unwrap();
}

fn history_sides(conn: &Connection, id: &str) -> (String, String) {
    conn.query_row("SELECT prior_json, next_json FROM project_config_history WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
}

#[test]
fn a_history_side_is_masked_even_when_the_other_side_is_not_an_object() {
    let conn = booted();
    project(&conn);
    history_row(&conn, "env", "[\"sessionEnv\"]", "null", "{\"sessionEnv\":{\"K\":\"abcd\"}}");
    history_row(
        &conn,
        "hook",
        "[\"orchestration\"]",
        "\"text\"",
        "{\"orchestration\":{\"alertWebhook\":{\"url\":\"https://a.example/p\"}}}",
    );
    history_row(&conn, "bad", "[\"sessionEnv\"]", "{not json", "{\"sessionEnv\":{\"K\":\"abcd\"}}");
    run(&conn).unwrap();
    assert_eq!(history_sides(&conn, "env"), ("null".into(), "{\"sessionEnv\":{\"K\":\"••••\"}}".into()));
    assert_eq!(history_sides(&conn, "hook").1, "{\"orchestration\":{\"alertWebhook\":{\"url\":\"https://***\"}}}");
    assert_eq!(history_sides(&conn, "bad").1, "{\"sessionEnv\":{\"K\":\"abcd\"}}");
}

#[test]
fn an_unparseable_webhook_url_in_history_becomes_stars() {
    let conn = booted();
    project(&conn);
    history_row(&conn, "h", "[\"orchestration\"]", "{\"orchestration\":{\"alertWebhook\":{\"url\":\"not a url\"}}}", "{}");
    run(&conn).unwrap();
    assert_eq!(history_sides(&conn, "h").0, "{\"orchestration\":{\"alertWebhook\":{\"url\":\"***\"}}}");
}

/// Node parses it, the `url` crate rejects it (IDNA bidi check); both mask it. See the record's "Intentional differences".
const ARABIC_INDIC_HOST: &str = "http://\u{661}\u{662}\u{663}/";

#[test]
fn the_webhook_masker_matches_the_vectors_the_ts_masker_produced() {
    let doc: serde_json::Value = serde_json::from_str(include_str!("webhook_mask_vectors.json")).unwrap();
    let vectors = doc["vectors"].as_array().unwrap();
    assert!(vectors.len() >= 30);
    for v in vectors {
        let (url, want) = (v["url"].as_str().unwrap(), v["masked"].as_str().unwrap());
        let got = crate::mask::mask_alert_webhook_url(url);
        if url == ARABIC_INDIC_HOST {
            assert_eq!((want, got.as_str()), ("http://***", "***"), "the documented difference moved");
        } else {
            assert_eq!(got, want, "{url:?}");
        }
    }
}

#[test]
fn no_stored_schema_text_carries_a_carriage_return() {
    let conn = booted();
    assert_eq!(count(&conn, "SELECT count(*) FROM sqlite_master WHERE instr(sql, char(13)) > 0"), 0);
}
