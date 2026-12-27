import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 54c8b0d3 — which native tools a `restrictedTools` session loses. Pure: imports the built lists only,
// no daemon, no engine, no process.
//   (1) a restricted session loses every shell, agent and outward tool by NAME, whatever its role.
//   (2) a session WITHOUT the flag loses exactly what it lost before, with every MCP mount off and on.
//       This is the row that protects the owner's decision ccd0d05f (their own unrestricted Companion
//       keeps Bash).
//   (3) the argv carries the names.
//   (4) every shell tool the loom-home guard watches is on the restricted list.
//   (5) every name of a role list is sorted: on the restricted list or in NATIVE_TOOLS_NOT_RESTRICTED.
// Not covered: the real createPty with the flag on.
//
// Run: 1) build, 2) node test/restricted-native-tools.mjs
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-rnt-");

const host = await import("../dist/pty/host.js");
const { buildSpawnArgs, disallowedToolsForSpawn, RESTRICTED_NATIVE_TOOLS } = host;
const { SESSION_ROLES } = await import("@loom/shared");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── (1) restricted ──────────────────────────────────────────────────────────────────────────────────────
const NAMED = [
  "Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "Task", "Agent", "WebFetch", "WebSearch",
  "PowerShell", "Monitor", "REPL", "Workflow", "Artifact",
  "SendToProject", "SavePlugin", "ShareOnboardingGuide", "CodeHost", "EnterWorktree", "ExitWorktree",
  "ArtifactComments", "ArtifactData", "ArtifactCheck", "DesignSync", "SendFeedback",
  "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger",
  "ListAgents", "SendMessage", "PushNotification", "SendUserFile",
];
// Every role, and a role-less session started by a person (true) or by a webhook, poll or event (false).
for (const role of [...SESSION_ROLES, null]) {
  for (const byPerson of [true, false]) {
    const got = disallowedToolsForSpawn(role, true, false, false, false, byPerson);
    const missing = NAMED.filter((t) => !got.includes(t));
    check(`(1) restricted ${role} person=${byPerson}: every named tool is taken away (missing: ${missing.join(",") || "none"})`, missing.length === 0);
    check(`(1) restricted ${role} person=${byPerson}: no name twice`, new Set(got).size === got.length);
    check(`(1) restricted ${role} person=${byPerson}: keeps its role's own names`, host.disallowedToolsForRole(role).every((t) => got.includes(t)));
  }
}

// ── (2) unrestricted: pinned literals, so a name leaking into any role's list is seen ───────────────────
const ASK = ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"];
const TASKS = ["TaskCreate", "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate"];
const LATER = ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"];
const PEERS = ["ListAgents", "SendMessage"];
const REACH = ["PushNotification", "SendUserFile"];
const UNRESTRICTED = [
  ["assistant", [...ASK, ...LATER, ...PEERS, ...REACH]],
  ["worker", [...ASK, ...LATER, "Artifact", "Workflow", ...PEERS, ...REACH, "EnterWorktree", "ExitWorktree"]],
  ["manager", [...TASKS, ...LATER, ...PEERS]],
  ["platform", [...TASKS, ...PEERS]],
  ["setup", [...ASK, ...LATER, ...PEERS, ...REACH]],
  ["auditor", [...ASK, ...TASKS, ...LATER, ...PEERS, ...REACH]],
  ["workspace-auditor", [...ASK, ...LATER, ...PEERS, ...REACH]],
  ["run", [...ASK, ...PEERS, ...REACH]],
  [null, []],
];
for (const [role, want] of UNRESTRICTED) {
  for (const flag of [false, undefined]) {
    const got = disallowedToolsForSpawn(role, flag, false, false, false, true);
    check(`(2) restrictedTools=${flag} ${role}: exactly the list from before`, eq(got, want));
  }
}

// ── (2, mounts) a mounted MCP takes the other branch of disallowedToolsForSpawn ───────────────────────
const CODESCAPE = ["mcp__codescape__focus_flow", "mcp__codescape__highlight", "mcp__codescape__open_view",
  "mcp__codescape__annotate", "mcp__codescape__show_diff", "mcp__codescape__clear_annotations"];
const PLAYWRIGHT = ["mcp__playwright__browser_run_code_unsafe"];
const PLAYWRIGHT_ASSISTANT = ["mcp__playwright__browser_file_upload", "mcp__playwright__browser_drop"];
const IMAGE = ["mcp__image-gen__generate_video"];
const IMAGE_TWO = [...IMAGE, "mcp__other-img__generate_video"];
for (const [role, base] of UNRESTRICTED) {
  const pw = role === "assistant" ? [...PLAYWRIGHT, ...PLAYWRIGHT_ASSISTANT] : PLAYWRIGHT;
  const mounts = [
    ["codescape", true, false, false, CODESCAPE],
    ["playwright", false, true, false, pw],
    ["image=true", false, false, true, IMAGE],
    ["image=list", false, false, ["image-gen", "other-img"], IMAGE_TWO],
    ["all", true, true, ["image-gen", "other-img"], [...CODESCAPE, ...pw, ...IMAGE_TWO]],
  ];
  for (const [name, codescape, playwright, image, own] of mounts) {
    const got = disallowedToolsForSpawn(role, false, codescape, playwright, image, true);
    check(`(2) unrestricted ${role} mount ${name}: the list from before plus the mount's own names`, eq(got, [...base, ...own]));
  }
}
// A role-less session NOT started by a person (webhook, poll, event): it loses the cross-session pair only.
{
  const mounts = [
    ["off", false, false, false, []],
    ["all", true, true, ["image-gen", "other-img"], [...CODESCAPE, ...PLAYWRIGHT, ...IMAGE_TWO]],
  ];
  for (const [name, codescape, playwright, image, own] of mounts) {
    const got = disallowedToolsForSpawn(null, false, codescape, playwright, image, false);
    check(`(2) unrestricted role-less, not person-started, mounts ${name}: exactly the pair and the mounts' own names`, eq(got, [...PEERS, ...own]));
  }
}
// The owner's own case: an unrestricted Companion with Codescape mounted.
{
  const got = disallowedToolsForSpawn("assistant", false, true, false, false, false);
  check("(2) the owner's case: an unrestricted assistant with Codescape keeps Bash", !got.includes("Bash") && !got.includes("PowerShell"));
}

// ── (3) argv ────────────────────────────────────────────────────────────────────────────────────────────
{
  const args = buildSpawnArgs({ settingsPath: "S", mode: "auto", mcpServers: {}, disallowedTools: disallowedToolsForSpawn("assistant", true) });
  const from = args.indexOf("--disallowedTools") + 1;
  const to = args.indexOf("--strict-mcp-config");
  const listed = args.slice(from, to);
  check("(3) restricted assistant argv names every tool inside --disallowedTools", from > 0 && NAMED.every((t) => listed.includes(t)));
}

// ── (4) card 8bac2cd7: what the loom-home shell guard watches is a shell, so a restricted session has none ───
{
  const { SHELL_GUARD_TOOLS } = await import("../dist/pty/claude-settings.js");
  const open = SHELL_GUARD_TOOLS.filter((t) => !RESTRICTED_NATIVE_TOOLS.includes(t));
  check(`(4) every SHELL_GUARD_TOOLS name is on RESTRICTED_NATIVE_TOOLS (open: ${open.join(",") || "none"})`, SHELL_GUARD_TOOLS.length > 0 && open.length === 0);
}

// ── (5) sorted ──────────────────────────────────────────────────────────────────────────────────────────
{
  const sorted = host.NATIVE_TOOLS_NOT_RESTRICTED ?? {};
  const roleLists = [
    "HUMAN_PROMPT_TOOLS", "TASK_TRACKING_TOOLS", "HARNESS_SCHEDULING_TOOLS", "HARNESS_CROSS_SESSION_TOOLS",
    "WORKER_UNUSED_HARNESS_TOOLS", "HARNESS_HUMAN_REACH_TOOLS", "WORKER_WORKTREE_SWITCH_TOOLS",
  ];
  for (const name of roleLists) {
    const list = host[name] ?? [];
    const unsorted = list.filter((t) => !RESTRICTED_NATIVE_TOOLS.includes(t) && !Object.hasOwn(sorted, t));
    check(`(5) ${name}: every name is sorted (unsorted: ${unsorted.join(",") || "none"})`, list.length > 0 && unsorted.length === 0);
  }
  // A role list the row above does not name is still read: what each role loses has to be sorted too.
  const perRole = [...new Set(UNRESTRICTED.flatMap(([role]) => host.disallowedToolsForRole(role)))];
  const unsorted = perRole.filter((t) => !RESTRICTED_NATIVE_TOOLS.includes(t) && !Object.hasOwn(sorted, t));
  check(`(5) every tool a role loses is sorted (unsorted: ${unsorted.join(",") || "none"})`, unsorted.length === 0);
  const tabled = new Set(UNRESTRICTED.map(([role]) => role));
  const untabled = SESSION_ROLES.filter((r) => !tabled.has(r));
  check(`(5) row (2)'s table covers every session role (missing: ${untabled.join(",") || "none"})`, untabled.length === 0);
  const webhook = disallowedToolsForSpawn(null, false, false, false, false, false).filter((t) => !t.startsWith("mcp__"));
  const webhookUnsorted = webhook.filter((t) => !RESTRICTED_NATIVE_TOOLS.includes(t) && !Object.hasOwn(sorted, t));
  check(`(5) what a role-less, not person-started session loses is sorted (unsorted: ${webhookUnsorted.join(",") || "none"})`, webhook.length > 0 && webhookUnsorted.length === 0);
  for (const name of ["HARNESS_SCHEDULING_TOOLS", "HARNESS_CROSS_SESSION_TOOLS", "HARNESS_HUMAN_REACH_TOOLS"]) {
    const open = (host[name] ?? []).filter((t) => !RESTRICTED_NATIVE_TOOLS.includes(t));
    check(`(5) every ${name} name is on the restricted list (open: ${open.join(",") || "none"})`, (host[name] ?? []).length > 0 && open.length === 0);
  }
  const both = RESTRICTED_NATIVE_TOOLS.filter((t) => Object.hasOwn(sorted, t));
  check(`(5) no name is both restricted and not restricted (${both.join(",") || "none"})`, both.length === 0);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
