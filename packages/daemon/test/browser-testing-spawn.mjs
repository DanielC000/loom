import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Worker browser-automation (per-session Playwright MCP, opt-in via profile flag). DETERMINISTIC +
// CLAUDE-FREE + NETWORK-FREE, hermetic like profile-spawn.mjs: isolated LOOM_HOME + a sandboxed HOME
// (so resume's transcript check never touches the real ~/.claude), a REAL Db + SessionService driven
// against a FAKE pty injected via PtyHost's createPty() seam. A real temp git repo backs spawnWorker's
// createWorktree; the only thing faked is the claude pty.
//
// Proves the two DoD points + the load-bearing threading:
//   (a) the spawn mcp-config (buildMcpServers) INCLUDES the per-session Playwright stdio server when
//       browserTesting=true and OMITS it when false (and the entry uses ABSOLUTE node + cli.js paths,
//       --headless --isolated; the OFF map is byte-identical to a no-flag spawn);
//   (b) resolveProfile backstops browserTesting to FALSE for a null/absent profile and for a profile
//       that doesn't set it, and PASSES IT THROUGH when set;
//   plus end-to-end: a QA-Tester-profile agent threads browserTesting=true through startNew →
//       spawn opts + the persisted session row; a plain agent stays false (byte-identical); RESUME
//       re-passes it (a resumed browser-worker keeps its browser); spawnWorker resolves it from the
//       worker agent's profile.
//   plus (out) --output-dir is ALWAYS the per-session scratch dir, regardless of the project's vaultPath —
//       card 61ab62e3: an earlier revision pointed --output-dir at vaultPath when set, which meant the
//       ARIA `page-*.yml` snapshot @playwright/mcp writes by default on every browser tool call littered
//       the user's Obsidian vault. buildMcpServers no longer takes a vaultPath param at all.
//   plus (env) scratchDirEnv sets LOOM_SCRATCH_DIR == sessionScratchDir (== the Playwright --output-dir
//       for a browserTesting spawn) — and, since card 5d8888b6, for EVERY OTHER spawn too (widened from
//       the original browser-testing-only gate; sessionId alone determines the value now).
//
// Run: 1) build (turbo builds shared first), 2) node test/browser-testing-spawn.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- Hermetic LOOM_HOME (host.ts log dir + worktrees) AND a sandboxed HOME so resume()'s
// engineTranscriptExists reads under the temp dir, never the real ~/.claude. Set BEFORE importing dist. ---
const tmpHome = path.join(os.tmpdir(), `loom-bt-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME
// @decision a92a0913 — also delete an ambient CLAUDE_CONFIG_DIR: claudeConfigHome() reads it ahead of
// os.homedir(), so an inherited value would bypass the HOME/USERPROFILE override above entirely.
delete process.env.CLAUDE_CONFIG_DIR;

const { Db } = await import("../dist/db.js");
const { PtyHost, buildMcpServers, buildSpawnArgs, playwrightMcpServer, scratchDirEnv, disallowedToolsForSpawn, PLAYWRIGHT_DISALLOWED_TOOLS, ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS } = await import("../dist/pty/host.js");
const { MCP_TOKEN_ENV_VAR } = await import("../dist/pty/codex-host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { sessionScratchDir, projectWorkDir, projectWorkDirEnv } = await import("../dist/paths.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { resolveProfile } = await import("@loom/shared");
const { unwrapLauncherMount } = await import("./_env-isolation-helpers.mjs");
const { ensureDirs } = await import("../dist/paths.js");

const AGENT = { startupPrompt: "agent own prompt" };

// ===================== (b) resolveProfile backstop + passthrough (claude-free, pure) =====================
check("(b) null profile ⇒ browserTesting backstops to false", resolveProfile(AGENT, null).browserTesting === false);
check("(b) absent profile (undefined) ⇒ false", resolveProfile(AGENT, undefined).browserTesting === false);
const profNoFlag = { id: "p1", name: "NoFlag", role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null };
check("(b) a profile that doesn't set browserTesting ⇒ false", resolveProfile(AGENT, profNoFlag).browserTesting === false);
check("(b) a profile with browserTesting:false ⇒ false", resolveProfile(AGENT, { ...profNoFlag, browserTesting: false }).browserTesting === false);
check("(b) a profile with browserTesting:true ⇒ true (passthrough)", resolveProfile(AGENT, { ...profNoFlag, browserTesting: true }).browserTesting === true);

// ===================== (a) buildMcpServers includes/omits the Playwright stdio server =====================
const off = buildMcpServers({ sessionId: "s1", port: 4317, role: "worker", browserTesting: false });
const on = buildMcpServers({ sessionId: "s1", port: 4317, role: "worker", browserTesting: true });
check("(a) browserTesting=false ⇒ NO 'playwright' server in the mcp-config", !("playwright" in off));
check("(a) browserTesting=true ⇒ 'playwright' server IS in the mcp-config", "playwright" in on);
check("(a) the OFF map still has the base + role servers (loom-tasks + loom-orchestration)",
  "loom-tasks" in off && "loom-orchestration" in off);
// byte-identical-when-off: the OFF map equals a spawn that never passed the flag at all.
const noFlag = buildMcpServers({ sessionId: "s1", port: 4317, role: "worker" });
check("(a) OFF map is byte-identical to a no-flag spawn (fully additive)",
  JSON.stringify(off) === JSON.stringify(noFlag));
// turning the flag on adds EXACTLY the one 'playwright' key, nothing else changes.
check("(a) ON adds exactly the playwright key (everything else unchanged)",
  JSON.stringify({ ...on, playwright: undefined }) === JSON.stringify({ ...off, playwright: undefined }));

const pw = on.playwright;
check("(a) playwright entry is a stdio server", pw?.type === "stdio");
// Card fafae623: every stdio mount is rewritten to launch through Loom's env-isolating launcher —
// command/args assertions below unwrap it first to reach Playwright's own real command/args.
check("(a) command is the env-isolating launcher, an ABSOLUTE node path", typeof pw?.command === "string" && path.isAbsolute(pw.command) && pw.command === process.execPath);
const pwUnwrapped = unwrapLauncherMount(pw);
check("(a) the mount is routed through the env-isolating launcher", !!pwUnwrapped);
check("(a) the REAL (unwrapped) command is an ABSOLUTE node path", typeof pwUnwrapped?.realCommand === "string" && path.isAbsolute(pwUnwrapped.realCommand));
check("(a) the REAL args[0] is an ABSOLUTE path to the @playwright/mcp cli.js",
  Array.isArray(pwUnwrapped?.realArgs) && path.isAbsolute(pwUnwrapped.realArgs[0]) && pwUnwrapped.realArgs[0].endsWith("cli.js"));
check("(a) the resolved cli.js exists on disk (pinned daemon dependency)", fs.existsSync(pwUnwrapped.realArgs[0]));
check("(a) headless + isolated flags are passed (unattended, per-worker isolation)",
  pwUnwrapped.realArgs.includes("--headless") && pwUnwrapped.realArgs.includes("--isolated"));
// playwrightMcpServer(dir) (the exported builder) agrees with what buildMcpServers embedded — and
// buildMcpServers wires the per-session scratch dir, so the no-output-dir builder is NOT equal. Card
// fafae623, Code Review round 1 item 3: playwrightMcpServer returns the RAW (unwrapped) mount now — env-
// isolation wrapping moved to buildMcpServers' own chokepoint loop — so the comparison is against the
// UNWRAPPED form of what buildMcpServers actually embedded, not a byte-identical object compare.
const rawPlaywright = playwrightMcpServer(sessionScratchDir("s1"));
check("(a) playwrightMcpServer(scratchDir) returns the same command/args buildMcpServers wraps (modulo the chokepoint's wrap+LOOM_MCP_TOKEN blank)",
  pwUnwrapped.realCommand === rawPlaywright.command && JSON.stringify(pwUnwrapped.realArgs) === JSON.stringify(rawPlaywright.args));
check("(8d26596b) the playwright mount's env carries LOOM_MCP_TOKEN blanked to the empty string", pw.env?.[MCP_TOKEN_ENV_VAR] === "");

// ===================== screenshot output defaults OUTSIDE the repo working tree (card 2218530e) =====================
// The footgun: with no --output-dir, the Playwright MCP defaults captures to `<cwd>/.playwright-mcp`,
// and cwd IS the project repo root — a stray-PNG-commit risk in a self-hosting repo. buildMcpServers
// must wire --output-dir to a repo-EXTERNAL per-session scratch dir.
const oi = pwUnwrapped.realArgs.indexOf("--output-dir");
check("(out) the spawn passes --output-dir", oi !== -1);
const outDir = pwUnwrapped.realArgs[oi + 1];
check("(out) --output-dir is an ABSOLUTE path", typeof outDir === "string" && path.isAbsolute(outDir));
check("(out) --output-dir is the per-session scratch dir (deterministic, under LOOM_HOME)",
  outDir === sessionScratchDir("s1"));
check("(out) the scratch dir lives under LOOM_HOME/tmp (repo-external, daemon-owned)",
  outDir.startsWith(path.join(tmpHome, "tmp")));
// An EXPLICIT caller-provided output dir is honored verbatim (the seam still threads a chosen path) —
// and an absolute screenshot FILENAME bypasses --output-dir via playwright-core's path.resolve, so an
// explicit caller path always lands where asked.
// Card fafae623, Code Review round 1 item 3: playwrightMcpServer is called DIRECTLY here (not through
// buildMcpServers), so it returns the RAW (unwrapped) mount — check .args directly, no unwrap needed.
const explicit = path.join(tmpHome, "explicit-shots");
const explicitArgs = playwrightMcpServer(explicit).args;
check("(out) an explicit output dir passed to playwrightMcpServer is honored verbatim",
  explicitArgs.includes("--output-dir") && explicitArgs[explicitArgs.indexOf("--output-dir") + 1] === explicit);
// omitting the dir ⇒ NO --output-dir flag (byte-identical to the pre-output-dir spawn shape).
check("(out) playwrightMcpServer() with no dir omits --output-dir (additive)",
  !playwrightMcpServer().args.includes("--output-dir"));

// a plain (role-null) browser session still gets the server (browser is orthogonal to role).
const plainBrowser = buildMcpServers({ sessionId: "s2", port: 4317, browserTesting: true });
check("(a) browserTesting works for a role-null session too (orthogonal to role)",
  "playwright" in plainBrowser && !("loom-orchestration" in plainBrowser));

// ===================== (env) LOOM_SCRATCH_DIR — every session's scratch pointer, not just browser (card 5d8888b6) =====================
// @playwright/mcp's checkFile guard only allows a write inside --output-dir or cwd; the agent's generic
// harness scratchpad is neither, so a browser-testing session needs LOOM_SCRATCH_DIR telling it exactly
// where --output-dir points (sessionScratchDir). scratchDirEnv is now UNCONDITIONAL (widened from the
// original browser-testing-only gate) — every OTHER session gets the same pointer too, for a repo-external
// place to stage a throwaway file (e.g. Python/document-conversion tooling).
const scratchOn = scratchDirEnv("s1");
check("(env) browserTesting spawn: LOOM_SCRATCH_DIR is present and equals sessionScratchDir(sessionId)",
  scratchOn.LOOM_SCRATCH_DIR === sessionScratchDir("s1"));
check("(env) browserTesting spawn: LOOM_SCRATCH_DIR equals the Playwright --output-dir (same allowed root)",
  scratchOn.LOOM_SCRATCH_DIR === pwUnwrapped.realArgs[pwUnwrapped.realArgs.indexOf("--output-dir") + 1]);
// THE ARM THAT COULD ACTUALLY DISCRIMINATE THE FIX: a plain (non-browser) session — a browser spawn would
// have passed this check before AND after the fix, so it proves nothing about the widening on its own.
check("(env) plain (non-browser) spawn: LOOM_SCRATCH_DIR IS present (widened — no longer browser-only)",
  scratchDirEnv("s2").LOOM_SCRATCH_DIR === sessionScratchDir("s2"));
check("(env) NOT gated on any mcp-config shape any more — sessionId alone determines the value",
  JSON.stringify(scratchDirEnv("s1")) === JSON.stringify(scratchOn));

// ===================== (env) LOOM_PROJECT_WORK_DIR — every session's PROJECT work dir pointer (card 5eace211) =====================
// Mirrors the LOOM_SCRATCH_DIR block above exactly: projectWorkDirEnv is PURE (no disk I/O — the real
// mkdir/marker-refresh is ensureProjectWorkDir, called separately at the one spawn chokepoint), and the
// value it returns is scoped to the PROJECT id, never the session id.
const projEnv = projectWorkDirEnv("project-x");
check("(env) projectWorkDirEnv: LOOM_PROJECT_WORK_DIR is present and equals projectWorkDir(projectId)",
  projEnv.LOOM_PROJECT_WORK_DIR === projectWorkDir("project-x"));
check("(env) projectWorkDirEnv is scoped to PROJECT id, not session id — a different session, same project, gets the SAME dir",
  JSON.stringify(projectWorkDirEnv("project-x")) === JSON.stringify(projEnv));
check("(env) a DIFFERENT project id resolves to a DIFFERENT dir",
  projectWorkDirEnv("project-y").LOOM_PROJECT_WORK_DIR !== projEnv.LOOM_PROJECT_WORK_DIR);
check("(env) projectWorkDirEnv never creates the dir on disk (pure — mirrors scratchDirEnv's own purity)",
  !fs.existsSync(projEnv.LOOM_PROJECT_WORK_DIR));

// ===================== --output-dir is ALWAYS scratch, never the vault (card 61ab62e3) =====================
// buildMcpServers no longer accepts (or consults) a vaultPath — an unrecognized property passed alongside
// a real call is simply ignored by a plain JS object, so this also proves an accidental vaultPath on the
// call site can't resurrect the old vault-littering behavior.
const vault = path.join(tmpHome, "the-vault");
const withVault = buildMcpServers({ sessionId: "s1", port: 4317, role: "worker", browserTesting: true, vaultPath: vault });
const withVaultUnwrapped = unwrapLauncherMount(withVault.playwright);
const vaultOutDir = withVaultUnwrapped.realArgs[withVaultUnwrapped.realArgs.indexOf("--output-dir") + 1];
check("(vault) a vaultPath property on the call is IGNORED — --output-dir is still the scratch dir",
  vaultOutDir === sessionScratchDir("s1"));
check("(vault) --output-dir is an ABSOLUTE path", path.isAbsolute(vaultOutDir));
// with vs without a (now-ignored) vaultPath: the mcp-config is fully byte-identical.
const noVault = buildMcpServers({ sessionId: "s1", port: 4317, role: "worker", browserTesting: true });
check("(vault) a vaultPath property changes NOTHING in the mcp-config",
  JSON.stringify(withVault) === JSON.stringify(noVault));

// ===================== security hardening (card 7159466a): browser_run_code_unsafe is structurally
// unreachable — the whole-server 'mcp__playwright' --allowedTools wildcard would otherwise grant it
// too, so disallowedToolsForSpawn must union it into --disallowedTools whenever the Playwright MCP is
// actually mounted =====================
check("(PLAYWRIGHT_DISALLOWED_TOOLS) carries exactly the one RCE-equivalent tool name",
  PLAYWRIGHT_DISALLOWED_TOOLS.length === 1 && PLAYWRIGHT_DISALLOWED_TOOLS[0] === "mcp__playwright__browser_run_code_unsafe");

check("(disallow) playwrightMounted=false ⇒ disallowedToolsForSpawn does NOT include browser_run_code_unsafe",
  !disallowedToolsForSpawn("worker", false, false, false).includes("mcp__playwright__browser_run_code_unsafe"));
check("(disallow) playwrightMounted=true ⇒ disallowedToolsForSpawn INCLUDES browser_run_code_unsafe",
  disallowedToolsForSpawn("worker", false, false, true).includes("mcp__playwright__browser_run_code_unsafe"));
check("(disallow) playwrightMounted=true still keeps the role's own disallow list (union, not replace)",
  ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"].every((t) => disallowedToolsForSpawn("worker", false, false, true).includes(t)));
check("(disallow) all three flags off ⇒ byte-identical to disallowedToolsForSpawn(role) alone",
  JSON.stringify(disallowedToolsForSpawn("worker", false, false, false)) === JSON.stringify(disallowedToolsForSpawn("worker")));

// end-to-end through buildSpawnArgs: browser_run_code_unsafe actually lands in --disallowedTools argv
// when playwright is mounted, and is absent when it isn't — proving the flag is emitted, not just the array.
{
  const mcpNoPw = { "loom-tasks": { type: "http", url: "http://127.0.0.1:4317/mcp/s1" } };
  const mcpWithPw = { ...mcpNoPw, playwright: on.playwright };
  const argsWithout = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers: mcpNoPw, startupPrompt: "GO", disallowedTools: disallowedToolsForSpawn("worker", false, false, !!mcpNoPw.playwright) });
  const argsWith = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers: mcpWithPw, startupPrompt: "GO", disallowedTools: disallowedToolsForSpawn("worker", false, false, !!mcpWithPw.playwright) });
  check("(e2e-disallow) playwright NOT mounted: browser_run_code_unsafe absent from argv",
    !argsWithout.includes("mcp__playwright__browser_run_code_unsafe"));
  check("(e2e-disallow) playwright MOUNTED: browser_run_code_unsafe appears in --disallowedTools argv",
    argsWith.includes("mcp__playwright__browser_run_code_unsafe"));
  const d = argsWith.indexOf("--disallowedTools");
  const strict = argsWith.indexOf("--strict-mcp-config");
  check("(e2e-disallow) --disallowedTools still precedes --strict-mcp-config (flag-ordering invariant preserved)",
    d !== -1 && strict !== -1 && d < strict);
}

// ===================== security hardening (card f1609e1a): browser_file_upload/browser_drop — the two
// default Playwright tools that take ABSOLUTE HOST FILE PATHS and read them into a page — are
// structurally unreachable ONLY for the untrusted-chat-facing "assistant" role; worker/manager rigs keep
// them (legitimate upload/drag-drop testing) =====================
check("(ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS) carries exactly the two host-file-reading tool names",
  ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS.length === 2
  && ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS.includes("mcp__playwright__browser_file_upload")
  && ASSISTANT_PLAYWRIGHT_DISALLOWED_TOOLS.includes("mcp__playwright__browser_drop"));

check("(disallow-assistant) role=assistant + playwrightMounted=true ⇒ file_upload/drop are disallowed",
  ["mcp__playwright__browser_file_upload", "mcp__playwright__browser_drop"]
    .every((t) => disallowedToolsForSpawn("assistant", false, false, true).includes(t)));
check("(disallow-assistant) role=assistant + playwrightMounted=true ⇒ run_code_unsafe STILL disallowed too (union, not replace)",
  disallowedToolsForSpawn("assistant", false, false, true).includes("mcp__playwright__browser_run_code_unsafe"));
check("(disallow-assistant) role=assistant + playwrightMounted=false ⇒ file_upload/drop NOT disallowed (nothing to guard — Playwright isn't mounted)",
  !["mcp__playwright__browser_file_upload", "mcp__playwright__browser_drop"]
    .some((t) => disallowedToolsForSpawn("assistant", false, false, false).includes(t)));
check("(disallow-worker) role=worker + playwrightMounted=true ⇒ file_upload/drop are NOT disallowed (QA/Web-Designer upload testing preserved)",
  !["mcp__playwright__browser_file_upload", "mcp__playwright__browser_drop"]
    .some((t) => disallowedToolsForSpawn("worker", false, false, true).includes(t)));
check("(disallow-worker) role=worker + playwrightMounted=true ⇒ run_code_unsafe is STILL disallowed (that one applies to every role)",
  disallowedToolsForSpawn("worker", false, false, true).includes("mcp__playwright__browser_run_code_unsafe"));
check("(disallow-assistant) all flags off ⇒ byte-identical to disallowedToolsForSpawn(role) alone",
  JSON.stringify(disallowedToolsForSpawn("assistant", false, false, false)) === JSON.stringify(disallowedToolsForSpawn("assistant")));

// end-to-end through buildSpawnArgs: file_upload/drop actually land in --disallowedTools argv for the
// assistant role when playwright is mounted, and are absent for the worker role under the same mount.
{
  const mcpWithPw2 = { "loom-tasks": { type: "http", url: "http://127.0.0.1:4317/mcp/s1" }, playwright: on.playwright };
  const argsAssistant = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers: mcpWithPw2, startupPrompt: "GO", disallowedTools: disallowedToolsForSpawn("assistant", false, false, !!mcpWithPw2.playwright) });
  const argsWorker = buildSpawnArgs({ settingsPath: "S", mode: "acceptEdits", mcpServers: mcpWithPw2, startupPrompt: "GO", disallowedTools: disallowedToolsForSpawn("worker", false, false, !!mcpWithPw2.playwright) });
  check("(e2e-disallow-assistant) assistant role, playwright MOUNTED: file_upload/drop appear in --disallowedTools argv",
    argsAssistant.includes("mcp__playwright__browser_file_upload") && argsAssistant.includes("mcp__playwright__browser_drop"));
  check("(e2e-disallow-assistant) worker role, SAME playwright mount: file_upload/drop absent from --disallowedTools argv",
    !argsWorker.includes("mcp__playwright__browser_file_upload") && !argsWorker.includes("mcp__playwright__browser_drop"));
}

// ===================== REAL createPty() chokepoint (card c1575ee7): pin the ACTUAL call site's
// `!!mcpServers.playwright` threading into disallowedToolsForSpawn, not just the pure-function/
// buildSpawnArgs checks above (both already proven correct, but neither ever executes the real
// `createPty` method body, so a mutant at the call site itself — e.g. a literal `false` in place of
// `!!mcpServers.playwright` — is INVISIBLE to the checks above). Mirrors
// image-gen-disallow-createpty-chokepoint.mjs's own technique: drive the REAL (unsubclassed)
// `PtyHost.createPty()` end to end against a fixture CLI substituted via `LOOM_CLAUDE_BIN` — never the
// real claude, so no real spawn hazard. WINDOWS-ONLY (.cmd wrapper) — runs only when the fixture can be
// built; on a platform where it can't, this section is skipped (checks above still cover every platform).
// =====================
{
  const pwFixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "env-dump-cli.mjs");
  const pwWrapperPath = path.join(tmpHome, "fake-claude-pw.cmd");
  const pwEvents = { onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onBusy() {}, onExit() {} };

  /** Drives the REAL createPty() to a real spawned fixture child; returns the captured argv array. */
  async function spawnPwAndCaptureArgv(sessionId, { role, browserTesting }) {
    const host = new PtyHost(pwEvents);
    const spawnCwd = fs.mkdtempSync(path.join(tmpHome, `cwd-${sessionId}-`));
    const argvOutputFile = path.join(tmpHome, `argv-${sessionId}.json`);
    const envOutputFile = path.join(tmpHome, `env-${sessionId}.json`);
    const opts = {
      sessionId, cwd: spawnCwd, role, browserTesting,
      permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
      geometry: { cols: 120, rows: 40 },
      sessionEnv: { FIXTURE_ENV_OUTPUT_FILE: envOutputFile, FIXTURE_ARGV_OUTPUT_FILE: argvOutputFile },
    };
    // Card 725bd13b: pass an mcpToken, as every real spawn does (file-form `--mcp-config`); the token-less
    // inline JSON contains `"`, which the preflight refuses on this `.cmd` wrapper bin.
    const pty = host.createPty(opts, undefined, "test-mcp-token");
    try {
      await waitUntil(() => fs.existsSync(argvOutputFile), { label: `${sessionId} fixture's argv dump file to appear` });
      return JSON.parse(fs.readFileSync(argvOutputFile, "utf8"));
    } finally {
      try { pty.kill(); } catch { /* best-effort */ }
    }
  }

  if (process.platform !== "win32") {
    console.log("WARN  SKIP  (chokepoint) REAL createPty() Playwright disallow chokepoint — the .cmd-wrapper fixture mechanism is Windows-only (mirrors image-gen-disallow-createpty-chokepoint.mjs's own accepted POSIX gap); the pure disallowedToolsForSpawn/buildSpawnArgs checks above stay covered on every platform.");
  } else {
    fs.writeFileSync(pwWrapperPath, `@"${process.execPath}" "${pwFixturePath}" %*\r\n`);
    const prevClaudeBin = process.env.LOOM_CLAUDE_BIN;
    process.env.LOOM_CLAUDE_BIN = pwWrapperPath;
    try {
      ensureDirs();
      const argvOn = await spawnPwAndCaptureArgv("pw-chokepoint-on", { role: "worker", browserTesting: true });
      check("(chokepoint) REAL createPty argv includes browser_run_code_unsafe in --disallowedTools when browserTesting=true",
        argvOn.includes("mcp__playwright__browser_run_code_unsafe"));
      const argvOff = await spawnPwAndCaptureArgv("pw-chokepoint-off", { role: "worker", browserTesting: false });
      check("(chokepoint) REAL createPty argv does NOT include browser_run_code_unsafe when browserTesting=false (byte-identical-off on the real path)",
        !argvOff.includes("mcp__playwright__browser_run_code_unsafe"));
    } finally {
      if (prevClaudeBin === undefined) delete process.env.LOOM_CLAUDE_BIN; else process.env.LOOM_CLAUDE_BIN = prevClaudeBin;
    }
  }
}

// ===================== end-to-end threading through SessionService (seam-captured opts) =====================
// --- a real temp git repo so spawnWorker's createWorktree (real git) has a HEAD to branch off ---
const repo = path.join(os.tmpdir(), `loom-bt-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# browser-testing-spawn test\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=bt@loom -c user.name=bt");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "pP", name: "P", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
// THE browser-capable profile (mirrors the bundled QA Tester) + a plain worker profile.
db.insertProfile({ id: "profQA", name: "QA Tester", role: "worker", description: "qa rig", allowDelta: [], skills: null, model: null, icon: "🧪", browserTesting: true });
db.insertProfile({ id: "profDev", name: "Dev", role: "worker", description: "dev rig", allowDelta: [], skills: null, model: null, icon: null });
db.insertAgent({ id: "agentQA", projectId: "pP", name: "QA", startupPrompt: "QA_PROMPT", position: 0, profileId: "profQA" });
db.insertAgent({ id: "agentPlain", projectId: "pP", name: "Plain", startupPrompt: "PLAIN_PROMPT", position: 1, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pP", name: "Dev", startupPrompt: "DEV_PROMPT", position: 2, profileId: "profDev" });
// A live manager (plain-role session is fine) to drive spawnWorker.
db.insertSession({ id: "mgr1", projectId: "pP", agentId: "agentPlain", engineSessionId: null, title: null,
  cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
// worker_spawn now validates taskId (PL finding #1): the success-case spawns need real, non-terminal tasks.
const tW1 = "11111111-1111-4111-8111-111111111111", tW2 = "22222222-2222-4222-8222-222222222222";
for (const id of [tW1, tW2])
  db.insertTask({ id, projectId: "pP", title: "t", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

// roundtrip: the profile's flag persists through the DB
check("(roundtrip) QA profile persists browserTesting=true", db.getProfile("profQA").browserTesting === true);
check("(roundtrip) Dev profile defaults browserTesting=false", db.getProfile("profDev").browserTesting === false);

class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.capture = []; }
  createPty(opts) { this.capture.push(opts); return super.createPty(opts); }
  // resume()'s already-live short-circuit consults pty.isAlive: this capture seam drives NO live OS pty,
  // so report not-live — the test resumes a (notionally stopped) session to inspect its resume spawn args.
  isAlive() { return false; }
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new SeamHost(events);
const svc = new SessionService(db, host, new OrchestrationControl());
const optsFor = (sid) => host.capture.find((o) => o.sessionId === sid);

let workerWorktree = null;
try {
  // startNew on a QA-profile agent → browserTesting threads to spawn opts + the persisted row.
  const sQA = svc.startNew("agentQA");
  const oQA = optsFor(sQA.id);
  check("(e2e) QA agent: spawn opts.browserTesting === true", oQA?.browserTesting === true);
  check("(e2e) QA agent: returned session.browserTesting === true", sQA.browserTesting === true);
  check("(e2e) QA agent: DB persists browser_testing=1 (pins it for respawns)", db.getSession(sQA.id).browserTesting === true);
  const qaMcp = buildMcpServers({ sessionId: sQA.id, port: 4317, role: oQA.role, browserTesting: oQA.browserTesting });
  check("(e2e) QA agent: the spawn's mcp-config includes the playwright server", "playwright" in qaMcp);
  // DoD: the resolved default capture output dir is OUTSIDE the project repo working tree (repoPath).
  const qaArgs = unwrapLauncherMount(qaMcp.playwright).realArgs;
  const qaOut = qaArgs[qaArgs.indexOf("--output-dir") + 1];
  const rel = path.relative(repo, qaOut);
  check("(e2e) QA agent: default screenshot output dir is OUTSIDE repoPath (no stray-PNG-in-repo)",
    path.isAbsolute(qaOut) && (rel.startsWith("..") || path.isAbsolute(rel)));

  // startNew on a plain agent → false, byte-identical (no browser).
  const sPlain = svc.startNew("agentPlain");
  const oPlain = optsFor(sPlain.id);
  check("(e2e) plain agent: spawn opts.browserTesting is falsy", !oPlain?.browserTesting);
  check("(e2e) plain agent: DB persists browser_testing=0", db.getSession(sPlain.id).browserTesting === false);

  // RESUME the QA session → the browser capability is re-passed (carried from the pinned row), exactly
  // like role. Give it an engine id + a sandboxed transcript so resume()'s resumability check passes.
  const engId = "11111111-2222-3333-4444-555555555555";
  db.setEngineSessionId(sQA.id, engId);
  const tpath = engineTranscriptPath(repo, engId);
  fs.mkdirSync(path.dirname(tpath), { recursive: true });
  fs.writeFileSync(tpath, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
  host.capture.length = 0; // isolate the resume's captured opts
  svc.resume(sQA.id);
  const oResume = optsFor(sQA.id);
  check("(e2e) RESUME re-passes browserTesting=true (a resumed browser-worker keeps its browser)",
    oResume?.browserTesting === true);

  // spawnWorker pointed at the QA agent → resolves browserTesting from THAT agent's profile.
  const wQA = await svc.spawnWorker("mgr1", { taskId: tW1, agentId: "agentQA", kickoffPrompt: "GO" });
  workerWorktree = wQA.worktreePath;
  const oWQA = optsFor(wQA.id);
  check("(e2e) spawnWorker(QA agent): spawn opts.browserTesting === true", oWQA?.browserTesting === true);
  check("(e2e) spawnWorker(QA agent): role is still worker (browser is orthogonal)", oWQA?.role === "worker");
  check("(e2e) spawnWorker(QA agent): DB row persists browser_testing=1", db.getSession(wQA.id).browserTesting === true);

  // spawnWorker pointed at a plain worker (Dev profile, no flag) → false, byte-identical.
  const wDev = await svc.spawnWorker("mgr1", { taskId: tW2, agentId: "agentDev", kickoffPrompt: "GO" });
  const oWDev = optsFor(wDev.id);
  check("(e2e) spawnWorker(Dev agent): browserTesting is falsy (no browser)", !oWDev?.browserTesting);
  check("(e2e) spawnWorker(Dev agent): DB row browser_testing=0", db.getSession(wDev.id).browserTesting === false);
  // (createWorktree made a 2nd worktree; clean both up below via the repo's worktree prune.)
  workerWorktree = [workerWorktree, wDev.worktreePath];
} finally {
  try {
    const { removeWorktree } = await import("../dist/git/worktrees.js");
    for (const wt of [].concat(workerWorktree).filter(Boolean)) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  } catch { /* best-effort */ }
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — opt-in worker browser: resolveProfile backstops/passes browserTesting; the Playwright stdio MCP is injected iff browserTesting (absolute paths, headless+isolated, byte-identical off); LOOM_SCRATCH_DIR mirrors the Playwright --output-dir for a browser spawn AND is present for every OTHER spawn too (widened, card 5d8888b6); the flag threads through startNew/resume/spawnWorker + the persisted row; browser_run_code_unsafe (RCE-equivalent) is unioned into --disallowedTools whenever Playwright mounts, byte-identical off; file_upload/drop (host-file-reading exfil primitive) are unioned into --disallowedTools ONLY for the assistant role when Playwright mounts, leaving worker/manager rigs byte-identical (upload/drag-drop testing preserved) — claude-free, network-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
