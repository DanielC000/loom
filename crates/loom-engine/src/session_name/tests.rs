use super::*;

#[test]
fn a_role_names_its_fixed_tag_and_an_unlisted_or_missing_role_is_run() {
    let name = |role: Option<SessionRole>| role_session_name(role.as_ref(), "My Project");
    assert_eq!(name(Some(SessionRole::Manager)), "loom-my-project-mgr");
    assert_eq!(name(Some(SessionRole::Assistant)), "loom-my-project-comp");
    assert_eq!(name(Some(SessionRole::Setup)), "loom-my-project-setup");
    assert_eq!(name(Some(SessionRole::Auditor)), "loom-my-project-audit");
    assert_eq!(name(Some(SessionRole::WorkspaceAuditor)), "loom-my-project-wsaudit");
    assert_eq!(name(Some(SessionRole::Run)), "loom-my-project-run");
    assert_eq!(name(None), "loom-my-project-run");
    assert_eq!(name(Some(SessionRole::Platform)), "loom-my-project-run");
}

#[test]
fn the_project_segment_is_folded_capped_and_never_empty() {
    assert_eq!(slugify("Café Déjà-Vu!", 16, "x"), "cafe-deja-vu");
    assert_eq!(slugify("  --a__b--  ", 16, "x"), "a-b");
    assert_eq!(slugify("abcdefghij-klmnopqrstuvw", 11, "x"), "abcdefghij");
    assert_eq!(slugify("日本語", 16, "project"), "project");
    assert_eq!(slugify("", 16, "project"), "project");
    assert_eq!(slugify("ＡＢＣ１２３", 16, "x"), "abc123");
    assert_eq!(role_session_name(None, "A very long project name indeed"), "loom-a-very-long-proj-run");
}

#[test]
fn a_worker_name_uses_the_short_rig_slug_or_a_slug_of_the_agent_and_the_first_three_title_words() {
    assert_eq!(worker_session_name("Loom", "Dev", Some("Fix the flaky gate now please")), "loom-loom-dev-fix-the-flaky");
    assert_eq!(worker_session_name("Loom", "  QA Tester ", Some("verify")), "loom-loom-qa-verify");
    assert_eq!(worker_session_name("Loom", "Planning & Triage", None), "loom-loom-planning-adhoc");
    assert_eq!(worker_session_name("Loom", "Rust Porter Extraordinaire", None), "loom-loom-rust-porter-adhoc");
    assert_eq!(worker_session_name("Loom", "???", Some("")), "loom-loom-agent-adhoc");
    assert_eq!(worker_session_name("Loom", "Dev", Some("   ")), "loom-loom-dev-task");
    assert_eq!(worker_session_name("Loom", "Dev", Some("a\u{a0}b\u{feff}c d")), "loom-loom-dev-a-b-c");
}
