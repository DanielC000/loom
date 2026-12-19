import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card dcc09144 — (a) the boot refusal's marker list is TIED to what the spawn env really emits, so a rename
// of LOOM_WORKTREE / LOOM_SCRATCH_DIR / LOOM_PROJECT_WORK_DIR / the daemon-home stamp can never silently
// disarm it; (b) the human-only real-home opt-in (and any inherited stamp) NEVER reaches an agent session
// (buildSpawnEnv, claude AND codex modes) or a gate child (runGateStep).
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

const home = useOwnLoomHome("loom-bp-markers-");
const { AGENT_SESSION_ENV_MARKERS, DAEMON_HOME_STAMP_ENV, ALLOW_REAL_HOME_IN_SESSION_ENV } = await import("../dist/boot-precheck.js");
const { buildSpawnEnv, scratchDirEnv } = await import("../dist/pty/host.js");
const { projectWorkDirEnv, daemonHomeEnv } = await import("../dist/paths.js");
const { runGateStep } = await import("../dist/orchestration/gate-runner.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// ── (a) markers == what the daemon's spawn env actually emits ──
const spawnCwd = path.join(os.tmpdir(), `loom-bp-cwd-${process.pid}`);
const emitted = new Set([
  ...Object.keys(buildSpawnEnv({}, {}, spawnCwd)),
  ...Object.keys(scratchDirEnv("sess-1")),
  ...Object.keys(projectWorkDirEnv("proj-1")),
].filter((k) => k.startsWith("LOOM_")));
function tie(markers) {
  const missing = markers.filter((m) => !emitted.has(m));
  const unlisted = [...emitted].filter((k) => !markers.includes(k));
  return { missing, unlisted };
}
{
  const t = tie([...AGENT_SESSION_ENV_MARKERS]);
  check(`every marker is emitted by buildSpawnEnv/scratchDirEnv/projectWorkDirEnv (missing: ${JSON.stringify(t.missing)})`, t.missing.length === 0);
  check(`every LOOM_* those emit is a marker (unlisted: ${JSON.stringify(t.unlisted)})`, t.unlisted.length === 0);
  // NEGATIVE CONTROL: a renamed marker is caught by the same comparison.
  check("negative control: a renamed marker list is flagged", tie(["LOOM_WORKTREE_RENAMED", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR"]).missing.length === 1);
}
check("the daemon-home stamp is emitted under exactly the name the precheck reads", Object.keys(daemonHomeEnv()).join() === DAEMON_HOME_STAMP_ENV && daemonHomeEnv()[DAEMON_HOME_STAMP_ENV] === path.resolve(process.env.LOOM_HOME));
check("the stamp is the daemon's own LOOM_HOME (this sandbox)", daemonHomeEnv()[DAEMON_HOME_STAMP_ENV] === home);

// ── (b) the opt-in never reaches an agent session ──
const ambient = { [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1", [DAEMON_HOME_STAMP_ENV]: "C:\\inherited\\stale", KEEP_ME: "yes" };
for (const [label, mode] of [["claude (openAi off)", "off"], ["codex (openAi scrub)", "scrub"], ["codex (openAi pass hatch)", "pass"]]) {
  const env = buildSpawnEnv(ambient, {}, spawnCwd, false, mode);
  check(`buildSpawnEnv [${label}] drops ${ALLOW_REAL_HOME_IN_SESSION_ENV}`, !(ALLOW_REAL_HOME_IN_SESSION_ENV in env));
  check(`buildSpawnEnv [${label}] drops an inherited ${DAEMON_HOME_STAMP_ENV} (re-set per spawn, never inherited)`, !(DAEMON_HOME_STAMP_ENV in env));
  check(`buildSpawnEnv [${label}] still passes ordinary env through`, env.KEEP_ME === "yes");
}
// NEGATIVE CONTROL for the above: the observation can see the key when it IS present (a plain passthrough).
check("negative control: an un-scrubbed key (KEEP_ME) is visible in the same env", buildSpawnEnv(ambient, {}, spawnCwd).KEEP_ME === "yes");

// ── (b') ...nor a gate child ──
{
  process.env[ALLOW_REAL_HOME_IN_SESSION_ENV] = "1";
  const probe = `process.stdout.write("OPT=" + (process.env.${ALLOW_REAL_HOME_IN_SESSION_ENV} ?? "absent") + " STAMP=" + (process.env.${DAEMON_HOME_STAMP_ENV} ?? "absent"));`;
  const cmd = `node -e "${probe.replace(/"/g, '\\"')}"`;
  const r = await runGateStep(cmd, os.tmpdir(), 60_000, { [DAEMON_HOME_STAMP_ENV]: home });
  const out = r.outputTail ?? "";
  check(`a gate child does not inherit ${ALLOW_REAL_HOME_IN_SESSION_ENV} (saw: ${out.trim()})`, r.status === 0 && out.includes("OPT=absent"));
  check("...but does carry the daemon-home stamp passed through its env override (the probe CAN see a var)", out.includes(`STAMP=${home}`));
  delete process.env[ALLOW_REAL_HOME_IN_SESSION_ENV];
}

// ── (b'-win32) card c5325e30: the REAL runGateStep must route through buildGateChildEnv — a NON-canonical spelling in
// the daemon's own env (win32 `{...process.env}` keeps the key as set) must not reach the gate child. Win32 only: on
// POSIX a differently-cased name is a different variable, so there is nothing to assert. ──
if (process.platform === "win32") {
  const odd = "Loom_Allow_Real_Home_In_Session";
  process.env[odd] = "1";
  const probe = `process.stdout.write("OPT=" + (process.env.${ALLOW_REAL_HOME_IN_SESSION_ENV} ?? "absent"));`;
  const cmd = `node -e "${probe.replace(/"/g, '\\"')}"`;
  const r = await runGateStep(cmd, os.tmpdir(), 60_000, { [DAEMON_HOME_STAMP_ENV]: home });
  const out = r.outputTail ?? "";
  check(`(win32) a gate child never sees a non-canonical spelling of the opt-in through the REAL runGateStep (saw: ${out.trim()})`, r.status === 0 && out.includes("OPT=absent"));
  // positive control: the probe CAN see the variable when nothing removes it
  const ctl = spawnSync(process.execPath, ["-e", probe], { env: process.env, encoding: "utf8" }).stdout ?? "";
  check("(win32) positive control: an unscrubbed child of this process DOES see the non-canonical spelling", ctl.includes("OPT=1"));
  delete process.env[odd];
} else {
  console.log("SKIP  (b'-win32) — a differently-cased env name is a different variable off Windows");
}

// ── (b'') card c5325e30: ...in EVERY case spelling on win32 (the platform is injected, so this is host-agnostic) ──
{
  const { buildGateChildEnv } = await import("../dist/orchestration/gate-runner.js");
  const base = { KEEP_ME: "yes", [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1", [ALLOW_REAL_HOME_IN_SESSION_ENV.toLowerCase()]: "1", Loom_Allow_Real_Home_In_Session: "1" };
  const win = buildGateChildEnv(base, { LOOM_GATE_TEST_CONCURRENCY: "3" }, "win32");
  check("gate child env (win32): every spelling of the opt-in is removed", !Object.keys(win).some((k) => k.toUpperCase() === ALLOW_REAL_HOME_IN_SESSION_ENV));
  check("gate child env (win32): ordinary + override vars survive, GIT_TERMINAL_PROMPT=0 set", win.KEEP_ME === "yes" && win.LOOM_GATE_TEST_CONCURRENCY === "3" && win.GIT_TERMINAL_PROMPT === "0");
  const posix = buildGateChildEnv(base, undefined, "linux");
  check("gate child env (posix): the exact-case name is removed, a differently-cased one is a different variable and stays", !(ALLOW_REAL_HOME_IN_SESSION_ENV in posix) && posix.Loom_Allow_Real_Home_In_Session === "1");
}

// ── (e) ONE copy: boot-precheck re-exports the launchers' shared module, never its own list ──
{
  const { readFileSync } = await import("node:fs");
  const shared = await import(new URL("../../../bin/lib/agent-session-home.mjs", import.meta.url).href);
  check("boot-precheck's marker list IS the shared bin/lib module's list", JSON.stringify([...AGENT_SESSION_ENV_MARKERS]) === JSON.stringify(shared.AGENT_SESSION_ENV_MARKERS));
  const js = readFileSync(new URL("../dist/boot-precheck.js", import.meta.url), "utf8");
  check("dist/boot-precheck.js carries no marker literal of its own", !js.includes("LOOM_SCRATCH_DIR") && !js.includes("LOOM_PROJECT_WORK_DIR"));
  check("negative control: the shared module text DOES contain the literals (the scan can see them)", readFileSync(new URL("../../../bin/lib/agent-session-home.mjs", import.meta.url), "utf8").includes("LOOM_SCRATCH_DIR"));
}

// ── (c) both the daemon-home stamp sites in host.ts exist (claude createPty + codex createCodexPty) ──
{
  const { readFileSync } = await import("node:fs");
  const hostJs = readFileSync(new URL("../dist/pty/host.js", import.meta.url), "utf8");
  check("host.js stamps the daemon home at BOTH spawn chokepoints (claude + codex)", (hostJs.match(/daemonHomeEnv\(\)/g) ?? []).length === 2);
  check("negative control: the same count on a text with one site removed is not 2", ((hostJs.replace("daemonHomeEnv()", "")).match(/daemonHomeEnv\(\)/g) ?? []).length === 1);
}

// ── (d) hermeticSpawnEnv: CODEX_HOME is sandboxed in every mode; underTmp handles a not-yet-created home ──
{
  const { hermeticSpawnEnv } = await import("./_hermetic-spawn-env.mjs");
  const { mkdtempManaged } = await import("./_tmp-fixture.mjs");
  const root = mkdtempManaged("loom-bp-hse-");
  for (const keepHome of [false, true]) {
    const env = hermeticSpawnEnv({ loomHome: root, keepHome });
    check(`hermeticSpawnEnv(keepHome=${keepHome}) points CODEX_HOME inside the sandbox`, env.CODEX_HOME === path.join(root, ".codex-sandbox"));
  }
  check("keepHome=true leaves HOME ambient (claude auth) while CODEX_HOME is sandboxed", hermeticSpawnEnv({ loomHome: root, keepHome: true }).HOME === process.env.HOME);
  const notYet = path.join(root, "a", "b", "not-created-yet");
  let threw = false;
  try { hermeticSpawnEnv({ loomHome: notYet }); } catch { threw = true; }
  check("a not-yet-created home under a (possibly symlinked) tmpdir is accepted", !threw);
  let outside = false;
  try { hermeticSpawnEnv({ loomHome: path.join(path.parse(root).root, "loom-not-tmp-home") }); } catch { outside = true; }
  check("negative control: a home outside os.tmpdir() is still rejected", outside);
}

await finishAndExit(failures === 0 ? 0 : 1);
