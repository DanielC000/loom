import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card c5325e30 holes 2 + case-variant shadowing — Windows env names are case-insensitive, so on win32:
//   (A) the always-scrubbed daemon-inherited names are scrubbed in EVERY case spelling (hatch reads stay exact);
//   (B) a sessionEnv key replaces every case variant of itself in the inherited base (session value wins);
//   (C) the pinned post-buildSpawnEnv sets (assignPinnedEnv) remove every case variant first, so a sessionEnv
//       `loom_daemon_home` can never sit beside / beat the daemon's pin.
// POSIX stays exact-case. The platform is an injected parameter, so every assertion is ambient-agnostic.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-case-scrub-");
const host = await import("../dist/pty/host.js");
const { buildSpawnEnv } = host;
// Pre-fix the pinned sets were a bare Object.assign; falling back to it keeps this a BEHAVIOURAL (not structural) RED.
const assignPinnedEnv = host.assignPinnedEnv ?? ((e, x) => { Object.assign(e, x); });

const lowerKeys = (env) => Object.keys(env).map((k) => k.toLowerCase());
const SCRUBBED = ["CLAUDECODE", "CLAUDE_CODE_USE_BEDROCK", "LOOM_MCP_TOKEN", "LOOM_PROJECT_WORK_DIR", "LOOM_CODEX_PROVIDER_KEY", "LOOM_ALLOW_REAL_HOME_IN_SESSION", "LOOM_DAEMON_HOME"];

// (A) scrub, case-insensitive on win32
{
  const processEnv = { PATH: "C:\\bin", keep_me: "1" };
  for (const n of SCRUBBED) {
    processEnv[n.toLowerCase()] = "1";
    processEnv[n.charAt(0) + n.slice(1).toLowerCase()] = "1"; // Mixed_case spelling
  }
  const win = buildSpawnEnv(processEnv, {}, "C:\\cwd", false, "off", "win32");
  const leaked = lowerKeys(win).filter((k) => SCRUBBED.map((s) => s.toLowerCase()).includes(k));
  check("(A) win32: every case spelling of every always-scrubbed name is dropped", leaked.length === 0);
  check("(A) win32: an unrelated lower-case var survives", win.keep_me === "1");
  check("(A) win32: loom_allow_real_home_in_session never reaches the child", !lowerKeys(win).includes("loom_allow_real_home_in_session"));
  // negative control: the SAME input on posix leaves the non-canonical spellings (exact-case there)
  const posix = buildSpawnEnv(processEnv, {}, "/cwd", false, "off", "linux");
  check("(A) posix: lower-case spelling is NOT scrubbed (exact-case there; proves the win32 branch is what scrubs)", "loom_mcp_token" in posix);
  check("(A) posix: the canonical spelling is still scrubbed", !("LOOM_MCP_TOKEN" in posix) && !("CLAUDECODE" in posix));
}

// (B) sessionEnv wins over an inherited case variant on win32
{
  const win = buildSpawnEnv({ Path: "C:\\inherited" }, { PATH: "C:\\session" }, "C:\\cwd", false, "off", "win32");
  check("(B) win32: only ONE spelling of PATH remains", lowerKeys(win).filter((k) => k === "path").length === 1);
  check("(B) win32: the sessionEnv value is the survivor", win.PATH === "C:\\session" && !("Path" in win));
  const posix = buildSpawnEnv({ Path: "/inherited" }, { PATH: "/session" }, "/cwd", false, "off", "linux");
  check("(B) posix: both spellings kept (distinct names there)", posix.Path === "/inherited" && posix.PATH === "/session");
}

// (C) pinned re-sets beat a case-variant sessionEnv key
{
  const env = buildSpawnEnv({}, { loom_daemon_home: "C:\\attacker", LOOM_Project_Work_Dir: "C:\\attacker" }, "C:\\cwd", false, "off", "win32");
  assignPinnedEnv(env, { LOOM_DAEMON_HOME: "C:\\real", LOOM_PROJECT_WORK_DIR: "C:\\realwork" }, "win32");
  check("(C) win32: exactly one LOOM_DAEMON_HOME spelling", lowerKeys(env).filter((k) => k === "loom_daemon_home").length === 1);
  check("(C) win32: the pin value wins", env.LOOM_DAEMON_HOME === "C:\\real" && env.LOOM_PROJECT_WORK_DIR === "C:\\realwork");
  check("(C) win32: no attacker value remains anywhere", !Object.values(env).some((v) => v === "C:\\attacker"));
  const px = { loom_daemon_home: "/a" };
  assignPinnedEnv(px, { LOOM_DAEMON_HOME: "/real" }, "linux");
  check("(C) posix: the lower-case name is a different variable and is left alone", px.loom_daemon_home === "/a" && px.LOOM_DAEMON_HOME === "/real");
}

// (D) the human-only real-home opt-in must never arrive from the SESSION side (sessionEnv / credentialEnv),
// every case spelling on win32 (exact-case on posix, where a differently-cased name is a different variable).
{
  const captureWarn = (fn) => { const real = console.warn; const lines = []; console.warn = (...a) => { lines.push(a.join(" ")); }; try { return { env: fn(), lines }; } finally { console.warn = real; } };
  const { ALLOW_REAL_HOME_IN_SESSION_ENV } = await import("../dist/boot-precheck.js");
  const sess = { [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1", [ALLOW_REAL_HOME_IN_SESSION_ENV.toLowerCase()]: "1", KEEP: "1" };
  const w = captureWarn(() => buildSpawnEnv({}, sess, "C:\\cwd", false, "off", "win32"));
  check("(D) win32: every spelling of the real-home opt-in is dropped from sessionEnv", !lowerKeys(w.env).includes("loom_allow_real_home_in_session") && w.env.KEEP === "1");
  check("(D) win32: each dropped key is logged by name, never its value", w.lines.filter((l) => l.includes("dropping sessionEnv key")).length === 2 && !w.lines.some((l) => /"1"/.test(l)));
  const p = captureWarn(() => buildSpawnEnv({}, sess, "/cwd", false, "off", "linux"));
  check("(D) posix: the exact-case name is dropped, the lower-case (a different variable there) is left", !(ALLOW_REAL_HOME_IN_SESSION_ENV in p.env) && p.env[ALLOW_REAL_HOME_IN_SESSION_ENV.toLowerCase()] === "1");
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
