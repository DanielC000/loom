use super::*;
use crate::commondir::Walks;
use crate::seed::setup::seed_setup_home;
use crate::testing::{booted, count, insert_agent_row, insert_project, insert_row, insert_session_row, mem, seed_session, session_column};

const SNAPSHOT: &str = r#"{"role":"operator","description":"d","allowDelta":[]}"#;
const HOME: &str = "/loom-home";

fn with_home() -> (Connection, String) {
    let conn = mem();
    seed_setup_home(&conn, true, HOME, &Walks::new()).unwrap();
    let id = setup_home(&conn).unwrap().unwrap().id;
    (conn, id)
}

fn operator_profile(conn: &Connection, id: &str, name: &str, snapshot: Option<&str>) {
    insert_row(conn, "profiles", &[("id", id), ("name", name), ("role", "operator"), ("description", "d")]);
    profiles::set_base_snapshot(conn, id, snapshot).unwrap();
}

fn operator_agent(conn: &Connection, home_id: &str, id: &str, prompt: &str, profile: Option<&str>) {
    let mut set = vec![("id", id), ("project_id", home_id), ("name", OPERATOR_PROFILE_NAME), ("startup_prompt", prompt)];
    if let Some(profile) = profile {
        set.push(("profile_id", profile));
    }
    insert_row(conn, "agents", &set);
    meta::set(conn, OPERATOR_MARKER, id).unwrap();
}

/// The shape an install of the retired seeder left: a marked agent on the shipped prompt, bound to the seeded profile with its own snapshot.
fn pristine(conn: &Connection, home_id: &str) {
    operator_profile(conn, "op-p", OPERATOR_PROFILE_NAME, Some(SNAPSHOT));
    operator_agent(conn, home_id, "op-a", &shipped_prompts()[0], Some("op-p"));
}

fn agent_exists(conn: &Connection, id: &str) -> bool {
    count(conn, &format!("SELECT COUNT(*) FROM agents WHERE id = '{id}'")) == 1
}

fn profile_role(conn: &Connection, id: &str) -> Option<String> {
    conn.query_row("SELECT role FROM profiles WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

fn set_config(conn: &Connection, text: &str) {
    conn.execute("INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, ?, 'x')", [text]).unwrap();
}

fn config(conn: &Connection) -> String {
    conn.query_row("SELECT override_json FROM platform_config WHERE id = 1", [], |r| r.get(0)).unwrap()
}

fn result_of(changed_by: impl FnOnce(&mut RetireOperatorResult)) -> RetireOperatorResult {
    let mut result = RetireOperatorResult { changed: true, ..RetireOperatorResult::default() };
    changed_by(&mut result);
    result
}

#[test]
fn a_pristine_seeded_agent_and_profile_are_deleted_for_either_shipped_prompt() {
    for prompt in shipped_prompts() {
        let (conn, home) = with_home();
        operator_profile(&conn, "op-p", OPERATOR_PROFILE_NAME, Some(SNAPSHOT));
        operator_agent(&conn, &home, "op-a", &prompt, Some("op-p"));
        meta::set(&conn, &migrated_key(OPERATOR_MARKER), "t").unwrap();
        let result = retire_operator_role(&conn).unwrap();
        assert_eq!(result, result_of(|r| (r.agent_deleted, r.profiles_deleted) = (true, 1)));
        assert!(!agent_exists(&conn, "op-a"));
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM profiles WHERE id = 'op-p'"), 0);
        assert_eq!(meta::get(&conn, OPERATOR_MARKER).unwrap(), None);
        assert_eq!(meta::get(&conn, &migrated_key(OPERATOR_MARKER)).unwrap(), None);
    }
}

#[test]
fn an_agent_with_no_profile_or_a_profile_that_no_longer_exists_is_deleted_on_the_shipped_prompt() {
    for profile in [None, Some("gone")] {
        let (conn, home) = with_home();
        operator_agent(&conn, &home, "op-a", &shipped_prompts()[1], profile);
        assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| r.agent_deleted = true));
        assert!(!agent_exists(&conn, "op-a"));
    }
}

#[test]
fn a_customized_prompt_keeps_the_agent_drops_its_marker_and_demotes_the_profile_it_still_uses() {
    let (conn, home) = with_home();
    operator_profile(&conn, "op-p", OPERATOR_PROFILE_NAME, Some(SNAPSHOT));
    operator_agent(&conn, &home, "op-a", &format!("{} edited", shipped_prompts()[0]), Some("op-p"));
    let result = retire_operator_role(&conn).unwrap();
    assert_eq!(result, result_of(|r| (r.agent_kept, r.profiles_demoted) = (true, 1)));
    assert!(agent_exists(&conn, "op-a"));
    assert_eq!(profile_role(&conn, "op-p"), None);
    assert_eq!(meta::get(&conn, OPERATOR_MARKER).unwrap(), None);
}

#[test]
fn an_agent_with_history_or_an_endpoint_is_kept_and_an_archived_session_is_no_history() {
    let (conn, home) = with_home();
    pristine(&conn, &home);
    insert_session_row(&conn, &home, "op-a", "s1");
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| (r.agent_kept, r.profiles_demoted) = (true, 1)));
    assert!(agent_exists(&conn, "op-a"));

    let (conn, home) = with_home();
    pristine(&conn, &home);
    conn.execute("UPDATE agents SET endpoint = 1 WHERE id = 'op-a'", []).unwrap();
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| (r.agent_kept, r.profiles_demoted) = (true, 1)));

    let (conn, home) = with_home();
    pristine(&conn, &home);
    insert_session_row(&conn, &home, "op-a", "s1");
    conn.execute("UPDATE sessions SET archived_at = '2026-01-01T00:00:00.000Z' WHERE id = 's1'", []).unwrap();
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| (r.agent_deleted, r.profiles_deleted) = (true, 1)));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM sessions WHERE id = 's1'"), 0);
}

#[test]
fn an_edited_or_snapshotless_bound_profile_keeps_the_agent_even_on_the_shipped_prompt() {
    let (conn, home) = with_home();
    pristine(&conn, &home);
    conn.execute("UPDATE profiles SET description = 'mine' WHERE id = 'op-p'", []).unwrap();
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| (r.agent_kept, r.profiles_demoted) = (true, 1)));
    assert!(agent_exists(&conn, "op-a"));

    let (conn, home) = with_home();
    operator_profile(&conn, "op-p", OPERATOR_PROFILE_NAME, None);
    operator_agent(&conn, &home, "op-a", &shipped_prompts()[0], Some("op-p"));
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| (r.agent_kept, r.profiles_demoted) = (true, 1)));

    let (conn, home) = with_home();
    operator_profile(&conn, "op-p", "Renamed", Some(SNAPSHOT));
    operator_agent(&conn, &home, "op-a", &shipped_prompts()[0], Some("op-p"));
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| (r.agent_kept, r.profiles_demoted) = (true, 1)));
}

#[test]
fn the_agent_is_found_by_its_marker_never_by_name() {
    let (conn, home) = with_home();
    insert_row(&conn, "agents", &[("id", "by-name"), ("project_id", home.as_str()), ("name", OPERATOR_PROFILE_NAME)]);
    conn.execute("UPDATE agents SET startup_prompt = ? WHERE id = 'by-name'", [&shipped_prompts()[0]]).unwrap();
    assert_eq!(retire_operator_role(&conn).unwrap(), RetireOperatorResult::default());
    assert!(agent_exists(&conn, "by-name"));

    insert_project(&conn, "other");
    insert_agent_row(&conn, "other", "far");
    meta::set(&conn, OPERATOR_MARKER, "far").unwrap();
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|_| {}));
    assert!(agent_exists(&conn, "far"));
    assert_eq!(meta::get(&conn, OPERATOR_MARKER).unwrap(), None);
}

#[test]
fn a_retired_role_profile_is_deleted_only_when_pristine_and_unbound_otherwise_its_role_is_cleared() {
    let (conn, home) = with_home();
    operator_profile(&conn, "free", OPERATOR_PROFILE_NAME, Some(SNAPSHOT));
    operator_profile(&conn, "mine", "My rig", Some(SNAPSHOT));
    operator_profile(&conn, "used", OPERATOR_PROFILE_NAME, Some(SNAPSHOT));
    insert_row(&conn, "agents", &[("id", "user"), ("project_id", home.as_str()), ("name", "User"), ("profile_id", "used")]);
    let result = retire_operator_role(&conn).unwrap();
    assert_eq!(result, result_of(|r| (r.profiles_deleted, r.profiles_demoted) = (1, 2)));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM profiles WHERE id = 'free'"), 0);
    assert_eq!((profile_role(&conn, "mine"), profile_role(&conn, "used")), (None, None));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM profiles WHERE name = 'My rig' AND description = 'd'"), 1, "only the role was cleared");
}

#[test]
fn stored_operator_sessions_become_plain_and_every_other_role_is_left() {
    let (conn, _home) = with_home();
    seed_session(&conn, "s1", &[("role", "operator")]);
    seed_session(&conn, "s2", &[("role", "operator")]);
    seed_session(&conn, "s3", &[("role", "worker")]);
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| r.sessions_demoted = 2));
    assert_eq!(session_column(&conn, "s1", "role"), None);
    assert_eq!(session_column(&conn, "s3", "role").as_deref(), Some("worker"));
}

#[test]
fn the_retired_config_key_is_stripped_in_place_and_a_blob_that_is_not_an_object_is_never_overwritten() {
    let (conn, _home) = with_home();
    set_config(&conn, r#"{"operatorEnabled":true,"idleNudgeMinutes":5}"#);
    assert_eq!(retire_operator_role(&conn).unwrap(), result_of(|r| r.config_key_stripped = true));
    assert_eq!(config(&conn), r#"{"idleNudgeMinutes":5}"#);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM platform_config_history"), 0, "a plain write records no history row");

    for kept in ["[1]", "not json", r#"{"idleNudgeMinutes":5}"#, ""] {
        let (conn, _home) = with_home();
        set_config(&conn, kept);
        assert_eq!(retire_operator_role(&conn).unwrap(), RetireOperatorResult::default(), "{kept}");
        assert_eq!(config(&conn), kept);
    }
    let (conn, _home) = with_home();
    assert_eq!(retire_operator_role(&conn).unwrap(), RetireOperatorResult::default());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM platform_config"), 0, "no row is made");
}

#[test]
fn a_second_run_changes_nothing() {
    let (conn, home) = with_home();
    pristine(&conn, &home);
    seed_session(&conn, "s1", &[("role", "operator")]);
    set_config(&conn, r#"{"operatorEnabled":true}"#);
    assert!(retire_operator_role(&conn).unwrap().changed);
    let before = (count(&conn, "SELECT COUNT(*) FROM agents"), count(&conn, "SELECT COUNT(*) FROM profiles"), config(&conn));
    assert_eq!(retire_operator_role(&conn).unwrap(), RetireOperatorResult::default());
    assert_eq!((count(&conn, "SELECT COUNT(*) FROM agents"), count(&conn, "SELECT COUNT(*) FROM profiles"), config(&conn)), before);
}

#[test]
fn a_failure_part_way_rolls_back_everything_the_run_wrote() {
    let (conn, _home) = with_home();
    set_config(&conn, r#"{"operatorEnabled":true}"#);
    seed_session(&conn, "s1", &[("role", "operator")]);
    operator_profile(&conn, "bad", OPERATOR_PROFILE_NAME, Some("{not json"));
    assert!(matches!(retire_operator_role(&conn), Err(StoreError::ProfileSnapshot(_))));
    assert_eq!(config(&conn), r#"{"operatorEnabled":true}"#);
    assert_eq!(session_column(&conn, "s1", "role").as_deref(), Some("operator"));
    assert_eq!(profile_role(&conn, "bad").as_deref(), Some("operator"));
}

#[tokio::test]
async fn the_boot_retires_what_an_older_install_left_once() {
    let (store, _dir) = booted("retire-once").await;
    store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    store
        .call(|c| {
            let home = setup_home(c)?.unwrap().id;
            pristine(c, &home);
            Ok(())
        })
        .await
        .unwrap();
    let report = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(report.retired_operator, result_of(|r| (r.agent_deleted, r.profiles_deleted) = (true, 1)));
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    let third = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(third.retired_operator, RetireOperatorResult::default());
}

#[tokio::test]
async fn a_failed_retirement_warns_rolls_back_and_the_boot_goes_on() {
    let (store, _dir) = booted("retire-warn").await;
    store
        .call(|c| {
            operator_profile(c, "bad", OPERATOR_PROFILE_NAME, Some("{not json"));
            Ok(())
        })
        .await
        .unwrap();
    let report = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert!(report.warnings[0].starts_with("retireOperatorRole failed (continuing boot)"), "{:?}", report.warnings);
    assert_eq!(report.retired_operator, RetireOperatorResult::default());
    assert!(report.auditor_agent.is_some(), "the steps after it still ran");
    assert_eq!(store.call(|c| Ok(profile_role(c, "bad"))).await.unwrap().as_deref(), Some("operator"));
}
