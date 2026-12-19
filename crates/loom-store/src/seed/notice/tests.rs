use super::*;
use crate::commondir::Walks;
use crate::seed::setup::seed_setup_home;
use crate::testing::{booted, count, insert_row, mem};

const HOME: &str = "/loom-home";

const SUMMARY: &str = r#"{"v":1,"at":"2026-01-01T00:00:00.000Z","profiles":[
  {"profileId":"p1","profileName":"Dev","orphaned":false,"profileConnections":["c1"],"profileCapabilities":[{"slug":"github"}],"agents":[
    {"agentId":"a1","agentName":"Dev A","projectId":"pr","movedConnections":["c1"],"movedCapabilities":[{"slug":"github"}],
     "droppedCrossProject":[{"kind":"connection","connectionId":"c2"}],"strippedCapabilityBindings":[{"slug":"github","connectionId":"c3"}],"dangling":["c9"]},
    {"agentId":"a2","agentName":"Dev B","projectId":"pr","movedConnections":[],"movedCapabilities":[],"droppedCrossProject":[],"dangling":[]}]},
  {"profileId":"p2","profileName":"Idle","orphaned":true,"profileConnections":["c1"],"profileCapabilities":[{"slug":"web"}],"agents":[]},
  {"profileId":"p3","profileName":"Empty","orphaned":true,"profileConnections":[],"profileCapabilities":[],"agents":[]}]}"#;

const EMPTY_SUMMARY: &str = r#"{"v":1,"at":"2026-01-01T00:00:00.000Z","profiles":[]}"#;

fn name_of(id: &str) -> String {
    match id {
        "c1" => "Prod API".to_owned(),
        "c2" => "Other".to_owned(),
        other => other.to_owned(),
    }
}

fn with_home() -> (Connection, String) {
    let conn = mem();
    seed_setup_home(&conn, false, HOME, &Walks::new()).unwrap();
    let id = setup_home(&conn).unwrap().unwrap().id;
    (conn, id)
}

fn store_summary(conn: &Connection, text: &str) {
    meta::set(conn, CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY, text).unwrap();
}

fn card_cell(conn: &Connection, column: &str) -> String {
    conn.query_row(&format!("SELECT CAST({column} AS TEXT) FROM tasks WHERE title = ?"), [NOTICE_TITLE], |r| r.get(0)).unwrap()
}

fn notices(conn: &Connection) -> i64 {
    count(conn, &format!("SELECT COUNT(*) FROM tasks WHERE title = '{NOTICE_TITLE}'"))
}

#[test]
fn the_body_is_the_reference_text_byte_for_byte() {
    let summary: Summary = serde_json::from_str(SUMMARY).unwrap();
    let expected = [
        "Credential grants (connections and capabilities) are now set per AGENT, not per profile. On this upgrade, every grant that a profile carried was copied onto each agent bound to that profile, so every existing agent keeps exactly the reach it had. Nothing was removed from the profile rows themselves; those fields are simply no longer read.",
        "",
        "What changes for you:",
        "- A NEW agent bound to one of these profiles no longer inherits the profile's grants. Grant a connection or capability on the agent itself (agent editor).",
        "- Agent-facing tools can no longer change these agents' roles; you can, in the agent editor.",
        "- The profile editor no longer shows connections or capabilities, and the profile API rejects them with an error naming the agent endpoint.",
        "",
        "## Profile \"Dev\"",
        "- Agent \"Dev A\": moved Prod API, github.",
        "  - dropped connection Other: it is scoped to a different project than this agent, so it never had reach here.",
        "  - capability \"github\" kept, but its binding to connection c3 was removed: that connection is scoped to a different project than this agent, so it never supplied credentials here (the capability mounts exactly as before, without them).",
        "  - connection id c9 no longer exists; carried over unchanged (it cannot be used).",
        "- Agent \"Dev B\": moved nothing.",
        "",
        "## Profile \"Idle\"",
        "- No agent is bound to this profile, so its grants (Prod API, web) reached nobody and were not moved anywhere.",
        "",
        "## Profile \"Empty\"",
        "- No agent is bound to this profile, so its grants (none) reached nobody and were not moved anywhere.",
        "",
        "This card is filed once; dismissing or deleting it won't bring it back.",
    ]
    .join("\n");
    assert_eq!(notice_body(&summary, name_of), expected);
}

#[test]
fn no_stored_summary_files_nothing_and_stamps_nothing() {
    let (conn, _home) = with_home();
    meta::delete(&conn, CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY).unwrap();
    assert!(!file_credential_grant_notice_once(&conn).unwrap());
    assert_eq!(meta::get(&conn, NOTICE_MARKER).unwrap(), None);
}

#[test]
fn a_summary_the_reference_ignores_files_nothing_and_stamps_nothing() {
    for text in ["", "not json", r#"{"v":2,"profiles":[]}"#, r#"{"v":1,"profiles":"x"}"#, r#"{"profiles":[]}"#] {
        let (conn, _home) = with_home();
        store_summary(&conn, text);
        assert!(!file_credential_grant_notice_once(&conn).unwrap(), "{text}");
        assert_eq!(meta::get(&conn, NOTICE_MARKER).unwrap(), None, "{text}");
        assert_eq!(notices(&conn), 0, "{text}");
    }
}

#[test]
fn a_summary_with_no_grants_stamps_the_marker_with_no_card_and_needs_no_home() {
    let conn = mem();
    store_summary(&conn, EMPTY_SUMMARY);
    assert!(!file_credential_grant_notice_once(&conn).unwrap());
    assert!(meta::get(&conn, NOTICE_MARKER).unwrap().is_some());
    assert_eq!(notices(&conn), 0);
}

#[test]
fn with_grants_but_no_home_nothing_is_stamped_so_a_later_boot_files_it() {
    let conn = mem();
    store_summary(&conn, SUMMARY);
    assert!(!file_credential_grant_notice_once(&conn).unwrap());
    assert_eq!(meta::get(&conn, NOTICE_MARKER).unwrap(), None);
    seed_setup_home(&conn, false, HOME, &Walks::new()).unwrap();
    assert!(file_credential_grant_notice_once(&conn).unwrap());
    assert_eq!(notices(&conn), 1);
}

#[test]
fn the_card_is_filed_once_with_connection_names_and_never_again_even_after_it_is_deleted() {
    let (conn, home) = with_home();
    insert_row(&conn, "connections", &[("id", "c1"), ("name", "Prod API")]);
    store_summary(&conn, SUMMARY);
    assert!(file_credential_grant_notice_once(&conn).unwrap());
    let summary: Summary = serde_json::from_str(SUMMARY).unwrap();
    let only_c1_exists = |id: &str| if id == "c1" { "Prod API".to_owned() } else { id.to_owned() };
    assert_eq!(card_cell(&conn, "body"), notice_body(&summary, only_c1_exists));
    assert_eq!(card_cell(&conn, "priority"), "p2");
    assert_eq!(card_cell(&conn, "column_key"), "backlog");
    assert_eq!(card_cell(&conn, "project_id"), home);
    assert_eq!(card_cell(&conn, "version"), "1");
    assert!(meta::get(&conn, NOTICE_MARKER).unwrap().is_some());

    assert!(!file_credential_grant_notice_once(&conn).unwrap());
    conn.execute("DELETE FROM tasks WHERE title = ?", [NOTICE_TITLE]).unwrap();
    assert!(!file_credential_grant_notice_once(&conn).unwrap());
    assert_eq!(notices(&conn), 0);
}

#[test]
fn a_set_marker_means_done_whatever_the_summary_says() {
    let (conn, _home) = with_home();
    store_summary(&conn, SUMMARY);
    meta::set(&conn, NOTICE_MARKER, "earlier").unwrap();
    assert!(!file_credential_grant_notice_once(&conn).unwrap());
    assert_eq!((notices(&conn), meta::get(&conn, NOTICE_MARKER).unwrap().as_deref()), (0, Some("earlier")));
}

#[test]
fn the_card_lands_in_the_homes_own_default_landing_column() {
    let (conn, home) = with_home();
    let columns = r#"{"kanbanColumns":[{"key":"inbox","role":"defaultLanding"}]}"#;
    conn.execute("UPDATE projects SET config_json = ? WHERE id = ?", [columns, home.as_str()]).unwrap();
    store_summary(&conn, SUMMARY);
    assert!(file_credential_grant_notice_once(&conn).unwrap());
    assert_eq!(card_cell(&conn, "column_key"), "inbox");
}

#[test]
fn an_explicit_null_kanban_columns_files_the_card_in_the_default_landing_column() {
    let (conn, home) = with_home();
    conn.execute("UPDATE projects SET config_json = ? WHERE id = ?", [r#"{"kanbanColumns":null}"#, home.as_str()]).unwrap();
    store_summary(&conn, SUMMARY);
    assert!(file_credential_grant_notice_once(&conn).unwrap());
    assert_eq!(card_cell(&conn, "column_key"), "backlog");
    assert!(meta::get(&conn, NOTICE_MARKER).unwrap().is_some());
}

#[test]
fn a_malformed_entry_is_an_error_and_stamps_nothing() {
    let (conn, _home) = with_home();
    store_summary(&conn, r#"{"v":1,"profiles":[{"profileName":"x"}]}"#);
    assert!(matches!(file_credential_grant_notice_once(&conn), Err(StoreError::Json(_))));
    assert_eq!(meta::get(&conn, NOTICE_MARKER).unwrap(), None);
    assert_eq!(notices(&conn), 0);
}

#[test]
fn the_card_and_its_marker_land_together_or_not_at_all() {
    let (conn, _home) = with_home();
    store_summary(&conn, SUMMARY);
    conn.execute_batch("CREATE TRIGGER no_card BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(file_credential_grant_notice_once(&conn).is_err());
    assert_eq!(meta::get(&conn, NOTICE_MARKER).unwrap(), None, "no card, so no marker");

    let (conn, _home) = with_home();
    store_summary(&conn, SUMMARY);
    conn.execute_batch(&format!(
        "CREATE TRIGGER no_marker BEFORE INSERT ON app_meta WHEN NEW.key = '{NOTICE_MARKER}' BEGIN SELECT RAISE(ABORT, 'no'); END;"
    ))
    .unwrap();
    assert!(file_credential_grant_notice_once(&conn).is_err());
    assert_eq!(notices(&conn), 0, "no marker, so no card");
}

#[tokio::test]
async fn the_boot_files_the_notice_on_the_home_it_seeds_in_the_same_run_and_only_once() {
    let (store, _dir) = booted("notice-boot").await;
    store
        .call(|c| {
            store_summary(c, SUMMARY);
            Ok(())
        })
        .await
        .unwrap();
    let first = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert!(first.credential_grant_notice_filed, "{:?}", first.warnings);
    assert_eq!(store.call(|c| Ok(notices(c))).await.unwrap(), 1);
    let second = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert!(!second.credential_grant_notice_filed);
    assert_eq!(store.call(|c| Ok(notices(c))).await.unwrap(), 1);
}

#[tokio::test]
async fn a_failed_notice_warns_and_the_boot_goes_on() {
    let (store, _dir) = booted("notice-warn").await;
    store
        .call(|c| {
            store_summary(c, r#"{"v":1,"profiles":[{"profileName":"x"}]}"#);
            Ok(())
        })
        .await
        .unwrap();
    let report = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert!(report.warnings[0].starts_with("credential-grant fan-out notice failed (continuing boot)"), "{:?}", report.warnings);
    assert!(!report.credential_grant_notice_filed);
    assert!(report.auditor_agent.is_some(), "the steps after it still ran");
}
