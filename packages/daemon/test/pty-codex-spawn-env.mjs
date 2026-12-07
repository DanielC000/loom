import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 8d828fa4 — RED-before-GREEN proof that `createCodexPty`'s spawn env now flows through the SAME
// `buildSpawnEnv` + `scratchDirEnv` seam `createPty` already uses, instead of the old bare `process.env`
// copy that silently dropped `opts.sessionEnv` (a REQUIRED SpawnOpts field, read on the very next lines by
// `buildMcpServers` for `LOOM_PYTHON_INTERPRETER` and never merged into the actual spawn env) plus the
// git-safety vars (GIT_PAGER/PAGER/GIT_TERMINAL_PROMPT), LOOM_WORKTREE, the Python-encoding vars, and
// LOOM_SCRATCH_DIR.
//
// SHAPE: drives the REAL (unsubclassed) `PtyHost.createCodexPty()` directly — a REAL node-pty spawn, a
// REAL OS child process substituted for the codex binary via `LOOM_CODEX_BIN` (+ a generated `.cmd`
// wrapper on Windows) — the SAME substitution technique `kickoff-real-spawn.mjs` already established for
// `LOOM_CLAUDE_BIN`. Not a mocked exec (memory `real-spawn-smoke-for-subprocess-features`: mocking the
// exec impl never proves bytes cross a real OS process boundary). Calling `createCodexPty` directly
// (rather than `spawnCodexProcess`/`host.spawn`) deliberately bypasses ALL of codex's trust-dialog/busy/
// readiness machinery — none of that lives inside `createCodexPty` itself — so this file never touches the
// shared `~/.codex/config.toml` and needs no `acquireCodexRealSpawnLock`: it never runs the real, installed
// `codex` CLI at all, only a synthetic stand-in that dumps its own env and exits.
//
// WINDOWS-ONLY (mirrors kickoff-real-spawn.mjs): the `.cmd`-wrapper mechanism is Windows-specific. SKIPS
// (exit 0) on non-win32 rather than silently passing 0 checks.
//
// Run: 1) build (turbo builds shared first), 2) node test/pty-codex-spawn-env.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv, assertUnderOsTmpdir } from "./_guard.mjs"; // arms the Db backstop (LOOM_TEST=1) too
import { mkdtempManaged, finishAndExit, registerForCleanup } from "./_tmp-fixture.mjs";
import { waitForJsonFile } from "./_wait.mjs";
import { writeNpmCodexShim } from "./_codex-npm-shim.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  // Card 85bd4052 (sibling of 5978735a): MUST be a `WARN  ` line (exact two-space prefix, test-daemon.mjs's
  // own WARN_LINE_RE) — a bare `SKIP` line is discarded entirely once this file reports a pass, leaving
  // zero trace on ubuntu-latest CI that this file's real coverage never ran there.
  console.log("WARN  SKIP  pty-codex-spawn-env.mjs — the .cmd-wrapper fixture mechanism this file uses is Windows-only (process.platform !== 'win32' here); see this file's header for the accepted POSIX gap (mirrors kickoff-real-spawn.mjs).");
  process.exit(0);
}

const FIXTURE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "env-dump-cli.mjs");
const tmpHome = mkdtempManaged("loom-codex-spawn-env-");
process.env.LOOM_HOME = tmpHome;
// Card 5eace211 (Code Review, CRITICAL): clear any AMBIENT LOOM_PROJECT_WORK_ROOT (a human may set this
// to point at the REAL shared project-work-dir root — Decision 2) BEFORE importing dist/paths.js, which
// reads it at module load. Falling through to the default derives PROJECTS_WORK_ROOT as a sibling of
// `tmpHome` above instead, which the cleanup below (and this spawn's own ensureProjectWorkDir mkdir) can
// then safely mutate.
delete process.env.LOOM_PROJECT_WORK_ROOT;
requireHermeticEnv(); // confirms LOOM_HOME (and, now, LOOM_PROJECT_WORK_ROOT if still ambient) are isolated

// A .cmd wrapper so node-pty (which spawns `bin` directly with an args ARRAY, no shell/interpreter
// indirection) can launch `node env-dump-cli.mjs` as the substitute "codex" binary — mirrors
// kickoff-real-spawn.mjs's identical LOOM_CLAUDE_BIN wrapper.
const wrapperPath = writeNpmCodexShim(tmpHome, FIXTURE_PATH); // card e92cd4a3: a real npm-shim shape
process.env.LOOM_CODEX_BIN = wrapperPath;

const envOutputFile = path.join(tmpHome, "spawned-env.json");
process.env.FIXTURE_ENV_OUTPUT_FILE = envOutputFile;
// Card c8eeda93: positive-control canary — an inherited ANTHROPIC_API_KEY must NOT reach the real child.
delete process.env.LOOM_PASS_ANTHROPIC_ENV;
process.env.ANTHROPIC_API_KEY = "sk-CANARY-real-child-c8eeda93";
// Card 6a94d4f0: same for the codex-side spend names; CODEX_HOME (a temp dir, never the real ~/.codex) is the
// positive control that a legitimate CODEX_* var still reaches the child.
delete process.env.LOOM_PASS_OPENAI_ENV;
process.env.OPENAI_API_KEY = "sk-CANARY-real-child-6a94d4f0";
process.env.OPENAI_BASE_URL = "http://canary-openai.invalid/v1";
process.env.CODEX_API_KEY = "sk-CANARY-real-child-6a94d4f0-codex";
process.env.CODEX_HOME = path.join(tmpHome, "codex-home-6a94d4f0");

// Positive-control setup for the CLAUDECODE/CLAUDE_CODE_* scrub check below: set them non-empty on THIS
// process's own env BEFORE spawning, so a later "absent from the child" assertion proves the scrub
// actually ran, rather than merely proving the vars were never present to begin with.
process.env.CLAUDECODE = "1";
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";

// Card 9346ed5b: this HOST's own ambient shell env can ALREADY carry LOOM_OBSIDIAN_AUTOSTART=1 +
// LOOM_OBSIDIAN_PREFLIGHT (a real project running with obsidian.autoStart enabled locally sets these) —
// buildSpawnEnv reads the REAL `process.env` as its base, so leaving these ambient would make both the
// negative control below and the positive obsidian-variant spawn pass or fail for the wrong reason (host
// state, not this test's own scenario) — the exact "hermetic test" trap the worker doctrine warns about.
// Strip them from THIS test process's own env before any spawn so the fix-under-test is exercised on a
// clean baseline; the positive spawn below re-adds LOOM_OBSIDIAN_AUTOSTART via its own sessionEnv only.
delete process.env.LOOM_OBSIDIAN_AUTOSTART;
delete process.env.LOOM_OBSIDIAN_PREFLIGHT;
// Card 49d1ee38: same trap, a different var. Since card 5eace211 EVERY Loom-spawned session (including
// this worker's own shell, if this file is run from one) carries LOOM_PROJECT_WORK_DIR in its OWN ambient
// env — and buildSpawnEnv's base is a plain copy of `process.env`, so that ambient value would otherwise
// silently leak into the no-projectId spawn's child env below, breaking the negative control at line ~149
// ("LOOM_PROJECT_WORK_DIR is absent... when opts.projectId is not set") for the wrong reason: inherited
// host/session state, not this test's own scenario. Strip it before any spawn so the no-projectId case is
// exercised on a clean baseline; the project-id-carrying spawn further down proves the var still reaches
// the child when it's actually supposed to.
delete process.env.LOOM_PROJECT_WORK_DIR;

const { PtyHost } = await import("../dist/pty/host.js");
const { sessionScratchDir, projectWorkDir, PROJECTS_WORK_ROOT, ENSURE_OBSIDIAN_SCRIPT } = await import("../dist/paths.js");
// Card 5eace211 Code Review item 6 (mirrors pty-claude-spawn-env.mjs's own registration): PROJECTS_WORK_ROOT
// is a SIBLING of LOOM_HOME (not nested inside tmpHome), so the managed tmpHome cleanup never reaches it —
// register the whole root up front, or this file's own ensureProjectWorkDir mkdir below leaks a real,
// now-orphaned sibling directory under the host's real temp root on every run.
// Card 5eace211 (Code Review, CRITICAL): assert this is GENUINELY a temp-derived root before registering
// it for recursive removal — defense in depth on top of the delete+requireHermeticEnv above.
assertUnderOsTmpdir("PROJECTS_WORK_ROOT", PROJECTS_WORK_ROOT);
registerForCleanup(PROJECTS_WORK_ROOT);

const events = { onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onBusy() {}, onExit() {} };
const host = new PtyHost(events);

const SESSION_ID = "codex-spawn-env-test";
const spawnCwd = fs.mkdtempSync(path.join(tmpHome, "cwd-"));
const opts = {
  sessionId: SESSION_ID,
  cwd: spawnCwd,
  permission: {},
  geometry: { cols: 120, rows: 40 },
  sessionEnv: {
    LOOM_TEST_SESSIONENV_MARKER: "reached-codex-spawn",
    // Proves createCodexPty actually THREADS opts.sessionEnv into buildSpawnEnv (the defect this card
    // fixes), not merely that buildSpawnEnv itself honors an override in isolation (spawn-env.mjs already
    // proves that in general) — a sessionEnv PAGER override must still beat buildSpawnEnv's own PAGER=cat
    // default on the codex path specifically.
    PAGER: "less-override",
  },
  role: "worker",
  harness: "codex",
};

// --- exercise the REAL codex-path env builder ----------------------------------------------------------
const pty = host.createCodexPty(opts);

let spawnedEnv;
try {
  spawnedEnv = await waitForJsonFile(envOutputFile, { label: "fixture's env dump file to appear" });
} finally {
  try { pty.kill(); } catch { /* best-effort */ }
}

// --- the headline fix: opts.sessionEnv actually reaches the spawned codex child's REAL env --------------
check("opts.sessionEnv reaches the REAL spawned codex child env (the dropped-field defect this card fixes)", spawnedEnv.LOOM_TEST_SESSIONENV_MARKER === "reached-codex-spawn");
check("a sessionEnv override wins over buildSpawnEnv's own PAGER default on the codex path too", spawnedEnv.PAGER === "less-override");

// --- the rest of buildSpawnEnv's git-safety / worktree-anchor / Python-encoding vars, now wired ----------
check("GIT_PAGER=cat reaches the real codex child env", spawnedEnv.GIT_PAGER === "cat");
check("GIT_TERMINAL_PROMPT=0 reaches the real codex child env", spawnedEnv.GIT_TERMINAL_PROMPT === "0");
check("LOOM_WORKTREE is set to the spawn cwd on the real codex child env", spawnedEnv.LOOM_WORKTREE === spawnCwd);
check("PYTHONIOENCODING=utf-8 reaches the real codex child env", spawnedEnv.PYTHONIOENCODING === "utf-8");
check("PYTHONUTF8=1 reaches the real codex child env", spawnedEnv.PYTHONUTF8 === "1");

// --- scratchDirEnv wiring (this card's DoD item 1's "plus scratchDirEnv") --------------------------------
const expectedScratchDir = sessionScratchDir(SESSION_ID);
check("LOOM_SCRATCH_DIR reaches the real codex child env, matching sessionScratchDir(sessionId)", spawnedEnv.LOOM_SCRATCH_DIR === expectedScratchDir);
check("the scratch dir was actually created on disk (mirrors createPty's own eager, best-effort mkdir)", fs.existsSync(expectedScratchDir) && fs.statSync(expectedScratchDir).isDirectory());

// --- the CLAUDECODE/CLAUDE_CODE_* scrub is ALSO now live on the codex path (positive-controlled above) ---
check("CLAUDECODE is scrubbed from the real codex child env (positive-controlled: was '1' on this process's own env)", !("CLAUDECODE" in spawnedEnv));
check("CLAUDE_CODE_ENTRYPOINT (a CLAUDE_CODE_* var) is scrubbed from the real codex child env", !("CLAUDE_CODE_ENTRYPOINT" in spawnedEnv));
check("[c8eeda93] the daemon's inherited ANTHROPIC_API_KEY (canary) is ABSENT from the real codex child env", !("ANTHROPIC_API_KEY" in spawnedEnv) && !JSON.stringify(spawnedEnv).includes("sk-CANARY-real-child-c8eeda93"));
check("[6a94d4f0] the daemon's inherited OPENAI_API_KEY/OPENAI_BASE_URL/CODEX_API_KEY (canaries) are ABSENT from the real codex child env", !("OPENAI_API_KEY" in spawnedEnv) && !("OPENAI_BASE_URL" in spawnedEnv) && !("CODEX_API_KEY" in spawnedEnv) && !JSON.stringify(spawnedEnv).includes("CANARY-real-child-6a94d4f0") && !JSON.stringify(spawnedEnv).includes("canary-openai"));
check("[6a94d4f0] CODEX_HOME (the ChatGPT-login home) STILL reaches the real codex child env", spawnedEnv.CODEX_HOME === process.env.CODEX_HOME);

// --- negative control: LOOM_OBSIDIAN_PREFLIGHT must be ABSENT when autostart is off (this spawn's own opts
// never set LOOM_OBSIDIAN_AUTOSTART) — proves the obsidian block below only fires when it's meant to ------
check("[9346ed5b, negative control] LOOM_OBSIDIAN_PREFLIGHT is absent from the real codex child env when LOOM_OBSIDIAN_AUTOSTART is not set", !("LOOM_OBSIDIAN_PREFLIGHT" in spawnedEnv));

// --- negative control (card 5eace211): LOOM_PROJECT_WORK_DIR must be ABSENT when this spawn's own opts
// carry NO projectId at all (the opts above never set one) — proves the project-work-dir block only
// fires when a projectId is actually present, mirroring the additive-when-absent credentialEnv shape.
check("[5eace211, negative control] LOOM_PROJECT_WORK_DIR is absent from the real codex child env when opts.projectId is not set", !("LOOM_PROJECT_WORK_DIR" in spawnedEnv));

// --- Card 9346ed5b: mirror createPty's obsidian-preflight block — buildSpawnEnv (since 8d828fa4) merges
// opts.sessionEnv, so LOOM_OBSIDIAN_AUTOSTART now reaches a codex spawn's env, but createCodexPty never set
// the PARTNER path variable createPty's own block sets — leaving the obsidian-preflight skill fragment
// (injected off opts.sessionEnv directly, independent of this env build) instructing the agent to run an
// empty variable. A second, distinct spawn (own sessionId + own FIXTURE_ENV_OUTPUT_FILE override via
// sessionEnv, so it never clobbers the first spawn's already-captured dump above) with autostart turned on.
const SESSION_ID_OBSIDIAN = "codex-spawn-env-test-obsidian";
const envOutputFileObsidian = path.join(tmpHome, "spawned-env-obsidian.json");
const spawnCwdObsidian = fs.mkdtempSync(path.join(tmpHome, "cwd-obsidian-"));
const optsObsidian = {
  ...opts,
  sessionId: SESSION_ID_OBSIDIAN,
  cwd: spawnCwdObsidian,
  sessionEnv: {
    ...opts.sessionEnv,
    LOOM_OBSIDIAN_AUTOSTART: "1",
    FIXTURE_ENV_OUTPUT_FILE: envOutputFileObsidian,
  },
};
const ptyObsidian = host.createCodexPty(optsObsidian);
let spawnedEnvObsidian;
try {
  spawnedEnvObsidian = await waitForJsonFile(envOutputFileObsidian, { label: "obsidian-variant fixture's env dump file to appear" });
} finally {
  try { ptyObsidian.kill(); } catch { /* best-effort */ }
}
check("[9346ed5b] LOOM_OBSIDIAN_AUTOSTART=1 reaches the real codex child env (plain sessionEnv passthrough, unrelated to this card's own fix)", spawnedEnvObsidian.LOOM_OBSIDIAN_AUTOSTART === "1");
check("[9346ed5b fix] LOOM_OBSIDIAN_PREFLIGHT is set to the ensure-obsidian script's absolute path on the real codex child env when autostart is on (mirrors createPty's own block)", spawnedEnvObsidian.LOOM_OBSIDIAN_PREFLIGHT === ENSURE_OBSIDIAN_SCRIPT);

// --- Card 5eace211: LOOM_PROJECT_WORK_DIR wiring — a THIRD, distinct spawn (own sessionId + own output
// file) whose opts DO carry a projectId, proving end-to-end (on a REAL OS child process, not just the
// pure projectWorkDirEnv unit test) that createCodexPty threads it through and that ensureProjectWorkDir's
// mkdir actually happened on disk — mirrors the scratch-dir "was actually created on disk" check above.
const SESSION_ID_PROJ = "codex-spawn-env-test-proj";
const PROJECT_ID = "codex-spawn-env-test-project-id";
const envOutputFileProj = path.join(tmpHome, "spawned-env-proj.json");
const spawnCwdProj = fs.mkdtempSync(path.join(tmpHome, "cwd-proj-"));
const optsProj = {
  ...opts,
  sessionId: SESSION_ID_PROJ,
  cwd: spawnCwdProj,
  projectId: PROJECT_ID,
  // Card c5325e30: Windows case-variant spellings of daemon-pinned names + the human-only real-home opt-in.
  sessionEnv: { ...opts.sessionEnv, FIXTURE_ENV_OUTPUT_FILE: envOutputFileProj, loom_daemon_home: "C:\\ATTACKER", loom_project_work_dir: "C:\\ATTACKER", loom_scratch_dir: "C:\\ATTACKER", loom_mcp_token: "ATTACKER-TOKEN", loom_allow_real_home_in_session: "1" },
};
const ptyProj = host.createCodexPty(optsProj, "PINNED-MCP-TOKEN-c5325e30");
let spawnedEnvProj;
try {
  spawnedEnvProj = await waitForJsonFile(envOutputFileProj, { label: "project-id-variant fixture's env dump file to appear" });
} finally {
  try { ptyProj.kill(); } catch { /* best-effort */ }
}
const expectedWorkDir = projectWorkDir(PROJECT_ID);
// PROJECTS_WORK_ROOT itself is already registered for cleanup up front (see its own registration above) —
// no separate per-project registration needed here; removing the root recursively removes this subdir too.
check("[5eace211] LOOM_PROJECT_WORK_DIR reaches the real codex child env, matching projectWorkDir(projectId)", spawnedEnvProj.LOOM_PROJECT_WORK_DIR === expectedWorkDir);
check("[5eace211] the project work dir was actually created on disk (ensureProjectWorkDir's mkdir, mirrors createPty's own eager scratch mkdir)", fs.existsSync(expectedWorkDir) && fs.statSync(expectedWorkDir).isDirectory());
{
  const keysOf = (name) => Object.keys(spawnedEnvProj).filter((k) => k.toUpperCase() === name);
  check("[c5325e30] the pinned MCP token is the one codex child sees (not the case-variant sessionEnv value)", keysOf("LOOM_MCP_TOKEN").length === 1 && spawnedEnvProj.LOOM_MCP_TOKEN === "PINNED-MCP-TOKEN-c5325e30");
  for (const name of ["LOOM_DAEMON_HOME", "LOOM_PROJECT_WORK_DIR", "LOOM_SCRATCH_DIR"]) {
    check(`[c5325e30] the real codex child sees exactly ONE spelling of ${name}`, keysOf(name).length === 1);
  }
  check("[c5325e30] no ATTACKER sessionEnv value reaches the real codex child env", !JSON.stringify(spawnedEnvProj).includes("ATTACKER"));
  check("[c5325e30] LOOM_ALLOW_REAL_HOME_IN_SESSION never reaches the real codex child in any spelling", keysOf("LOOM_ALLOW_REAL_HOME_IN_SESSION").length === 0);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — createCodexPty's real spawn env now carries opts.sessionEnv (proven on a real OS child process, the field the pre-fix bare process.env copy silently dropped) plus buildSpawnEnv's git-safety/LOOM_WORKTREE/Python-encoding vars and the CLAUDECODE/CLAUDE_CODE_* scrub, and scratchDirEnv's LOOM_SCRATCH_DIR (mkdir'd on disk) — all routed through the SAME shared unit createPty already uses, with a sessionEnv override still winning on the codex path exactly as it does on claude's."
  : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
