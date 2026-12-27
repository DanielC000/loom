// Card 8bac2cd7 — the Read() deny for the owner's loopback key (LOOM_HOME/gateway-loopback.key), for the
// Loom-driven roles: the rules and the role predicate, with LOOM_HOME configured through a junction/symlink
// so both spellings must show. The settings file a real createPty writes is checked by its sibling,
// loopback-key-read-deny-createpty.mjs.
// NOT covered: that the claude CLI honours the rule (needs a real engine spawn).
// Only a made-up temp LOOM_HOME is used; no key file is ever read.
//
// RUN: pnpm --filter @loom/daemon build, then `node test/loopback-key-read-deny.mjs` from packages/daemon.
import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1)
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const root = mkdtempManaged("lkrd-");
const realHome = path.join(root, "real");
const aliasHome = path.join(root, "alias");
fs.mkdirSync(realHome, { recursive: true });
let aliased = true;
try { fs.symlinkSync(realHome, aliasHome, process.platform === "win32" ? "junction" : "dir"); }
catch (e) { aliased = false; console.log(`WARN  SKIP  alias rows — no junction/symlink on this host (${e.message})`); }
process.env.LOOM_HOME = aliased ? aliasHome : realHome;

const { LOOPBACK_KEY_READ_DENY_RULES, protectsLoopbackKey, withLoopbackKeyReadDenyForSpawn } =
  await import("../dist/pty/loom-home-deny.js");
const { claudeAbsoluteRules } = await import("../dist/pty/permission-rules.js");

const DRIVEN = ["worker", "setup", "auditor", "workspace-auditor", "run", "assistant"];
const NOT_YET = ["manager", "platform", null, undefined];
const rulesFor = (home) => claudeAbsoluteRules("Read", path.join(home, "gateway-loopback.key"), "*");
const fold = (s) => (process.platform === "win32" ? s.toLowerCase().replace(/\\/g, "/") : s);
const has = (rule) => LOOPBACK_KEY_READ_DENY_RULES.some((r) => fold(r) === fold(rule));

check("rules are Read() rules for the key, with its temp-file suffix",
  LOOPBACK_KEY_READ_DENY_RULES.length > 0 && LOOPBACK_KEY_READ_DENY_RULES.every((r) => r.startsWith("Read(") && r.endsWith("gateway-loopback.key*)")));
check("the configured spelling of LOOM_HOME is denied", rulesFor(process.env.LOOM_HOME).every(has));
if (aliased) check("the resolved real path is denied too", rulesFor(fs.realpathSync.native(realHome)).every(has));

for (const role of DRIVEN) {
  const out = withLoopbackKeyReadDenyForSpawn({ deny: ["Bash(x)"] }, role);
  check(`role ${role}: protected, every rule added, existing deny kept`,
    protectsLoopbackKey(role) && out.deny.includes("Bash(x)") && LOOPBACK_KEY_READ_DENY_RULES.every((r) => out.deny.includes(r)));
}
for (const role of NOT_YET) {
  const permission = { deny: [] };
  check(`role ${String(role)}: not protected, permission returned untouched`,
    !protectsLoopbackKey(role) && withLoopbackKeyReadDenyForSpawn(permission, role) === permission);
}

// The settings FILE, through writeSessionSettings with the deny composed and the guard flag as createPty passes them.
const { writeSessionSettings, SHELL_GUARD_MATCHER } = await import("../dist/pty/claude-settings.js");
const { SETTINGS_DIR } = await import("../dist/paths.js");
fs.mkdirSync(SETTINGS_DIR, { recursive: true });
for (const role of [...DRIVEN, "manager", "platform", null]) {
  const permission = withLoopbackKeyReadDenyForSpawn({ mode: "acceptEdits", allow: [], deny: [] }, role);
  const file = writeSessionSettings(`lkrd-${role ?? "plain"}`, permission, "tok", undefined, undefined, undefined, undefined, protectsLoopbackKey(role));
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  const keyDenied = written.permissions.deny.filter((r) => r.startsWith("Read(") && r.includes("gateway-loopback.key"));
  const guarded = written.hooks.PreToolUse.some((g) => g.matcher === SHELL_GUARD_MATCHER);
  // The guard learns BOTH spellings of a junctioned home: run the written command's own arguments on each.
  if (aliased && role === "worker") {
    const command = written.hooks.PreToolUse.find((g) => g.matcher === SHELL_GUARD_MATCHER).hooks[0].command;
    const [, script, tail] = /^node "([^"]+)" (.+)$/.exec(command);
    const spellings = [["configured", process.env.LOOM_HOME], ["resolved", fs.realpathSync.native(realHome)]];
    for (const [label, home] of spellings) {
      const r = spawnSync(process.execPath, [script, ...tail.split(" ")], {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command: `cat "${home.replace(/\\/g, "/")}/gateway-loopback.key"` } }), encoding: "utf8",
      });
      check(`written hook command: the ${label} spelling of the home is refused`, r.status === 2);
    }
  }
  if (DRIVEN.includes(role)) {
    check(`settings file ${role}: every key rule written, and the shell guard`,
      keyDenied.length === LOOPBACK_KEY_READ_DENY_RULES.length && guarded);
  } else {
    check(`settings file ${role ?? "plain"}: no key rule, no guard`, keyDenied.length === 0 && !guarded);
  }
}

if (aliased) { try { fs.unlinkSync(aliasHome); } catch { /* the managed temp root is removed anyway */ } }
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);
