use super::*;
use crate::commondir::Walks;
use crate::seed::homes::new_agent;
use crate::seed::profiles as seed_profiles;
use crate::seed::setup::seed_setup_home;
use crate::testing::{booted, count, insert_row, mem};

const HOME: &str = "/loom-home";

/// A profile-seeded store whose setup home was seeded in the PRE-upgrade shape (the Setup Assistant operator, no Lead marker): what an install
/// from before the Lead looks like. `fresh_lead` seeds the Lead shape instead, as a fresh non-dev install does.
fn install(fresh_lead: bool) -> (Connection, Project) {
    let conn = mem();
    seed_profiles::seed_default_profiles(&conn, false).unwrap();
    seed_setup_home(&conn, !fresh_lead, HOME, &Walks::new()).unwrap();
    let home = setup_home(&conn).unwrap().unwrap();
    (conn, home)
}

fn operator(conn: &Connection, home: &Project) -> Agent {
    agents::list(conn, &home.id).unwrap().into_iter().find(|a| a.name == OPERATOR_NAME).unwrap()
}

fn state_of(conn: &Connection, agent_id: &str) -> (Option<String>, String) {
    let agent = agents::get(conn, agent_id).unwrap().unwrap();
    (agent.profile_id, agent.startup_prompt)
}

fn set_prompt(conn: &Connection, agent_id: &str, prompt: &str) {
    conn.execute("UPDATE agents SET startup_prompt = ? WHERE id = ?", [prompt, agent_id]).unwrap();
}

fn profile_id(conn: &Connection, name: &str) -> String {
    first_profile_id_named(conn, name).unwrap().unwrap()
}

fn lead_marker(conn: &Connection) -> Option<String> {
    meta::get(conn, LEAD_AGENT_MARKER).unwrap()
}

fn upgrade(conn: &Connection) -> LeadUpgrade {
    migrate_setup_home_to_lead(conn, false).unwrap()
}

fn offers(conn: &Connection) -> i64 {
    count(conn, &format!("SELECT COUNT(*) FROM tasks WHERE title = '{OFFER_TITLE}'"))
}

fn offer_cell(conn: &Connection, column: &str) -> String {
    conn.query_row(&format!("SELECT CAST({column} AS TEXT) FROM tasks WHERE title = ?"), [OFFER_TITLE], |r| r.get(0)).unwrap()
}

fn migrated() -> LeadUpgrade {
    LeadUpgrade { migrated: true, offered: false }
}

fn offered() -> LeadUpgrade {
    LeadUpgrade { migrated: false, offered: true }
}

// ---- the pristine path ----

#[test]
fn a_pristine_operator_on_the_current_prompt_moves_to_the_lead_profile_and_prompt() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    assert_eq!(state_of(&conn, &agent.id), (Some(profile_id(&conn, SETUP_PROFILE)), seed_text().setup.assistant.current.clone()));
    assert_eq!(lead_marker(&conn), None);

    assert_eq!(upgrade(&conn), migrated());
    assert_eq!(state_of(&conn, &agent.id), (Some(profile_id(&conn, LEAD_PROFILE)), seed_text().setup.lead.current.clone()));
    assert_eq!(lead_marker(&conn).as_deref(), Some(agent.id.as_str()));
    assert!(meta::get(&conn, MIGRATION_MARKER).unwrap().is_some());
    assert_eq!((offers(&conn), meta::get(&conn, OFFER_MARKER).unwrap()), (0, None));
}

#[test]
fn every_prior_assistant_prompt_counts_as_pristine() {
    let priors = &seed_text().setup.assistant.prior;
    assert!(!priors.is_empty());
    for prior in priors {
        let (conn, home) = install(false);
        let agent = operator(&conn, &home);
        set_prompt(&conn, &agent.id, prior);
        assert_eq!(upgrade(&conn), migrated(), "a prior shipped prompt");
        assert_eq!(state_of(&conn, &agent.id).1, seed_text().setup.lead.current);
    }
}

#[test]
fn a_second_boot_writes_nothing_and_a_hand_reverted_agent_is_not_touched_again() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    assert_eq!(upgrade(&conn), migrated());
    let stamp = meta::get(&conn, MIGRATION_MARKER).unwrap();

    let reverted = (profile_id(&conn, SETUP_PROFILE), seed_text().setup.assistant.current.clone());
    conn.execute("UPDATE agents SET profile_id = ?, startup_prompt = ? WHERE id = ?", [&reverted.0, &reverted.1, &agent.id]).unwrap();
    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(state_of(&conn, &agent.id), (Some(reverted.0), reverted.1));
    assert_eq!(meta::get(&conn, MIGRATION_MARKER).unwrap(), stamp);
}

#[test]
fn a_dev_install_writes_and_stamps_nothing_and_a_later_non_dev_boot_upgrades_it() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    let before = state_of(&conn, &agent.id);
    let meta_rows = count(&conn, "SELECT COUNT(*) FROM app_meta");

    assert_eq!(migrate_setup_home_to_lead(&conn, true).unwrap(), LeadUpgrade::default());
    assert_eq!(state_of(&conn, &agent.id), before);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM app_meta"), meta_rows);
    assert_eq!((meta::get(&conn, MIGRATION_MARKER).unwrap(), lead_marker(&conn)), (None, None));

    assert_eq!(upgrade(&conn), migrated());
    assert_eq!(state_of(&conn, &agent.id).1, seed_text().setup.lead.current);
}

// ---- the customized path ----

#[test]
fn a_customized_prompt_is_never_rewritten_and_gets_one_offer_card_with_the_marker_pinned() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    set_prompt(&conn, &agent.id, "my own prompt");
    let before = state_of(&conn, &agent.id);

    assert_eq!(upgrade(&conn), offered());
    assert_eq!(state_of(&conn, &agent.id), before);
    assert_eq!(offers(&conn), 1);
    assert_eq!(offer_cell(&conn, "body"), offer_body(Some("Platform")));
    assert_eq!(lead_marker(&conn).as_deref(), Some(agent.id.as_str()), "pinned so a later manual opt-in is not refused (be9cb999)");
    assert!(meta::get(&conn, MIGRATION_MARKER).unwrap().is_some());
    assert!(meta::get(&conn, OFFER_MARKER).unwrap().is_some());
}

#[test]
fn a_deleted_offer_card_is_not_filed_again() {
    let (conn, home) = install(false);
    set_prompt(&conn, &operator(&conn, &home).id, "my own prompt");
    assert_eq!(upgrade(&conn), offered());
    conn.execute("DELETE FROM tasks WHERE title = ?", [OFFER_TITLE]).unwrap();
    meta::delete(&conn, MIGRATION_MARKER).unwrap();

    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(offers(&conn), 0);
    assert!(meta::get(&conn, MIGRATION_MARKER).unwrap().is_some(), "the run still stamps its one-shot");
}

#[test]
fn an_offer_marker_already_set_files_no_card_but_the_migration_still_stamps_and_pins() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    set_prompt(&conn, &agent.id, "my own prompt");
    meta::set(&conn, OFFER_MARKER, "earlier").unwrap();

    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(offers(&conn), 0);
    assert_eq!(meta::get(&conn, OFFER_MARKER).unwrap().as_deref(), Some("earlier"));
    assert_eq!(lead_marker(&conn).as_deref(), Some(agent.id.as_str()));
    assert!(meta::get(&conn, MIGRATION_MARKER).unwrap().is_some());
}

#[test]
fn a_customized_operator_the_resolver_could_not_see_is_pinned_by_the_upgrade_itself() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    set_prompt(&conn, &agent.id, "my own prompt");
    conn.execute("UPDATE projects SET archived_at = '2026-02-01T00:00:00.000Z' WHERE id = ?", [&home.id]).unwrap();

    assert_eq!(upgrade(&conn), offered());
    assert_eq!(
        lead_marker(&conn).as_deref(),
        Some(agent.id.as_str()),
        "the resolver reads live homes only, so only the upgrade can pin it"
    );
}

#[test]
fn an_empty_marker_value_is_unset_so_the_upgrade_runs_and_files_its_card() {
    let (conn, home) = install(false);
    set_prompt(&conn, &operator(&conn, &home).id, "my own prompt");
    meta::set(&conn, MIGRATION_MARKER, "").unwrap();
    meta::set(&conn, OFFER_MARKER, "").unwrap();

    assert_eq!(upgrade(&conn), offered());
    assert_eq!(offers(&conn), 1);
    assert!(!meta::get(&conn, MIGRATION_MARKER).unwrap().unwrap().is_empty(), "the one-shot is stamped for real");
}

#[test]
fn an_operator_with_no_profile_is_customized_not_pristine() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    conn.execute("UPDATE agents SET profile_id = NULL WHERE id = ?", [&agent.id]).unwrap();

    assert_eq!(upgrade(&conn), offered());
    assert_eq!(state_of(&conn, &agent.id), (None, seed_text().setup.assistant.current.clone()));
}

#[test]
fn a_fresh_non_dev_install_without_the_lead_profile_has_an_unbound_operator_and_is_offered_the_card() {
    let conn = mem();
    seed_profiles::seed_default_profiles(&conn, false).unwrap();
    conn.execute("DELETE FROM profiles WHERE name = ?", [LEAD_PROFILE]).unwrap();
    seed_setup_home(&conn, false, HOME, &Walks::new()).unwrap();
    let agent = operator(&conn, &setup_home(&conn).unwrap().unwrap());
    assert_eq!(agent.profile_id, None);

    assert_eq!(upgrade(&conn), offered());
    assert_eq!(offer_cell(&conn, "body"), offer_body(Some("Platform")));
}

// ---- no agent, no home, no profile ----

#[test]
fn with_no_agent_one_generic_card_is_filed_and_no_marker_is_pinned() {
    let (conn, home) = install(false);
    conn.execute("DELETE FROM agents WHERE project_id = ?", [&home.id]).unwrap();

    assert_eq!(upgrade(&conn), offered());
    assert_eq!(offers(&conn), 1);
    assert_eq!(offer_cell(&conn, "body"), offer_body(None));
    assert_eq!(lead_marker(&conn), None);
    assert!(meta::get(&conn, MIGRATION_MARKER).unwrap().is_some());
}

#[test]
fn with_no_setup_home_nothing_is_written_and_nothing_stamped() {
    let conn = mem();
    seed_profiles::seed_default_profiles(&conn, false).unwrap();
    let rows = count(&conn, "SELECT COUNT(*) FROM app_meta");

    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM app_meta"), rows);
    assert_eq!(meta::get(&conn, MIGRATION_MARKER).unwrap(), None);
}

#[test]
fn a_missing_lead_profile_stamps_nothing_keeps_the_resolvers_backfill_and_a_later_boot_upgrades() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    let before = state_of(&conn, &agent.id);
    conn.execute("DELETE FROM profiles WHERE name = ?", [LEAD_PROFILE]).unwrap();

    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(meta::get(&conn, MIGRATION_MARKER).unwrap(), None, "not stamped, so the next boot retries");
    assert_eq!(state_of(&conn, &agent.id), before);
    assert_eq!(lead_marker(&conn).as_deref(), Some(agent.id.as_str()), "the resolver's back-fill is committed, as the reference does");
    assert_eq!(offers(&conn), 0);

    seed_profiles::seed_default_profiles(&conn, false).unwrap();
    assert_eq!(upgrade(&conn), migrated());
    assert_eq!(state_of(&conn, &agent.id).1, seed_text().setup.lead.current);
}

#[test]
fn the_first_of_two_same_named_lead_profiles_is_the_one_bound() {
    let (conn, home) = install(false);
    insert_row(&conn, "profiles", &[("id", "twin"), ("name", LEAD_PROFILE)]);
    let ids: Vec<String> = profiles::list(&conn).unwrap().into_iter().filter(|p| p.name == LEAD_PROFILE).map(|p| p.id).collect();
    assert_eq!(ids.len(), 2);

    assert_eq!(upgrade(&conn), migrated());
    assert_eq!(state_of(&conn, &operator(&conn, &home).id).0, Some(ids[0].clone()));
    assert_ne!(ids[0], ids[1]);
}

// ---- who is the operator ----

#[test]
fn an_agent_already_bound_to_a_platform_role_profile_only_has_its_marker_stamped() {
    let (conn, home) = install(true);
    let agent = operator(&conn, &home);
    set_prompt(&conn, &agent.id, "my own lead prompt");
    meta::delete(&conn, LEAD_AGENT_MARKER).unwrap();
    let before = state_of(&conn, &agent.id);

    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(state_of(&conn, &agent.id), before);
    assert_eq!(lead_marker(&conn).as_deref(), Some(agent.id.as_str()));
    assert_eq!(offers(&conn), 0);
    assert!(meta::get(&conn, MIGRATION_MARKER).unwrap().is_some());
}

#[test]
fn a_fresh_non_dev_install_is_already_the_lead_so_the_upgrade_only_stamps_its_one_shot() {
    let (conn, home) = install(true);
    let agent = operator(&conn, &home);
    let before = state_of(&conn, &agent.id);
    assert_eq!(before, (Some(profile_id(&conn, LEAD_PROFILE)), seed_text().setup.lead.current.clone()));

    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(state_of(&conn, &agent.id), before);
    assert_eq!((offers(&conn), lead_marker(&conn)), (0, Some(agent.id)));
    assert!(meta::get(&conn, MIGRATION_MARKER).unwrap().is_some());
}

#[test]
fn the_resolver_decides_before_the_name_lookup() {
    let (conn, home) = install(false);
    let named = operator(&conn, &home);
    let lead = new_agent(&home.id, "Lead B", "x", 1, Some(profile_id(&conn, LEAD_PROFILE)));
    agents::insert(&conn, &lead).unwrap();
    let before = state_of(&conn, &named.id);

    assert_eq!(upgrade(&conn), LeadUpgrade::default());
    assert_eq!(state_of(&conn, &named.id), before, "the agent named Platform is not the Lead here");
    assert_eq!(lead_marker(&conn).as_deref(), Some(lead.id.as_str()));
}

#[test]
fn an_archived_home_still_upgrades_its_operator_by_name() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    conn.execute("UPDATE projects SET archived_at = '2026-02-01T00:00:00.000Z' WHERE id = ?", [&home.id]).unwrap();

    assert_eq!(upgrade(&conn), migrated());
    assert_eq!(state_of(&conn, &agent.id).1, seed_text().setup.lead.current);
    assert_eq!(lead_marker(&conn).as_deref(), Some(agent.id.as_str()));
}

// ---- the card ----

#[test]
fn the_offer_card_lands_in_the_homes_own_default_landing_column_and_a_null_board_is_the_default_one() {
    let (conn, home) = install(false);
    set_prompt(&conn, &operator(&conn, &home).id, "my own prompt");
    let columns = r#"{"kanbanColumns":[{"key":"inbox","role":"defaultLanding"}]}"#;
    conn.execute("UPDATE projects SET config_json = ? WHERE id = ?", [columns, home.id.as_str()]).unwrap();
    assert_eq!(upgrade(&conn), offered());
    assert_eq!(offer_cell(&conn, "column_key"), "inbox");

    let (conn, home) = install(false);
    set_prompt(&conn, &operator(&conn, &home).id, "my own prompt");
    conn.execute("UPDATE projects SET config_json = ? WHERE id = ?", [r#"{"kanbanColumns":null}"#, home.id.as_str()]).unwrap();
    assert_eq!(upgrade(&conn), offered());
    assert_eq!(offer_cell(&conn, "column_key"), "backlog");
}

#[test]
fn the_offer_card_is_a_p2_card_with_the_reference_title() {
    let (conn, home) = install(false);
    set_prompt(&conn, &operator(&conn, &home).id, "my own prompt");
    assert_eq!(upgrade(&conn), offered());
    assert_eq!(offer_cell(&conn, "title"), "Upgrade Platform to a full Platform Lead");
    assert_eq!(offer_cell(&conn, "priority"), "p2");
}

#[test]
fn the_offer_bodies_are_the_reference_text_byte_for_byte() {
    let prompt = &seed_text().setup.lead.current;
    let tail = format!("\n\nTo opt in:\n1. On the Agents page, rebind @@WHO@@ to the \"Platform-lead\" profile.\n2. Replace its startup prompt with:\n\n{prompt}\n\n3. Click \"Start Platform\" to go live as the Lead.\n\nThis card is filed once; dismissing or deleting it won't bring it back.");
    let head = "Platform can now run as a full, human-equivalent Platform Lead with cross-project capability \u{2014} not just the curated setup surface. ";
    let with_agent = format!("{head}Because your \"Platform\" agent's startup prompt has been customized, it was never auto-upgraded (an automatic rewrite would have overwritten what you wrote).{}", tail.replace("@@WHO@@", "\"Platform\""));
    let generic = format!("{head}We couldn't identify your workspace operator agent (it may have been renamed or removed), so nothing was changed automatically.{}", tail.replace("@@WHO@@", "your workspace operator agent"));
    assert_eq!(offer_body(Some("Platform")), with_agent);
    assert_eq!(offer_body(None), generic);
}

#[test]
fn the_agent_variant_names_the_agent_as_it_is_now() {
    assert!(offer_body(Some("Renamed Op")).contains("Because your \"Renamed Op\" agent's startup prompt"));
    assert!(offer_body(Some("Renamed Op")).contains("rebind \"Renamed Op\" to the"));
}

// ---- one transaction ----

#[test]
fn a_failed_stamp_rolls_back_the_rebind_and_the_resolvers_backfill() {
    let (conn, home) = install(false);
    let agent = operator(&conn, &home);
    let before = state_of(&conn, &agent.id);
    conn.execute_batch(&format!(
        "CREATE TRIGGER no_stamp BEFORE INSERT ON app_meta WHEN NEW.key = '{MIGRATION_MARKER}' BEGIN SELECT RAISE(ABORT, 'no'); END;"
    ))
    .unwrap();

    assert!(migrate_setup_home_to_lead(&conn, false).is_err());
    assert_eq!(state_of(&conn, &agent.id), before, "no half-upgraded agent");
    assert_eq!(lead_marker(&conn), None);
    assert_eq!(meta::get(&conn, MIGRATION_MARKER).unwrap(), None);
}

#[test]
fn a_failed_card_insert_leaves_no_offer_marker_no_pin_and_no_stamp() {
    let (conn, home) = install(false);
    set_prompt(&conn, &operator(&conn, &home).id, "my own prompt");
    conn.execute_batch("CREATE TRIGGER no_card BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();

    assert!(migrate_setup_home_to_lead(&conn, false).is_err());
    assert_eq!(
        (lead_marker(&conn), meta::get(&conn, OFFER_MARKER).unwrap(), meta::get(&conn, MIGRATION_MARKER).unwrap()),
        (None, None, None)
    );
}

// ---- the boot ----

#[tokio::test]
async fn the_boot_upgrades_a_pristine_install_once_and_reports_it() {
    let (store, _dir) = booted("lead-upgrade-boot").await;
    let dev = store.seed_boot(true, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(dev.lead_upgrade, LeadUpgrade::default());

    let first = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(first.lead_upgrade, migrated(), "{:?}", first.warnings);
    assert!(first.warnings.is_empty(), "{:?}", first.warnings);
    let second = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(second.lead_upgrade, LeadUpgrade::default());
}

#[tokio::test]
async fn a_failed_upgrade_warns_and_the_boot_goes_on() {
    let (store, _dir) = booted("lead-upgrade-warn").await;
    store.seed_boot(true, HOME.into(), Walks::new()).await.unwrap();
    store
        .call(|c| {
            c.execute_batch(&format!(
                "CREATE TRIGGER no_stamp BEFORE INSERT ON app_meta WHEN NEW.key = '{MIGRATION_MARKER}' BEGIN SELECT RAISE(ABORT, 'no'); END;"
            ))
            .unwrap();
            Ok(())
        })
        .await
        .unwrap();

    let report = store.seed_boot(false, HOME.into(), Walks::new()).await.unwrap();
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert!(report.warnings[0].starts_with("setup-home Lead upgrade migration failed (continuing boot)"), "{:?}", report.warnings);
    assert_eq!(report.lead_upgrade, LeadUpgrade::default());
}
