//! The `loom-orchestration` tool definitions per role: the worker block and the manager block, as the reference registers them, conditional tools included.
//! Only the registrations and their texts live here; the mount is `orchestration_surface`, and each tool's behaviour belongs to the card that ports it.

use loom_contract::enums::SessionRole;

use crate::registry::{Group, Registry, RoleSet};

const WORKER_TOOL_DEFS: &str = include_str!("../assets/tools-orchestration-worker.json");
const MANAGER_TOOL_DEFS: &str = include_str!("../assets/tools-orchestration-manager.json");

pub fn orchestration_registry() -> Result<Registry, String> {
    Registry::new(vec![
        Group::recorded(RoleSet::only([SessionRole::Worker]), WORKER_TOOL_DEFS)?,
        Group::recorded(RoleSet::only([SessionRole::Manager]), MANAGER_TOOL_DEFS)?,
    ])
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rmcp::model::Tool;

    use super::*;
    use crate::registry::RegistryCtx;

    fn list(role: SessionRole, ctx: &RegistryCtx) -> Vec<Tool> {
        orchestration_registry().unwrap().list(Some(&role), ctx)
    }

    fn names(tools: &[Tool]) -> Vec<String> {
        tools.iter().map(|t| t.name.to_string()).collect()
    }

    fn description(tools: &[Tool], name: &str) -> String {
        tools.iter().find(|t| t.name == name).and_then(|t| t.description.as_deref()).unwrap_or_default().to_owned()
    }

    fn with(supervised: bool, deploy_command: bool, peer_links: bool) -> RegistryCtx {
        RegistryCtx { supervised, deploy_command, peer_links }
    }

    #[test]
    fn the_worker_surface_is_the_twelve_tools_the_reference_registers_whatever_the_state() {
        let expected = [
            "my_context",
            "worker_report",
            "park_me",
            "run_gate",
            "job_list",
            "job_run",
            "job_result",
            "job_cancel",
            "gate_cancel",
            "gate_status",
            "gate_queue",
            "directive_status",
        ];
        for ctx in [with(false, false, false), with(true, true, true)] {
            assert_eq!(names(&list(SessionRole::Worker, &ctx)), expected);
        }
    }

    #[test]
    fn the_manager_surface_carries_the_park_tools_and_five_conditional_ones() {
        let off = names(&list(SessionRole::Manager, &with(false, false, false)));
        let on = names(&list(SessionRole::Manager, &with(true, true, true)));
        assert_eq!((off.len(), on.len()), (61, 66));
        for park in ["worker_park", "worker_unpark", "worker_resume"] {
            assert!(off.iter().any(|n| n == park), "{park}");
        }
        let extra: Vec<&String> = on.iter().filter(|n| !off.contains(n)).collect();
        assert_eq!(extra, ["daemon_restart", "deploy", "peer_message", "peer_list", "peer_message_status"]);
    }

    #[test]
    fn each_conditional_manager_tool_is_absent_when_its_condition_is_false_and_present_when_it_holds() {
        let cases = [
            (with(true, false, false), vec!["daemon_restart"]),
            (with(false, true, false), vec!["deploy"]),
            (with(false, false, true), vec!["peer_message", "peer_list", "peer_message_status"]),
        ];
        let registry = orchestration_registry().unwrap();
        for (ctx, present) in cases {
            for conditional in ["daemon_restart", "deploy", "peer_message", "peer_list", "peer_message_status"] {
                let want = present.contains(&conditional);
                assert_eq!(registry.admits(Some(&SessionRole::Manager), &ctx, conditional), want, "{conditional} under {ctx:?}");
                assert_eq!(
                    names(&registry.list(Some(&SessionRole::Manager), &ctx)).iter().any(|n| n == conditional),
                    want,
                    "{conditional} under {ctx:?}"
                );
            }
        }
    }

    #[test]
    fn a_conditional_tool_keeps_its_place_in_the_reference_order_when_it_is_registered() {
        let on = names(&list(SessionRole::Manager, &with(true, true, true)));
        let off = names(&list(SessionRole::Manager, &with(false, false, false)));
        let without: Vec<&String> = on.iter().filter(|n| off.contains(n)).collect();
        assert_eq!(without, off.iter().collect::<Vec<_>>(), "removing the conditional tools leaves the unconditional order untouched");
    }

    // The assistant role is left out on purpose: it sees `my_context` and `notify_lead` unconditionally in the reference, and that surface is not recorded yet.
    #[test]
    fn no_other_role_sees_an_orchestration_tool() {
        let registry = orchestration_registry().unwrap();
        for role in [SessionRole::Platform, SessionRole::Setup, SessionRole::Auditor, SessionRole::WorkspaceAuditor, SessionRole::Run] {
            assert!(registry.list(Some(&role), &with(true, true, true)).is_empty(), "{role:?}");
        }
        assert!(registry.list(None, &with(true, true, true)).is_empty());
    }

    #[test]
    fn every_registered_name_is_in_the_reference_inventory() {
        let tsv = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../judge/traceability/tools.tsv")).unwrap();
        let inventory: Vec<&str> = tsv
            .lines()
            .filter_map(|l| l.split('\t').collect::<Vec<_>>().get(..2).filter(|c| c[0] == "loom-orchestration").map(|c| c[1]))
            .collect();
        let registry = orchestration_registry().unwrap();
        let missing: Vec<&str> = registry.names().into_iter().filter(|n| !inventory.contains(n)).collect();
        assert!(missing.is_empty(), "{missing:?}");
    }

    fn everything_served() -> Vec<Tool> {
        let all = with(true, true, true);
        let mut tools = list(SessionRole::Manager, &all);
        tools.extend(list(SessionRole::Worker, &all));
        tools
    }

    #[test]
    fn every_input_schema_opens_with_the_dollar_schema_key_as_the_reference_emits_it() {
        let tools = everything_served();
        for t in &tools {
            assert_eq!(t.input_schema.keys().next().map(String::as_str), Some("$schema"), "{}", t.name);
        }
        let assign = tools.iter().find(|t| t.name == "agent_assign_profile").unwrap();
        let keys: Vec<&str> = assign.input_schema.keys().map(String::as_str).collect();
        assert_eq!(keys, ["$schema", "type", "properties", "required", "additionalProperties"]);
    }

    #[test]
    fn no_description_carries_an_unset_interpolation_and_worker_spawn_names_the_real_recall_window() {
        let tools = everything_served();
        for t in &tools {
            let text = t.description.as_deref().unwrap_or_default();
            assert!(!text.contains("~undefined") && !text.contains("NaN") && !text.contains("[object "), "{}", t.name);
        }
        assert!(description(&tools, "worker_spawn").contains("within ~10 min, is answered from the ORIGINAL worker"));
    }

    #[test]
    fn the_changed_descriptions_of_the_reference_sync_are_carried() {
        let manager = list(SessionRole::Manager, &with(true, true, true));
        let worker = list(SessionRole::Worker, &RegistryCtx::default());
        assert!(description(&manager, "worker_recycle").contains("REFUSED for a PARKED worker"));
        assert!(description(&manager, "merge_batch").contains("A batch that itself latched"));
        assert!(description(&manager, "worker_merge_confirm").contains("While the latch THIS confirm itself raised still stands"));
        assert!(description(&manager, "gate_history").contains("READ `hostOutcome` BEFORE `outcome`"));
        assert!(description(&manager, "gate_cancel").contains("is cancellable here too"));
        let events = description(&manager, "events_search");
        for kind in [
            "host_gate",
            "host_job_run",
            "human_draft_discarded",
            "spawn_failed_no_pid",
            "worker_parked",
            "worker_unparked",
            "worker_park_wake_deferred",
        ] {
            assert!(events.contains(kind), "events_search lacks {kind}");
        }
        assert!(description(&worker, "park_me").contains("Park YOURSELF between rounds"));
        assert!(description(&worker, "job_run").len() > 200);
    }
}
