// Cross-session lock-down test (card 4b43a21c). Deterministic, no daemon, no claude. SEND side: every
// Loom-spawned claude role spawns with the harness's ListAgents + SendMessage in `--disallowedTools`
// (HARNESS_CROSS_SESSION_TOOLS); a plain (role-less) session's argv stays byte-identical. RECEIVE side:
// writeSessionSettings emits `crossSessionInbound: "refuse"` only when asked (the host passes `!!opts.role`).
// Run: node test/cross-session-lockdown.mjs
import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1)
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("xsl-");
const { buildSpawnArgs, disallowedToolsForRole, disallowedToolsForSpawn, crossSessionLockdown, HARNESS_CROSS_SESSION_TOOLS, HARNESS_SCHEDULING_TOOLS } = await import("../dist/pty/host.js");
const { writeSessionSettings } = await import("../dist/pty/claude-settings.js");
const { SESSION_ROLES } = await import("@loom/shared");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

check("HARNESS_CROSS_SESSION_TOOLS = ListAgents + SendMessage exactly",
  JSON.stringify([...HARNESS_CROSS_SESSION_TOOLS]) === JSON.stringify(["ListAgents", "SendMessage"]));
check("SESSION_ROLES covers the 8 live roles (no `operator` role exists)", SESSION_ROLES.length === 8 && !SESSION_ROLES.includes("operator"));

// SEND side: every role in SESSION_ROLES — including run + platform, which HARNESS_SCHEDULING_TOOLS excludes.
for (const role of SESSION_ROLES) {
  check(`role '${role}': ListAgents + SendMessage disallowed`, HARNESS_CROSS_SESSION_TOOLS.every((t) => disallowedToolsForRole(role).includes(t)));
  // Card 18d41d88: the human-reach / worktree-switch lists ride after the cross-session pair, so assert the pair is contiguous and in order rather than last.
  check(`role '${role}': disallowedToolsForRole carries ListAgents immediately followed by SendMessage (order within that list only; says nothing about the final argv, where the disallowedToolsForSpawn unions append after it)`,
    (() => { const l = disallowedToolsForRole(role), i = l.indexOf("ListAgents"); return i >= 0 && l[i + 1] === "SendMessage"; })());
  check(`role '${role}': also survives the disallowedToolsForSpawn union (restrictedTools on)`,
    HARNESS_CROSS_SESSION_TOOLS.every((t) => disallowedToolsForSpawn(role, true).includes(t)));
}
for (const role of ["run", "platform"]) {
  check(`role '${role}': carries cross-session but NOT harness-scheduling (the two lists have deliberately different scope)`,
    HARNESS_SCHEDULING_TOOLS.every((t) => !disallowedToolsForRole(role).includes(t)));
}
for (const role of [null, undefined]) {
  check(`role '${String(role)}': disallowedToolsForRole stays empty (origin-dependent lock-down is decided in disallowedToolsForSpawn)`,
    disallowedToolsForRole(role).length === 0);
  // Origin-keyed (card 4b43a21c B1): only an explicit human start is exempt; everything else fails closed.
  check(`role '${String(role)}': humanInteractive:true ⇒ NO pair, crossSessionLockdown false`,
    !HARNESS_CROSS_SESSION_TOOLS.some((t) => disallowedToolsForSpawn(role, false, false, false, false, true).includes(t)) && crossSessionLockdown(role, true) === false);
  for (const origin of [undefined, null, false]) {
    check(`role '${String(role)}', origin ${String(origin)}: pair disallowed + crossSessionLockdown true (fail closed)`,
      HARNESS_CROSS_SESSION_TOOLS.every((t) => disallowedToolsForSpawn(role, false, false, false, false, origin).includes(t)) && crossSessionLockdown(role, origin) === true);
  }
}
check("a role'd session is locked down even when humanInteractive is true (the flag only matters for role-less)",
  crossSessionLockdown("worker", true) === true && HARNESS_CROSS_SESSION_TOOLS.every((t) => disallowedToolsForSpawn("worker", false, false, false, false, true).includes(t)));

// argv: the names ride the existing flag, before --strict-mcp-config; plain argv has no --disallowedTools.
{
  const mcpServers = { "loom-tasks": { type: "http", url: "http://127.0.0.1:1/mcp/s1" } };
  const args = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "x", disallowedTools: disallowedToolsForRole("platform") });
  const d = args.indexOf("--disallowedTools");
  check("platform argv: --disallowedTools carries ListAgents + SendMessage before --strict-mcp-config",
    d !== -1 && ["ListAgents", "SendMessage"].every((t) => { const i = args.indexOf(t); return i > d && i < args.indexOf("--strict-mcp-config"); }));
  const plain = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers, startupPrompt: "x", disallowedTools: disallowedToolsForSpawn(null, false, false, false, false, true) });
  check("human-started plain argv: no --disallowedTools, no ListAgents/SendMessage", !plain.includes("--disallowedTools") && !plain.includes("SendMessage") && !plain.includes("ListAgents"));
}

// RECEIVE side: the settings file.
{
  fs.mkdirSync(path.join(process.env.LOOM_HOME, "tmp", "settings"), { recursive: true });
  const perm = { mode: "auto", allow: [], deny: [] };
  const read = (id, ...rest) => JSON.parse(fs.readFileSync(writeSessionSettings(id, perm, "tok", undefined, undefined, undefined, ...rest), "utf8"));
  check("refuse=true: settings carry crossSessionInbound === \"refuse\"", read("xsl-on", false, false, true).crossSessionInbound === "refuse");
  check("refuse omitted: NO crossSessionInbound key (plain session byte-identical)", !("crossSessionInbound" in read("xsl-off")));
  check("refuse=false: NO crossSessionInbound key", !("crossSessionInbound" in read("xsl-false", false, false, false)));
}

// Wiring (SOURCE-TEXT check only — the behavioural proof is cross-session-lockdown-createpty.mjs): the host
// derives the flag from role AND origin via crossSessionLockdown, never from role alone.
{
  const hostSrc = fs.readFileSync(new URL("../src/pty/host.ts", import.meta.url), "utf8");
  check("wiring: host.ts passes crossSessionLockdown(opts.role, opts.humanInteractive) as the refuseCrossSessionInbound arg",
    /writeSessionSettings\([^;]*?,\s*crossSessionLockdown\(opts\.role,\s*opts\.humanInteractive\)\s*(?:,\s*pinsAutoCompactOff\(opts\.role\)\s*(?:,\s*pinsAutoMemoryOff\(opts\.role\)\s*(?:,\s*remoteControl === null \? undefined : remoteControl === "on"\s*)?)?)?\)/.test(hostSrc));
  check("wiring: host.ts passes opts.humanInteractive into disallowedToolsForSpawn",
    /disallowedToolsForSpawn\([^;]*?,\s*opts\.humanInteractive\s*\)/.test(hostSrc));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
