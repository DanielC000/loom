import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2da42e7f (site 4) — the test-importer scans (`scanTestImporterClosure`, `scanDirectDistImporters` in
// git/worktrees.ts) read every `<worktree>/packages/daemon/test/**/*.mjs` with the bounded, non-following,
// regular-only sync reader. Both run ONLY inside killable child processes (the merge-gate reduction and the
// post-landing dist-importer check), so a FIFO never froze the daemon: pre-fix it blocked the scan child until
// its 120 s timeout (the whole diff then fails closed) and an uncapped read could OOM the child.
// Failure policy, kept VERBATIM: any unreadable/refused file -> `{ok:false, kind:"harness-config-unavailable",
// reason:"could not read <repo-rel path> while scanning ..."}` (fail closed); asserted on that message, not just
// on "returned". The FIFO scenario (a Dirent that claims a regular file at list time, a FIFO at read time) is
// POSIX-only (declared SKIP on win32) and runs in a CHILD under a hard parent timeout.
// Run after build: node test/importer-scan-bounded-reads.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const WT = pathToFileURL(path.resolve(path.dirname(HERE), "../dist/git/worktrees.js")).href;
const POSIX = process.platform !== "win32";
const CAP = 2 * 1024 * 1024;
const PREFIX = "packages/daemon/test/";
const sparse = (p, size) => { const fd = fs.openSync(p, "w"); fs.ftruncateSync(fd, size); fs.closeSync(fd); };
/** a.mjs imports b.mjs and the compiled `dist/x.js`. */
function mkTestDir(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.mjs"), 'import "./b.mjs";\nimport "../dist/x.js";\n');
  fs.writeFileSync(path.join(dir, "b.mjs"), "export const b = 1;\n");
  return dir;
}
const ROOTS = [`${PREFIX}b.mjs`];
const TOUCHED = ["packages/daemon/dist/x.js"];

if (process.argv[2] === "child") {
  const [, , , which, root] = process.argv;
  const m = await import(WT);
  const dir = mkTestDir(root, "t");
  const fifo = path.join(dir, "evil.mjs");
  execFileSync("mkfifo", [fifo]);
  // list-time lie: report the FIFO as a regular `.mjs` file (the swap-after-readdir window)
  const realReaddir = fs.readdirSync;
  fs.readdirSync = (p, o) => {
    const r = realReaddir(p, o);
    if (p !== dir || !o?.withFileTypes) return r;
    return r.map((e) => (e.name === "evil.mjs" ? { name: e.name, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false } : e));
  };
  const res = which === "closure" ? await m.scanTestImporterClosure(dir, ROOTS) : await m.scanDirectDistImporters(dir, TOUCHED);
  process.stdout.write(`RESULT ${JSON.stringify(res)}\n`);
  process.exit(0);
}

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-isb-");
process.env.LOOM_HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();
const m = await import(WT);

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  (${JSON.stringify(detail)})` : ""}`); if (!cond) failures++; };

// ---- controls: both scans work on a normal dir (a check that cannot fail proves nothing) ----
{
  const dir = mkTestDir(TMP, "ctl");
  const c = await m.scanTestImporterClosure(dir, ROOTS);
  check("control: closure scan finds a.mjs as an importer of b.mjs", c.ok === true && c.visited.includes(`${PREFIX}a.mjs`), c);
  const d = await m.scanDirectDistImporters(dir, TOUCHED);
  check("control: direct scan matches a.mjs as a direct importer of dist/x.js", d.ok === true && d.matched.some((x) => x.path === `${PREFIX}a.mjs`), d);
}

// ---- size boundary (sparse files, never allocated): the failure message is verbatim ----
{
  const dir = mkTestDir(TMP, "cap");
  sparse(path.join(dir, "a.mjs"), CAP); // exactly the cap: still readable (zero bytes parse to no specifiers)
  const atCap = await m.scanTestImporterClosure(dir, ROOTS);
  check("exact cap: a 2 MiB test file is still read (scan ok)", atCap.ok === true, atCap);
  sparse(path.join(dir, "a.mjs"), CAP + 1);
  const c = await m.scanTestImporterClosure(dir, ROOTS);
  check("cap+1: closure scan fails CLOSED with the verbatim 'could not read <path> while scanning test-file importers'", c.ok === false && c.kind === "harness-config-unavailable" && c.reason === `could not read ${PREFIX}a.mjs while scanning test-file importers`, c);
  const d = await m.scanDirectDistImporters(dir, TOUCHED);
  check("cap+1: direct scan fails CLOSED with the verbatim 'could not read <path> while scanning for direct dist importers'", d.ok === false && d.kind === "harness-config-unavailable" && d.reason === `could not read ${PREFIX}a.mjs while scanning for direct dist importers`, d);
}

// ---- a file that vanishes between the listing and the read fails closed the same way ----
{
  const dir = mkTestDir(TMP, "gone");
  const realReaddir = fs.readdirSync;
  fs.readdirSync = (p, o) => { const r = realReaddir(p, o); if (p === dir && o?.withFileTypes) fs.rmSync(path.join(dir, "b.mjs")); return r; };
  let c;
  try { c = await m.scanTestImporterClosure(dir, ROOTS); } finally { fs.readdirSync = realReaddir; }
  check("absent-after-listing: fails closed with the same verbatim message", c.ok === false && c.reason === `could not read ${PREFIX}b.mjs while scanning test-file importers`, c);
}

// ---- FIFO (POSIX only), in a child under a hard timeout ----
if (POSIX) {
  for (const which of ["closure", "direct"]) {
    const root = path.join(TMP, `child-${which}`);
    fs.mkdirSync(root, { recursive: true });
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [HERE, "child", which, root], { encoding: "utf8", timeout: 30000, env: { ...process.env } });
    const res = /RESULT (.*)/.exec(r.stdout ?? "");
    const o = res ? JSON.parse(res[1]) : {};
    check(`FIFO (${which}): the scan RETURNS (pre-fix the sync read blocks and the child is killed at the timeout)`, r.error === undefined && r.signal === null && r.status === 0, { signal: r.signal, status: r.status, ms: Date.now() - t0 });
    check(`FIFO (${which}): fails closed with kind harness-config-unavailable naming the file`, o.ok === false && o.kind === "harness-config-unavailable" && /could not read packages\/daemon\/test\/evil\.mjs while scanning/.test(o.reason ?? ""), o);
  }
} else console.log("SKIP  FIFO cases: need mkfifo (POSIX only)");

finishAndExit(failures);
