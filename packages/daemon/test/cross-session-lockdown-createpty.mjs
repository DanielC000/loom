import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 4b43a21c fix round (N2) — pin the REAL createPty call sites, not just the pure builders. Drives the
// real (unsubclassed) `PtyHost.createPty()` against a fixture CLI substituted via `LOOM_CLAUDE_BIN` (same
// seam as image-gen-disallow-createpty-chokepoint.mjs) and reads what that spawn REALLY produced: the argv
// `--disallowedTools` list and the `--settings` file the same spawn wrote.
//
// Proves, on the real path:
//   (1) role=worker: ListAgents + SendMessage in the argv disallow list AND settings crossSessionInbound "refuse".
//   (2) role-less, humanInteractive:true (human REST start): NO pair in argv, NO crossSessionInbound key.
//   (3) role-less, humanInteractive omitted (webhook/poll/event/agent-minted shape): pair present + "refuse".
//   (4) role-less, humanInteractive:false: pair present + "refuse".
// Dropping the `opts.humanInteractive` argument at the call site fails CLOSED (undefined ⇒ locked down), so
// cases 3/4 stay GREEN under that mutation — only case 2 (the human control) reddens. Do NOT delete case 2:
// it is the one case that proves the call site still threads the flag. Cases 3/4 redden only if
// `crossSessionLockdown` stops failing closed.
//
// WINDOWS-ONLY (`.cmd` wrapper, mirrors image-gen-disallow-createpty-chokepoint.mjs). SKIPS elsewhere (exit 0).
// Run: 1) build, 2) node test/cross-session-lockdown-createpty.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("WARN  SKIP  cross-session-lockdown-createpty.mjs — the .cmd-wrapper fixture mechanism is Windows-only; the pure builders stay covered by cross-session-lockdown.mjs on every platform.");
  process.exit(0);
}

const FIXTURE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "env-dump-cli.mjs");
const tmpHome = mkdtempManaged("loom-xsl-cp-");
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
const hasPair = (list) => list.includes("ListAgents") && list.includes("SendMessage");

{
  const r = await spawnAndCapture("xsl-worker", { role: "worker" });
  check("(1 worker) settings file was readable from the real spawn", r.settings !== null);
  check("(1 worker) REAL argv disallows ListAgents + SendMessage", hasPair(r.disallowed));
  check("(1 worker) REAL settings carry crossSessionInbound === \"refuse\"", r.settings?.crossSessionInbound === "refuse");
}
{
  const r = await spawnAndCapture("xsl-human", { humanInteractive: true });
  check("(2 human plain) settings file was readable from the real spawn", r.settings !== null);
  check("(2 human plain) REAL argv does NOT disallow ListAgents/SendMessage", !r.disallowed.includes("ListAgents") && !r.disallowed.includes("SendMessage") && !r.argv.includes("SendMessage"));
  check("(2 human plain) REAL settings carry NO crossSessionInbound key", r.settings !== null && !("crossSessionInbound" in r.settings));
}
{
  const r = await spawnAndCapture("xsl-unset", {});
  check("(3 plain, origin omitted) REAL argv disallows ListAgents + SendMessage (fail closed)", hasPair(r.disallowed));
  check("(3 plain, origin omitted) REAL settings carry crossSessionInbound === \"refuse\"", r.settings?.crossSessionInbound === "refuse");
  check("(3 plain, origin omitted) the pair sits between --disallowedTools and --strict-mcp-config", r.d !== -1 && r.strict > r.d && r.argv.indexOf("SendMessage") > r.d && r.argv.indexOf("SendMessage") < r.strict);
}
{
  const r = await spawnAndCapture("xsl-false", { humanInteractive: false });
  check("(4 plain, humanInteractive:false) REAL argv disallows the pair", hasPair(r.disallowed));
  check("(4 plain, humanInteractive:false) REAL settings carry crossSessionInbound === \"refuse\"", r.settings?.crossSessionInbound === "refuse");
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);
