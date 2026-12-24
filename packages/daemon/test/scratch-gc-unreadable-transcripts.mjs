// Card c62544fa — UNREADABLE IS NOT GONE. The scratch GC's transcript arm deletes a session's scratch dir when its
// transcript is gone, so a listing that failed (EACCES, EBUSY, EMFILE, a drive that is away) must delete nothing,
// and each delete needs a positive "not there" for that one session. Errors are injected into `fs` for fixture
// paths only (sync and promise calls, so the same file runs against older builds); removal is a recording stub.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("scgc-unreadable-");
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.LOOM_HOME, "claude-fixture");
process.env.CODEX_HOME = path.join(process.env.LOOM_HOME, "codex-fixture");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const gc = await import("../dist/sessions/scratch-gc.js");
const { SCRATCH_ROOT_DIR } = await import("../dist/paths.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// Injected errors: `rules` maps a path to the error code its listing (or stat) fails with.
const rules = { list: new Map(), stat: new Map() };
const failWith = (code) => Object.assign(new Error(`injected ${code}`), { code });
const wrap = (obj, name, kind, isAsync) => {
  const real = obj[name];
  obj[name] = function (p, ...rest) {
    const code = rules[kind].get(path.resolve(String(p)));
    if (code) { if (isAsync) return Promise.reject(failWith(code)); throw failWith(code); }
    return real.call(obj, p, ...rest);
  };
};
wrap(fs, "readdirSync", "list", false);
wrap(fs.promises, "readdir", "list", true);
wrap(fs, "statSync", "stat", false);
wrap(fs.promises, "stat", "stat", true);

const projects = path.resolve(process.env.CLAUDE_CONFIG_DIR, "projects");
const codexDay = path.resolve(process.env.CODEX_HOME, "sessions", "2026", "01", "01");
const ids = { a: randomUUID(), b: randomUUID(), gone: randomUUID(), codexGone: randomUUID(), codexKept: randomUUID() };
const engine = Object.fromEntries(Object.keys(ids).map((k) => [k, randomUUID()]));
fs.mkdirSync(path.join(projects, "p1"), { recursive: true });
fs.mkdirSync(path.join(projects, "p2"), { recursive: true });
fs.writeFileSync(path.join(projects, "p1", `${engine.a}.jsonl`), "{}");
fs.writeFileSync(path.join(projects, "p2", `${engine.b}.jsonl`), "{}");
fs.writeFileSync(path.join(projects, "stray-file"), "x");
fs.mkdirSync(codexDay, { recursive: true });
fs.writeFileSync(path.join(codexDay, `rollout-2026-01-01T00-00-00-${engine.codexKept}.jsonl`), "{}\n");

const db = new Db();
const now = new Date().toISOString();
db.insertProject({ id: "p", name: "P", repoPath: "/x", vaultPath: "/x", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "ag", projectId: "p", name: "A", startupPrompt: "", position: 0 });
const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
for (const [k, id] of Object.entries(ids)) {
  db.insertSession({ id, projectId: "p", agentId: "ag", engineSessionId: engine[k], title: null, cwd: "/x", processState: "exited", resumability: "resumable", busy: false, createdAt: old, lastActivity: old, lastError: null, role: "worker", parentSessionId: null, ...(k.startsWith("codex") ? { harness: "codex" } : {}) });
  fs.mkdirSync(path.join(SCRATCH_ROOT_DIR, id), { recursive: true });
}

const nameOf = (id) => Object.keys(ids).find((k) => ids[k] === id);
async function sweep(deps = {}) {
  const removed = [];
  const result = await gc.sweepUnresumableScratchDirs(db, { removeDir: async (p) => { removed.push(nameOf(path.basename(p))); return { removed: true, killed: false }; }, ...deps });
  return { removed: removed.sort().join(","), result };
}
const inject = (kind, p, code) => { rules.list.clear(); rules.stat.clear(); if (p) rules[kind].set(path.resolve(p), code); };

inject();
let r = await sweep();
check(`(1) ordinary: exactly the dirs whose transcript is gone go (${r.removed})`, r.removed === "codexGone,gone");

for (const [label, p, code] of [
  ["(2) the projects root unreadable (EACCES)", projects, "EACCES"],
  ["(3) one project folder busy (EBUSY)", path.join(projects, "p2"), "EBUSY"],
  ["(4) the projects root absent", projects, "ENOENT"],
  ["(4b) too many open files (EMFILE)", projects, "EMFILE"],
]) {
  inject("list", p, code);
  r = await sweep();
  check(`${label}: no claude dir goes, the codex one with no rollout still does (removed: ${r.removed || "nothing"})`, r.removed === "codexGone");
  check(`${label}: and the result says why (${r.result.transcriptArmSkipped})`, r.result.transcriptArmSkipped === code);
}

// (5) the listing is fine; only the second, per-session look fails.
inject("stat", path.join(projects, "p1", `${engine.gone}.jsonl`), "EBUSY");
r = await sweep();
check(`(5) an error at the second look keeps that dir (removed: ${r.removed})`, r.removed === "codexGone");
check(`(5) and it is counted (${r.result.keptOnDoubt})`, r.result.keptOnDoubt === 1);

// (6) the age arm does not depend on any transcript.
inject("list", projects, "EACCES");
r = await sweep({ ageArm: { retentionMs: 30 * 24 * 60 * 60 * 1000, protectedIds: new Set() } });
check(`(6) the age arm is unaffected (${r.removed})`, r.removed === "a,b,codexGone,codexKept,gone");

// (7) a project folder that vanished between the two listings is not a failure; one that still answers ENOENT is.
inject("list", path.join(projects, "p2"), "ENOENT");
r = await sweep();
check(`(7) ENOENT for a folder that is still there is doubt (${r.result.transcriptArmSkipped})`, r.result.transcriptArmSkipped === "ENOENT");
inject();
{
  const p2 = path.join(projects, "p2");
  const moved = path.join(process.env.LOOM_HOME, "p2-moved");
  const real = fs.promises.readdir;
  let once = true;
  fs.promises.readdir = function (p, ...rest) {
    if (once && path.resolve(String(p)) === p2) { once = false; fs.renameSync(p2, moved); }
    return real.call(fs.promises, p, ...rest);
  };
  r = await sweep();
  fs.promises.readdir = real;
  fs.renameSync(moved, p2);
  check(`(7) a really vanished project folder does not stop the arm (${r.result.transcriptArmSkipped ?? "not skipped"})`, !once && r.result.transcriptArmSkipped === undefined && r.removed.includes("gone"));
}

// (8) codex: a day folder that cannot be read proves nothing about its rollouts.
inject("list", codexDay, "EACCES");
r = await sweep();
check(`(8) codex rows are kept on doubt (removed: ${r.removed})`, r.removed === "gone");

// (9) the outcome record and the one log line.
inject("list", projects, "EACCES");
const lines = [];
const realWarn = console.warn;
console.warn = (l) => lines.push(String(l));
await gc.runBootScratchGcSweep(db, { removeDir: async () => ({ removed: true, killed: false }) });
console.warn = realWarn;
check(`(9) the sweep outcome carries the reason (${gc.getBootScratchGcSweepOutcome().transcriptArmSkipped})`, gc.getBootScratchGcSweepOutcome().transcriptArmSkipped === "EACCES");
check(`(9) one log line, with the code and no path (${lines.length})`, lines.length === 1 && lines[0].includes("EACCES") && !lines[0].includes(projects));

// (10) the report says "unknown", never "unresumable", when it could not look.
const { refreshScratchLargestDirs } = await import("../dist/sessions/scratch-largest-dirs.js");
const report = await refreshScratchLargestDirs(db, 10);
const claude = report.entries.filter((e) => ["a", "b", "gone"].includes(nameOf(e.id))).map((e) => e.resumability);
check(`(10) claude rows read unknown (${claude.join(",")})`, claude.length === 3 && claude.every((s) => s === "unknown"));

db.close();
if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall scratch-gc-unreadable-transcripts checks passed");
process.exit(0);
