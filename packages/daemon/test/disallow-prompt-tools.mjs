// Role-scoped interactive-prompt-tool disallow test (board card 8dd1dd1c). Deterministic, no daemon,
// no claude — asserts that a Loom-driven role (worker/setup/auditor/workspace-auditor/run) spawns with
// the human-prompt tools forbidden via `--disallowedTools`, while every out-of-scope role's argv stays
// BYTE-IDENTICAL. A worker that called AskUserQuestion blocked itself waiting on input that can never
// come from the human; this makes the prompt tools structurally un-callable for those roles.
// worker/setup/workspace-auditor/assistant ALSO carry the separate harness-self-scheduling disallow
// (card 7a624213, HARNESS_SCHEDULING_TOOLS — see disallow-harness-scheduling-tools.mjs) — this file's own
// exact-equality checks account for that UNION rather than re-deriving it; `run` does NOT (see that file).
// Run: node test/disallow-prompt-tools.mjs
import { buildSpawnArgs, disallowedToolsForRole, HUMAN_PROMPT_TOOLS, HARNESS_SCHEDULING_TOOLS, WORKER_UNUSED_HARNESS_TOOLS, HARNESS_CROSS_SESSION_TOOLS, HARNESS_HUMAN_REACH_TOOLS, WORKER_WORKTREE_SWITCH_TOOLS } from "../dist/pty/host.js";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const mcpServers = { "loom-tasks": { type: "http", url: `http://127.0.0.1:${process.env.LOOM_PORT || 4317}/mcp/s1` } };

// --- The tool list itself ----------------------------------------------------------------------
check("HUMAN_PROMPT_TOOLS = AskUserQuestion + the two plan-mode prompts",
  JSON.stringify([...HUMAN_PROMPT_TOOLS]) === JSON.stringify(["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"]));

// --- Per-role mapping (disallowedToolsForRole) -------------------------------------------------
// IN scope: every Loom-driven, never-blocks-on-a-human role gets the full prompt-tool list.
// `run` is human-LESS (fully autonomous) — nobody can answer a prompt, so it joins the disallow class.
// `assistant` (the long-lived Companion) reaches its human over a CHAT channel + answers via chat_reply,
// so its stdin is never a live TUI human — an interactive prompt would block on input that never comes.
// `auditor` also carries the (separately-tested, in disallow-task-tools.mjs) task-tracking disallow, so
// its list is a SUPERSET of HUMAN_PROMPT_TOOLS rather than an exact match — checked via `includes` for
// every role here; the other five roles get the stronger exact-equality check since nothing else applies.
for (const role of ["worker", "setup", "auditor", "workspace-auditor", "run", "assistant"]) {
  check(`role '${role}': all human-prompt tools disallowed`,
    HUMAN_PROMPT_TOOLS.every((t) => disallowedToolsForRole(role).includes(t)));
}
// `run` carries ONLY the human-prompt disallow (it does NOT get the harness-self-scheduling disallow —
// see HARNESS_SCHEDULING_TOOLS's own doc for why); worker/setup/workspace-auditor/assistant carry BOTH,
// unioned in that order (human-prompt first, then harness-scheduling — disallow-harness-scheduling-tools.mjs
// asserts the harness-scheduling dimension itself; this file only needs to account for the union here).
// Card 4b43a21c: every Loom role ALSO carries HARNESS_CROSS_SESSION_TOOLS, last.
check("role 'run': human-prompt disallow list is EXACTLY HUMAN_PROMPT_TOOLS + HARNESS_CROSS_SESSION_TOOLS (nothing else)",
  JSON.stringify(disallowedToolsForRole("run")) === JSON.stringify([...HUMAN_PROMPT_TOOLS, ...HARNESS_CROSS_SESSION_TOOLS, ...HARNESS_HUMAN_REACH_TOOLS]));
for (const role of ["worker", "setup", "workspace-auditor", "assistant"]) {
  // card 61b3a150: worker alone also carries WORKER_UNUSED_HARNESS_TOOLS, before the cross-session pair.
  const extra = role === "worker" ? WORKER_UNUSED_HARNESS_TOOLS : [];
  check(`role '${role}': human-prompt disallow list is EXACTLY HUMAN_PROMPT_TOOLS + HARNESS_SCHEDULING_TOOLS${role === "worker" ? " + WORKER_UNUSED_HARNESS_TOOLS" : ""} + HARNESS_CROSS_SESSION_TOOLS`,
    JSON.stringify(disallowedToolsForRole(role)) === JSON.stringify([...HUMAN_PROMPT_TOOLS, ...HARNESS_SCHEDULING_TOOLS, ...extra, ...HARNESS_CROSS_SESSION_TOOLS, ...HARNESS_HUMAN_REACH_TOOLS, ...(role === "worker" ? WORKER_WORKTREE_SWITCH_TOOLS : [])]));
}
// OUT of scope for the HUMAN-PROMPT disallow specifically: manager/orchestrator + the human-driven
// platform lead never get AskUserQuestion/ExitPlanMode/EnterPlanMode disallowed (a manager legitimately
// surfaces decisions to the human) — though manager/platform DO separately carry the task-tracking
// disallow (see disallow-task-tools.mjs); that's a disjoint concern this file doesn't assert on.
for (const role of ["manager", "platform"]) {
  check(`role '${role}': no HUMAN-PROMPT tool disallowed`,
    HUMAN_PROMPT_TOOLS.every((t) => !disallowedToolsForRole(role).includes(t)));
}
// A genuinely plain/role-less session gets NO disallow at all (neither concern applies).
for (const role of [null, undefined]) {
  check(`role '${String(role)}': NO disallow (left byte-identical)`,
    disallowedToolsForRole(role).length === 0);
}
// The returned array is a fresh COPY (a caller can't mutate the shared constant).
{
  const a = disallowedToolsForRole("worker");
  a.push("Mutated");
  check("disallowedToolsForRole returns a fresh array (no shared-state mutation)",
    disallowedToolsForRole("worker").length === HUMAN_PROMPT_TOOLS.length + HARNESS_SCHEDULING_TOOLS.length + WORKER_UNUSED_HARNESS_TOOLS.length + HARNESS_CROSS_SESSION_TOOLS.length + HARNESS_HUMAN_REACH_TOOLS.length + WORKER_WORKTREE_SWITCH_TOOLS.length);
}

// --- buildSpawnArgs: the flag is emitted + ordered correctly -----------------------------------
{
  const tools = disallowedToolsForRole("worker");
  const args = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "build it", disallowedTools: tools });
  const d = args.indexOf("--disallowedTools");
  const strict = args.indexOf("--strict-mcp-config");
  const cfg = args.indexOf("--mcp-config");
  check("worker: `--disallowedTools` is present", d !== -1);
  check("worker: the human-prompt tool names lead, in order",
    args[d + 1] === "AskUserQuestion" && args[d + 2] === "ExitPlanMode" && args[d + 3] === "EnterPlanMode");
  check("worker: the harness-scheduling tool names follow, in order",
    args[d + 4] === "ScheduleWakeup" && args[d + 5] === "CronCreate" && args[d + 6] === "CronDelete" &&
    args[d + 7] === "CronList" && args[d + 8] === "RemoteTrigger");
  check("worker: `--disallowedTools` precedes `--strict-mcp-config` (its variadic is terminated by that flag)", d < strict && d + 1 + tools.length === strict);
  check("worker: `--disallowedTools` follows `--permission-mode` (a real flag, mid-argv)", d > args.indexOf("--permission-mode"));
  check("worker: `--mcp-config` value is the last real flag (no `--`/prompt trailing it — the prompt never rides argv)", cfg !== -1 && args.length - 1 === cfg + 1);
  check("worker: no `--` separator (the prompt never rides argv)", !args.includes("--"));
  check("worker: every disallowed tool name precedes `--mcp-config`", tools.every((t) => { const i = args.indexOf(t); return i !== -1 && i < cfg; }));
}

// With a model pinned too, the flag slots between --model and --strict-mcp-config (both real flags, in order).
{
  const args = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "x", model: "claude-opus-4-8", disallowedTools: disallowedToolsForRole("auditor") });
  const m = args.indexOf("--model");
  const d = args.indexOf("--disallowedTools");
  const strict = args.indexOf("--strict-mcp-config");
  check("worker+model: order is --model … --disallowedTools … --strict-mcp-config", m < d && d < strict);
}

// --- Byte-identical proof for the off / out-of-scope path --------------------------------------
// A plain (role-less) session's argv (disallowedTools = []) must be byte-identical to the no-arg argv —
// and crucially to the SAME spawn with NO disallowedTools key at all. This is the additive-when-applicable
// invariant. (Manager is no longer a zero-disallow example — see disallow-task-tools.mjs.)
{
  const base = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "build it" });
  const plainTools = disallowedToolsForRole(null); // []
  const withEmpty = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "build it", disallowedTools: plainTools });
  const withUndef = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "build it", disallowedTools: undefined });
  check("plain/out-of-scope: NO `--disallowedTools` in argv", !withEmpty.includes("--disallowedTools"));
  check("empty disallow list: argv byte-identical to the no-arg argv", JSON.stringify(withEmpty) === JSON.stringify(base));
  check("undefined disallow: argv byte-identical to the no-arg argv", JSON.stringify(withUndef) === JSON.stringify(base));
  // And the worker argv differs from the plain argv ONLY by the inserted flag+names (9 extra tokens:
  // the flag + 3 human-prompt + 5 harness-scheduling + 2 worker-unused names; the count is derived below).
  const workerTools = disallowedToolsForRole("worker");
  const worker = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "build it", disallowedTools: workerTools });
  check("worker argv = plain argv + exactly 17 inserted tokens (flag + 16 names; cross-session pair card 4b43a21c, human-reach + worktree-switch pairs card 18d41d88)", workerTools.length === 16 && worker.length === base.length + 1 + workerTools.length);
}

// Resume path (no prompt): the disallow still threads, --resume still leads, no `--` separator emitted.
{
  const args = buildSpawnArgs({ resumeId: "engine-123", settingsPath: "S", mode: "acceptEdits", mcpServers, disallowedTools: disallowedToolsForRole("worker") });
  check("resume worker: --resume <id> leads", args[0] === "--resume" && args[1] === "engine-123");
  check("resume worker: --disallowedTools present", args.includes("--disallowedTools"));
  check("resume worker: no `--` separator (no prompt)", !args.includes("--"));
}

console.log(failures === 0
  ? "\n✅ ALL PASS — worker/setup/auditor/workspace-auditor/run/assistant spawn with AskUserQuestion + Exit/EnterPlanMode disallowed (worker/setup/workspace-auditor/assistant ALSO carry the harness-scheduling disallow, run does not); manager/platform get none of the human-prompt ones (plain stays fully byte-identical). See disallow-task-tools.mjs for the task-tracking disallow and disallow-harness-scheduling-tools.mjs for the harness-scheduling disallow."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
