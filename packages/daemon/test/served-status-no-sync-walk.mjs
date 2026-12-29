import { requireHermeticEnv } from "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card c62544fa — `served_status` / GET /api/deploy-status must never walk the scratch root on the event loop.
// A synchronous walk of a large root froze the daemon for minutes, and sessions still connecting lost their Loom
// MCP servers. Covers: no synchronous filesystem read under the scratch root during the call or the walk it
// starts; "not measured" (null, never 0) before the first result; no walk in the first minutes of a boot; one walk
// at a time; the entry limit marks the result truncated. NOT covered: how long a walk takes on a real tree.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

useOwnLoomHome("served-nosync-");
// The claude projects folder both the report and the scratch GC list: a fixture, never the real one.
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.LOOM_HOME, "claude-fixture");
requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const { SCRATCH_ROOT_DIR } = await import("../dist/paths.js");
const { buildServedStatusAsync } = await import("../dist/served-status.js");
const largest = await import("../dist/sessions/scratch-largest-dirs.js");
const scratchGc = await import("../dist/sessions/scratch-gc.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const ids = [randomUUID(), randomUUID(), randomUUID()];
for (const [i, id] of ids.entries()) {
  fs.mkdirSync(path.join(SCRATCH_ROOT_DIR, id, "sub"), { recursive: true });
  fs.writeFileSync(path.join(SCRATCH_ROOT_DIR, id, "sub", "f.bin"), Buffer.alloc(1000 * (i + 1), 1));
}
fs.writeFileSync(path.join(SCRATCH_ROOT_DIR, "loose.txt"), Buffer.alloc(7, 1));
const TOTAL = 6007;

const under = (p) => String(p).startsWith(SCRATCH_ROOT_DIR);
const syncReads = [];
for (const name of ["readdirSync", "statSync", "lstatSync", "opendirSync"]) {
  const real = fs[name];
  fs[name] = function (p, ...rest) { if (under(p)) syncReads.push(name); return real.call(fs, p, ...rest); };
}
let rootListings = 0; // asynchronous listings of the root itself = walks started
const realReaddir = fs.promises.readdir;
let failRootListing = false;
let holdRootListing = null; // while set, a walk stays at its first listing
fs.promises.readdir = function (p, ...rest) {
  if (String(p) === SCRATCH_ROOT_DIR) {
    rootListings++;
    if (failRootListing) return Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }));
    if (holdRootListing) return holdRootListing.then(() => realReaddir.call(fs.promises, p, ...rest));
  }
  return realReaddir.call(fs.promises, p, ...rest);
};

const db = new Db();
const setMinUptime = (ms) => largest.__setScratchWalkMinUptimeForTest?.(ms);
const reset = () => largest.__resetScratchLargestDirsCacheForTest();

// (1) inside the first minutes of a boot: no walk at all, and the answer says so.
reset();
const early = await buildServedStatusAsync(db);
check(`(1) no synchronous read under the scratch root during the call (got ${syncReads.length})`, syncReads.length === 0);
check(`(1) no walk is started this soon after a boot (started ${rootListings})`, rootListings === 0);
check(`(1) not measured is null, never 0 (bytes=${early.scratchRootBytes}, overCeiling=${early.scratchRootOverCeiling})`, early.scratchRootBytes === null && early.scratchRootOverCeiling === null);
check("(1) scratchRootMeasuredAt is null before the first result", early.scratchRootMeasuredAt === null);

// (2) past that window: the call starts ONE background walk and returns without its result.
reset();
setMinUptime(0);
syncReads.length = 0;
rootListings = 0;
// The walk is held until both calls have returned: a small tree is otherwise walked before the slower call reads the
// cache, and either call may be the one that started it.
let walkReleased = false;
let releaseWalk;
holdRootListing = new Promise((resolve) => { releaseWalk = () => { walkReleased = true; resolve(); }; });
const fallback = setTimeout(() => releaseWalk(), 10_000); // reached only by a call that waits for the walk, which fails below
const [first, second] = await Promise.all([buildServedStatusAsync(db), buildServedStatusAsync(db)]);
clearTimeout(fallback);
check(`(2) concurrent calls start exactly one walk (started ${rootListings})`, rootListings === 1);
check("(2) the call that started it did not wait for it", !walkReleased && first.scratchRootBytes === null && second.scratchRootBytes === null);
releaseWalk();
holdRootListing = null;
await waitUntil(() => largest.getCachedScratchLargestDirs().length === 3, { label: "the background walk to land" });
check(`(2) the walk itself reads nothing synchronously under the scratch root (got ${syncReads.length})`, syncReads.length === 0);
const after = await buildServedStatusAsync(db);
check(`(2) the next call reports the total (${after.scratchRootBytes} === ${TOTAL})`, after.scratchRootBytes === TOTAL);
check("(2) under the ceiling and complete", after.scratchRootOverCeiling === false && after.scratchRootTruncated === false);
check("(2) largest first", after.scratchLargestDirs[0]?.id === ids[2] && after.scratchLargestDirs[0]?.bytes === 3000);
check("(2) measured-at is stamped", typeof after.scratchRootMeasuredAt === "string");

// (3) the entry limit: a partial sum is marked, and "under the ceiling" is not claimed from it.
const part = await scratchGc.measureScratchRoot?.(SCRATCH_ROOT_DIR, { maxEntries: 3, maxMs: 60_000 });
check(`(3) the entry limit stops the walk and says truncated (${JSON.stringify(part && { t: part.truncated, e: part.entries })})`, part?.truncated === true && part.entries === 3 && part.totalBytes < TOTAL);
const timed = await scratchGc.measureScratchRoot?.(SCRATCH_ROOT_DIR, { maxEntries: 1000, maxMs: -1 });
check("(3) the time limit does too", timed?.truncated === true && timed.entries === 0);
const absent = await scratchGc.measureScratchRoot?.(path.join(SCRATCH_ROOT_DIR, "nope"));
check("(3) an absent root is a measured zero", absent?.totalBytes === 0 && absent.truncated === false);

// (4) what runs after the walk: the claude transcript listing, for the report and for the scratch GC.
{
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR, "projects");
  fs.mkdirSync(path.join(projects, "p1"), { recursive: true });
  const engineId = randomUUID();
  fs.writeFileSync(path.join(projects, "p1", `${engineId}.jsonl`), "{}");
  const now = new Date().toISOString();
  db.insertProject({ id: "p", name: "P", repoPath: "/x", vaultPath: "/x", config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "a", projectId: "p", name: "a", startupPrompt: "x", position: 0 });
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  db.insertSession({ id: ids[0], projectId: "p", agentId: "a", engineSessionId: engineId, title: null, cwd: "/x", processState: "exited", resumability: "resumable", busy: false, createdAt: old, lastActivity: old, lastError: null, role: "worker" });
  db.insertSession({ id: ids[1], projectId: "p", agentId: "a", engineSessionId: randomUUID(), title: null, cwd: "/x", processState: "exited", resumability: "resumable", busy: false, createdAt: old, lastActivity: old, lastError: null, role: "worker" });
  let syncListings = 0;
  const realSync = fs.readdirSync;
  fs.readdirSync = function (p, ...rest) { if (String(p).startsWith(projects)) syncListings++; return realSync.call(fs, p, ...rest); };
  const report = await largest.refreshScratchLargestDirs(db);
  const label = (id) => report.entries.find((e) => e.id === id)?.resumability;
  check(`(4) the report still tells a kept transcript from a gone one (${label(ids[0])}, ${label(ids[1])})`, label(ids[0]) === "resumable" && label(ids[1]) === "unresumable");
  const removed = [];
  const swept = await scratchGc.sweepUnresumableScratchDirs(db, { removeDir: async (p) => { removed.push(path.basename(p)); return { removed: true, killed: false }; } });
  check(`(4) the scratch GC still removes only the dir whose transcript is gone (${swept.reaped.length})`, removed.length === 1 && removed[0] === ids[1]);
  check(`(4) neither lists the projects folder synchronously (got ${syncListings})`, syncListings === 0);
  fs.readdirSync = realSync;
}

// (5) what the cached figure says about the ceiling.
{
  const GiB = 1024 ** 3;
  const answer = async (totalBytes, truncated) => {
    largest.__setScratchLargestDirsCacheForTest({ entries: [], totalBytes, truncated, computedAt: new Date().toISOString() });
    return (await buildServedStatusAsync(db)).scratchRootOverCeiling;
  };
  check("(5) over the ceiling is true", (await answer(2 * GiB, false)) === true);
  check("(5) a partial sum already over it is true", (await answer(2 * GiB, true)) === true);
  check("(5) a partial sum under it says nothing (null)", (await answer(5, true)) === null);
}

// (6) the refresh: a truncated walk is marked in the cache, and a failed one does not stay "in flight".
{
  reset();
  const cut = await largest.refreshScratchLargestDirs(db, 5, { bounds: { maxEntries: 1, maxMs: 60_000 }, transcriptIds: new Set() });
  check("(6) the walk's truncated flag reaches the cache", cut.truncated === true && largest.getCachedScratchRootUsage().truncated === true);
  reset();
  failRootListing = true;
  let code = null;
  try { await largest.refreshScratchLargestDirs(db, 5, { transcriptIds: new Set() }); } catch (e) { code = e.code; }
  check(`(6) a root that cannot be listed rejects, never an empty measurement (${code})`, code === "EACCES");
  check("(6) and nothing is cached from it", largest.getCachedScratchRootUsage().bytes === null);
  failRootListing = false;
  const again = await largest.refreshScratchLargestDirs(db, 5, { transcriptIds: new Set() }).catch(() => null);
  check("(6) the next walk runs afresh", typeof again?.totalBytes === "number" && again.totalBytes > 0);
}

db.close();
if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall served-status-no-sync-walk checks passed");
process.exit(0);
