// Card c62544fa — the scratch GC deletes only on certainty. Real folders, real junctions (symlinks off Windows) and
// the daemon's real removal. Errors and mid-look changes are injected into `fs.promises` for fixture paths only.
// Not covered: a session's own HOME / CODEX_HOME from the project's sessionEnv (the decision record names it).
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("scgc-doubt-");
const HOME = process.env.LOOM_HOME;
process.env.HOME = path.join(HOME, "home");
process.env.USERPROFILE = path.join(HOME, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(HOME, "cc");
process.env.CODEX_HOME = path.join(HOME, "cx");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const gc = await import("../dist/sessions/scratch-gc.js");
const claude = await import("../dist/pty/claude-transcript.js");
const codex = await import("../dist/pty/codex-transcript.js");
const { SCRATCH_ROOT_DIR } = await import("../dist/paths.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const projects = path.join(process.env.CLAUDE_CONFIG_DIR, "projects");
const sessions = path.join(process.env.CODEX_HOME, "sessions");
const archive = path.join(HOME, "codex-rollout-archive");
const away = path.join(HOME, "away");

// `hooks` maps "readdir:<path>" / "stat:<path>" / "lstat:<path>" to a function run instead of (or before) the real call: it may
// throw, return a value to answer with, or return undefined to go on to the real one.
const hooks = new Map();
for (const name of ["readdir", "stat", "lstat"]) {
  const real = fs.promises[name];
  fs.promises[name] = async function (p, ...rest) {
    const hook = hooks.get(`${name}:${path.resolve(String(p))}`);
    const answer = hook?.();
    return answer !== undefined ? answer : real.call(fs.promises, p, ...rest);
  };
}
const denied = (code) => () => { throw Object.assign(new Error(`injected ${code}`), { code }); };

const db = new Db();
db.insertProject({ id: "p", name: "P", repoPath: "/x", vaultPath: "/x", config: {}, createdAt: new Date().toISOString(), archivedAt: null });
db.insertAgent({ id: "ag", projectId: "p", name: "A", startupPrompt: "", position: 0 });
const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
let n = 0;
const uuid = (prefix) => `${prefix}0000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
/** A fresh world: empty scratch and transcript roots, one unrelated claude transcript so the listing is not empty. */
function world() {
  hooks.clear();
  for (const d of [SCRATCH_ROOT_DIR, projects, sessions, archive, away]) fs.rmSync(d, { recursive: true, force: true });
  for (const d of [SCRATCH_ROOT_DIR, path.join(projects, "other"), sessions, away]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projects, "other", `${uuid("c")}.jsonl`), "{}");
}
/** An exited, long-idle session with a scratch dir. */
function session(harness, prefix = "a") {
  const id = uuid(prefix);
  const engine = uuid("e");
  db.insertSession({ id, projectId: "p", agentId: "ag", engineSessionId: engine, title: null, cwd: "/x", processState: "exited", resumability: "resumable", busy: false, createdAt: old, lastActivity: old, lastError: null, role: "worker", parentSessionId: null, ...(harness === "codex" ? { harness } : {}) });
  fs.mkdirSync(path.join(SCRATCH_ROOT_DIR, id), { recursive: true });
  return { id, engine, kept: () => fs.existsSync(path.join(SCRATCH_ROOT_DIR, id)) };
}
const rollout = (dir, engine) => fs.writeFileSync(path.join(dir, `rollout-2026-01-01T00-00-00-${engine}.jsonl`), "{}\n");
const sweep = (deps = {}) => gc.sweepUnresumableScratchDirs(db, deps);

// ── 1. a project folder that is a link whose target is away ──
{
  world();
  const s = session("claude");
  const gone = session("claude");
  const target = path.join(away, "moved");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, `${s.engine}.jsonl`), "{}");
  fs.symlinkSync(target, path.join(projects, "linked"), "junction");
  let r = await sweep();
  check("(1) control: with the target there, its transcript keeps the dir and a gone one goes", s.kept() && !gone.kept());
  const gone2 = session("claude");
  fs.renameSync(target, `${target}-unplugged`);
  r = await sweep();
  check(`(1) target away: the listing is an error, nothing claude goes (${r.transcriptArmSkipped})`, s.kept() && gone2.kept() && typeof r.transcriptArmSkipped === "string");
  check(`(1) target away: the second look says unknown (${await claude.lookForClaudeTranscript(s.engine)})`, (await claude.lookForClaudeTranscript(s.engine)) === "unknown");
}

// ── 1b. the same for a codex year, month or day folder ──
for (const [level, parts] of [["year", ["2026"]], ["month", ["2026", "01"]], ["day", ["2026", "01", "01"]]]) {
  world();
  const s = session("codex");
  const day = path.join(sessions, "2026", "01", "01");
  fs.mkdirSync(day, { recursive: true });
  rollout(day, s.engine);
  const at = path.join(sessions, ...parts);
  const target = path.join(away, level);
  fs.renameSync(at, target);
  fs.symlinkSync(target, at, "junction");
  check(`(1b) control: a linked ${level} folder is read through`, (await codex.lookForCodexRollout(s.engine)) === "present");
  fs.renameSync(target, `${target}-unplugged`);
  const look = await codex.lookForCodexRollout(s.engine);
  await sweep();
  check(`(1b) linked ${level} folder, target away: unknown (${look}) and the dir is kept`, look === "unknown" && s.kept());
}

// ── 2. the row changes during the second look ──
for (const [label, change] of [
  ["a new engine id", (s) => db.setEngineSessionId(s.id, uuid("e"))],
  ["activity inside the grace", (s) => db.db.prepare("UPDATE sessions SET last_activity = ? WHERE id = ?").run(new Date().toISOString(), s.id)],
  ["gone live", (s) => db.setProcessState(s.id, "live")],
]) {
  world();
  const s = session("claude");
  let ran = false;
  // A db write may refresh last_activity, and then the grace re-check would cover for the one under test.
  const age = () => db.db.prepare("UPDATE sessions SET last_activity = ? WHERE id = ?").run(old, s.id);
  hooks.set(`stat:${path.join(projects, "other", `${s.engine}.jsonl`)}`, () => { ran = true; change(s); if (!label.startsWith("activity")) age(); return undefined; });
  await sweep();
  check(`(2) ${label} during the look: the dir is kept`, ran && s.kept());
}

// ── 3. a root that lists fine and holds no transcript at all ──
{
  world();
  fs.rmSync(path.join(projects, "other"), { recursive: true, force: true });
  const s = session("claude");
  const c = session("codex");
  const r = await sweep();
  check(`(3) an empty projects root is doubt (${r.transcriptArmSkipped})`, s.kept() && r.transcriptArmSkipped === "EMPTY");
  check("(3) and does not stop a codex row", !c.kept());
}

// ── 4 + 5. a failed claude listing: codex goes on; the outcome keeps the last transcript-arm result ──
{
  world();
  const s = session("claude");
  const c = session("codex");
  hooks.set(`readdir:${projects}`, denied("EACCES"));
  await gc.runBootScratchGcSweep(db, {});
  check("(4) the claude row is kept and the codex row with no rollout goes", s.kept() && !c.kept());
  await gc.runBootScratchGcSweep(db, { skipTranscriptArm: true });
  const o = gc.getBootScratchGcSweepOutcome();
  check(`(5) a pass that skips the arm keeps the last result (${o.transcriptArmSkipped}, keptOnDoubt=${o.keptOnDoubt})`, o.transcriptArmSkipped === "EACCES" && o.keptOnDoubt === 0);
}

// ── 6. doubtful rows do not use up the cap ──
{
  world();
  const doubtful = [session("claude", "0"), session("claude", "0"), session("claude", "0")];
  const real = session("claude", "f");
  for (const s of doubtful) hooks.set(`stat:${path.join(projects, "other", `${s.engine}.jsonl`)}`, denied("EBUSY"));
  const r = await sweep({ maxDirs: 3 });
  check(`(6) the row behind three doubtful ones is removed under cap 3 (keptOnDoubt=${r.keptOnDoubt}, deferred=${r.deferredByCap})`, !real.kept() && doubtful.every((s) => s.kept()) && r.keptOnDoubt === 3 && r.deferredByCap === 0);
  const more = [session("claude"), session("claude"), session("claude"), session("claude")];
  hooks.clear();
  for (const s of doubtful) hooks.set(`stat:${path.join(projects, "other", `${s.engine}.jsonl`)}`, denied("EBUSY"));
  const capped = await sweep({ maxDirs: 3 });
  check(`(6) and the cap still holds (${capped.reaped.length} removed, ${capped.deferredByCap} deferred)`, capped.reaped.length === 3 && capped.deferredByCap === 1 && more.filter((s) => s.kept()).length === 1);
}

// ── 7. rows nothing else pins ──
{
  world();
  const s = session("claude");
  let reads = 0;
  hooks.set(`readdir:${projects}`, () => { if (++reads === 2) denied("EIO")(); return undefined; });
  const look = await claude.lookForClaudeTranscript(s.engine);
  check(`(7) a root that fails right after the look is unknown, not absent (${look}, reads=${reads})`, look === "unknown" && reads === 2);
}
{
  world();
  const c = session("codex");
  fs.rmSync(sessions, { recursive: true, force: true });
  await sweep();
  check("(7) an absent codex root keeps a codex row", c.kept() && (await codex.lookForCodexRollout(c.engine)) === "unknown");
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(archive, { recursive: true });
  hooks.set(`readdir:${archive}`, denied("EACCES"));
  await sweep();
  check("(7) so does an archive root that cannot be read", c.kept() && (await codex.lookForCodexRollout(c.engine)) === "unknown");
}
{
  world();
  const s = session("claude");
  fs.writeFileSync(path.join(projects, "other", `${s.engine}.jsonl`), "{}");
  let listed = 0;
  hooks.set(`readdir:${path.join(projects, "other")}`, () => (++listed === 1 ? ["unrelated.jsonl"] : undefined));
  await sweep();
  check("(7) a transcript the listing missed is found by the second look", listed >= 1 && s.kept());
}

// ── 8. the report and the pass summary say the doubt too ──
{
  world();
  fs.rmSync(path.join(projects, "other"), { recursive: true, force: true });
  const s = session("claude");
  const { refreshScratchLargestDirs } = await import("../dist/sessions/scratch-largest-dirs.js");
  const report = await refreshScratchLargestDirs(db, 10);
  check(`(8) on a root with no transcript the report says unknown (${report.entries[0]?.resumability})`, report.entries[0]?.resumability === "unknown");
  const { runSessionFilesGcPass } = await import("../dist/sessions/session-files-gc.js");
  const lines = [];
  const summary = await runSessionFilesGcPass(db, { retentionDays: 0, protectedIds: new Set(), isPtyAlive: () => false, includeTranscriptArm: true, log: (l) => lines.push(String(l)) });
  check(`(8) the pass summary carries both (${summary.scratch?.keptOnDoubt}, ${summary.scratch?.transcriptArmSkipped})`, s.kept() && summary.scratch?.keptOnDoubt === 0 && summary.scratch?.transcriptArmSkipped === "EMPTY");
  check("(8) and so does its one line", lines.some((l) => l.includes("kept-on-doubt=0") && l.includes("transcript-arm-skipped=EMPTY")));
}

// ── 9. entries that are still there but cannot be looked into ──
{
  const { holdsNothing } = await import("../dist/pty/listed-entry.js");
  const doubt = async (label, s, expectArm = true) => {
    const r = await sweep();
    const look = await claude.lookForClaudeTranscript(s.engine);
    check(`(9) ${label}: listing error (${r.transcriptArmSkipped}), look ${look}, dir kept`, (!expectArm || typeof r.transcriptArmSkipped === "string") && look === "unknown" && s.kept());
  };
  world();
  let s = session("claude");
  const entry = path.join(projects, "p1");
  fs.mkdirSync(entry);
  hooks.set(`readdir:${entry}`, denied("ENOENT"));
  hooks.set(`lstat:${entry}`, denied("EACCES"));
  hooks.set(`stat:${path.join(entry, `${s.engine}.jsonl`)}`, denied("ENOENT"));
  check("(9) an lstat that fails with anything but ENOENT is not \"holds nothing\"", (await holdsNothing(entry)) === false);
  await doubt("lstat fails (EACCES)", s);

  world();
  s = session("claude");
  const a = path.join(projects, "loopA");
  const b = path.join(away, "loopB");
  fs.symlinkSync(b, a, "junction");
  fs.symlinkSync(a, b, "junction");
  await doubt("a loop of links", s);

  world();
  s = session("claude");
  const file = path.join(away, "a-file");
  fs.writeFileSync(file, "x");
  fs.symlinkSync(file, path.join(projects, "to-a-file"), "junction");
  check("(9) a link to a plain file is not a plain file", (await holdsNothing(path.join(projects, "to-a-file"))) === false);
  await doubt("a link to a plain file", s);
}

db.close();
if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall scratch-gc-doubt checks passed");
process.exit(0);
