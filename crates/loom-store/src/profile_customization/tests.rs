use loom_contract::profile::bundled::bundled_profile_by_name;
use serde_json::json;

use super::*;
use crate::profiles::insert;
use crate::testing::{insert_agent_row, insert_project, mem};

fn dev(id: &str) -> Profile {
    bundled_profile_by_name("Dev").expect("Dev is bundled").into_profile(id.into())
}

fn old_snapshot(description: &str) -> String {
    json!({"name": "Dev", "role": "worker", "description": description, "allowDelta": [], "skills": null, "model": null, "icon": null})
        .to_string()
}

fn seeded(id: &str, mine: Profile, snapshot: Option<&str>) -> Connection {
    let conn = mem();
    insert(&conn, &Profile { id: id.into(), ..mine }).unwrap();
    set_base_snapshot(&conn, id, snapshot).unwrap();
    conn
}

fn row(conn: &Connection, id: &str) -> Profile {
    get(conn, id).unwrap().unwrap()
}

fn resolutions(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

#[test]
fn a_view_carries_the_state_for_a_bundled_name_and_none_for_any_other() {
    let conn = seeded("p", dev("p"), Some(&old_snapshot("OLD")));
    insert(&conn, &Profile { name: "Mine".into(), ..dev("q") }).unwrap();
    let pv = view(&conn, row(&conn, "p")).unwrap();
    assert_eq!(pv.state, Some(CustomizationState { customized: true, update_available: true }));
    assert_eq!(view(&conn, row(&conn, "q")).unwrap().state, None);
}

#[test]
fn a_view_of_a_snapshot_the_reference_throws_on_is_a_store_error_with_its_text() {
    let conn = seeded("p", dev("p"), Some("null"));
    let err = view(&conn, row(&conn, "p")).unwrap_err();
    assert!(matches!(&err, StoreError::ProfileSnapshot(m) if m == "Cannot read properties of null (reading 'role')"), "{err}");
}

#[test]
fn a_reset_restores_every_shipped_field_and_the_snapshot_and_reads_back_both_rows() {
    let provider = CodexProvider { id: "ollama".into(), base_url: None, connection_id: None };
    let edited = Profile {
        description: "EDITED".into(),
        browser_testing: true,
        vault_write: true,
        harness: Some("codex".into()),
        codex_provider: Some(provider),
        ..dev("p")
    };
    let conn = seeded("p", edited, Some(&old_snapshot("OLD")));
    let written = reset(&conn, "p").unwrap().expect("a bundled profile resets");
    assert_eq!(written.before.description, "EDITED");
    let shipped = bundled_profile_by_name("Dev").unwrap();
    let want = Profile { harness: Some("claude".into()), ..shipped.into_profile("p".into()) };
    assert_eq!(written.after, want);
    assert_eq!(base_snapshot(&conn, "p").unwrap().as_deref(), Some(shipped.snapshot_json().as_str()));
    assert!(written.agents.is_empty(), "narrowing grants read no agents");
    assert_eq!(written.state, CustomizationState { customized: false, update_available: false });
}

#[test]
fn a_reset_that_re_adds_a_grant_reads_the_agents_in_the_same_transaction() {
    let mut off = bundled_profile_by_name("QA Tester").unwrap().into_profile("p".into());
    off.browser_testing = false;
    let conn = seeded("p", off, None);
    insert_project(&conn, "proj");
    insert_agent_row(&conn, "proj", "a");
    conn.execute("UPDATE agents SET profile_id = 'p'", []).unwrap();
    let written = reset(&conn, "p").unwrap().unwrap();
    assert!(written.after.browser_testing);
    assert_eq!(written.agents.len(), 1);
}

#[test]
fn a_reset_of_an_unknown_id_or_a_user_made_name_writes_nothing() {
    let conn = seeded("p", Profile { name: "Mine".into(), description: "KEEP".into(), ..dev("p") }, Some("{\"keep\":1}"));
    assert!(reset(&conn, "ghost").unwrap().is_none());
    assert!(reset(&conn, "p").unwrap().is_none());
    assert_eq!(row(&conn, "p").description, "KEEP");
    assert_eq!(base_snapshot(&conn, "p").unwrap().as_deref(), Some("{\"keep\":1}"));
}

#[test]
fn a_reset_that_fails_inside_leaves_the_row_and_the_snapshot_alone() {
    let conn = seeded("p", Profile { description: "EDITED".into(), ..dev("p") }, Some("{\"keep\":1}"));
    conn.execute_batch(
        "CREATE TRIGGER no_snapshot BEFORE UPDATE OF base_snapshot ON profiles BEGIN SELECT RAISE(ABORT, 'no snapshot writes'); END;",
    )
    .unwrap();
    assert!(reset(&conn, "p").is_err());
    assert_eq!(row(&conn, "p").description, "EDITED");
    assert_eq!(base_snapshot(&conn, "p").unwrap().as_deref(), Some("{\"keep\":1}"));
}

#[test]
fn adopt_refuses_with_no_write_for_an_unknown_id_a_user_made_name_and_no_update() {
    let conn = seeded("p", dev("p"), None);
    insert(&conn, &Profile { name: "Mine".into(), ..dev("q") }).unwrap();
    assert!(matches!(adopt(&conn, "ghost", &Map::new()).unwrap(), ProfileAdopt::NotBundled));
    assert!(matches!(adopt(&conn, "q", &Map::new()).unwrap(), ProfileAdopt::NotBundled));
    assert!(matches!(adopt(&conn, "p", &Map::new()).unwrap(), ProfileAdopt::NoUpdate));
    assert_eq!(base_snapshot(&conn, "p").unwrap(), None);
}

#[test]
fn a_refused_adopt_writes_neither_the_row_nor_the_snapshot() {
    let conn = seeded("p", Profile { description: "MINE".into(), ..dev("p") }, Some(&old_snapshot("OLD")));
    let ProfileAdopt::Unresolved(fields) = adopt(&conn, "p", &Map::new()).unwrap() else { panic!("a conflict is refused") };
    assert_eq!(fields, ["description"]);
    assert_eq!(row(&conn, "p").description, "MINE");
    assert_eq!(base_snapshot(&conn, "p").unwrap().as_deref(), Some(old_snapshot("OLD").as_str()));
}

#[test]
fn a_clean_adopt_takes_the_shipped_change_keeps_the_edit_and_advances_the_snapshot() {
    let mine = Profile { description: "OLD".into(), icon: Some("🔧".into()), ..dev("p") };
    let conn = seeded("p", mine, Some(&old_snapshot("OLD")));
    let ProfileAdopt::Adopted(written) = adopt(&conn, "p", &Map::new()).unwrap() else { panic!("a non-overlapping update adopts") };
    let shipped = bundled_profile_by_name("Dev").unwrap();
    assert_eq!((written.after.description.as_str(), written.after.icon.as_deref()), (shipped.description, Some("🔧")));
    assert_eq!(base_snapshot(&conn, "p").unwrap().as_deref(), Some(shipped.snapshot_json().as_str()));
    assert!(matches!(adopt(&conn, "p", &Map::new()).unwrap(), ProfileAdopt::NoUpdate));
}

#[test]
fn a_conflict_adopts_the_chosen_side() {
    for (pick, want) in [("mine", "MINE".to_owned()), ("shipped", bundled_profile_by_name("Dev").unwrap().description.to_owned())] {
        let conn = seeded("p", Profile { description: "MINE".into(), ..dev("p") }, Some(&old_snapshot("OLD")));
        let ProfileAdopt::Adopted(w) = adopt(&conn, "p", &resolutions(json!({"description": pick}))).unwrap() else { panic!("{pick}") };
        assert_eq!(w.after.description, want, "{pick}");
    }
}

#[test]
fn an_adopt_that_widens_a_grant_reads_the_agents() {
    let mut qa = bundled_profile_by_name("QA Tester").unwrap().into_profile("p".into());
    qa.browser_testing = false;
    let old =
        json!({"name": "QA Tester", "role": "worker", "description": "OLD", "allowDelta": [], "skills": null, "model": null, "icon": "🧪"})
            .to_string();
    let conn = seeded("p", Profile { description: "OLD".into(), ..qa }, Some(&old));
    insert_project(&conn, "proj");
    insert_agent_row(&conn, "proj", "a");
    conn.execute("UPDATE agents SET profile_id = 'p'", []).unwrap();
    let ProfileAdopt::Adopted(w) = adopt(&conn, "p", &Map::new()).unwrap() else { panic!("adopts") };
    assert!(w.after.browser_testing);
    assert_eq!(w.agents.len(), 1);
}

#[test]
fn a_reset_replaces_a_snapshot_the_reference_could_not_parse_and_an_adopt_refuses_it() {
    let conn = seeded("p", Profile { description: "EDITED".into(), ..dev("p") }, Some("null"));
    assert!(matches!(adopt(&conn, "p", &Map::new()), Err(StoreError::ProfileSnapshot(_))));
    let written = reset(&conn, "p").unwrap().expect("a reset never reads the snapshot it replaces");
    assert_eq!(written.after.description, bundled_profile_by_name("Dev").unwrap().description);
    assert_eq!(base_snapshot(&conn, "p").unwrap().as_deref(), Some(bundled_profile_by_name("Dev").unwrap().snapshot_json().as_str()));
}
