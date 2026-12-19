//! The `--disallowedTools` list a role spawns with. Each set removes tools from the model's tool list and has its own role scope, so the
//! sets are never merged into one switch.

use loom_contract::enums::SessionRole;

/// Tools that block a turn on a human (decision 8dd1dd1c). Only a Loom-driven role gets them removed; a manager and the platform lead
/// legitimately surface decisions to the human.
pub const HUMAN_PROMPT_TOOLS: &[&str] = &["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"];

/// The harness's native task tools. A board-driven role works the loom-tasks board instead, and the engine's reminder about them is
/// triggered by their presence in the tool list.
pub const TASK_TRACKING_TOOLS: &[&str] = &["TaskCreate", "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate"];

/// The harness's own self-scheduling tools, which arm behaviour Loom can neither see nor cancel (decision 7a624213). `wake_me` is the
/// sanctioned replacement.
pub const HARNESS_SCHEDULING_TOOLS: &[&str] = &["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"];

/// Inline tool schemas a worker never uses, removed to shorten every call's cached prefix (decision 61b3a150); worker only.
pub const WORKER_UNUSED_HARNESS_TOOLS: &[&str] = &["Artifact", "Workflow"];

/// The tools to forbid for `role`, in the order: human-prompt, task-tracking, harness-scheduling, worker-unused. A session with no role,
/// or a role outside the table, gets none.
pub fn disallowed_tools_for_role(role: Option<&SessionRole>) -> Vec<&'static str> {
    let mut out = Vec::new();
    if role.is_some_and(SessionRole::is_loom_driven) {
        out.extend_from_slice(HUMAN_PROMPT_TOOLS);
    }
    if matches!(role, Some(SessionRole::Manager | SessionRole::Platform | SessionRole::Auditor)) {
        out.extend_from_slice(TASK_TRACKING_TOOLS);
    }
    let schedules = matches!(
        role,
        Some(
            SessionRole::Worker
                | SessionRole::Setup
                | SessionRole::Auditor
                | SessionRole::WorkspaceAuditor
                | SessionRole::Assistant
                | SessionRole::Manager
        )
    );
    if schedules {
        out.extend_from_slice(HARNESS_SCHEDULING_TOOLS);
    }
    if matches!(role, Some(SessionRole::Worker)) {
        out.extend_from_slice(WORKER_UNUSED_HARNESS_TOOLS);
    }
    out
}

/// The dangerous native tools a `restrictedTools` session spawns without: shell and host writes, subagent delegation (both engine names, so the
/// bypass is closed whichever the engine registers; `MultiEdit` is a defensive no-op today) and network egress. Fixed by construction, never
/// configurable (TS `RESTRICTED_NATIVE_TOOLS`, host.ts:4854).
pub const RESTRICTED_NATIVE_TOOLS: &[&str] =
    &["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "Task", "Agent", "WebFetch", "WebSearch"];

/// The Codescape MCP's control and write tools: advertised by the server even though never allowlisted, so they are removed whenever it is mounted
/// (TS `CODESCAPE_WRITE_TOOLS`, host.ts:2892).
pub const CODESCAPE_WRITE_TOOLS: &[&str] = &[
    "mcp__codescape__focus_flow",
    "mcp__codescape__highlight",
    "mcp__codescape__open_view",
    "mcp__codescape__annotate",
    "mcp__codescape__show_diff",
    "mcp__codescape__clear_annotations",
];

/// `browser_run_code_unsafe` is RCE-equivalent and the Playwright mount's allow grant is a whole-server wildcard, so the tool is removed whenever the
/// server is mounted (TS `PLAYWRIGHT_DISALLOWED_TOOLS`, host.ts:2960).
pub const PLAYWRIGHT_DISALLOWED_TOOLS: &[&str] = &["mcp__playwright__browser_run_code_unsafe"];

/// File upload and drop take absolute host paths, an exfiltration primitive for an assistant reading untrusted chat; role-scoped because worker
/// rigs need them (decision f1609e1a; TS `ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS`, host.ts:2970).
pub const ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS: &[&str] = &["mcp__playwright__browser_file_upload", "mcp__playwright__browser_drop"];

/// What a spawn adds to its role's disallow list. Each flag comes from a capability or profile fact the caller resolved; with none set the result is
/// exactly the role's list.
#[derive(Debug, Clone, Copy, Default)]
pub struct SpawnDisallowInputs<'a> {
    pub restricted_tools: bool,
    pub codescape_mounted: bool,
    pub playwright_mounted: bool,
    /// One mount key per image-gen catalog row, under any slug; each contributes its own `mcp__<key>__generate_video`, powered by the same
    /// key image-gen always injects (decision b7d6b7f3).
    pub image_gen_mount_keys: &'a [String],
}

/// The whole `--disallowedTools` list: the role's list, then each applicable set, de-duplicated and in that order (TS `disallowedToolsForSpawn`,
/// host.ts:4882). Pure; the mount facts are the capability registry's (P8-9), so until it exists a caller passes only what it can see.
pub fn disallowed_tools_for_spawn(role: Option<&SessionRole>, inputs: &SpawnDisallowInputs<'_>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |tools: &mut dyn Iterator<Item = String>| {
        for tool in tools {
            if !out.contains(&tool) {
                out.push(tool);
            }
        }
    };
    add(&mut disallowed_tools_for_role(role).into_iter().map(str::to_owned));
    if inputs.restricted_tools {
        add(&mut RESTRICTED_NATIVE_TOOLS.iter().map(|t| (*t).to_owned()));
    }
    if inputs.codescape_mounted {
        add(&mut CODESCAPE_WRITE_TOOLS.iter().map(|t| (*t).to_owned()));
    }
    if inputs.playwright_mounted {
        add(&mut PLAYWRIGHT_DISALLOWED_TOOLS.iter().map(|t| (*t).to_owned()));
        if matches!(role, Some(SessionRole::Assistant)) {
            add(&mut ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS.iter().map(|t| (*t).to_owned()));
        }
    }
    add(&mut inputs.image_gen_mount_keys.iter().map(|key| format!("mcp__{key}__generate_video")));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn concat(parts: &[&[&'static str]]) -> Vec<&'static str> {
        parts.iter().flat_map(|p| p.iter().copied()).collect()
    }

    fn for_role(literal: &str) -> Vec<&'static str> {
        disallowed_tools_for_role(Some(&SessionRole::from(literal)))
    }

    #[test]
    fn the_four_sets_are_the_ts_lists_in_order() {
        // disallow-prompt-tools.mjs 18, disallow-task-tools.mjs 20, disallow-harness-scheduling-tools.mjs 21 and 103
        assert_eq!(HUMAN_PROMPT_TOOLS, ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"]);
        assert_eq!(TASK_TRACKING_TOOLS, ["TaskCreate", "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate"]);
        assert_eq!(HARNESS_SCHEDULING_TOOLS, ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"]);
        assert_eq!(WORKER_UNUSED_HARNESS_TOOLS, ["Artifact", "Workflow"]);
    }

    #[test]
    fn every_role_gets_exactly_its_sets_in_the_fixed_order() {
        // disallow-prompt-tools.mjs 30-42, disallow-task-tools.mjs 34-42, disallow-harness-scheduling-tools.mjs 43-52
        let (h, t, s, w) = (HUMAN_PROMPT_TOOLS, TASK_TRACKING_TOOLS, HARNESS_SCHEDULING_TOOLS, WORKER_UNUSED_HARNESS_TOOLS);
        let table: [(&str, Vec<&str>); 8] = [
            ("worker", concat(&[h, s, w])),
            ("setup", concat(&[h, s])),
            ("auditor", concat(&[h, t, s])),
            ("workspace-auditor", concat(&[h, s])),
            ("assistant", concat(&[h, s])),
            ("run", concat(&[h])),
            ("manager", concat(&[t, s])),
            ("platform", concat(&[t])),
        ];
        for (role, expected) in table {
            assert_eq!(for_role(role), expected, "{role}");
        }
    }

    #[test]
    fn a_plain_session_and_a_role_outside_the_table_get_nothing() {
        // disallow-prompt-tools.mjs 55, disallow-harness-scheduling-tools.mjs 37
        assert!(disallowed_tools_for_role(None).is_empty());
        assert!(for_role("operator").is_empty());
        assert!(for_role("").is_empty());
        assert!(for_role("Worker").is_empty());
    }

    #[test]
    fn the_human_prompt_set_is_never_removed_from_a_manager_or_the_platform_lead() {
        for role in ["manager", "platform"] {
            let tools = for_role(role);
            assert!(HUMAN_PROMPT_TOOLS.iter().all(|t| !tools.contains(t)), "{role}");
        }
    }

    #[test]
    fn the_scheduling_set_is_never_removed_from_run_platform_or_a_plain_session() {
        for tools in [for_role("run"), for_role("platform"), disallowed_tools_for_role(None)] {
            assert!(HARNESS_SCHEDULING_TOOLS.iter().all(|t| !tools.contains(t)));
        }
    }

    #[test]
    fn the_worker_only_set_reaches_no_other_role() {
        for role in ["setup", "auditor", "workspace-auditor", "assistant", "run", "manager", "platform"] {
            let tools = for_role(role);
            assert!(WORKER_UNUSED_HARNESS_TOOLS.iter().all(|t| !tools.contains(t)), "{role}");
        }
    }

    #[test]
    fn the_task_tracking_set_reaches_only_manager_platform_and_auditor() {
        for role in ["worker", "setup", "workspace-auditor", "assistant", "run"] {
            let tools = for_role(role);
            assert!(TASK_TRACKING_TOOLS.iter().all(|t| !tools.contains(t)), "{role}");
        }
    }

    fn spawn_list(role: &str, inputs: &SpawnDisallowInputs<'_>) -> Vec<String> {
        disallowed_tools_for_spawn(Some(&SessionRole::from(role)), inputs)
    }

    fn owned(tools: &[&str]) -> Vec<String> {
        tools.iter().map(|t| (*t).to_owned()).collect()
    }

    #[test]
    fn the_capability_sets_are_the_ts_lists() {
        // host.ts 4854, 2892, 2960, 2970
        assert_eq!(
            RESTRICTED_NATIVE_TOOLS,
            ["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "Task", "Agent", "WebFetch", "WebSearch"]
        );
        assert_eq!(
            CODESCAPE_WRITE_TOOLS,
            [
                "mcp__codescape__focus_flow",
                "mcp__codescape__highlight",
                "mcp__codescape__open_view",
                "mcp__codescape__annotate",
                "mcp__codescape__show_diff",
                "mcp__codescape__clear_annotations",
            ]
        );
        assert_eq!(PLAYWRIGHT_DISALLOWED_TOOLS, ["mcp__playwright__browser_run_code_unsafe"]);
        assert_eq!(ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS, ["mcp__playwright__browser_file_upload", "mcp__playwright__browser_drop"]);
    }

    #[test]
    fn with_no_input_set_the_spawn_list_is_exactly_the_roles() {
        for role in ["worker", "manager", "assistant", "platform", "run"] {
            assert_eq!(spawn_list(role, &SpawnDisallowInputs::default()), owned(&for_role(role)), "{role}");
        }
        assert!(disallowed_tools_for_spawn(None, &SpawnDisallowInputs::default()).is_empty());
    }

    #[test]
    fn each_input_appends_only_its_own_set_after_the_roles_in_the_fixed_order() {
        let base = owned(&for_role("worker"));
        let only = |inputs: SpawnDisallowInputs<'_>, extra: &[&str]| {
            let mut want = base.clone();
            want.extend(owned(extra));
            assert_eq!(spawn_list("worker", &inputs), want);
        };
        only(SpawnDisallowInputs { restricted_tools: true, ..Default::default() }, RESTRICTED_NATIVE_TOOLS);
        only(SpawnDisallowInputs { codescape_mounted: true, ..Default::default() }, CODESCAPE_WRITE_TOOLS);
        only(SpawnDisallowInputs { playwright_mounted: true, ..Default::default() }, PLAYWRIGHT_DISALLOWED_TOOLS);
        let keys = owned(&["image-gen", "second"]);
        only(
            SpawnDisallowInputs { image_gen_mount_keys: &keys, ..Default::default() },
            &["mcp__image-gen__generate_video", "mcp__second__generate_video"],
        );
        let every =
            SpawnDisallowInputs { restricted_tools: true, codescape_mounted: true, playwright_mounted: true, image_gen_mount_keys: &keys };
        let mut want = base.clone();
        for set in [RESTRICTED_NATIVE_TOOLS, CODESCAPE_WRITE_TOOLS, PLAYWRIGHT_DISALLOWED_TOOLS] {
            want.extend(owned(set));
        }
        want.extend(owned(&["mcp__image-gen__generate_video", "mcp__second__generate_video"]));
        assert_eq!(spawn_list("worker", &every), want);
    }

    #[test]
    fn the_assistant_only_playwright_pair_needs_both_the_role_and_a_mounted_playwright() {
        let mounted = SpawnDisallowInputs { playwright_mounted: true, ..Default::default() };
        assert!(ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS.iter().all(|t| spawn_list("assistant", &mounted).iter().any(|x| x == t)));
        for role in ["worker", "manager", "setup", "run"] {
            let tools = spawn_list(role, &mounted);
            assert!(ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS.iter().all(|t| !tools.iter().any(|x| x == t)), "{role}");
        }
        assert!(
            ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS
                .iter()
                .all(|t| !spawn_list("assistant", &SpawnDisallowInputs::default()).iter().any(|x| x == t)),
            "an unmounted playwright disallows nothing"
        );
    }

    #[test]
    fn a_tool_named_twice_is_listed_once() {
        // The sets never overlap the role lists today, so the one reachable duplicate is two mount keys naming the same tool.
        let keys = owned(&["image-gen", "image-gen"]);
        let tools = spawn_list("worker", &SpawnDisallowInputs { image_gen_mount_keys: &keys, ..Default::default() });
        assert_eq!(tools.iter().filter(|t| *t == "mcp__image-gen__generate_video").count(), 1);
    }
}
