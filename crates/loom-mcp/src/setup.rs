//! What the ungated setup surface refuses, as pure predicates the handlers share. Each returns the exact refusal text, or `None` when the call may go on.
//! The surface is least-privilege by construction: it may bind or edit only manager and worker rigs, may never touch a reserved project or a standing agent, and
//! may spawn only a manager or a plain session.

use loom_contract::agent::Profile;
use loom_contract::profile::agent_guard::{agent_assignable_profile_error, is_locked_profile_role, AssignOpts};
use loom_contract::project::Project;

const ALLOWED_PROFILE_ROLES: [&str; 2] = ["manager", "worker"];

/// A rig this surface may create or edit has the role manager or worker, or no role. Anything else is refused, a role the profile schema does not know included.
pub fn setup_role_error(role: Option<&str>) -> Option<String> {
    let role = role?;
    if ALLOWED_PROFILE_ROLES.contains(&role) {
        return None;
    }
    Some(format!(
        "the setup surface cannot create or edit a profile with role \"{role}\" — only manager, worker, or no role are allowed (platform/auditor/workspace-auditor is elevated + human-only; assistant/setup are excluded here too, but because their session role — or, for \"setup\", this surface's own operating identity — is locked to an explicit spawn path, not because they're elevated)."
    ))
}

/// A rig or agent whose CURRENT role is locked may never be rebound, cleared, renamed or rewritten here, whatever it would become. An unknown role is not locked.
pub fn setup_locked_role_error(role: Option<&str>, subject: &str) -> Option<String> {
    let role = role.filter(|r| is_locked_profile_role(r))?;
    Some(format!(
        "the setup surface cannot edit {subject} — its role is \"{role}\", and it may already carry elevated or locked capabilities (e.g. a Companion's withdrawn restrictedTools, an Auditor's brief, or the Setup Assistant's own rig) that this ungated surface must never rebind, clear, or rewrite. Only a human (Profiles/Agents UI or REST) may touch it."
    ))
}

/// A reserved/system project (the workspace home) is never setup-writable.
pub fn setup_may_touch_project_error(project: &Project) -> Option<&'static str> {
    project.reserved.then_some(
        "the setup surface cannot touch a reserved/system project (the workspace home — the Setup Assistant's own home, or the dev-only \"Loom Platform\" home). Only a human (Projects/Agents UI or REST) may do this.",
    )
}

/// An existing agent may be touched only when its project is not reserved and its current rig's role is not locked.
pub fn setup_may_touch_agent_error(project: Option<&Project>, rig_role: Option<&str>) -> Option<String> {
    if let Some(refused) = project.and_then(setup_may_touch_project_error) {
        return Some(refused.to_owned());
    }
    setup_locked_role_error(rig_role, "an agent (via its current rig)")
}

/// A rig an agent may be bound to through this surface: not a locked role, and none of the human-only fields.
pub fn setup_assignable_profile_error(profile: &Profile) -> Option<String> {
    agent_assignable_profile_error(profile, AssignOpts::default())
}

/// Only a manager or a plain session may be spawned through an agent-facing tool.
pub fn spawnable_role_error(role: &str) -> Option<String> {
    if role == "manager" || role == "plain" {
        return None;
    }
    Some(format!(
        "session_spawn refuses role \"{role}\" — only \"manager\" or \"plain\" may be spawned here. A platform/auditor/setup session is human-REST-only (no self-elevation) and a worker requires a manager parent + task (a manager's orchestration job)."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(reserved: bool) -> Project {
        Project {
            id: "p".into(),
            name: "P".into(),
            repo_path: String::new(),
            vault_path: String::new(),
            config: serde_json::Value::Null,
            created_at: String::new(),
            archived_at: None,
            reserved,
            reference_repos: vec![],
            no_gate_by_design: false,
            deny_globs: vec![],
            repos: vec![],
            vault_only: false,
        }
    }

    fn rig() -> Profile {
        Profile {
            id: "r".into(),
            name: "R".into(),
            role: None,
            description: String::new(),
            allow_delta: vec![],
            skills: None,
            model: None,
            icon: None,
            browser_testing: false,
            document_conversion: false,
            vault_write: false,
            restricted_tools: false,
            no_commit: false,
            harness: None,
            codex_provider: None,
        }
    }

    #[test]
    fn a_rig_is_assignable_unless_it_is_a_locked_role_or_carries_a_human_only_field() {
        assert_eq!(setup_assignable_profile_error(&rig()), None);
        let locked = Profile { role: Some(loom_contract::enums::SessionRole::from("platform")), ..rig() };
        assert!(setup_assignable_profile_error(&locked).unwrap_or_default().contains("role \"platform\" is elevated/locked"));
        let vault = Profile { vault_write: true, ..rig() };
        assert!(setup_assignable_profile_error(&vault).unwrap_or_default().contains("it carries vaultWrite"));
        let delta = Profile { allow_delta: vec!["Bash(ls)".into()], ..rig() };
        assert!(setup_assignable_profile_error(&delta).unwrap_or_default().contains("non-empty allowDelta"));
    }

    #[test]
    fn a_profile_may_be_a_manager_a_worker_or_have_no_role() {
        for role in [None, Some("manager"), Some("worker")] {
            assert_eq!(setup_role_error(role), None, "{role:?}");
        }
    }

    #[test]
    fn every_other_role_is_refused_with_the_role_named() {
        for role in ["platform", "auditor", "workspace-auditor", "assistant", "setup", "run", "operator", "", "Manager"] {
            let refused = setup_role_error(Some(role)).unwrap_or_default();
            assert!(refused.starts_with(&format!("the setup surface cannot create or edit a profile with role \"{role}\" — only manager, worker, or no role are allowed (")), "{role}: {refused}");
        }
    }

    #[test]
    fn a_locked_role_is_refused_and_the_subject_and_role_are_named() {
        for role in ["platform", "setup", "assistant", "auditor", "workspace-auditor"] {
            let refused = setup_locked_role_error(Some(role), "a profile").unwrap_or_default();
            assert!(
                refused.starts_with(&format!("the setup surface cannot edit a profile — its role is \"{role}\", and it may already carry")),
                "{refused}"
            );
            assert!(refused.ends_with("Only a human (Profiles/Agents UI or REST) may touch it."));
        }
    }

    #[test]
    fn a_manager_worker_unknown_or_missing_role_is_not_locked() {
        for role in [None, Some("manager"), Some("worker"), Some("run"), Some("operator"), Some("")] {
            assert_eq!(setup_locked_role_error(role, "a profile"), None, "{role:?}");
        }
    }

    #[test]
    fn a_reserved_project_is_refused_and_an_ordinary_one_is_not() {
        let refused = setup_may_touch_project_error(&project(true)).unwrap_or_default();
        assert!(refused.starts_with("the setup surface cannot touch a reserved/system project (the workspace home"), "{refused}");
        assert_eq!(setup_may_touch_project_error(&project(false)), None);
    }

    #[test]
    fn an_agent_is_untouchable_when_its_project_is_reserved_or_its_rig_is_locked() {
        assert_eq!(setup_may_touch_agent_error(Some(&project(false)), Some("manager")), None);
        assert_eq!(setup_may_touch_agent_error(None, None), None);
        assert_eq!(
            setup_may_touch_agent_error(Some(&project(true)), None),
            setup_may_touch_project_error(&project(true)).map(str::to_owned)
        );
        assert_eq!(
            setup_may_touch_agent_error(Some(&project(true)), Some("assistant")),
            setup_may_touch_project_error(&project(true)).map(str::to_owned),
            "the project's refusal wins"
        );
        let refused = setup_may_touch_agent_error(Some(&project(false)), Some("assistant")).unwrap_or_default();
        assert!(
            refused.starts_with("the setup surface cannot edit an agent (via its current rig) — its role is \"assistant\""),
            "{refused}"
        );
    }

    #[test]
    fn only_manager_and_plain_may_be_spawned() {
        assert_eq!(spawnable_role_error("manager"), None);
        assert_eq!(spawnable_role_error("plain"), None);
        for role in ["platform", "auditor", "worker", "setup", "assistant", "workspace-auditor", "run", "", "Manager"] {
            let refused = spawnable_role_error(role).unwrap_or_default();
            assert!(
                refused
                    .starts_with(&format!("session_spawn refuses role \"{role}\" — only \"manager\" or \"plain\" may be spawned here. ")),
                "{role}: {refused}"
            );
        }
    }
}
