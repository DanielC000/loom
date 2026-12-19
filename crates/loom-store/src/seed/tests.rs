use loom_contract::profile::bundled::bundled_profiles;
use loom_contract::seed_text::seed_text;
use rusqlite::Connection;

use super::homes::refresh_pristine;
use super::{homes, platform, profiles, setup};
use crate::commondir::{self, Walks};
use crate::reserved_home::{platform_home, setup_home, PLATFORM_MARKER, SETUP_MARKER};
use crate::testing::{booted, count, insert_row, mem};
use crate::{agents, meta, profiles as profile_rows};

const HOME: &str = "/loom-home";

/// A home whose walk found no repository: it pins nothing.
fn no_walks() -> Walks {
    Walks::new()
}

fn names(conn: &Connection, sql: &str) -> Vec<String> {
    let mut stmt = conn.prepare(sql).unwrap();
    stmt.query_map([], |r| r.get::<_, String>(0)).unwrap().map(Result::unwrap).collect()
}

fn shape(conn: &Connection) -> (i64, i64, i64, i64, i64) {
    (
        count(conn, "SELECT COUNT(*) FROM profiles"),
        count(conn, "SELECT COUNT(*) FROM projects"),
        count(conn, "SELECT COUNT(*) FROM agents"),
        count(conn, "SELECT COUNT(*) FROM tasks"),
        count(conn, "SELECT COUNT(*) FROM app_meta"),
    )
}

fn agent_named(conn: &Connection, project: &str, name: &str) -> loom_contract::agent::Agent {
    agents::list(conn, project).unwrap().into_iter().find(|a| a.name == name).unwrap_or_else(|| panic!("no agent {name}"))
}

fn profile_named(conn: &Connection, name: &str) -> loom_contract::agent::Profile {
    profile_rows::list(conn).unwrap().into_iter().find(|p| p.name == name).unwrap_or_else(|| panic!("no profile {name}"))
}

// ---- profiles ----

#[test]
fn a_non_dev_boot_seeds_every_bundled_profile_but_platform_audit() {
    let conn = mem();
    let seeded = profiles::seed_default_profiles(&conn, false).unwrap();
    let expected: Vec<String> = bundled_profiles().iter().filter(|b| b.name != "Platform-audit").map(|b| b.name.to_owned()).collect();
    assert_eq!(seeded, expected);
    assert!(expected.contains(&"Platform-lead".to_owned()), "the Lead rig seeds for every install");
    assert_eq!(names(&conn, "SELECT name FROM profiles WHERE role = 'auditor'"), Vec::<String>::new());
}

#[test]
fn a_dev_boot_seeds_platform_audit_too_with_its_bundled_fields() {
    let conn = mem();
    let seeded = profiles::seed_default_profiles(&conn, true).unwrap();
    assert_eq!(seeded.len(), bundled_profiles().len());
    let audit = profile_named(&conn, "Platform-audit");
    assert_eq!(audit.role.as_ref().map(|r| r.as_str()), Some("auditor"));
    let companion = profile_named(&conn, "Companion");
    assert!(companion.restricted_tools);
    assert!(profile_named(&conn, "QA Tester").browser_testing && profile_named(&conn, "Code Reviewer").no_commit);
}

#[test]
fn seeding_the_profiles_twice_adds_nothing_the_second_time() {
    let conn = mem();
    assert!(!profiles::seed_default_profiles(&conn, true).unwrap().is_empty());
    let before = names(&conn, "SELECT id FROM profiles ORDER BY id");
    assert_eq!(profiles::seed_default_profiles(&conn, true).unwrap(), Vec::<String>::new());
    assert_eq!(names(&conn, "SELECT id FROM profiles ORDER BY id"), before);
}

#[test]
fn a_customized_profile_is_never_overwritten_and_a_removed_one_is_seeded_again() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, false).unwrap();
    conn.execute("UPDATE profiles SET description = 'mine', model = 'x' WHERE name = 'Dev'", []).unwrap();
    conn.execute("DELETE FROM profiles WHERE name = 'Bugfix'", []).unwrap();
    assert_eq!(profiles::seed_default_profiles(&conn, false).unwrap(), ["Bugfix"]);
    let dev = profile_named(&conn, "Dev");
    assert_eq!((dev.description.as_str(), dev.model.as_deref()), ("mine", Some("x")));
}

#[test]
fn a_user_made_profile_with_a_bundled_name_blocks_the_seed_of_that_name() {
    let conn = mem();
    insert_row(&conn, "profiles", &[("id", "mine"), ("name", "Dev"), ("description", "hand made")]);
    let seeded = profiles::seed_default_profiles(&conn, false).unwrap();
    assert!(!seeded.contains(&"Dev".to_owned()));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM profiles WHERE name = 'Dev'"), 1);
    assert_eq!(profile_named(&conn, "Dev").description, "hand made");
}

#[test]
fn every_bundled_profile_gets_its_shipped_base_snapshot_once() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    let given = profiles::seed_profile_base_snapshots(&conn).unwrap();
    assert_eq!(given.len(), bundled_profiles().len());
    for b in bundled_profiles() {
        let id = profile_named(&conn, b.name).id;
        assert_eq!(profile_rows::base_snapshot(&conn, &id).unwrap().as_deref(), Some(b.snapshot_json().as_str()), "{}", b.name);
    }
    assert_eq!(profiles::seed_profile_base_snapshots(&conn).unwrap(), Vec::<String>::new());
}

#[test]
fn a_base_snapshot_already_stored_is_kept_and_a_user_made_profile_gets_none() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, false).unwrap();
    let dev = profile_named(&conn, "Dev").id;
    profile_rows::set_base_snapshot(&conn, &dev, Some("{\"older\":true}")).unwrap();
    insert_row(&conn, "profiles", &[("id", "mine"), ("name", "My Own Rig")]);
    let given = profiles::seed_profile_base_snapshots(&conn).unwrap();
    assert!(!given.contains(&"Dev".to_owned()) && !given.contains(&"My Own Rig".to_owned()));
    assert_eq!(profile_rows::base_snapshot(&conn, &dev).unwrap().as_deref(), Some("{\"older\":true}"));
    assert_eq!(profile_rows::base_snapshot(&conn, "mine").unwrap(), None);
}

// ---- the setup home ----

#[test]
fn a_fresh_non_dev_boot_seeds_the_home_with_the_lead_operator_marker_and_checklist() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, false).unwrap();
    let out = setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap();
    assert_eq!(out, ["project:Platform", "agent:Platform", "checklist:5"]);
    let home = setup_home(&conn).unwrap().unwrap();
    assert!(home.reserved && home.vault_only && home.archived_at.is_none());
    assert_eq!((home.repo_path.as_str(), home.vault_path.as_str()), (HOME, HOME));
    assert_eq!(meta::get(&conn, SETUP_MARKER).unwrap().as_deref(), Some(home.id.as_str()));
    let operator = agent_named(&conn, &home.id, "Platform");
    assert_eq!(operator.startup_prompt, seed_text().setup.lead.current);
    assert_eq!(operator.profile_id, Some(profile_named(&conn, "Platform-lead").id));
    assert_eq!((operator.position, operator.endpoint), (0, false));
    assert_eq!(meta::get(&conn, setup::LEAD_AGENT_MARKER).unwrap().as_deref(), Some(operator.id.as_str()));
}

#[test]
fn a_fresh_dev_boot_seeds_the_setup_assistant_operator_and_no_lead_marker() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    setup::seed_setup_home(&conn, true, HOME, &no_walks()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    let operator = agent_named(&conn, &home.id, "Platform");
    assert_eq!(operator.startup_prompt, seed_text().setup.assistant.current);
    assert_eq!(operator.profile_id, Some(profile_named(&conn, "Setup Assistant").id));
    assert_eq!(meta::get(&conn, setup::LEAD_AGENT_MARKER).unwrap(), None);
}

#[test]
fn the_checklist_is_five_p2_cards_in_the_default_landing_column_in_order() {
    let conn = mem();
    setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    let rows: Vec<(String, String, f64, String, String, i64)> = {
        let mut stmt = conn
            .prepare("SELECT title, column_key, position, priority, body, version FROM tasks WHERE project_id = ? ORDER BY position")
            .unwrap();
        stmt.query_map([&home.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    let text = &seed_text().setup.checklist;
    assert_eq!(rows.len(), 5);
    for (i, (row, card)) in rows.iter().zip(text).enumerate() {
        assert_eq!(
            (row.0.as_str(), row.1.as_str(), row.2, row.3.as_str(), row.4.as_str(), row.5),
            (card.title.as_str(), "backlog", i as f64, "p2", card.body.as_str(), 1)
        );
    }
}

#[test]
fn a_missing_bundled_profile_seeds_the_operator_with_no_profile() {
    let conn = mem();
    setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    assert_eq!(agent_named(&conn, &home.id, "Platform").profile_id, None);
}

#[test]
fn the_setup_home_is_not_seeded_again_whatever_became_of_it() {
    for change in [
        "UPDATE projects SET name = 'My Workspace'",
        "UPDATE projects SET archived_at = '2026-01-01T00:00:00.000Z'",
        "UPDATE projects SET name = name",
    ] {
        let conn = mem();
        setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap();
        conn.execute(change, []).unwrap();
        assert_eq!(setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap(), Vec::<String>::new(), "{change}");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM projects"), 1, "{change}");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 5, "{change}");
    }
}

#[test]
fn an_archived_home_with_no_marker_counts_as_seeded_and_no_live_twin_is_minted() {
    let conn = mem();
    insert_row(&conn, "projects", &[("id", "old"), ("name", "Platform"), ("reserved", "1"), ("archived_at", "2026-01-01T00:00:00.000Z")]);
    assert_eq!(setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap(), Vec::<String>::new());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM projects"), 1);
    assert_eq!(meta::get(&conn, SETUP_MARKER).unwrap().as_deref(), Some("old"), "the marker is backfilled on the name match");
}

#[test]
fn a_failed_home_seed_writes_none_of_it() {
    let conn = mem();
    conn.execute_batch("CREATE TRIGGER no_tasks BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(setup::seed_setup_home(&conn, false, HOME, &no_walks()).is_err());
    let rows = (shape(&conn).1, shape(&conn).2, shape(&conn).3);
    assert_eq!(rows, (0, 0, 0));
    assert_eq!(meta::get(&conn, SETUP_MARKER).unwrap(), None);
    conn.execute_batch("DROP TRIGGER no_tasks").unwrap();
    assert_eq!(setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap().len(), 3, "the retry seeds the whole home");
}

// ---- the legacy renames ----

fn legacy_home(conn: &Connection) {
    insert_row(conn, "projects", &[("id", "old"), ("name", "Getting Started"), ("reserved", "1")]);
}

#[test]
fn the_legacy_home_is_renamed_before_the_seed_so_no_twin_is_minted() {
    let conn = mem();
    legacy_home(&conn);
    assert_eq!(setup::rename_legacy_home(&conn).unwrap().as_deref(), Some("Platform"));
    assert_eq!(setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap(), Vec::<String>::new());
    assert_eq!(names(&conn, "SELECT name FROM projects"), ["Platform"]);
}

#[test]
fn the_legacy_home_rename_stops_once_the_setup_marker_exists() {
    let conn = mem();
    legacy_home(&conn);
    meta::set(&conn, SETUP_MARKER, "old").unwrap();
    assert_eq!(setup::rename_legacy_home(&conn).unwrap(), None);
    assert_eq!(names(&conn, "SELECT name FROM projects"), ["Getting Started"]);
}

#[test]
fn the_legacy_home_is_left_alone_when_platform_is_taken_it_is_the_platform_home_or_it_is_not_reserved_or_not_exact() {
    let taken = mem();
    legacy_home(&taken);
    insert_row(&taken, "projects", &[("id", "p2"), ("name", "Platform"), ("reserved", "1")]);
    assert_eq!(setup::rename_legacy_home(&taken).unwrap(), None);

    let marked = mem();
    legacy_home(&marked);
    meta::set(&marked, PLATFORM_MARKER, "old").unwrap();
    assert_eq!(setup::rename_legacy_home(&marked).unwrap(), None);

    let ordinary = mem();
    insert_row(&ordinary, "projects", &[("id", "u"), ("name", "Getting Started")]);
    assert_eq!(setup::rename_legacy_home(&ordinary).unwrap(), None);

    let renamed = mem();
    insert_row(&renamed, "projects", &[("id", "u"), ("name", "getting started"), ("reserved", "1")]);
    assert_eq!(setup::rename_legacy_home(&renamed).unwrap(), None);
    assert_eq!(names(&renamed, "SELECT name FROM projects"), ["getting started"]);
}

#[test]
fn the_legacy_home_rename_does_not_touch_an_archived_home() {
    let conn = mem();
    insert_row(
        &conn,
        "projects",
        &[("id", "old"), ("name", "Getting Started"), ("reserved", "1"), ("archived_at", "2026-01-01T00:00:00.000Z")],
    );
    assert_eq!(setup::rename_legacy_home(&conn).unwrap(), None);
    assert_eq!(names(&conn, "SELECT name FROM projects"), ["Getting Started"]);
}

#[test]
fn the_legacy_operator_agent_is_renamed_only_when_it_runs_a_setup_role_profile() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    setup::seed_setup_home(&conn, true, HOME, &no_walks()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    let operator = agent_named(&conn, &home.id, "Platform").id;
    conn.execute("UPDATE agents SET name = 'Setup Assistant' WHERE id = ?", [&operator]).unwrap();
    assert_eq!(setup::rename_legacy_agent(&conn).unwrap().as_deref(), Some("Platform"));
    assert_eq!(agents::get(&conn, &operator).unwrap().unwrap().name, "Platform");
    assert_eq!(setup::rename_legacy_agent(&conn).unwrap(), None, "the old literal is gone");

    let lead_bound = profile_named(&conn, "Platform-lead").id;
    conn.execute("UPDATE agents SET name = 'Setup Assistant', profile_id = ? WHERE id = ?", [&lead_bound, &operator]).unwrap();
    assert_eq!(setup::rename_legacy_agent(&conn).unwrap(), None, "a namesake on another role's profile is left alone");
    conn.execute("UPDATE agents SET profile_id = NULL WHERE id = ?", [&operator]).unwrap();
    assert_eq!(setup::rename_legacy_agent(&conn).unwrap(), None, "an agent with no profile is left alone");
}

// ---- the standing agents ----

fn setup_with_profiles(dev: bool) -> (Connection, loom_contract::project::Project) {
    let conn = mem();
    profiles::seed_default_profiles(&conn, dev).unwrap();
    setup::seed_setup_home(&conn, dev, HOME, &no_walks()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    (conn, home)
}

#[test]
fn the_auditor_and_companion_seed_after_the_operator_bound_to_their_profiles_and_marked() {
    let (conn, home) = setup_with_profiles(false);
    assert_eq!(setup::seed_auditor_agent(&conn).unwrap().as_deref(), Some("Workspace Auditor"));
    assert_eq!(setup::seed_companion_agent(&conn).unwrap().as_deref(), Some("Companion"));
    let auditor = agent_named(&conn, &home.id, "Workspace Auditor");
    let companion = agent_named(&conn, &home.id, "Companion");
    assert_eq!((auditor.position, companion.position), (1, 2));
    assert_eq!(auditor.startup_prompt, seed_text().setup.auditor.current);
    assert_eq!(companion.startup_prompt, seed_text().setup.companion.current);
    assert_eq!(auditor.profile_id, Some(profile_named(&conn, "Workspace Auditor").id));
    assert_eq!(companion.profile_id, Some(profile_named(&conn, "Companion").id));
    assert_eq!(meta::get(&conn, setup::AUDITOR_AGENT_MARKER).unwrap().as_deref(), Some(auditor.id.as_str()));
    assert_eq!(meta::get(&conn, setup::COMPANION_AGENT_MARKER).unwrap().as_deref(), Some(companion.id.as_str()));
}

#[test]
fn the_standing_agents_are_not_seeded_twice_and_not_before_a_home_exists() {
    let none = mem();
    assert_eq!(setup::seed_auditor_agent(&none).unwrap(), None);
    let sentinel = format!("{}.nameMigrated", setup::AUDITOR_AGENT_MARKER);
    assert_eq!(
        (meta::get(&none, setup::AUDITOR_AGENT_MARKER).unwrap(), meta::get(&none, &sentinel).unwrap()),
        (None, None),
        "no home: nothing stamped"
    );

    let (conn, _) = setup_with_profiles(false);
    setup::seed_auditor_agent(&conn).unwrap();
    setup::seed_companion_agent(&conn).unwrap();
    let before = shape(&conn);
    assert_eq!((setup::seed_auditor_agent(&conn).unwrap(), setup::seed_companion_agent(&conn).unwrap()), (None, None));
    assert_eq!(shape(&conn), before);
}

#[test]
fn a_renamed_standing_agent_is_found_by_its_marker_so_no_second_copy_is_seeded() {
    let (conn, home) = setup_with_profiles(false);
    setup::seed_auditor_agent(&conn).unwrap();
    let id = agent_named(&conn, &home.id, "Workspace Auditor").id;
    conn.execute("UPDATE agents SET name = 'My Reviewer', startup_prompt = 'edited' WHERE id = ?", [&id]).unwrap();
    assert_eq!(setup::seed_auditor_agent(&conn).unwrap(), None);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM agents WHERE name LIKE 'Workspace Auditor%'"), 0);
    let kept = agents::get(&conn, &id).unwrap().unwrap();
    assert_eq!((kept.name.as_str(), kept.startup_prompt.as_str()), ("My Reviewer", "edited"));
}

#[test]
fn a_deleted_standing_agent_is_seeded_again_under_a_free_name_and_re_marked() {
    let (conn, home) = setup_with_profiles(false);
    setup::seed_auditor_agent(&conn).unwrap();
    let first = agent_named(&conn, &home.id, "Workspace Auditor").id;
    conn.execute("DELETE FROM agents WHERE id = ?", [&first]).unwrap();
    insert_row(&conn, "agents", &[("id", "human"), ("project_id", &home.id), ("name", "workspace-auditor")]);
    assert_eq!(
        setup::seed_auditor_agent(&conn).unwrap().as_deref(),
        Some("Workspace Auditor 2"),
        "a slug twin is taken, so the next number"
    );
    let second = agent_named(&conn, &home.id, "Workspace Auditor 2").id;
    assert_ne!(first, second);
    assert_eq!(meta::get(&conn, setup::AUDITOR_AGENT_MARKER).unwrap().as_deref(), Some(second.as_str()));
}

#[test]
fn an_install_from_before_the_marker_pins_its_same_named_agent_once_and_never_adopts_a_later_one() {
    let (conn, home) = setup_with_profiles(false);
    insert_row(&conn, "agents", &[("id", "old"), ("project_id", &home.id), ("name", "Companion"), ("position", "1")]);
    assert_eq!(setup::seed_companion_agent(&conn).unwrap(), None, "the existing agent is pinned, not duplicated");
    assert_eq!(meta::get(&conn, setup::COMPANION_AGENT_MARKER).unwrap().as_deref(), Some("old"));
    assert_eq!(meta::get(&conn, &format!("{}.nameMigrated", setup::COMPANION_AGENT_MARKER)).unwrap().map(|s| s.is_empty()), Some(false));

    conn.execute("DELETE FROM agents WHERE id = 'old'", []).unwrap();
    insert_row(&conn, "agents", &[("id", "later"), ("project_id", &home.id), ("name", "Companion"), ("position", "1")]);
    let seeded = setup::seed_companion_agent(&conn).unwrap();
    assert_eq!(seeded.as_deref(), Some("Companion 2"), "the human's later agent is not adopted: the sentinel stops the name fallback");
}

#[test]
fn the_sentinel_is_recorded_even_when_nothing_matched() {
    let (conn, _) = setup_with_profiles(false);
    setup::seed_auditor_agent(&conn).unwrap();
    assert!(meta::get(&conn, &format!("{}.nameMigrated", setup::AUDITOR_AGENT_MARKER)).unwrap().is_some());
}

// ---- the pristine refresh ----

#[test]
fn a_pristine_operator_and_standing_agents_move_to_the_current_prompt_and_a_customized_one_stays() {
    let (conn, home) = setup_with_profiles(false);
    setup::seed_auditor_agent(&conn).unwrap();
    setup::seed_companion_agent(&conn).unwrap();
    let text = &seed_text().setup;
    let operator = agent_named(&conn, &home.id, "Platform").id;
    let auditor = agent_named(&conn, &home.id, "Workspace Auditor").id;
    let companion = agent_named(&conn, &home.id, "Companion").id;
    conn.execute("UPDATE agents SET startup_prompt = ? WHERE id = ?", [&text.lead.prior[0], &operator]).unwrap();
    conn.execute("UPDATE agents SET startup_prompt = ?, name = 'Renamed' WHERE id = ?", [&text.auditor.prior[2], &auditor]).unwrap();
    conn.execute("UPDATE agents SET startup_prompt = 'my own words' WHERE id = ?", [&companion]).unwrap();
    let mut refreshed = setup::refresh_prompts_pristine(&conn).unwrap();
    refreshed.sort();
    assert_eq!(refreshed, ["Platform", "Renamed"], "the renamed auditor is still found by its marker");
    let prompt = |id: &str| agents::get(&conn, id).unwrap().unwrap().startup_prompt;
    assert_eq!(prompt(&operator), text.lead.current);
    assert_eq!(prompt(&auditor), text.auditor.current);
    assert_eq!(prompt(&companion), "my own words");
    assert_eq!(setup::refresh_prompts_pristine(&conn).unwrap(), Vec::<String>::new(), "a second run finds nothing");
}

#[test]
fn a_dev_operator_on_the_assistant_prompt_is_not_refreshed_to_the_lead_text() {
    let (conn, home) = setup_with_profiles(true);
    assert_eq!(setup::refresh_prompts_pristine(&conn).unwrap(), Vec::<String>::new());
    assert_eq!(agent_named(&conn, &home.id, "Platform").startup_prompt, seed_text().setup.assistant.current);
}

#[test]
fn the_refresh_does_nothing_without_a_home_and_skips_an_agent_no_spec_names() {
    let none = mem();
    assert_eq!(setup::refresh_prompts_pristine(&none).unwrap(), Vec::<String>::new());
    let (conn, home) = setup_with_profiles(false);
    insert_row(
        &conn,
        "agents",
        &[("id", "x"), ("project_id", &home.id), ("name", "Stranger"), ("startup_prompt", &seed_text().setup.lead.prior[0])],
    );
    assert_eq!(setup::refresh_prompts_pristine(&conn).unwrap(), Vec::<String>::new());
    let spec = [homes::PristineSpec { agent_name: "Stranger", marker_key: None, current: "new", prior: &seed_text().setup.lead.prior }];
    assert_eq!(refresh_pristine(&conn, &home, &spec).unwrap(), ["Stranger"]);
}

// ---- the platform home ----

#[test]
fn a_non_dev_boot_seeds_no_platform_home_and_a_dev_boot_seeds_it_once_with_both_agents() {
    let off = mem();
    profiles::seed_default_profiles(&off, false).unwrap();
    assert_eq!(platform::seed_platform_home(&off, false, HOME, &no_walks()).unwrap(), Vec::<String>::new());
    assert_eq!((count(&off, "SELECT COUNT(*) FROM projects"), meta::get(&off, PLATFORM_MARKER).unwrap()), (0, None));

    let on = mem();
    profiles::seed_default_profiles(&on, true).unwrap();
    let out = platform::seed_platform_home(&on, true, HOME, &no_walks()).unwrap();
    assert_eq!(out, ["project:Loom Platform", "agent:Platform Lead", "agent:Platform Auditor"]);
    let home = platform_home(&on).unwrap().unwrap();
    assert!(home.reserved && home.vault_only);
    assert_eq!((home.repo_path.as_str(), meta::get(&on, PLATFORM_MARKER).unwrap().as_deref()), (HOME, Some(home.id.as_str())));
    let (lead, auditor) = (agent_named(&on, &home.id, "Platform Lead"), agent_named(&on, &home.id, "Platform Auditor"));
    assert_eq!((lead.position, auditor.position), (0, 1));
    assert_eq!(lead.profile_id, Some(profile_named(&on, "Platform-lead").id));
    assert_eq!(auditor.profile_id, Some(profile_named(&on, "Platform-audit").id));
    assert_eq!(lead.startup_prompt, seed_text().platform.lead.current);
    assert_eq!(auditor.startup_prompt, seed_text().platform.audit.current);
    assert_eq!(platform::seed_platform_home(&on, true, HOME, &no_walks()).unwrap(), Vec::<String>::new());
    assert_eq!(count(&on, "SELECT COUNT(*) FROM agents"), 2);
}

#[test]
fn an_archived_platform_home_with_no_marker_counts_as_seeded() {
    let conn = mem();
    insert_row(
        &conn,
        "projects",
        &[("id", "old"), ("name", "Loom Platform"), ("reserved", "1"), ("archived_at", "2026-01-01T00:00:00.000Z")],
    );
    assert_eq!(platform::seed_platform_home(&conn, true, HOME, &no_walks()).unwrap(), Vec::<String>::new());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM projects"), 1);
}

#[test]
fn the_two_homes_do_not_suppress_each_other() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    setup::seed_setup_home(&conn, true, HOME, &no_walks()).unwrap();
    assert_eq!(platform::seed_platform_home(&conn, true, HOME, &no_walks()).unwrap().len(), 3);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM projects WHERE reserved = 1"), 2);
    assert_ne!(setup_home(&conn).unwrap().unwrap().id, platform_home(&conn).unwrap().unwrap().id);
}

fn noted(conn: &Connection, project: &str) -> String {
    let refresh = &seed_text().platform.refresh["Platform Lead"];
    insert_row(conn, "agents", &[("id", "lead"), ("project_id", project), ("name", "Platform Lead"), ("startup_prompt", &refresh.prior)]);
    refresh.clean.clone()
}

#[test]
fn the_platform_prompt_migration_rewrites_a_noted_prompt_once_and_stamps_last() {
    let conn = mem();
    let key = seed_text().platform.migration_key.clone();
    assert_eq!(platform::migrate_prompts(&conn).unwrap(), 0);
    assert_eq!(meta::get(&conn, &key).unwrap(), None, "no home: not stamped, so a later dev boot still migrates");

    insert_row(&conn, "projects", &[("id", "ph"), ("name", "Loom Platform"), ("reserved", "1")]);
    let clean = noted(&conn, "ph");
    assert_eq!(platform::migrate_prompts(&conn).unwrap(), 1);
    assert_eq!(agents::get(&conn, "lead").unwrap().unwrap().startup_prompt, clean);
    assert!(meta::get(&conn, &key).unwrap().is_some());

    let refresh = &seed_text().platform.refresh["Platform Lead"];
    conn.execute("UPDATE agents SET startup_prompt = ? WHERE id = 'lead'", [&refresh.prior]).unwrap();
    assert_eq!(platform::migrate_prompts(&conn).unwrap(), 0, "one-shot: never again once stamped");
    assert_eq!(agents::get(&conn, "lead").unwrap().unwrap().startup_prompt, refresh.prior);
}

#[test]
fn the_platform_prompt_migration_never_touches_an_edited_or_renamed_agent() {
    let conn = mem();
    insert_row(&conn, "projects", &[("id", "ph"), ("name", "Loom Platform"), ("reserved", "1")]);
    let refresh = &seed_text().platform.refresh["Platform Lead"];
    insert_row(&conn, "agents", &[("id", "edited"), ("project_id", "ph"), ("name", "Platform Lead"), ("startup_prompt", "my edit")]);
    insert_row(&conn, "agents", &[("id", "renamed"), ("project_id", "ph"), ("name", "My Lead"), ("startup_prompt", &refresh.prior)]);
    assert_eq!(platform::migrate_prompts(&conn).unwrap(), 0);
    assert_eq!(agents::get(&conn, "edited").unwrap().unwrap().startup_prompt, "my edit");
    assert_eq!(agents::get(&conn, "renamed").unwrap().unwrap().startup_prompt, refresh.prior);
}

#[test]
fn a_failed_platform_prompt_rewrite_leaves_no_stamp_and_no_partial_rewrite() {
    let conn = mem();
    insert_row(&conn, "projects", &[("id", "ph"), ("name", "Loom Platform"), ("reserved", "1")]);
    let clean = noted(&conn, "ph");
    let audit = &seed_text().platform.refresh["Platform Auditor"];
    insert_row(&conn, "agents", &[("id", "audit"), ("project_id", "ph"), ("name", "Platform Auditor"), ("startup_prompt", &audit.prior)]);
    conn.execute_batch("CREATE TRIGGER no_audit BEFORE UPDATE ON agents WHEN NEW.id = 'audit' BEGIN SELECT RAISE(ABORT, 'no'); END;")
        .unwrap();
    assert!(platform::migrate_prompts(&conn).is_err());
    assert_eq!(meta::get(&conn, &seed_text().platform.migration_key).unwrap(), None);
    assert_ne!(agents::get(&conn, "lead").unwrap().unwrap().startup_prompt, clean);
}

#[test]
fn the_platform_pristine_refresh_moves_a_prior_text_and_leaves_the_rest() {
    let conn = mem();
    assert_eq!(platform::refresh_prompts_pristine(&conn).unwrap(), Vec::<String>::new());
    insert_row(&conn, "projects", &[("id", "ph"), ("name", "Loom Platform"), ("reserved", "1")]);
    let text = &seed_text().platform;
    insert_row(
        &conn,
        "agents",
        &[("id", "lead"), ("project_id", "ph"), ("name", "Platform Lead"), ("startup_prompt", &text.lead.prior[1])],
    );
    insert_row(&conn, "agents", &[("id", "audit"), ("project_id", "ph"), ("name", "Platform Auditor"), ("startup_prompt", "mine")]);
    assert_eq!(platform::refresh_prompts_pristine(&conn).unwrap(), ["Platform Lead"]);
    assert_eq!(agents::get(&conn, "lead").unwrap().unwrap().startup_prompt, text.lead.current);
    assert_eq!(agents::get(&conn, "audit").unwrap().unwrap().startup_prompt, "mine");
}

#[test]
fn a_failed_platform_home_seed_writes_none_of_it() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    conn.execute_batch("CREATE TRIGGER no_agents BEFORE INSERT ON agents BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(platform::seed_platform_home(&conn, true, HOME, &no_walks()).is_err());
    assert_eq!((count(&conn, "SELECT COUNT(*) FROM projects"), meta::get(&conn, PLATFORM_MARKER).unwrap()), (0, None));
    conn.execute_batch("DROP TRIGGER no_agents").unwrap();
    assert_eq!(platform::seed_platform_home(&conn, true, HOME, &no_walks()).unwrap().len(), 3, "the retry seeds the whole home");
}

// ---- the profile each home's agent binds when two profiles share a name ----

fn same_named_profile_ids(conn: &Connection, name: &str) -> Vec<String> {
    insert_row(conn, "profiles", &[("id", "twin"), ("name", name)]);
    let ids: Vec<String> = profile_rows::list(conn).unwrap().into_iter().filter(|p| p.name == name).map(|p| p.id).collect();
    assert_eq!(ids.len(), 2);
    ids
}

#[test]
fn the_setup_home_binds_the_first_of_two_same_named_profiles() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, false).unwrap();
    let ids = same_named_profile_ids(&conn, "Platform-lead");
    setup::seed_setup_home(&conn, false, HOME, &no_walks()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    assert_eq!(agent_named(&conn, &home.id, "Platform").profile_id, Some(ids[0].clone()));
}

#[test]
fn the_platform_home_binds_the_last_of_two_same_named_profiles() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    let ids = same_named_profile_ids(&conn, "Platform-lead");
    platform::seed_platform_home(&conn, true, HOME, &no_walks()).unwrap();
    let home = platform_home(&conn).unwrap().unwrap();
    assert_eq!(agent_named(&conn, &home.id, "Platform Lead").profile_id, Some(ids[1].clone()));
}

// ---- the home path's commondir pin ----

fn repo_walks() -> Walks {
    Walks::from([(HOME.to_owned(), Ok(HOME.to_owned()))])
}

fn pin_of_home(conn: &Connection) -> Option<commondir::CommondirPin> {
    commondir::get_pin(conn, HOME).unwrap()
}

fn index_of(conn: &Connection, project: &str) -> Option<String> {
    meta::get(conn, &commondir::index_key(project, "primary")).unwrap()
}

fn foreign_pin(conn: &Connection) {
    let pin = commondir::CommondirPin {
        toplevel: "/somewhere-else".into(),
        pinned_at: "2026-01-01T00:00:00.000Z".into(),
        source: "bind".into(),
        project_id: "other".into(),
        repo_key: "primary".into(),
    };
    meta::set(conn, &commondir::pin_key(HOME), &serde_json::to_string(&pin).unwrap()).unwrap();
}

#[test]
fn the_setup_home_of_a_git_toplevel_is_pinned_with_its_index_row() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, false).unwrap();
    setup::seed_setup_home(&conn, false, HOME, &repo_walks()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    let pin = pin_of_home(&conn).expect("the home is pinned");
    assert_eq!((pin.project_id.as_str(), pin.repo_key.as_str(), pin.toplevel.as_str()), (home.id.as_str(), "primary", HOME));
    assert_eq!(index_of(&conn, &home.id).as_deref(), Some(HOME));
}

#[test]
fn the_platform_home_of_a_git_toplevel_is_pinned_with_its_index_row() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    platform::seed_platform_home(&conn, true, HOME, &repo_walks()).unwrap();
    let home = platform_home(&conn).unwrap().unwrap();
    let pin = pin_of_home(&conn).expect("the home is pinned");
    assert_eq!((pin.project_id.as_str(), pin.repo_key.as_str(), pin.toplevel.as_str()), (home.id.as_str(), "primary", HOME));
    assert_eq!(index_of(&conn, &home.id).as_deref(), Some(HOME));
}

#[test]
fn the_second_home_on_the_same_toplevel_gets_an_index_row_and_leaves_the_pin_with_the_first() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    setup::seed_setup_home(&conn, true, HOME, &repo_walks()).unwrap();
    platform::seed_platform_home(&conn, true, HOME, &repo_walks()).unwrap();
    let (setup, platform) = (setup_home(&conn).unwrap().unwrap(), platform_home(&conn).unwrap().unwrap());
    assert_eq!(pin_of_home(&conn).unwrap().project_id, setup.id);
    assert_eq!(index_of(&conn, &platform.id).as_deref(), Some(HOME));
}

#[test]
fn a_foreign_pin_on_the_home_refuses_the_setup_seed_and_writes_nothing_of_it() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, false).unwrap();
    foreign_pin(&conn);
    let before = shape(&conn);
    let refusal = setup::seed_setup_home(&conn, false, HOME, &repo_walks()).unwrap_err();
    assert!(matches!(refusal, crate::StoreError::PinConflict(_)), "{refusal}");
    assert_eq!(shape(&conn), before);
    assert_eq!(pin_of_home(&conn).unwrap().project_id, "other");
}

#[test]
fn a_foreign_pin_on_the_home_refuses_the_platform_seed_and_writes_nothing_of_it() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    foreign_pin(&conn);
    let before = shape(&conn);
    let refusal = platform::seed_platform_home(&conn, true, HOME, &repo_walks()).unwrap_err();
    assert!(matches!(refusal, crate::StoreError::PinConflict(_)), "{refusal}");
    assert_eq!(shape(&conn), before);
    assert_eq!(pin_of_home(&conn).unwrap().project_id, "other");
}

#[test]
fn a_home_that_is_no_repository_writes_no_pin_and_no_index_row() {
    let conn = mem();
    profiles::seed_default_profiles(&conn, true).unwrap();
    let failed = Walks::from([(HOME.to_owned(), Err("no .git".to_owned()))]);
    setup::seed_setup_home(&conn, true, HOME, &failed).unwrap();
    platform::seed_platform_home(&conn, true, HOME, &failed).unwrap();
    assert!(pin_of_home(&conn).is_none());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM app_meta WHERE key LIKE 'commondir-trust-pin%'"), 0);
}

// ---- the whole boot ----

#[tokio::test]
async fn two_boots_in_each_dev_state_seed_the_same_rows_and_the_second_writes_nothing() {
    for dev in [false, true] {
        let (store, _home) = booted(if dev { "seed-dev" } else { "seed-nodev" }).await;
        let first = store.seed_boot(dev, HOME.into(), no_walks()).await.unwrap();
        assert!(first.warnings.is_empty(), "{:?}", first.warnings);
        let unsnapshotted = store
            .call(|c| {
                Ok(profile_rows::list(c)?.into_iter().filter(|p| profile_rows::base_snapshot(c, &p.id).ok().flatten().is_none()).count())
            })
            .await
            .unwrap();
        assert_eq!(
            (unsnapshotted, first.profile_bases.len()),
            (0, first.profiles.len()),
            "every seeded profile gets its base snapshot, dev={dev}"
        );
        let shape_first = store.call(|c| Ok(shape(c))).await.unwrap();
        let second = store.seed_boot(dev, HOME.into(), no_walks()).await.unwrap();
        assert_eq!(second, super::SeedReport::default(), "dev={dev}");
        assert_eq!(store.call(|c| Ok(shape(c))).await.unwrap(), shape_first, "dev={dev}");

        let bundled = bundled_profiles().len() as i64;
        let (profiles, homes, agents_n, tasks) = (shape_first.0, shape_first.1, shape_first.2, shape_first.3);
        assert_eq!(profiles, if dev { bundled } else { bundled - 1 });
        assert_eq!((homes, agents_n, tasks), if dev { (2, 5, 5) } else { (1, 3, 5) }, "dev={dev}");
        assert_eq!(first.platform_home.is_empty(), !dev);
        assert_eq!(first.setup_home.len(), 3);
    }
}

#[tokio::test]
async fn a_seed_step_the_reference_guards_warns_and_the_boot_goes_on() {
    let (store, _home) = booted("seed-warn").await;
    store
        .call(|c| {
            insert_row(c, "projects", &[("id", "old"), ("name", "Getting Started"), ("reserved", "1")]);
            c.execute_batch("CREATE TRIGGER no_rename BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT, 'no'); END;")?;
            Ok(())
        })
        .await
        .unwrap();
    let report = store.seed_boot(false, HOME.into(), no_walks()).await.unwrap();
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert!(report.warnings[0].starts_with("setup-home rename failed (continuing boot)"));
    assert_eq!(report.renamed_setup_home, None);
    assert!(report.auditor_agent.is_some(), "the steps after it still ran");
}

#[tokio::test]
async fn a_seed_step_the_reference_does_not_guard_fails_the_boot() {
    let (store, _home) = booted("seed-fail").await;
    store
        .call(|c| {
            c.execute_batch("CREATE TRIGGER no_profiles BEFORE INSERT ON profiles BEGIN SELECT RAISE(ABORT, 'no'); END;")?;
            Ok(())
        })
        .await
        .unwrap();
    assert!(store.seed_boot(false, HOME.into(), no_walks()).await.is_err());
}
