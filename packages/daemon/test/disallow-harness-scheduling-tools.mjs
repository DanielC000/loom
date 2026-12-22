// Role-scoped harness-self-scheduling-tool disallow test (board card 7a624213). Deterministic, no
// daemon, no claude — asserts that a Loom-driven role (worker/setup/auditor/workspace-auditor/assistant/
// manager) spawns with the harness's OWN self-scheduling / remote-trigger tools
// (ScheduleWakeup/CronCreate/CronDelete/CronList/RemoteTrigger) forbidden via `--disallowedTools`, while
// every out-of-scope role's argv on THIS dimension stays BYTE-IDENTICAL. A worker's `ScheduleWakeup` tick
// delivered the harness's own autonomous-`/loop` mandate into a session whose only real instructions come
// from its manager, colliding with a queued `worker_message` at the same idle boundary — this makes the
// harness scheduler structurally unreachable for a Loom-driven role. See HARNESS_SCHEDULING_TOOLS's own
// doc comment (pty/host.ts) for the full role-scope + codex-parity rationale, and
// disallow-harness-scheduling-tools-real-spawn.mjs for the real-spawn proof that a real claude actually
// honors this (this file only proves the pure argv-construction layer).
// Run: node test/disallow-harness-scheduling-tools.mjs
import { buildSpawnArgs, disallowedToolsForRole, HARNESS_SCHEDULING_TOOLS, HARNESS_CROSS_SESSION_TOOLS, HUMAN_PROMPT_TOOLS, TASK_TRACKING_TOOLS, WORKER_UNUSED_HARNESS_TOOLS, HARNESS_HUMAN_REACH_TOOLS, WORKER_WORKTREE_SWITCH_TOOLS } from "../dist/pty/host.js";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const mcpServers = { "loom-tasks": { type: "http", url: `http://127.0.0.1:${process.env.LOOM_PORT || 4317}/mcp/s1` } };

// --- The tool list itself ----------------------------------------------------------------------
check("HARNESS_SCHEDULING_TOOLS = ScheduleWakeup + the Cron trio + RemoteTrigger",
  JSON.stringify([...HARNESS_SCHEDULING_TOOLS]) ===
    JSON.stringify(["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"]));

// --- Per-role mapping (disallowedToolsForRole) -------------------------------------------------
// IN scope: every Loom-driven role whose stdin is never a live human, PLUS manager (its own idle loop
// runs entirely on idle_report/wake_me, never a harness tick — see HARNESS_SCHEDULING_TOOLS's own doc).
for (const role of ["worker", "setup", "auditor", "workspace-auditor", "assistant", "manager"]) {
  check(`role '${role}': every harness-scheduling tool disallowed`,
    HARNESS_SCHEDULING_TOOLS.every((t) => disallowedToolsForRole(role).includes(t)));
}
// OUT of scope, each for its own stated reason (see HARNESS_SCHEDULING_TOOLS's own doc):
//   platform  — the human-driven Platform Lead (owner-interactive, not Loom-driven)
//   run       — an ephemeral, owner-triggered Agent Run with no idle boundary for a tick to collide with
//   null/undef — a plain/role-less owner-interactive terminal, where /loop is a legitimate owner feature
for (const role of ["platform", "run", null, undefined]) {
  check(`role '${String(role)}': NO harness-scheduling tool disallowed (byte-identical on this dimension)`,
    HARNESS_SCHEDULING_TOOLS.every((t) => !disallowedToolsForRole(role).includes(t)));
}

// --- Exact composition per role: harness-scheduling rides LAST in the union (human-prompt, then
// task-tracking, then harness-scheduling — see disallowedToolsForRole's own switch order) -------------
// Card 4b43a21c: HARNESS_CROSS_SESSION_TOOLS rides LAST for every role (a different scope than scheduling).
check("role 'worker': EXACTLY human-prompt + harness-scheduling + worker-unused + cross-session (card 61b3a150; no task-tracking)",
  JSON.stringify(disallowedToolsForRole("worker")) === JSON.stringify([...HUMAN_PROMPT_TOOLS, ...HARNESS_SCHEDULING_TOOLS, ...WORKER_UNUSED_HARNESS_TOOLS, ...HARNESS_CROSS_SESSION_TOOLS, ...HARNESS_HUMAN_REACH_TOOLS, ...WORKER_WORKTREE_SWITCH_TOOLS]));
check("role 'manager': EXACTLY task-tracking + harness-scheduling + cross-session (no human-prompt)",
  JSON.stringify(disallowedToolsForRole("manager")) === JSON.stringify([...TASK_TRACKING_TOOLS, ...HARNESS_SCHEDULING_TOOLS, ...HARNESS_CROSS_SESSION_TOOLS]));
check("role 'auditor': EXACTLY human-prompt + task-tracking + harness-scheduling + cross-session",
  JSON.stringify(disallowedToolsForRole("auditor")) ===
    JSON.stringify([...HUMAN_PROMPT_TOOLS, ...TASK_TRACKING_TOOLS, ...HARNESS_SCHEDULING_TOOLS, ...HARNESS_CROSS_SESSION_TOOLS, ...HARNESS_HUMAN_REACH_TOOLS]));
check("role 'run': EXACTLY human-prompt + cross-session + human-reach (harness-scheduling deliberately excluded)",
  JSON.stringify(disallowedToolsForRole("run")) === JSON.stringify([...HUMAN_PROMPT_TOOLS, ...HARNESS_CROSS_SESSION_TOOLS, ...HARNESS_HUMAN_REACH_TOOLS]));
// Card 18d41d88: human-reach tools are Loom-driven roles only; worktree-switch tools are worker only.
check("HARNESS_HUMAN_REACH_TOOLS = PushNotification + SendUserFile exactly",
  JSON.stringify([...HARNESS_HUMAN_REACH_TOOLS]) === JSON.stringify(["PushNotification", "SendUserFile"]));
check("WORKER_WORKTREE_SWITCH_TOOLS = EnterWorktree + ExitWorktree exactly",
  JSON.stringify([...WORKER_WORKTREE_SWITCH_TOOLS]) === JSON.stringify(["EnterWorktree", "ExitWorktree"]));
for (const role of ["worker", "setup", "auditor", "workspace-auditor", "run", "assistant"]) {
  check(`role '${role}': PushNotification + SendUserFile disallowed`, HARNESS_HUMAN_REACH_TOOLS.every((t) => disallowedToolsForRole(role).includes(t)));
}
for (const role of ["manager", "platform", "operator", null, undefined]) {
  check(`role '${String(role)}': NO human-reach tool disallowed (argv unchanged)`, HARNESS_HUMAN_REACH_TOOLS.every((t) => !disallowedToolsForRole(role).includes(t)));
}
check("worker: EnterWorktree + ExitWorktree disallowed", WORKER_WORKTREE_SWITCH_TOOLS.every((t) => disallowedToolsForRole("worker").includes(t)));
for (const role of ["setup", "auditor", "workspace-auditor", "run", "assistant", "manager", "platform", "operator", null, undefined]) {
  check(`role '${String(role)}': NO worktree-switch tool disallowed`, WORKER_WORKTREE_SWITCH_TOOLS.every((t) => !disallowedToolsForRole(role).includes(t)));
}
{
  const args = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers: {}, startupPrompt: "x", disallowedTools: disallowedToolsForRole("worker") });
  const d = args.indexOf("--disallowedTools"), s = args.indexOf("--strict-mcp-config");
  check("worker argv: all four new tools sit inside --disallowedTools before --strict-mcp-config",
    d >= 0 && [...HARNESS_HUMAN_REACH_TOOLS, ...WORKER_WORKTREE_SWITCH_TOOLS].every((t) => { const i = args.indexOf(t); return i > d && i < s; }));
}
check("role 'platform': EXACTLY task-tracking + cross-session (harness-scheduling deliberately excluded)",
  JSON.stringify(disallowedToolsForRole("platform")) === JSON.stringify([...TASK_TRACKING_TOOLS, ...HARNESS_CROSS_SESSION_TOOLS]));

// The returned array is a fresh COPY (a caller can't mutate the shared constant).
{
  const a = disallowedToolsForRole("worker");
  a.push("Mutated");
  check("disallowedToolsForRole returns a fresh array (no shared-state mutation)",
    disallowedToolsForRole("worker").length === HUMAN_PROMPT_TOOLS.length + HARNESS_SCHEDULING_TOOLS.length + WORKER_UNUSED_HARNESS_TOOLS.length + HARNESS_CROSS_SESSION_TOOLS.length + HARNESS_HUMAN_REACH_TOOLS.length + WORKER_WORKTREE_SWITCH_TOOLS.length);
}

// --- buildSpawnArgs: the flag is emitted + ordered correctly, on a role with ONLY this dimension -------
// `manager` carries task-tracking + harness-scheduling and NOTHING else, so its argv isolates the
// harness-scheduling tokens' own position cleanly (worker/auditor also carry human-prompt tokens ahead of
// them — already covered by disallow-prompt-tools.mjs/disallow-task-tools.mjs's own ordering checks).
{
  const tools = disallowedToolsForRole("manager");
  const args = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "lead it", disallowedTools: tools });
  const d = args.indexOf("--disallowedTools");
  const strict = args.indexOf("--strict-mcp-config");
  const cfg = args.indexOf("--mcp-config");
  check("manager: `--disallowedTools` is present", d !== -1);
  check("manager: the five harness-scheduling tool names follow the six task-tracking ones, in order",
    HARNESS_SCHEDULING_TOOLS.every((name, i) => args[d + 1 + TASK_TRACKING_TOOLS.length + i] === name));
  check("manager: `--disallowedTools` precedes `--strict-mcp-config` (its variadic is terminated by that flag, no new flag inserted)", d < strict && d + 1 + tools.length === strict);
  check("manager: `--disallowedTools` follows `--permission-mode` (a real flag, mid-argv)", d > args.indexOf("--permission-mode"));
  check("manager: `--mcp-config` value is the last real flag (no `--`/prompt trailing it — the prompt never rides argv)", cfg !== -1 && args.length - 1 === cfg + 1);
  check("manager: no `--` separator (the prompt never rides argv)", !args.includes("--"));
  check("manager: every disallowed tool name precedes `--mcp-config`", tools.every((t) => { const i = args.indexOf(t); return i !== -1 && i < cfg; }));
}

// --- Byte-identical proof for the out-of-scope path ---------------------------------------------
// platform's argv (task-tracking disallow only) must contain NONE of the harness-scheduling tool names.
{
  const platformArgs = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "lead it", disallowedTools: disallowedToolsForRole("platform") });
  check("platform argv: contains no harness-scheduling tool name", HARNESS_SCHEDULING_TOOLS.every((t) => !platformArgs.includes(t)));
  const runArgs = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "run it", disallowedTools: disallowedToolsForRole("run") });
  check("run argv: contains no harness-scheduling tool name", HARNESS_SCHEDULING_TOOLS.every((t) => !runArgs.includes(t)));
  const plainArgs = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "x", disallowedTools: disallowedToolsForRole(null) });
  check("plain argv: NO `--disallowedTools` at all", !plainArgs.includes("--disallowedTools"));
}

// Resume path (no prompt): the harness-scheduling disallow still threads for a resumed worker/manager.
{
  const args = buildSpawnArgs({ resumeId: "engine-789", settingsPath: "S", mode: "acceptEdits", mcpServers, disallowedTools: disallowedToolsForRole("manager") });
  check("resume manager: --resume <id> leads", args[0] === "--resume" && args[1] === "engine-789");
  check("resume manager: --disallowedTools present with the harness-scheduling tools", HARNESS_SCHEDULING_TOOLS.every((t) => args.includes(t)));
  check("resume manager: no `--` separator (no prompt)", !args.includes("--"));
}

// --- Card 61b3a150: WORKER_UNUSED_HARNESS_TOOLS (Artifact, Workflow) — worker ONLY ---------------------
check("WORKER_UNUSED_HARNESS_TOOLS = Artifact + Workflow exactly",
  JSON.stringify([...WORKER_UNUSED_HARNESS_TOOLS]) === JSON.stringify(["Artifact", "Workflow"]));
check("worker: Artifact + Workflow disallowed", WORKER_UNUSED_HARNESS_TOOLS.every((t) => disallowedToolsForRole("worker").includes(t)));
for (const role of ["setup", "auditor", "workspace-auditor", "assistant", "manager", "platform", "run", null, undefined]) {
  check(`role '${String(role)}': NO worker-unused tool disallowed (byte-identical on this dimension)`,
    WORKER_UNUSED_HARNESS_TOOLS.every((t) => !disallowedToolsForRole(role).includes(t)));
}
check("worker argv: Artifact + Workflow sit inside the --disallowedTools run, before --strict-mcp-config", (() => {
  const tools = disallowedToolsForRole("worker");
  const args = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "x", disallowedTools: tools });
  const d = args.indexOf("--disallowedTools");
  return WORKER_UNUSED_HARNESS_TOOLS.every((t) => { const i = args.indexOf(t); return i > d && i < args.indexOf("--strict-mcp-config"); });
})());
// Codex parity: createCodexPty never reads disallowedTools (see the 7a624213 record), so nothing to assert beyond that.

console.log(failures === 0
  ? "\n✅ ALL PASS — worker/setup/auditor/workspace-auditor/assistant/manager spawn with ScheduleWakeup/CronCreate/CronDelete/CronList/RemoteTrigger disallowed, riding the SAME --disallowedTools flag (no new flag, no argv position change); platform/run/operator/plain stay byte-identical on this dimension. See disallow-harness-scheduling-tools-real-spawn.mjs for the real-spawn proof."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
