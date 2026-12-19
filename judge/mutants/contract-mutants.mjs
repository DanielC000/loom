// Mutants for the contract goldens (tool schemas, descriptions, responses, commit messages, kickoff texts, internal routes): each is killed by the golden of its filter.
const NL = String.fromCharCode(92) + "n"; // the two characters backslash, n as they appear in the built dist's template literals

const mutants = [
  {
    id: "m300-tool-input-schema-property-renamed", file: "mcp/server.js", filter: "contract-tools-list-plain",
    find: "allowDuplicate: z.boolean().optional(), supersedes:", replace: "allowDuplicates: z.boolean().optional(), supersedes:",
    what: "tasks_create's optional allowDuplicate argument is renamed (a call passing it is silently stripped)",
  },
  {
    id: "m301-tool-description-changed", file: "mcp/server.js", filter: "contract-tools-list-plain",
    find: "priority p0|p1|p2|p3 (low number = higher priority), default p2.", replace: "priority p0|p1|p2|p3 (low number = higher priority), default p3.",
    what: "tasks_create's description states a different default priority",
  },
  {
    id: "m302-orchestration-input-schema-property-renamed", file: "mcp/orchestration.js", filter: "contract-tools-list-manager",
    find: "kickoffPrompt: z.string().optional(),", replace: "kickoffPromptText: z.string().optional(),",
    what: "worker_spawn's kickoffPrompt argument is renamed",
  },
  {
    id: "m303-platform-tool-description-changed", file: "mcp/platform.js", filter: "contract-tools-list-platform",
    find: 'description: "Create a Loom project bound to', replace: 'description: "Reads nothing. Create a Loom project bound to',
    what: "the platform surface's project_create description is rewritten",
  },
  {
    id: "m304-solo-landing-drops-landed-tip-trailer", file: "git/worktrees.js", filter: "contract-solo-landing",
    find: '${resolvedBranchHead ? `Loom-Landed-Tip: ${resolvedBranchHead}\\n` : ""}', replace: "",
    what: "a solo landing's commit message no longer carries the Loom-Landed-Tip trailer",
  },
  {
    id: "m305-solo-landing-drops-pathset-trailer", file: "git/worktrees.js", filter: "contract-solo-landing",
    find: "\\nLoom-Worker-Base: ${preCommitHead}\\nLoom-Worker-PathSet: ${stampedPathSetDigest}\\n`;", replace: "\\n`;",
    what: "a solo landing's commit message no longer carries the Loom-Worker-Base and Loom-Worker-PathSet trailers",
  },
  {
    id: "m306-solo-landing-body-heading-changed", file: "git/worktrees.js", filter: "contract-solo-landing",
    find: "return `Worker commits:\\n${lines.join(\"\\n\")}`;", replace: "return `Commits:\\n${lines.join(\"\\n\")}`;",
    what: "the auto-assembled squash body heading is reworded",
  },
  {
    id: "m308-worker-kickoff-text-reworded", file: "sessions/worker-prompt.js", filter: "contract-worker-kickoff",
    find: '"A main-repo path named elsewhere in your context is reference only."', replace: '"A main-repo path named elsewhere in your context is for reference."',
    what: "the worker kickoff's closing sentence is reworded",
  },
  {
    id: "m309-manager-startup-text-reworded", file: "sessions/manager-prompt.js", filter: "contract-manager-startup",
    find: "A snapshot taken at spawn: don't copy it", replace: "A snapshot taken at spawn; don't copy it",
    what: "the manager startup prompt's snapshot sentence is reworded",
  },
  {
    id: "m310-manager-continuation-text-reworded", file: "sessions/service.js", filter: "contract-manager-continuation",
    find: "Predecessor's handoff:\\n\\n${neutraliseLoomFrames(continuationPrompt)}`, { repoPath: p", replace: "Predecessor's hand-off:\\n\\n${neutraliseLoomFrames(continuationPrompt)}`, { repoPath: p",
    what: "the recycled manager's continuation text is reworded",
  },
  {
    id: "m311-platform-handoff-text-reworded", file: "sessions/platform-lead-prompt.js", filter: "contract-platform-handoff",
    find: "`- **Resume doc:** \\`${resumeDocPath}\\`\\n`", replace: "`- **Resume file:** \\`${resumeDocPath}\\`\\n`",
    what: "the platform lead's startup block renames its resume doc line",
  },
  {
    id: "m312-tool-response-error-text-changed", file: "mcp/tasks.js", filter: "contract-responses-tasks-board",
    find: 'return { error: "task not found in this project" };', replace: 'return { error: "task not found" };',
    what: "tasks_get's not-found answer is reworded",
  },
  {
    id: "m313-spawn-response-drops-capacity", file: "mcp/orchestration.js", filter: "contract-responses-orchestration-fleet",
    find: "...harnessSkipped, ...reused, capacity: worker.capacity });", replace: "...harnessSkipped, ...reused });",
    what: "worker_spawn's success response no longer carries the capacity block",
  },
  {
    id: "m314-board-read-drops-first-column", file: "gateway/server.js", filter: "contract-rest-project-reads",
    find: 'return reply.code(404).send({ error: "project not found" });\n        const cols = resolveConfig(p.config).kanbanColumns;\n        const terminalKey = columnKeyForRole(cols, "terminal");\n        const tasks = deps.db.listTasks(p.id);\n        // Card 3df86c87',
    replace: 'return reply.code(404).send({ error: "project not found" });\n        const cols = resolveConfig(p.config).kanbanColumns.slice(1);\n        const terminalKey = columnKeyForRole(cols, "terminal");\n        const tasks = deps.db.listTasks(p.id);\n        // Card 3df86c87',
    what: "the board read drops the first column from its column list",
  },
  {
    id: "m315-internal-update-refusal-reworded", file: "gateway/server.js", filter: "contract-internal-routes",
    find: "update it with git.", replace: "update it with git pull.",
    what: "the from-source /internal/update refusal text is reworded",
  },
  {
    id: "m316-batch-landing-trailer-order-swapped", file: "git/batch-merge.js", filter: "contract-batch-landing", requires: { git: ">=2.38" },
    find: `${NL}Loom-Worker-Base: ` + "${batchHeadBefore}" + `${NL}Loom-Worker-PathSet: ` + "${digest}" + `${NL}\`;`,
    replace: `${NL}Loom-Worker-PathSet: ` + "${digest}" + `${NL}Loom-Worker-Base: ` + "${batchHeadBefore}" + `${NL}\`;`,
    what: "a batch-landed tip commit carries its Base and PathSet trailers in the other order",
  },
  // review round: one mutant per golden family, each required to be killed by a golden comparison
  {
    id: "m317-batch-landing-trailers-off-for-the-primary-repo", file: "projects/resolve-repo.js", filter: "contract-batch-landing", requires: { git: ">=2.38" },
    find: "commitTrailers: resolvedOrch.commitTrailers,\n            commitLogBody: resolvedOrch.commitLogBody,\n        };\n    }\n    const entry", replace: "commitTrailers: \"off\",\n            commitLogBody: resolvedOrch.commitLogBody,\n        };\n    }\n    const entry",
    what: "the primary repo resolves commitTrailers as off, so a batch-landed tip carries no Loom-Worker-Branch, Base or PathSet trailer and the landing still succeeds",
  },
  {
    id: "m318-solo-landing-trailers-off-for-the-primary-repo", file: "projects/resolve-repo.js", filter: "contract-solo-landing",
    find: "commitTrailers: resolvedOrch.commitTrailers,\n            commitLogBody: resolvedOrch.commitLogBody,\n        };\n    }\n    const entry", replace: "commitTrailers: \"off\",\n            commitLogBody: resolvedOrch.commitLogBody,\n        };\n    }\n    const entry",
    what: "the primary repo resolves commitTrailers as off, so a solo landing carries no reserved trailer",
  },
  {
    id: "m319-worker-surface-description-changed", file: "mcp/orchestration.js", filter: "contract-tools-list-worker",
    find: "description: \"Run this project's build/DoD gate", replace: "description: \"Reads nothing. Run this project's build/DoD gate",
    what: "run_gate (a worker-surface tool) gets a reworded description",
  },
  {
    id: "m320-setup-surface-description-changed", file: "mcp/setup.js", filter: "contract-tools-list-setup",
    find: "description: \"Bind a Loom project to an EXISTING path", replace: "description: \"Reads nothing. Bind a Loom project to an EXISTING path",
    what: "the setup surface's first tool description is reworded",
  },
  {
    id: "m321-auditor-surface-description-changed", file: "mcp/audit.js", filter: "contract-tools-list-auditor",
    find: "description: \"List Requests (decision/input/permission/credential asks) ACROSS ALL PROJECTS", replace: "description: \"Reads nothing. List Requests (decision/input/permission/credential asks) ACROSS ALL PROJECTS",
    what: "the auditor surface's requests_list description is reworded",
  },
  {
    id: "m322-workspace-auditor-surface-description-changed", file: "mcp/user-audit.js", filter: "contract-tools-list-workspace-auditor",
    find: "description: \"Read an agent's CURRENT startup prompt", replace: "description: \"Reads nothing. Read an agent's CURRENT startup prompt",
    what: "the workspace auditor surface's agent_prompt_read description is reworded",
  },
  {
    id: "m323-assistant-surface-description-changed", file: "mcp/orchestration.js", filter: "contract-tools-list-assistant",
    find: "description: \"Reply to the user talking to you over the Loom Companion chat channel", replace: "description: \"Reads nothing. Reply to the user talking to you over the Loom Companion chat channel",
    what: "the Companion surface's chat_reply description is reworded",
  },
  {
    id: "m324-run-surface-description-changed", file: "mcp/run.js", filter: "contract-tools-list-run",
    find: "description: \"Submit your final answer for this run and END.", replace: "description: \"Reads nothing. Submit your final answer for this run and END.",
    what: "the run surface's submit_result description is reworded",
  },
  {
    id: "m325-only-the-managers-tasks-list-differs", file: "mcp/server.js", filter: "contract-tools-list-manager",
    find: "if (session?.role !== \"assistant\") {", replace: "if (session?.role !== \"manager\") {",
    what: "a manager session's loom-tasks list loses tasks_create while every other role's stays (the shared-golden path must catch one role differing)",
  },
  {
    id: "m326-tasks-memory-not-found-reworded", file: "mcp/memory.js", filter: "contract-responses-tasks-memory",
    find: "no memory note with key", replace: "no note with key",
    what: "memory_read's not-found answer is reworded",
  },
  {
    id: "m327-question-ask-answers-with-another-key", file: "mcp/orchestration.js", filter: "contract-responses-orchestration-project",
    find: "const result = { questionId: question.id };", replace: "const result = { id: question.id };",
    what: "question_ask answers with id instead of questionId",
  },
  {
    id: "m328-platform-seeded-profile-renamed", file: "profiles/seed.js", filter: "contract-responses-platform",
    find: "\"Content Strategy\"", replace: "\"Content Strategies\"",
    what: "a seeded profile is renamed (list_all_profiles)",
  },
  {
    id: "m329-setup-project-create-default-deny-glob-changed", file: "mcp/setup.js", filter: "contract-responses-setup",
    find: "repoPath: repo, vaultPath: vault,\n                config: v.value, createdAt: new Date().toISOString(), archivedAt: null,\n                reserved: false, // a setup-created project is NEVER a reserved/system one (boot-seed only)\n                referenceRepos: [],\n                noGateByDesign: false, // human-only flag (card 58b0bb60); never agent-settable, see project_update\n                denyGlobs: [\"mockups/**\"],", replace: "repoPath: repo, vaultPath: vault,\n                config: v.value, createdAt: new Date().toISOString(), archivedAt: null,\n                reserved: false, // a setup-created project is NEVER a reserved/system one (boot-seed only)\n                referenceRepos: [],\n                noGateByDesign: false, // human-only flag (card 58b0bb60); never agent-settable, see project_update\n                denyGlobs: [\"mockup/**\"],",
    what: "a setup-created project gets another default deny glob",
  },
  {
    id: "m330-auditor-escape-refusal-reworded", file: "mcp/repo-read.js", filter: "contract-responses-auditor",
    find: "if (!within(abs))\n        throw new Error(\"path escapes the repo root\"", replace: "if (!within(abs))\n        throw new Error(\"path leaves the repo root\"",
    what: "the auditor's repo_read_file path-escape refusal is reworded",
  },
  {
    id: "m331-workspace-auditor-prompt-read-drops-name", file: "mcp/user-audit.js", filter: "contract-responses-workspace-auditor",
    find: "return ok({ id: a.id, projectId: a.projectId, name: a.name, startupPrompt: a.startupPrompt });", replace: "return ok({ id: a.id, projectId: a.projectId, startupPrompt: a.startupPrompt });",
    what: "agent_prompt_read no longer returns the agent's name",
  },
  {
    id: "m332-capability-registry-label-changed", file: "capabilities/registry.js", filter: "contract-rest-global-reads",
    find: "\"Browser testing\"", replace: "\"Browser tests\"",
    what: "a capability's label changes in GET /api/capabilities",
  },
  {
    id: "m333-hook-refusal-body-changed", file: "gateway/server.js", filter: "contract-internal-routes",
    find: "return reply.code(403).send(\"forbidden\");\n            }\n            deps.pty.deliverHook(", replace: "return reply.code(403).send(\"forbidden.\");\n            }\n            deps.pty.deliverHook(",
    what: "the hook relay's refusal body gains a character",
  },
  {
    id: "m334-quarantine-clear-drops-a-field", file: "gateway/server.js", filter: "contract-internal-routes",
    find: "            stillBlockedCoOccupants,\n            ...(latchKept ? { latchKept: true, referencingRepoPaths } : {}),", replace: "            ...(latchKept ? { latchKept: true, referencingRepoPaths } : {}),",
    what: "the quarantine clear answer drops stillBlockedCoOccupants",
  },
  {
    id: "m335-idle-report-answers-with-keys-in-another-order", file: "sessions/service.js", filter: "contract-responses-orchestration-project",
    find: "recorded: true, state, policy, snoozeUntil, unanswered: 0,", replace: "recorded: true, policy, state, snoozeUntil, unanswered: 0,",
    what: "idle_report's answer keeps every key and value but lists policy before state (key order is contract)",
  },
  {
    id: "m336-idle-report-same-keys-same-order-rewritten", file: "sessions/service.js", filter: "contract-responses-orchestration-project", noop: true, pairsWith: "m335",
    find: "recorded: true, state, policy, snoozeUntil, unanswered: 0,", replace: "...{ recorded: true, state }, ...{ policy, snoozeUntil }, unanswered: 0,",
    what: "idle_report's answer is built from spreads but lists the same keys in the same order: must NOT be killed (a golden must not flag a rewrite that keeps the order)",
  },
  {
    id: "m4801-task-row-drops-merged-stamp-source", file: "db.js", filter: "contract-responses-tasks-board,contract-rest-project-reads,contract-responses-platform",
    find: "mergedStampSource: r.merged_stamp_source ?? null,", replace: "",
    what: "the task row mapper no longer carries mergedStampSource (the REST task, board and tasks reads and the tasks_* write answers lose the key)",
  },
  {
    id: "m4807-task-row-drops-merged-stamp-source-on-the-tasks-tools", file: "db.js", filter: "contract-responses-tasks-board",
    find: "mergedStampSource: r.merged_stamp_source ?? null,", replace: "",
    what: "the same edit as m4801 judged by the tasks-board scenario alone, so each of the two scenarios is shown to kill it on its own (a bail stops m4801 at its first red)",
  },
  {
    id: "m4802-worker-projection-drops-parked", file: "mcp/orchestration.js", filter: "contract-responses-orchestration-fleet-and-landing",
    find: "return { parked, parkedWakeAt: parked ? (db.getParkWakeForSession(workerSessionId)?.wakeAt ?? null) : null };", replace: "return {};",
    what: "worker_list and worker_status no longer carry parked and parkedWakeAt",
  },
  {
    id: "m4803-fleet-upsert-drops-modal-hold-and-drain-block", file: "gateway/fleet-hub.js", filter: "ws-fleet-deltas",
    find: "const session = { ...row, pendingMerge, modalHold, drainBlock };", replace: "const session = { ...row, pendingMerge };",
    what: "the /ws/fleet session:upsert no longer carries modalHold and drainBlock",
  },
  {
    id: "m4804-session-row-drops-modal-hold-and-drain-block", file: "gateway/server.js", filter: "session-start-ready",
    find: ", modalHold: deps.sessions.peekModalHold(s.id), drainBlock: deps.sessions.peekDrainBlock?.(s.id) ?? null };", replace: " };",
    what: "the REST session row no longer carries modalHold and drainBlock",
  },
  {
    id: "m4805-gate-queue-drops-hosts", file: "sessions/service.js", filter: "contract-responses-orchestration-project",
    find: "waitingOnSelfCheck, hosts, restartSafe };", replace: "waitingOnSelfCheck, restartSafe };",
    what: "gate_queue's answer no longer carries the per-compute-host hosts list",
  },
  {
    id: "m4806-events-search-valid-kinds-drop-host-gate", file: "mcp/eventsSearch.js", filter: "contract-responses-orchestration-project",
    find: 'EVENT_SEARCH_VALID_KINDS_LIST = [...ALL_ORCHESTRATION_EVENT_KINDS].sort().join(", ")', replace: 'EVENT_SEARCH_VALID_KINDS_LIST = [...ALL_ORCHESTRATION_EVENT_KINDS].filter((k) => k !== "host_gate").sort().join(", ")',
    what: "events_search's list of valid kinds no longer names host_gate (the list is the shared event-kind set, so a kind the port omits shows here)",
  },
];

const gapMutants = [
  {
    id: "m360-kickoff-reference-repo-heading-reworded", file: "sessions/worker-prompt.js", filter: "contract-worker-kickoff-full",
    find: "**Also referenced (read-only, not your cwd):**", replace: "**Also referenced (read only, not your cwd):**",
    what: "the kickoff's reference-repo block heading is reworded",
  },
  {
    id: "m361-kickoff-registry-heading-reworded", file: "sessions/worker-prompt.js", filter: "contract-worker-kickoff-full",
    find: "**Other repos registered on this project (NOT yours for this task):**", replace: "**Other repos registered on this project (not yours for this task):**",
    what: "the kickoff's other-repos block heading is reworded",
  },
  {
    id: "m362-kickoff-startup-prompt-separator-changed", file: "sessions/worker-prompt.js", filter: "contract-worker-kickoff-full",
    find: "`${base}\\n\\n---\\n\\n${dynamicPart}`", replace: "`${base}\\n\\n***\\n\\n${dynamicPart}`",
    what: "the agent startupPrompt is joined to the kickoff with a different separator",
  },
  {
    id: "m2820-kickoff-startup-prompt-separator-loses-its-blank-lines", file: "sessions/worker-prompt.js", filter: "contract-worker-kickoff-full",
    find: "`${base}\\n\\n---\\n\\n${dynamicPart}`", replace: "`${base}\\n---\\n${dynamicPart}`",
    what: "the agent startupPrompt is joined to the kickoff with the same rule but without the blank lines around it, a difference of line breaks only",
  },
  {
    id: "m363-kickoff-memory-intro-reworded", file: "sessions/project-memory-recall.js", filter: "contract-worker-kickoff-full",
    find: "Shared project memory — durable notes written by workers/managers", replace: "Shared project memory — notes written by workers/managers",
    what: "the project-memory block's introduction is reworded",
  },
  {
    id: "m364-manager-daemon-restart-description-changed", file: "mcp/orchestration.js", filter: "contract-tools-list-manager-supervised",
    find: "SELF-HOSTING ONLY (orchestrating Loom with Loom): rebuild + restart", replace: "SELF-HOSTING ONLY (orchestrating Loom with Loom): rebuild and restart",
    what: "the supervised manager's daemon_restart description is reworded",
  },
  {
    id: "m366-linked-manager-peer-list-description-changed", file: "mcp/orchestration.js", filter: "contract-tools-list-manager-linked",
    find: "List the projects the owner has LINKED to yours — the read-only complement", replace: "List the projects the owner has linked to yours — the read-only complement",
    what: "the linked manager's peer_list description is reworded",
  },
  {
    id: "m365-platform-daemon-restart-description-changed", file: "mcp/platform.js", filter: "contract-tools-list-platform-dev",
    find: "SELF-HOSTING ONLY (orchestrating Loom with Loom): rebuild + restart", replace: "SELF-HOSTING ONLY (orchestrating Loom with Loom): rebuild and restart",
    what: "the dev platform lead's daemon_restart description is reworded",
  },
];

/** Every contract mutant must be killed by a golden check (the runner reports any other red as not killed by a golden). */
export default [...mutants, ...gapMutants].map((m) => ({ ...m, viaGolden: true }));
