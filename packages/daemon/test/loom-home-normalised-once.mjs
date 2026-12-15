// LOOM_HOME is normalised ONCE (lexical path.resolve) at paths.ts, so every consumer agrees on one directory.
// Before: `<x>/link/../.loom` left DB_PATH & co (path.join, lexical) on `<x>/.loom` while LOOM_HOME_REAL (deny roots),
// the attachment refusal key and mkdirSync(LOOM_HOME) resolved the RAW string PHYSICALLY (`<x>/target/.loom`), so the
// Edit-deny / attachment protections failed open. The agent-session ambiguity refusal must STILL see the raw spelling.
// @decision 35dfb0af — normalise at the source; every refusal keeps reading LOOM_HOME_RAW, never the folded value.
//
// Hermetic: own temp dirs, probe children import dist/ modules only, no daemon boot. The symlink part is POSIX-only
// (SKIP-gated on win32); the lexical / final-segment-dot cases run everywhere.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import "./_guard.mjs";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lhno-");
requireHermeticEnv();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const root = fs.realpathSync.native(mkdtempManaged("lhno-"));
const sandboxHome = path.join(root, "sandbox-home");
fs.mkdirSync(sandboxHome);
const distUrl = (rel) => JSON.stringify(new URL(`../dist/${rel}`, import.meta.url).href);

// One child per spelling: prints everything the consumers derive from LOOM_HOME.
function probe(loomHome) {
  const code = `
    const p = await import(${distUrl("paths.js")});
    const d = await import(${distUrl("pty/loom-home-deny.js")});
    const a = await import(${distUrl("mcp/attachments.js")});
    const res = await a.resolveAttachmentPath(
      { id: "p1", repoPath: process.env.PROBE_REPO_PATH, vaultPath: "", repos: [] },
      process.env.PROBE_ATTACH_PATH,
    );
    process.stdout.write(JSON.stringify({
      raw: p.LOOM_HOME_RAW, home: p.LOOM_HOME, db: p.DB_PATH, worktrees: p.WORKTREES_DIR, work: p.PROJECTS_WORK_ROOT,
      real: d.LOOM_HOME_REAL, attach: res,
    }));`;
  const env = {
    ...process.env, LOOM_HOME: loomHome, HOME: sandboxHome, USERPROFILE: sandboxHome,
    PROBE_REPO_PATH: path.dirname(path.resolve(loomHome)), PROBE_ATTACH_PATH: path.join(path.resolve(loomHome), "secret.key"),
  };
  for (const k of ["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR", "LOOM_DAEMON_HOME", "LOOM_PROJECT_WORK_ROOT"]) delete env[k];
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8", timeout: 90_000 });
  if (r.status !== 0) { console.log(`probe failed for ${loomHome}: ${r.stderr}`); return null; }
  return JSON.parse(r.stdout);
}
const norm = (p) => p.replace(/\\/g, "/");
const hasDotDot = (p) => norm(p).split("/").includes("..");

// ── (1) lexical `..` + a final-segment `.` — runs on every OS
const lexHome = path.join(root, "lex");
fs.mkdirSync(path.join(lexHome, "h"), { recursive: true });
fs.writeFileSync(path.join(lexHome, "h", "secret.key"), "k");
const lexSpelled = `${lexHome}${path.sep}a${path.sep}..${path.sep}h`;
const a = probe(lexSpelled);
check("(1) LOOM_HOME is the folded absolute path", a !== null && a.home === path.join(lexHome, "h"));
check("(1) LOOM_HOME_RAW keeps the raw spelling (what the refusals read)", a !== null && a.raw === lexSpelled);
check("(1) no `..` survives in LOOM_HOME / DB_PATH", a !== null && !hasDotDot(a.home) && !hasDotDot(a.db));
check("(1) DB_PATH dir == LOOM_HOME_REAL root", a !== null && norm(fs.realpathSync.native(path.dirname(a.db))) === norm(a.real));
check("(1) the attachment refusal fires for a file under the lexical home", a !== null && a.attach.ok === false && /resolves under LOOM_HOME/.test(a.attach.error));
const dot = probe(`${path.join(lexHome, "h")}${path.sep}.`);
check("(1) final-segment `.`: WORKTREES_DIR is the proper sibling `h-worktrees`", dot !== null && dot.worktrees === path.join(lexHome, "h-worktrees"));
check("(1) final-segment `.`: PROJECTS_WORK_ROOT is the proper sibling `h-projects`", dot !== null && dot.work === path.join(lexHome, "h-projects"));
const slash = probe(`${path.join(lexHome, "h")}${path.sep}`);
check("(1) a trailing separator changes NOTHING (same worktrees dir as before the fix)", slash !== null && slash.worktrees === path.join(lexHome, "h-worktrees") && slash.home === path.join(lexHome, "h"));

// ── (2) static wiring: every refusal reads the RAW value, never the folded one (a behavioural precheck e2e would boot the daemon)
const repo = (rel) => fs.readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const idx = repo("packages/daemon/src/index.ts");
check("(2) index.ts runs the early prechecks on LOOM_HOME_RAW", /runEarlyBootPrechecks\(LOOM_HOME_RAW\)/.test(idx) && !/runEarlyBootPrechecks\(LOOM_HOME\)/.test(idx));
const cli = repo("bin/loom.mjs");
check("(2) bin/loom.mjs: every agent-session refusal reads loomHomeRaw()", (cli.match(/agentSession\w+Refusal\(\{ loomHome: loomHomeRaw\(\) \}\)/g) ?? []).length === 3 && !/agentSession\w+Refusal\(\{ loomHome: loomHome\(\) \}\)/.test(cli));
check("(2) bin/loom.mjs: loomHome() is the path.resolve'd copy", /function loomHome\(\) \{ return path\.resolve\(loomHomeRaw\(\)\); \}/.test(cli));
const sup = repo("scripts/daemon-supervisor.mjs");
check("(2) supervisor: refusal reads the raw copy, derivations read the resolved one", /agentSessionOnRealHomeRefusal\(\{ loomHome: LOOM_HOME_RAW \}\)/.test(sup) && /const LOOM_HOME = path\.resolve\(LOOM_HOME_RAW\);/.test(sup));
const stop = repo("scripts/daemon-supervisor-stop.mjs");
check("(2) supervisor-stop: refusal reads the raw copy", /agentSessionStopRefusal\(\{ loomHome: loomHomeRaw \}\)/.test(stop) && /const loomHome = path\.resolve\(loomHomeRaw\);/.test(stop));

if (process.platform === "win32") {
  console.log("SKIP  (3)/(4) symlink-then-`..` cases: POSIX symlink semantics (win32 keeps the lexical fold)");
} else {
  // ── (3) symlink-then-`..`: `link` -> target/sub, so `link/..` is `target` PHYSICALLY and `root` LEXICALLY
  const sub = path.join(root, "target", "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(root, "target", ".loom"));
  fs.writeFileSync(path.join(root, "target", ".loom", "secret.key"), "physical");
  fs.mkdirSync(path.join(root, ".loom"));
  fs.writeFileSync(path.join(root, ".loom", "secret.key"), "lexical");
  fs.symlinkSync(sub, path.join(root, "link"), "dir");
  const spelled = `${root}/link/../.loom`;
  const s = probe(spelled);
  const lexicalDir = path.join(root, ".loom");
  check("(3) LOOM_HOME is the LEXICAL dir (no `..`)", s !== null && s.home === lexicalDir && !hasDotDot(s.home));
  check("(3) DB_PATH dir == LOOM_HOME_REAL root == the lexical dir (deny roots match where the data lives)",
    s !== null && path.dirname(s.db) === lexicalDir && fs.realpathSync.native(path.dirname(s.db)) === s.real && s.real === lexicalDir);
  check("(3) the attachment refusal key covers the lexical home (a file there is refused as under LOOM_HOME)",
    s !== null && s.attach.ok === false && /resolves under LOOM_HOME/.test(s.attach.error));
  check("(3) WORKTREES_DIR / PROJECTS_WORK_ROOT are siblings of the lexical home, not `.loom/..-worktrees`", s !== null && s.worktrees === path.join(root, ".loom-worktrees") && s.work === path.join(root, ".loom-projects"));
  // The brokenness the fix removes: a home whose FINAL segment is `..` made basename() literal.
  const dd = probe(`${root}/link/..`);
  check("(3) final-segment `..` (link/..): WORKTREES_DIR is `<root>-worktrees`, never `<root>/..-worktrees`", dd !== null && dd.worktrees === `${root}-worktrees` && !dd.worktrees.includes(`${path.sep}..`));

  // ── (4) normalisation did NOT blind the agent-session refusal: it still sees the raw spelling
  const { agentSessionOnRealHomeRefusal } = await import(new URL("../../../bin/lib/agent-session-home.mjs", import.meta.url).href);
  const MARK = { LOOM_WORKTREE: "x" };
  check("(4) marker + the raw symlink-`..` spelling is REFUSED (the refusal reads LOOM_HOME_RAW)",
    typeof agentSessionOnRealHomeRefusal({ env: MARK, homeDir: path.join(root, "nowhere"), loomHome: s.raw }) === "string");
  check("(4) CONTROL: the same refusal on the FOLDED value would NOT fire (why the raw value must be passed)",
    agentSessionOnRealHomeRefusal({ env: MARK, homeDir: path.join(root, "nowhere"), loomHome: s.home }) === null);
  check("(4) no marker -> a human's own boot is unchanged", agentSessionOnRealHomeRefusal({ env: {}, homeDir: path.join(root, "nowhere"), loomHome: s.raw }) === null);
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
