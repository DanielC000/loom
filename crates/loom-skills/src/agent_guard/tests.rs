use std::fs;

use super::*;
use crate::provenance::Provenance;
use crate::testing::{bundle, fixture, skill_text, write};

fn unreadable_message() -> String {
    AgentWriteRefusal::BundledUnreadable.to_string()
}

#[test]
fn a_missing_asset_directory_refuses_every_name_and_never_reads_as_nothing_bundled() {
    let (_t, s) = fixture();
    fs::remove_dir_all(s.assets_dir()).unwrap();
    for name in ["worker", "brand-new"] {
        assert_eq!(s.agent_write_guard(name), Err(AgentWriteRefusal::BundledUnreadable), "{name}");
    }
}

#[test]
fn an_asset_path_that_is_a_file_refuses() {
    let (_t, s) = fixture();
    fs::remove_dir_all(s.assets_dir()).unwrap();
    write(s.assets_dir(), "not a directory");
    assert_eq!(s.agent_write_guard("worker"), Err(AgentWriteRefusal::BundledUnreadable));
}

#[cfg(unix)]
#[test]
fn a_directory_the_process_cannot_list_refuses() {
    use std::os::unix::fs::PermissionsExt;
    let (_t, s) = fixture();
    bundle(&s, "worker", &[("SKILL.md", "w")]);
    fs::set_permissions(s.assets_dir(), fs::Permissions::from_mode(0o000)).unwrap();
    let listable = fs::read_dir(s.assets_dir()).is_ok();
    let verdict = s.agent_write_guard("worker");
    fs::set_permissions(s.assets_dir(), fs::Permissions::from_mode(0o755)).unwrap();
    if listable {
        loom_contract::test_support::skip("this process lists a mode-000 directory (root)");
        return;
    }
    assert_eq!(verdict, Err(AgentWriteRefusal::BundledUnreadable));
}

#[test]
fn a_bundled_name_is_refused_by_name_and_any_other_name_passes() {
    let (_t, s) = fixture();
    bundle(&s, "worker", &[("SKILL.md", "w")]);
    write(&s.assets_dir().join("a-file-not-a-skill"), "x");
    assert_eq!(s.agent_write_guard("worker"), Err(AgentWriteRefusal::Bundled("worker".into())));
    assert_eq!(s.agent_write_guard("mine"), Ok(()));
    assert_eq!(s.agent_write_guard("a-file-not-a-skill"), Ok(()), "a file is not a skill");
}

#[test]
fn a_case_variant_of_a_bundled_name_is_refused() {
    let (_t, s) = fixture();
    bundle(&s, "Worker", &[("SKILL.md", "w")]);
    bundle(&s, "planner", &[("SKILL.md", "p")]);
    assert_eq!(s.agent_write_guard("worker"), Err(AgentWriteRefusal::Bundled("Worker".into())));
    assert_eq!(s.agent_write_guard("WORKER"), Err(AgentWriteRefusal::Bundled("Worker".into())));
    assert_eq!(s.agent_write_guard("PLANNER"), Err(AgentWriteRefusal::Bundled("planner".into())));
    assert_eq!(s.agent_write_guard("mine"), Ok(()));
}

#[test]
fn a_valid_lowercase_bundled_set_refuses_exactly_its_own_names() {
    let (_t, s) = fixture();
    bundle(&s, "worker", &[("SKILL.md", "w")]);
    assert_eq!(s.agent_write_guard("worker"), Err(AgentWriteRefusal::Bundled("worker".into())));
    for other in ["workers", "work", "worker-2", "orker", ""] {
        assert_eq!(s.agent_write_guard(other), Ok(()), "{other:?}");
    }
}

#[cfg(windows)]
#[test]
fn on_a_case_insensitive_filesystem_the_mixed_case_asset_and_the_lowercase_name_are_one_directory_and_refused() {
    let (_t, s) = fixture();
    bundle(&s, "Worker", &[("SKILL.md", "w")]);
    let upper = s.assets_dir().join("Worker");
    let lower = s.assets_dir().join("worker");
    assert!(upper.is_dir() && lower.is_dir(), "the premise: both spellings resolve");
    assert_eq!(fs::canonicalize(&upper).unwrap(), fs::canonicalize(&lower).unwrap());
    assert_eq!(s.agent_write_guard("worker"), Err(AgentWriteRefusal::Bundled("Worker".into())));
}

#[cfg(target_os = "linux")]
#[test]
fn on_a_case_sensitive_filesystem_the_case_variant_is_still_refused() {
    let (_t, s) = fixture();
    bundle(&s, "Worker", &[("SKILL.md", "w")]);
    assert!(!s.assets_dir().join("worker").exists(), "the premise: two spellings, two directories");
    assert_eq!(s.agent_write_guard("worker"), Err(AgentWriteRefusal::Bundled("Worker".into())));
}

#[test]
fn a_readable_empty_asset_directory_means_nothing_is_bundled() {
    let (_t, s) = fixture();
    assert_eq!(s.agent_write_guard("worker"), Ok(()));
}

#[test]
fn a_store_name_with_a_base_snapshot_or_agent_stamp_is_not_bundled_unless_the_asset_set_says_so() {
    let (_t, s) = fixture();
    write(&s.base_file("retired"), &skill_text("retired", "b"));
    write(&s.skills_dir().join("retired").join("SKILL.md"), &skill_text("retired", "b"));
    assert!(s.stamp_skill_provenance_agent("retired"));
    assert_eq!(s.agent_write_guard("retired"), Ok(()));
}

#[test]
fn the_refusal_texts_are_pinned() {
    assert_eq!(
        unreadable_message(),
        "skill writes are refused: the bundled skill set could not be read, so the skill cannot be checked against it — set LOOM_ASSET_SKILLS to a readable directory"
    );
    assert_eq!(
        AgentWriteRefusal::Bundled("worker".into()).to_string(),
        "\"worker\" is a bundled Loom skill — skill_write is bounded to USER skills and cannot modify the bundled/dev skill set. Edit a bundled skill via the Skills UI."
    );
}

#[test]
fn a_refused_check_writes_nothing_and_the_human_write_stays_open_while_the_set_is_unreadable() {
    let (_t, s) = fixture();
    fs::remove_dir_all(s.assets_dir()).unwrap();
    assert!(s.agent_write_guard("worker").is_err());
    assert!(!s.skills_dir().join("worker").exists());
    assert!(!s.provenance_file().exists());
    assert!(s.write_skill("worker", &skill_text("worker", "human"), Some(Provenance::Human)).unwrap());
    assert_eq!(s.skill_provenance("worker"), Some(Provenance::Human));
}
