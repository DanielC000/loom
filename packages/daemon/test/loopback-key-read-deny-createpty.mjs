// Card 8bac2cd7 — the REAL (unsubclassed) PtyHost.createPty() writes the loopback key's Read deny and the
// shell-tool guard into the settings file of every Loom-driven role, and neither for the other roles.
// A real node.exe stands in for claude via LOOM_CLAUDE_BIN (the technique of
// engine-hook-settings-createpty.mjs; Windows-only for the same reason).
// NOT covered: that the claude CLI honours either.
//
// RUN: pnpm --filter @loom/daemon build, then `node test/loopback-key-read-deny-createpty.mjs` from packages/daemon.
import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1)
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, registerForCleanup, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("WARN  SKIP  loopback-key-read-deny-createpty.mjs — the LOOM_CLAUDE_BIN node.exe substitution is only verified on Windows");
  process.exit(0);
}

const tmpHome = mkdtempManaged("lkrc-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_CLAUDE_BIN = process.execPath;
const claudeConfigDir = path.join(tmpHome, "claude-config");
fs.mkdirSync(claudeConfigDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.LOOM_PROJECT_WORK_ROOT;

const { PtyHost } = await import("../dist/pty/host.js");
const { ensureDirs, WORKTREES_DIR, SETTINGS_DIR } = await import("../dist/paths.js");
const { claudeJsonPath } = await import("../dist/pty/claude-config.js");
const { LOOPBACK_KEY_READ_DENY_RULES } = await import("../dist/pty/loom-home-deny.js");
const { SHELL_GUARD_MATCHER } = await import("../dist/pty/claude-settings.js");
ensureDirs();
registerForCleanup(WORKTREES_DIR);

if (path.resolve(claudeJsonPath()) !== path.resolve(path.join(claudeConfigDir, ".claude.json"))) {
  console.log("FAIL  claudeJsonPath() is not under this test's own CLAUDE_CONFIG_DIR — refusing to spawn");
  await finishAndExit(1);
}

const DRIVEN = ["worker", "setup", "auditor", "workspace-auditor", "run", "assistant"];
// The real createPty; the post-exit OS process-table queries are stubbed (as remote-control-setting.mjs does),
// so this file picks NO process by parent PID: it only ends the pty it spawned itself.
class NoReapHost extends PtyHost {
  reapExitedDescendants() {}
  sweepOrphanedDescendants() {}
  async captureRootCreationRow() { return null; }
  async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
}
const host = new NoReapHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
const spawned = [];
try {
  for (const role of [...DRIVEN, "manager", "platform", null]) {
    const sessionId = `lkrc-${role ?? "plain"}`;
    host.spawn({ sessionId, cwd: tmpHome, permission: { allow: [], deny: [], mode: "acceptEdits" }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, ...(role ? { role } : {}) });
    spawned.push(sessionId);
    const settings = JSON.parse(fs.readFileSync(path.join(SETTINGS_DIR, `${sessionId}.json`), "utf8"));
    const deny = settings.permissions.deny;
    const guarded = settings.hooks.PreToolUse.some((g) => g.matcher === SHELL_GUARD_MATCHER);
    if (DRIVEN.includes(role)) {
      check(`createPty ${role}: written file carries the key's Read deny and the shell guard`,
        LOOPBACK_KEY_READ_DENY_RULES.every((r) => deny.includes(r)) && guarded);
    } else {
      check(`createPty ${role ?? "plain"}: neither yet`, !deny.some((r) => r.startsWith("Read(") && r.includes("gateway-loopback.key")) && !guarded);
    }
  }
} finally {
  for (const sid of spawned) { try { host.stop(sid, "hard"); } catch { /* best-effort cleanup */ } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);
