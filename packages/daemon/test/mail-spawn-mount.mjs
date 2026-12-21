import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// loom-mail (card dd0f334b) — the REAL PtyHost.createPty() chokepoint: a session whose pinned allowlist is
// non-empty spawns with the `loom-mail` http MCP mounted (+ `mcp__loom-mail` allowlisted); a session without one
// spawns BYTE-IDENTICALLY to a spawn from before this card existed. Driven against a fixture CLI (no real claude),
// exactly like image-gen-disallow-createpty-chokepoint.mjs (same WINDOWS-ONLY `.cmd` wrapper mechanism; SKIPS elsewhere).
//
// Run: 1) build, 2) node test/mail-spawn-mount.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("WARN  SKIP  mail-spawn-mount.mjs — the .cmd-wrapper fixture mechanism is Windows-only (mirrors image-gen-disallow-createpty-chokepoint.mjs's accepted POSIX gap); buildMcpServers' mount decision stays covered by mail-surface.mjs on every platform.");
  process.exit(0);
}

const FIXTURE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "env-dump-cli.mjs");
const tmpHome = mkdtempManaged("loom-mail-spawn-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
delete process.env.LOOM_PROJECT_WORK_ROOT;
delete process.env.LOOM_PROJECT_WORK_DIR;
requireHermeticEnv();
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
const wrapperPath = path.join(tmpHome, "fake-claude.cmd");
fs.writeFileSync(wrapperPath, `@"${process.execPath}" "${FIXTURE_PATH}" %*\r\n`);
process.env.LOOM_CLAUDE_BIN = wrapperPath;

const { PtyHost } = await import("../dist/pty/host.js");
const { ensureDirs } = await import("../dist/paths.js");
ensureDirs();

const events = { onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onBusy() {}, onExit() {} };
const MAIL = { folders: [{ account: "imap:alice@imap.example.test", path: "INBOX/Receipts" }] };

async function spawnAndCapture(sessionId, { seam, optsMail, role = "worker" }) {
  const host = new PtyHost(events, seam ? { getSessionMailAccess: seam } : {});
  const spawnCwd = fs.mkdtempSync(path.join(tmpHome, `cwd-${sessionId}-`));
  const argvOutputFile = path.join(tmpHome, `argv-${sessionId}.json`);
  const opts = {
    sessionId, cwd: spawnCwd, role,
    permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 },
    sessionEnv: { FIXTURE_ENV_OUTPUT_FILE: path.join(tmpHome, `env-${sessionId}.json`), FIXTURE_ARGV_OUTPUT_FILE: argvOutputFile },
    ...(optsMail !== undefined ? { mailAccess: optsMail } : {}),
  };
  const pty = host.createPty(opts, undefined, "test-mcp-token");
  try {
    await waitUntil(() => fs.existsSync(argvOutputFile), { label: `${sessionId} fixture's argv dump file to appear` });
    const argv = JSON.parse(fs.readFileSync(argvOutputFile, "utf8"));
    const i = argv.indexOf("--mcp-config");
    const cfgPath = i !== -1 ? argv[i + 1] : null;
    const mcpConfig = cfgPath && fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : null;
    // The allow rules ride the per-session --settings JSON (permissions.allow), not argv; read it before kill
    // (the file is deleted at markReady/onExit, and this fixture CLI never reaches SessionStart).
    const si = argv.indexOf("--settings");
    let allow = [];
    try { allow = JSON.parse(fs.readFileSync(argv[si + 1], "utf8"))?.permissions?.allow ?? []; } catch { /* leave empty; the check below fails loudly */ }
    return { argv, mcpConfig, allow };
  } finally {
    try { pty.kill(); } catch { /* best-effort */ }
  }
}
// argv values that legitimately differ per spawn (session id embedded in paths/urls) are normalised away.
const norm = (argv, sid) => JSON.stringify(argv).split(sid).join("<SID>");

const off = await spawnAndCapture("ms-off", {});
const offSeamNull = await spawnAndCapture("ms-off2", { seam: () => null });
const offSeamEmpty = await spawnAndCapture("ms-off3", { seam: () => ({ folders: [] }) });
check("no mailAccess ⇒ NO loom-mail mount in the REAL mcp-config", !!off.mcpConfig && !off.mcpConfig.mcpServers?.["loom-mail"], off.mcpConfig && Object.keys(off.mcpConfig.mcpServers ?? {}));
check("seam returning null spawns byte-identically to no seam (off is byte-identical)", norm(offSeamNull.argv, "ms-off2") === norm(off.argv, "ms-off"));
check("seam returning an EMPTY list is also byte-identical (an empty allowlist is no allowlist)", norm(offSeamEmpty.argv, "ms-off3") === norm(off.argv, "ms-off") && !offSeamEmpty.mcpConfig?.mcpServers?.["loom-mail"]);

const on = await spawnAndCapture("ms-on", { seam: (sid) => (sid === "ms-on" ? MAIL : null) });
const mount = on.mcpConfig?.mcpServers?.["loom-mail"];
check("a pinned allowlist (read via the PtyHost seam, keyed by session id) mounts loom-mail in the REAL mcp-config", mount?.type === "http" && /\/mcp-mail\/ms-on$/.test(mount.url ?? ""), mount);
check("the mount carries the per-session Authorization header like every first-party mount", !!mount?.headers?.Authorization && mount.headers.Authorization === on.mcpConfig.mcpServers["loom-tasks"]?.headers?.Authorization);
check("positive control: the settings file's allow list is readable and carries the role's own server allow", off.allow.includes("mcp__loom-orchestration"), off.allow);
check("mcp__loom-mail IS allowlisted for that spawn", on.allow.includes("mcp__loom-mail"), on.allow);
check("…and is NOT allowlisted when mail is off", !off.allow.includes("mcp__loom-mail") && !offSeamEmpty.allow.includes("mcp__loom-mail"));
check("the allowlist itself (account / folder names) never appears in argv or the mcp-config", !JSON.stringify(on.argv).includes("Receipts") && !JSON.stringify(on.mcpConfig).includes("Receipts") && !JSON.stringify(on.mcpConfig).includes("alice"));
check("every other mount is unchanged by enabling mail", JSON.stringify(Object.keys(on.mcpConfig.mcpServers).filter((k) => k !== "loom-mail")) === JSON.stringify(Object.keys(off.mcpConfig.mcpServers)));
const other = await spawnAndCapture("ms-other", { seam: (sid) => (sid === "ms-on" ? MAIL : null) });
check("the seam is per-session: a DIFFERENT session id gets no mail surface", !other.mcpConfig?.mcpServers?.["loom-mail"]);
const explicit = await spawnAndCapture("ms-explicit", { optsMail: MAIL });
check("an explicit opts.mailAccess (no seam) also mounts it", !!explicit.mcpConfig?.mcpServers?.["loom-mail"]);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);
