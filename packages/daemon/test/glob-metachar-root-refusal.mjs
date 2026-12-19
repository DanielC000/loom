import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 4719181f — a root spliced into a permission deny rule that contains a gitignore metacharacter makes
// the rule stop matching the real directory (a deny that FAILS OPEN), so every builder REFUSES it.
// THIS file runs with a LOOM_HOME whose own path contains `[a]`, proving the LOOM_HOME / SETTINGS_DIR
// builders refuse, plus the pure helper, plus the CLAUDE_CONFIG_DIR builders (env flipped per check).
// The rebound-Platform-path builder needs a SAFE LOOM_HOME and lives in glob-metachar-root-refusal-rebound.mjs.
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const throwsWith = (fn, ...needles) => {
  try { fn(); return false; } catch (e) { const m = String(e && e.message); return needles.every((n) => m.includes(n)); }
};
const doesNotThrow = (fn) => { try { fn(); return true; } catch { return false; } };

// LOOM_HOME with a glob metacharacter in its own path; set BEFORE any dist import (paths.js caches it).
const bracketHome = path.join(mkdtempManaged("gmr-"), "h[a]");
fs.mkdirSync(bracketHome, { recursive: true });
process.env.LOOM_HOME = bracketHome;
delete process.env.CLAUDE_CONFIG_DIR;
requireHermeticEnv();

const { unsafeGlobRootReason, assertGlobSafeRoot } = await import("../dist/pty/permission-rules.js");
const { loomHomeWriteDenyRules, withLoomHomeWriteDenyForSpawn } = await import("../dist/pty/loom-home-deny.js");
const { withSettingsDirDenyForSpawn } = await import("../dist/pty/claude-settings.js");
const { transcriptRootReadDenyRules, otherProjectTranscriptDenyRules } = await import("../dist/pty/claude-transcript.js");

// ---- the pure helper -------------------------------------------------------------------------------
check("[helper] a plain POSIX path is safe", unsafeGlobRootReason("/home/u/.loom", "linux") === null);
check("[helper] a plain Windows path is safe (its backslash separators are NOT a hit)", unsafeGlobRootReason("C:\\Users\\u\\.loom", "win32") === null);
check("[helper] '[' is refused", unsafeGlobRootReason("/work[a]/x", "linux") !== null);
check("[helper] ']' alone is refused", unsafeGlobRootReason("/work]/x", "linux") !== null);
check("[helper] '*' is refused", unsafeGlobRootReason("/work*/x", "linux") !== null);
check("[helper] '?' is refused", unsafeGlobRootReason("/work?/x", "linux") !== null);
check("[helper] a POSIX backslash is refused (a real filename character there)", unsafeGlobRootReason("/work\\a/x", "linux") !== null);
check("[helper] the same backslash on win32 is a separator, not a hit", unsafeGlobRootReason("C:\\work\\a", "win32") === null);
check("[helper] a segment starting with '#' is refused", unsafeGlobRootReason("/a/#b/c", "linux") !== null);
check("[helper] a segment starting with '!' is refused", unsafeGlobRootReason("/a/!b/c", "linux") !== null);
check("[helper] a segment ending in a space is refused", unsafeGlobRootReason("/a/b /c", "linux") !== null);
check("[helper] '#' / '!' / space in the MIDDLE of a segment are fine", unsafeGlobRootReason("/a/b#c!d e/f", "linux") === null);
check("[helper] '{ }' and '( )' are literal in gitignore and NOT refused", unsafeGlobRootReason("/a/{b,c}/(d)", "linux") === null);
check("[helper] the reason names the offending character", String(unsafeGlobRootReason("/work[a]", "linux")).includes("["));
check("[helper] assertGlobSafeRoot names the label, the path, the character and that the deny fails open",
  throwsWith(() => assertGlobSafeRoot("LOOM_HOME", ["/w[a]/x"], "linux"), "LOOM_HOME", "/w[a]/x", "'['", "FAIL OPEN"));
check("[helper] assertGlobSafeRoot ignores null/undefined/empty entries and safe paths",
  doesNotThrow(() => assertGlobSafeRoot("x", [null, undefined, "", "/ok/path"], "linux")));

// ---- LOOM_HOME / SETTINGS_DIR builders, LOOM_HOME contains `[a]` -----------------------------------------
check("[loom-home] loomHomeWriteDenyRules REFUSES a LOOM_HOME containing [a], naming LOOM_HOME and '['",
  throwsWith(() => loomHomeWriteDenyRules({ role: null, sessionId: "s" }), "LOOM_HOME", "'['", "FAIL OPEN"));
check("[loom-home] ...for a worker role too (the main registry is unconditional)",
  throwsWith(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s" }), "LOOM_HOME"));
check("[loom-home] withLoomHomeWriteDenyForSpawn refuses (the spawn-chokepoint wrapper)",
  throwsWith(() => withLoomHomeWriteDenyForSpawn({ deny: [] }, { role: "worker", sessionId: "s" }), "LOOM_HOME"));
check("[settings-dir] withSettingsDirDenyForSpawn REFUSES a SETTINGS_DIR under a [a] LOOM_HOME",
  throwsWith(() => withSettingsDirDenyForSpawn({ mode: "acceptEdits", allow: [], deny: [] }), "settings directory", "'['"));

// ---- CLAUDE_CONFIG_DIR builders (env read fresh per call) -------------------------------------------------
check("[transcript] CLAUDE_CONFIG_DIR UNSET: no host path is spliced, so nothing is refused",
  doesNotThrow(() => transcriptRootReadDenyRules()) && doesNotThrow(() => otherProjectTranscriptDenyRules("11111111-1111-1111-1111-111111111111", "C:/x[a]/repo")));
{
  const badCfg = path.join(mkdtempManaged("gmr-cfg-"), "cfg[a]");
  process.env.CLAUDE_CONFIG_DIR = badCfg;
  check("[transcript] CLAUDE_CONFIG_DIR with [a]: transcriptRootReadDenyRules REFUSES, naming CLAUDE_CONFIG_DIR",
    throwsWith(() => transcriptRootReadDenyRules(), "CLAUDE_CONFIG_DIR", "'['"));
  check("[transcript] CLAUDE_CONFIG_DIR with [a]: otherProjectTranscriptDenyRules REFUSES",
    throwsWith(() => otherProjectTranscriptDenyRules("11111111-1111-1111-1111-111111111111", "/safe/repo"), "CLAUDE_CONFIG_DIR", "'['"));
  const goodCfg = path.join(mkdtempManaged("gmr-cfg-"), "cfg");
  process.env.CLAUDE_CONFIG_DIR = goodCfg;
  const rules = doesNotThrow(() => transcriptRootReadDenyRules()) ? transcriptRootReadDenyRules() : [];
  check("[transcript] a SAFE CLAUDE_CONFIG_DIR still emits the absolute rule (control)", rules.length >= 2);
  check("[transcript] a project repo path with [a] is NOT an input here (encoded to alnum), so it never refuses (control)",
    doesNotThrow(() => otherProjectTranscriptDenyRules("11111111-1111-1111-1111-111111111111", "C:/x[a]/repo")));
  delete process.env.CLAUDE_CONFIG_DIR;
}

// ---- `#`-leading and trailing-space segments, at BUILDER level (CLAUDE_CONFIG_DIR strings need not exist) ----
{
  const base = mkdtempManaged("gmr-seg-");
  process.env.CLAUDE_CONFIG_DIR = path.join(base, "#cfg");
  check("[transcript] a '#'-leading CLAUDE_CONFIG_DIR segment REFUSES at builder level",
    throwsWith(() => transcriptRootReadDenyRules(), "CLAUDE_CONFIG_DIR", "'#'"));
  process.env.CLAUDE_CONFIG_DIR = path.join(base, "cfg ");
  check("[transcript] a trailing-space CLAUDE_CONFIG_DIR segment REFUSES at builder level",
    throwsWith(() => otherProjectTranscriptDenyRules("11111111-1111-1111-1111-111111111111", "/safe/repo"), "CLAUDE_CONFIG_DIR", "space"));
  delete process.env.CLAUDE_CONFIG_DIR;
}

// ---- the human-only opt-out LOOM_ALLOW_UNSAFE_DENY_ROOTS=1 ---------------------------------------------------
const HATCH = "LOOM_ALLOW_UNSAFE_DENY_ROOTS";
{
  const refusal = (() => { try { loomHomeWriteDenyRules({ role: "worker", sessionId: "s" }); return ""; } catch (e) { return String(e.message); } })();
  check("[hatch] the refusal message names the opt-out and what it costs",
    refusal.includes(HATCH) && refusal.includes("may then not match") && refusal.includes("agents may be able to write there"));
  for (const v of ["0", "true", "yes", ""]) {
    process.env[HATCH] = v;
    check(`[hatch] ${HATCH}=${JSON.stringify(v)} is NOT the opt-in (only the literal "1")`, throwsWith(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s" }), "LOOM_HOME"));
  }
  process.env[HATCH] = "1";
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(" ")); };
  let rules = [];
  let settingsOk = false, transcriptOk = false;
  try {
    try { rules = loomHomeWriteDenyRules({ role: "worker", sessionId: "s" }); } catch { /* a refusal leaves rules empty: the check below fails, the rest still run */ }
    settingsOk = doesNotThrow(() => withSettingsDirDenyForSpawn({ mode: "acceptEdits", allow: [], deny: [] }));
    process.env.CLAUDE_CONFIG_DIR = path.join(mkdtempManaged("gmr-cfg-"), "cfg[a]");
    transcriptOk = doesNotThrow(() => transcriptRootReadDenyRules());
  } finally { console.warn = origWarn; delete process.env.CLAUDE_CONFIG_DIR; }
  check("[hatch] with the opt-out set the LOOM_HOME builder emits its rules unchanged (no refusal)", rules.length > 0 && rules.every((r) => r.startsWith("Edit(")));
  check("[hatch] ...the settings-dir and transcript builders do not refuse either", settingsOk && transcriptOk);
  check("[hatch] a loud warning names the opt-out, the path, and that the deny may fail open",
    warns.some((w) => w.includes(HATCH) && w.includes("[a]") && w.includes("fail open")));
  delete process.env[HATCH];
  check("[hatch] unsetting it restores the refusal", throwsWith(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s" }), "LOOM_HOME"));
}

// ---- the opt-out is never forwarded: not into a session env, not into a gate child -----------------------------
{
  const { buildSpawnEnv } = await import("../dist/pty/host.js");
  const { buildGateChildEnv } = await import("../dist/orchestration/gate-runner.js");
  const daemonEnv = { PATH: "p", [HATCH]: "1" };
  const keys = (env) => Object.keys(env).filter((k) => k.toUpperCase() === HATCH);
  check("[hatch-env] buildSpawnEnv drops the opt-out inherited from the daemon env", keys(buildSpawnEnv(daemonEnv, {}, "/cwd")).length === 0);
  check("[hatch-env] ...and a lower-case daemon spelling on win32", keys(buildSpawnEnv({ PATH: "p", loom_allow_unsafe_deny_roots: "1" }, {}, "/cwd", false, "off", "win32")).length === 0);
  const origWarn2 = console.warn;
  console.warn = () => {};
  let fromSession;
  try { fromSession = buildSpawnEnv({ PATH: "p" }, { [HATCH]: "1" }, "/cwd"); } finally { console.warn = origWarn2; }
  check("[hatch-env] a project sessionEnv entry naming the opt-out is dropped too", keys(fromSession).length === 0);
  check("[hatch-env] control: an ordinary daemon env var still reaches the session", buildSpawnEnv(daemonEnv, {}, "/cwd").PATH === "p");
  check("[hatch-env] buildGateChildEnv drops the opt-out", keys(buildGateChildEnv(daemonEnv)).length === 0 && buildGateChildEnv(daemonEnv).PATH === "p");
}

// ---- boot line when LOOM_HOME itself is unsafe -----------------------------------------------------------------
{
  const { loomHomeUnsafeDenyRootBootLine, claudeConfigDirUnsafeDenyRootBootLine } = await import("../dist/pty/loom-home-deny.js");
  const bad = { CLAUDE_CONFIG_DIR: "/home/u/cfg[a]" };
  check("[boot] an unsafe CLAUDE_CONFIG_DIR yields a boot line naming it, the Platform Lead refusal and the opt-out",
    (() => { const l = claudeConfigDirUnsafeDenyRootBootLine("linux", bad); return typeof l === "string" && l.startsWith("[boot]") && l.includes("cfg[a]") && l.includes("REFUSED") && l.includes("Platform Lead") && l.includes(HATCH); })());
  check("[boot] CLAUDE_CONFIG_DIR with the opt-out set says sessions will spawn but the deny may fail open",
    String(claudeConfigDirUnsafeDenyRootBootLine("linux", { ...bad, [HATCH]: "1" })).includes("fail open"));
  check("[boot] CLAUDE_CONFIG_DIR UNSET yields no line, even when LOOM_HOME is unsafe (control)", claudeConfigDirUnsafeDenyRootBootLine("linux", {}) === null);
  check("[boot] a safe CLAUDE_CONFIG_DIR yields no line (control)", claudeConfigDirUnsafeDenyRootBootLine("linux", { CLAUDE_CONFIG_DIR: "/home/u/cfg" }) === null);
  const line = loomHomeUnsafeDenyRootBootLine();
  check("[boot] this process's [a] LOOM_HOME yields a boot line naming it, the refusal and the opt-out",
    typeof line === "string" && line.startsWith("[boot]") && line.includes("[a]") && line.includes("REFUSED") && line.includes(HATCH));
  check("[boot] with the opt-out set the line says sessions will spawn but the deny may fail open",
    String(loomHomeUnsafeDenyRootBootLine(undefined, undefined, { [HATCH]: "1" })).includes("fail open"));
  check("[boot] a safe LOOM_HOME yields no line (control)", loomHomeUnsafeDenyRootBootLine(["/home/u/.loom", "/home/u/.loom"], "linux", {}) === null);
  check("[boot] an unsafe REAL path alone (safe raw) is also reported",
    String(loomHomeUnsafeDenyRootBootLine(["/home/u/.loom", "/mnt/h[a]/.loom"], "linux", {})).includes("h[a]"));
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
