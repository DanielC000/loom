import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 18d41d88 — real createPty chokepoint proof for HARNESS_HUMAN_REACH_TOOLS (PushNotification,
// SendUserFile; every Loom-driven role) and WORKER_WORKTREE_SWITCH_TOOLS (EnterWorktree, ExitWorktree;
// worker only). Drives the real PtyHost.createPty() against a fixture CLI (LOOM_CLAUDE_BIN seam, no real
// engine, no spend) and reads the argv it REALLY produced. Control roles (manager, plain) must carry none.
// WINDOWS-ONLY (.cmd wrapper); SKIPS elsewhere (exit 0). Pure builders: disallow-harness-scheduling-tools.mjs.
// Run: 1) build, 2) node test/disallow-human-reach-createpty.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("WARN  SKIP  disallow-human-reach-createpty.mjs — the .cmd-wrapper fixture mechanism is Windows-only; the pure builders stay covered by disallow-harness-scheduling-tools.mjs on every platform.");
  process.exit(0);
}

const FIXTURE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "env-dump-cli.mjs");
const tmpHome = mkdtempManaged("loom-hr-cp-");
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

/** Real createPty → real fixture child; returns the argv + the parsed `--settings` file read while the child is alive. */
async function spawnAndCapture(sessionId, extra) {
  const host = new PtyHost(events, { getCapabilityCatalog: () => [], resolveConnectionSecret: () => null });
  const spawnCwd = fs.mkdtempSync(path.join(tmpHome, `cwd-${sessionId}-`));
  const argvOutputFile = path.join(tmpHome, `argv-${sessionId}.json`);
  const envOutputFile = path.join(tmpHome, `env-${sessionId}.json`);
  const opts = {
    sessionId, cwd: spawnCwd,
    permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 },
    sessionEnv: { FIXTURE_ENV_OUTPUT_FILE: envOutputFile, FIXTURE_ARGV_OUTPUT_FILE: argvOutputFile },
    ...extra,
  };
  const pty = host.createPty(opts, undefined, "test-mcp-token");
  try {
    await waitUntil(() => fs.existsSync(argvOutputFile), { label: `${sessionId} fixture's argv dump file to appear` });
    const argv = JSON.parse(fs.readFileSync(argvOutputFile, "utf8"));
    const s = argv.indexOf("--settings");
    const settings = s !== -1 && fs.existsSync(argv[s + 1]) ? JSON.parse(fs.readFileSync(argv[s + 1], "utf8")) : null;
    const d = argv.indexOf("--disallowedTools");
    const strict = argv.indexOf("--strict-mcp-config");
    // the variadic value list: every token between --disallowedTools and the next flag
    let disallowed = [];
    if (d !== -1) { for (let i = d + 1; i < argv.length && !argv[i].startsWith("--"); i++) disallowed.push(argv[i]); }
    return { argv, settings, disallowed, d, strict };
  } finally {
    try { pty.kill(); } catch { /* best-effort */ }
  }
}
const REACH = ["PushNotification", "SendUserFile"];
const SWITCH = ["EnterWorktree", "ExitWorktree"];
const inList = (l, names) => names.every((n) => l.includes(n));
const noneIn = (l, names) => names.every((n) => !l.includes(n));
{
  const r = await spawnAndCapture("hr-worker", { role: "worker" });
  check("(worker) REAL argv disallows PushNotification + SendUserFile", inList(r.disallowed, REACH));
  check("(worker) REAL argv disallows EnterWorktree + ExitWorktree", inList(r.disallowed, SWITCH));
  check("(worker) all four sit between --disallowedTools and --strict-mcp-config", r.d !== -1 && [...REACH, ...SWITCH].every((t) => { const i = r.argv.indexOf(t); return i > r.d && i < r.strict; }));
}
{
  const r = await spawnAndCapture("hr-assistant", { role: "assistant" });
  check("(assistant) REAL argv disallows the human-reach pair", inList(r.disallowed, REACH));
  check("(assistant) REAL argv does NOT disallow the worktree-switch pair", noneIn(r.argv, SWITCH));
}
{
  const r = await spawnAndCapture("hr-manager", { role: "manager" });
  check("(manager, control) argv carries a disallow list (control can fail)", r.disallowed.length > 0);
  check("(manager, control) REAL argv carries NONE of the four tools", noneIn(r.argv, [...REACH, ...SWITCH]));
}
{
  const r = await spawnAndCapture("hr-plain", { humanInteractive: true });
  check("(human plain, control) REAL argv carries NONE of the four tools", noneIn(r.argv, [...REACH, ...SWITCH]));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);
