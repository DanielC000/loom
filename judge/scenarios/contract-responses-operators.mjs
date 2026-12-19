// One full response per tool family of the cross-project surfaces (platform lead, setup operator, auditor, workspace auditor), pinned as goldens.
// Global lists read the whole workspace, so each runs on its own daemon where the state is exactly the seeded home plus what the scenario made.
import { own } from "../lib/runner.mjs";
import { pinCall } from "../lib/contract.mjs";
import { operator } from "../lib/surfaces.mjs";

// The auditor reads the daemon's own source checkout, so what it skips (binaries) depends on the tree the judge runs in; the no-match calls pin the envelope only.
const REPO_TREE_DEPENDENT = ["skipped", "skippedCount"];
const SESSION_NOISE = ["ctxInputTokens", "ctxTurns", "turnSeq", "lastActivity", "model", "gen", "ctxPct", "busy", "reachedReadyAt", "engineSessionId", "pid"];

export default [
  own("contract-responses-platform", "the platform lead's list, project, task, template, skill and config tools answer with their full pinned response shapes", ["list_all_projects", "list_all_agents", "list_all_profiles", "list_all_sessions", "list_all_tasks", "list_all_schedules", "platform_config_get", "project_create", "project_get", "project_task_create", "project_task_get", "agent_create", "template_list", "skill_list"], async (c) => {
    const L = await operator(c, "platform");
    const m = L.mcp;
    const repo = c.makeRepo();
    const p = await pinCall(c, m, "project-create", "project_create", { name: "Contract Project", repoPath: repo });
    const projectId = p.project?.id ?? p.id;
    await pinCall(c, m, "project-get", "project_get", { projectId });
    await pinCall(c, m, "agent-create", "agent_create", { projectId, name: "Contract Agent", startupPrompt: "contract startup" });
    const t = await pinCall(c, m, "task-create", "project_task_create", { projectId, title: "feat(judge): platform card" });
    await pinCall(c, m, "task-get", "project_task_get", { projectId, taskId: t.id ?? t.task?.id });
    await pinCall(c, m, "list-projects", "list_all_projects", {});
    await pinCall(c, m, "list-agents", "list_all_agents", {});
    await pinCall(c, m, "list-profiles", "list_all_profiles", {});
    await pinCall(c, m, "list-sessions", "list_all_sessions", {}, { drop: SESSION_NOISE });
    await pinCall(c, m, "list-tasks", "list_all_tasks", { projectId });
    await pinCall(c, m, "list-schedules", "list_all_schedules", {});
    await pinCall(c, m, "config-get", "platform_config_get", {});
    await pinCall(c, m, "template-list", "template_list", {});
    await pinCall(c, m, "skill-list", "skill_list", {});
  }),

  own("contract-responses-setup", "the setup operator's list, create, template and skill tools answer with their full pinned response shapes", ["list_all_projects", "list_all_agents", "list_all_sessions", "project_create", "project_get", "agent_create", "template_list", "skill_list"], async (c) => {
    const L = await operator(c, "setup");
    const m = L.mcp;
    const p = await pinCall(c, m, "project-create", "project_create", { name: "Contract Setup Project", repoPath: c.makeRepo() });
    const projectId = p.project?.id ?? p.id;
    await pinCall(c, m, "project-get", "project_get", { projectId });
    await pinCall(c, m, "agent-create", "agent_create", { projectId, name: "Contract Setup Agent" });
    await pinCall(c, m, "list-projects", "list_all_projects", {});
    await pinCall(c, m, "list-agents", "list_all_agents", {});
    await pinCall(c, m, "list-sessions", "list_all_sessions", {}, { drop: SESSION_NOISE });
    await pinCall(c, m, "template-list", "template_list", {});
    await pinCall(c, m, "skill-list", "skill_list", {});
  }),

  own("contract-responses-auditor", "the auditor's session, request, repo and transcript reads answer with their full pinned response shapes", ["list_sessions", "requests_list", "repo_glob", "repo_grep", "repo_read_file", "transcript_read"], async (c) => {
    const p = await c.project("Contract Project");
    const target = await c.session((await c.agent(p.id, "Contract Target")).id);
    const sess = await c.session((await c.agent(p.id, "Contract Auditor")).id, "auditor");
    const m = c.mcp(sess, "loom-audit"); await m.init();
    await pinCall(c, m, "list-sessions", "list_sessions", {}, { drop: SESSION_NOISE });
    await pinCall(c, m, "requests-list", "requests_list", {});
    await pinCall(c, m, "repo-glob-no-match", "repo_glob", { pattern: "no-such-dir-qq9/**/*.nothing" });
    await pinCall(c, m, "repo-grep-no-match", "repo_grep", { pattern: "(?!)", glob: "no-such-dir-qq9/**" }, { drop: REPO_TREE_DEPENDENT });
    await pinCall(c, m, "repo-read-file-missing", "repo_read_file", { path: "no-such-dir-qq9/missing.txt" });
    await pinCall(c, m, "repo-read-file-escape", "repo_read_file", { path: "../outside.txt" });
    await pinCall(c, m, "transcript-read", "transcript_read", { projectId: p.id, sessionId: target.id });
  }),

  own("contract-responses-workspace-auditor", "the workspace auditor's session, skill and agent-prompt reads answer with their full pinned response shapes", ["list_sessions", "skill_list", "skill_read", "agent_prompt_read", "repo_read_file"], async (c) => {
    const p = await c.project("Contract Project");
    const agent = await c.agent(p.id, "Contract Auditor");
    const sess = await c.session(agent.id, "workspace-auditor");
    const m = c.mcp(sess, "loom-user-audit"); await m.init();
    await pinCall(c, m, "list-sessions", "list_sessions", {}, { drop: SESSION_NOISE });
    await pinCall(c, m, "agent-prompt-read", "agent_prompt_read", { agentId: agent.id });
    await pinCall(c, m, "repo-read-file", "repo_read_file", { projectId: p.id, path: "README.md" });
    await pinCall(c, m, "skill-list", "skill_list", {});
    await pinCall(c, m, "skill-read-unknown", "skill_read", { name: "no-such-skill" });
  }),
];
