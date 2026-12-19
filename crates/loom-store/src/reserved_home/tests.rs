use super::*;
use crate::testing::{insert_row, mem};

fn reserved(conn: &Connection, id: &str, name: &str) {
    insert_row(conn, "projects", &[("id", id), ("name", name), ("reserved", "1"), ("created_at", "2026-01-01T00:00:00.000Z")]);
}

fn archived(conn: &Connection, id: &str, name: &str) {
    insert_row(conn, "projects", &[("id", id), ("name", name), ("reserved", "1"), ("archived_at", "2026-02-01T00:00:00.000Z")]);
}

fn found(conn: &Connection) -> Option<String> {
    setup_home(conn).unwrap().map(|p| p.id)
}

#[test]
fn no_home_resolves_to_none_and_writes_nothing() {
    let conn = mem();
    assert_eq!(found(&conn), None);
    assert_eq!(meta::get(&conn, SETUP_MARKER).unwrap(), None);
}

#[test]
fn a_marker_finds_a_home_whatever_it_is_named_now() {
    let conn = mem();
    reserved(&conn, "h", "Renamed By A Human");
    meta::set(&conn, SETUP_MARKER, "h").unwrap();
    assert_eq!(found(&conn), Some("h".into()));
}

#[test]
fn the_current_name_is_found_without_a_marker_and_backfills_it() {
    let conn = mem();
    reserved(&conn, "h", "Platform");
    assert_eq!(found(&conn), Some("h".into()));
    assert_eq!(meta::get(&conn, SETUP_MARKER).unwrap().as_deref(), Some("h"));
}

#[test]
fn the_legacy_name_is_found_and_an_archived_home_still_counts() {
    let conn = mem();
    archived(&conn, "old", "Getting Started");
    assert_eq!(found(&conn), Some("old".into()));
}

#[test]
fn a_marker_on_a_row_that_is_gone_or_not_reserved_falls_back_to_the_name() {
    let conn = mem();
    meta::set(&conn, SETUP_MARKER, "ghost").unwrap();
    reserved(&conn, "h", "Platform");
    assert_eq!(found(&conn), Some("h".into()));
    assert_eq!(meta::get(&conn, SETUP_MARKER).unwrap().as_deref(), Some("h"), "a bad marker is repaired");

    let conn = mem();
    insert_row(&conn, "projects", &[("id", "plain"), ("name", "Platform"), ("reserved", "0"), ("created_at", "2026-01-01T00:00:00.000Z")]);
    meta::set(&conn, SETUP_MARKER, "plain").unwrap();
    assert_eq!(found(&conn), None);
}

#[test]
fn a_marker_that_is_also_the_other_homes_marker_is_not_trusted_and_its_row_is_never_taken() {
    let conn = mem();
    reserved(&conn, "p", "Loom Platform");
    meta::set(&conn, SETUP_MARKER, "p").unwrap();
    meta::set(&conn, PLATFORM_MARKER, "p").unwrap();
    assert_eq!(found(&conn), None);
    reserved(&conn, "s", "Platform");
    assert_eq!(found(&conn), Some("s".into()));
}

#[test]
fn a_marked_row_named_like_the_other_home_is_distrusted_only_while_a_distinct_live_home_holds_the_primary_name() {
    let conn = mem();
    reserved(&conn, "m", "Loom Platform");
    meta::set(&conn, SETUP_MARKER, "m").unwrap();
    assert_eq!(found(&conn), Some("m".into()), "nothing else claims the name: the marker stands");

    reserved(&conn, "real", "Platform");
    assert_eq!(found(&conn), Some("real".into()), "a distinct live row of the primary name wins");
}

#[test]
fn an_archived_row_of_the_primary_name_does_not_shadow_a_marked_home() {
    let conn = mem();
    reserved(&conn, "m", "Loom Platform");
    archived(&conn, "orphan", "Platform");
    meta::set(&conn, SETUP_MARKER, "m").unwrap();
    assert_eq!(found(&conn), Some("m".into()));
}

#[test]
fn only_the_setup_home_has_reserved_agent_names() {
    let conn = mem();
    reserved(&conn, "h", "Platform");
    reserved_for(&conn, "h", &["Platform", "Setup Assistant"]);
    reserved_for(&conn, "other", &[]);
}

fn reserved_for(conn: &Connection, project: &str, want: &[&str]) {
    assert_eq!(reserved_agent_names(conn, project).unwrap(), want);
}

fn agent_in(conn: &Connection, project: &str, id: &str, name: &str, profile: Option<&str>) {
    let mut set = vec![("id", id), ("project_id", project), ("name", name)];
    if let Some(p) = profile {
        set.push(("profile_id", p));
    }
    insert_row(conn, "agents", &set);
}

fn profile_with_role(conn: &Connection, id: &str, role: &str) {
    insert_row(conn, "profiles", &[("id", id), ("name", id), ("role", role)]);
}

fn lead(conn: &Connection, dev: bool) -> Option<String> {
    resolve_home_lead_agent(conn, dev).unwrap().map(|a| a.id)
}

fn marker(conn: &Connection) -> Option<String> {
    meta::get(conn, LEAD_AGENT_MARKER).unwrap()
}

fn home_with_platform_profile(conn: &Connection) {
    reserved(conn, "h", "Platform");
    profile_with_role(conn, "plat", "platform");
    profile_with_role(conn, "mgr", "manager");
}

#[test]
fn the_lead_marker_wins_whatever_the_marked_agents_role_is() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "named", "Platform", None);
    agent_in(&conn, "h", "marked", "Renamed", Some("mgr"));
    agent_in(&conn, "h", "bound", "Other", Some("plat"));
    meta::set(&conn, LEAD_AGENT_MARKER, "marked").unwrap();
    assert_eq!(lead(&conn, false), Some("marked".into()));
    assert_eq!(marker(&conn).as_deref(), Some("marked"), "a marker hit writes nothing");
}

#[test]
fn a_marker_naming_an_agent_outside_the_home_or_no_agent_at_all_falls_through() {
    let conn = mem();
    home_with_platform_profile(&conn);
    reserved(&conn, "other", "Elsewhere");
    agent_in(&conn, "other", "stranger", "Stranger", None);
    agent_in(&conn, "h", "bound", "Lead", Some("plat"));
    meta::set(&conn, LEAD_AGENT_MARKER, "stranger").unwrap();
    assert_eq!(lead(&conn, false), Some("bound".into()), "outside the home");
    assert_eq!(marker(&conn).as_deref(), Some("bound"), "and the marker is repaired");

    meta::set(&conn, LEAD_AGENT_MARKER, "deleted-agent").unwrap();
    assert_eq!(lead(&conn, false), Some("bound".into()), "dangling");
    assert_eq!(marker(&conn).as_deref(), Some("bound"));
}

#[test]
fn the_one_platform_bound_agent_is_the_lead_and_is_pinned() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "a1", "Alpha", Some("mgr"));
    agent_in(&conn, "h", "a2", "Beta", Some("plat"));
    assert_eq!(lead(&conn, false), Some("a2".into()));
    assert_eq!(marker(&conn).as_deref(), Some("a2"));
}

#[test]
fn a_platform_bound_agent_beats_a_same_named_agent_of_another_role() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "named", "Platform", Some("mgr"));
    agent_in(&conn, "h", "rebound", "Renamed Lead", Some("plat"));
    assert_eq!(lead(&conn, false), Some("rebound".into()));
}

#[test]
fn two_platform_bound_agents_resolve_to_nobody_and_write_nothing() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "named", "Platform", None);
    agent_in(&conn, "h", "p1", "One", Some("plat"));
    agent_in(&conn, "h", "p2", "Two", Some("plat"));
    assert_eq!(lead(&conn, false), None);
    assert_eq!(marker(&conn), None);
}

#[test]
fn with_no_platform_bound_agent_the_agent_named_platform_is_the_lead_and_is_pinned_whatever_its_role() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "other", "Other", Some("mgr"));
    agent_in(&conn, "h", "named", "Platform", Some("mgr"));
    assert_eq!(lead(&conn, false), Some("named".into()));
    assert_eq!(marker(&conn).as_deref(), Some("named"));
    agent_in(&conn, "h", "third", "Third", None);
    assert_eq!(lead(&conn, false), Some("named".into()), "the pin keeps answering");
}

#[test]
fn no_agent_fits_so_there_is_no_lead() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "other", "Other", Some("mgr"));
    assert_eq!(lead(&conn, false), None);
    assert_eq!(marker(&conn), None);
}

#[test]
fn a_dev_install_and_an_archived_home_have_no_lead() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "bound", "Lead", Some("plat"));
    assert_eq!(lead(&conn, true), None);
    assert_eq!(marker(&conn), None, "dev writes nothing");

    let conn = mem();
    archived(&conn, "gone", "Platform");
    profile_with_role(&conn, "plat", "platform");
    agent_in(&conn, "gone", "bound", "Lead", Some("plat"));
    assert_eq!(lead(&conn, false), None);
}

#[test]
fn only_the_resolved_lead_on_a_platform_profile_is_sanctioned_off_dev_and_everyone_is_on_dev() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "named", "Platform", Some("mgr"));
    agent_in(&conn, "h", "other", "Other", Some("plat"));
    meta::set(&conn, LEAD_AGENT_MARKER, "named").unwrap();
    assert!(!is_sanctioned_platform_lead_agent(&conn, false, "named").unwrap(), "the marker alone is not enough");
    assert!(!is_sanctioned_platform_lead_agent(&conn, false, "other").unwrap(), "not the resolved lead");
    assert!(is_sanctioned_platform_lead_agent(&conn, true, "anyone").unwrap());
    conn.execute("UPDATE agents SET profile_id = 'plat' WHERE id = 'named'", []).unwrap();
    assert!(is_sanctioned_platform_lead_agent(&conn, false, "named").unwrap());
}

#[test]
fn a_live_home_excludes_an_archived_one_for_both_markers() {
    let conn = mem();
    archived(&conn, "s", "Platform");
    archived(&conn, "p", "Loom Platform");
    assert!(setup_home(&conn).unwrap().is_some() && platform_home(&conn).unwrap().is_some());
    assert!(live_setup_home(&conn).unwrap().is_none());
    assert!(live_platform_home(&conn).unwrap().is_none());
}

#[test]
fn live_sessions_are_the_live_unarchived_rows_of_an_agent_most_recent_first() {
    let conn = mem();
    reserved(&conn, "h", "Platform");
    agent_in(&conn, "h", "a", "Platform", None);
    let session = |id: &str, state: &str, archived_at: Option<&str>, active: &str| {
        let mut set = vec![("id", id), ("project_id", "h"), ("agent_id", "a"), ("process_state", state), ("last_activity", active)];
        if let Some(at) = archived_at {
            set.push(("archived_at", at));
        }
        insert_row(&conn, "sessions", &set);
    };
    session("old-live", "live", None, "2026-01-01T00:00:00.000Z");
    session("new-live", "live", None, "2026-03-01T00:00:00.000Z");
    session("exited", "exited", None, "2026-04-01T00:00:00.000Z");
    session("archived-live", "live", Some("2026-05-01T00:00:00.000Z"), "2026-05-01T00:00:00.000Z");
    let ids: Vec<String> = live_sessions_of(&conn, "a").unwrap().into_iter().map(|s| s.id).collect();
    assert_eq!(ids, ["new-live", "old-live"]);
}

#[test]
fn the_setup_page_reports_the_lead_the_standing_agents_and_whether_the_lead_is_sanctioned() {
    let conn = mem();
    home_with_platform_profile(&conn);
    agent_in(&conn, "h", "lead", "Platform", Some("plat"));
    agent_in(&conn, "h", "aud", "Workspace Auditor", None);
    meta::set(&conn, crate::seed::setup::AUDITOR_AGENT_MARKER, "aud").unwrap();
    let page = setup_page(&conn, false).unwrap().unwrap();
    let facts = page.setup.unwrap();
    assert_eq!(facts.lead.map(|a| a.id), Some("lead".into()));
    assert!(facts.lead_sanctioned);
    assert_eq!(facts.workspace_auditor_id.as_deref(), Some("aud"));
    assert_eq!(facts.companion_id, None, "a standing agent is found by its marker only, never by name");
    assert_eq!(page.agents.len(), 2);

    let on_dev = setup_page(&conn, true).unwrap().unwrap().setup.unwrap();
    assert!(on_dev.lead.is_none() && !on_dev.lead_sanctioned);
}
