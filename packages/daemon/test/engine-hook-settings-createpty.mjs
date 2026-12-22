import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1)
// Card b3412074 — the REAL (unsubclassed) PtyHost.createPty() writes the five new hooks into the per-session
// settings file it actually hands the engine. A real node.exe stands in for `claude` via LOOM_CLAUDE_BIN
// (same technique as boot-mode-settings-argv-coupling.mjs, which this mirrors; Windows-only for the same reason).
// Also pins that the relay command carries the per-spawn hook token read from the SAME written file.
//
// RUN: pnpm build (repo root) then `node test/engine-hook-settings-createpty.mjs` from packages/daemon.
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, registerForCleanup, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("WARN  SKIP  engine-hook-settings-createpty.mjs — the LOOM_CLAUDE_BIN real-node.exe-substitution technique was only established/verified on Windows (process.platform !== 'win32')");
  process.exit(0);
}

const tmpHome = mkdtempManaged("loom-ehsc-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_CLAUDE_BIN = process.execPath;
const claudeConfigDir = path.join(tmpHome, "claude-config");
fs.mkdirSync(claudeConfigDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const { PtyHost } = await import("../dist/pty/host.js");
const { ensureDirs, WORKTREES_DIR, SETTINGS_DIR } = await import("../dist/paths.js");
const { claudeJsonPath } = await import("../dist/pty/claude-config.js");
ensureDirs();
registerForCleanup(WORKTREES_DIR);

if (path.resolve(claudeJsonPath()) !== path.resolve(path.join(claudeConfigDir, ".claude.json"))) {
  console.log("❌ claudeJsonPath() does not resolve under this test's own CLAUDE_CONFIG_DIR — refusing to spawn");
  await finishAndExit(1);
}

const host = new PtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
const sessionId = "ehsc-1";
try {
  host.spawn({ sessionId, cwd: tmpHome, permission: { allow: [], deny: [], mode: "acceptEdits", startupModeCycles: 2 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker" });
  const settings = JSON.parse(fs.readFileSync(path.join(SETTINGS_DIR, `${sessionId}.json`), "utf8"));
  for (const ev of ["PermissionDenied", "Notification", "PreCompact", "PostCompact", "Interrupt"]) {
    const cmd = settings.hooks?.[ev]?.[0]?.hooks?.[0]?.command ?? "";
    check(`${ev}: the file a REAL createPty wrote carries a relay command for it`, /hook-relay\.mjs/.test(cmd) && cmd.includes(` ${sessionId} `));
  }
  const tokOf = (ev) => (settings.hooks[ev][0].hooks[0].command.match(/ (\S+)$/) ?? [])[1];
  check("all five reuse the SAME per-spawn hook token as the pre-existing Stop hook (one credential, not a second)",
    ["PermissionDenied", "Notification", "PreCompact", "PostCompact", "Interrupt"].every((e) => tokOf(e) && tokOf(e) === tokOf("Stop")));
  check("host actually spawned a real process (this exercised the REAL createPty)", host.isAlive(sessionId));
} finally {
  try { host.stop(sessionId, "hard"); } catch { /* best-effort cleanup */ }
}
console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
