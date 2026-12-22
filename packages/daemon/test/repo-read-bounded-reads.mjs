import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2da42e7f (site 5) — mcp/repo-read.ts `repo_read_file` / `repo_grep` read a file inside a project's repo root.
// Pre-fix: `fs.statSync(abs).isFile()` then `fs.promises.readFile(abs)` — a check-then-open swap race; an async open
// of a FIFO swapped in after the check pins a libuv threadpool thread forever (4 pinned = all async fs stalls).
// Now: ONE bounded, non-following, regular-only open (`readBoundedRegularFile`); an in-root symlink is still served
// (resolveWithin's realpath confinement is unchanged; the vetted real path is what gets opened).
// Response shapes are kept per refusal and asserted on what comes back: absent -> {error:"file not found"};
// directory/link/FIFO -> {error:"not a file"}; oversize -> the existing "file too large (N bytes > CAP cap)"; grep:
// absent -> skipped "stat-failed", oversize -> "too large (...)", other refusals -> "read-failed".
// The FIFO scenarios run in a CHILD under a hard parent timeout, POSIX-only (declared SKIP on win32): they patch the
// check (statSync / fsp.lstat) to report a regular file — the swap window — so the open meets a real FIFO.
// Run after build: node test/repo-read-bounded-reads.mjs
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const MOD = pathToFileURL(path.resolve(path.dirname(HERE), "../dist/mcp/repo-read.js")).href;
const POSIX = process.platform !== "win32";
const CAP = 25 * 1024 * 1024;
const sparse = (p, size) => { const fd = fs.openSync(p, "w"); fs.ftruncateSync(fd, size); fs.closeSync(fd); };

/** Register the scoped tools on a fake McpServer and return a caller: tool(name, args) -> parsed JSON. */
async function mkTools(root) {
  const { registerScopedRepoReadTools } = await import(MOD);
  const handlers = new Map();
  registerScopedRepoReadTools({ registerTool: (name, _cfg, fn) => handlers.set(name, fn) }, () => ({ root }));
  return async (name, args) => JSON.parse((await handlers.get(name)({ projectId: "p", ...args })).content[0].text);
}

if (process.argv[2] === "child") {
  const [, , , scenario, root] = process.argv;
  fs.mkdirSync(path.join(root, "repo"), { recursive: true });
  const repo = fs.realpathSync(path.join(root, "repo")); // the tools realpath their root; so must the patched paths
  const fifos = [];
  for (let i = 0; i < 5; i++) { const p = path.join(repo, `f${i}.txt`); execFileSync("mkfifo", [p]); fifos.push(p); }
  const decoy = path.join(root, "decoy.txt");
  fs.writeFileSync(decoy, "small and regular");
  // the swap window: every check (sync stat, async lstat) sees a regular file; the OPEN meets the FIFO
  const realStat = fs.statSync; const realLstat = fsp.lstat; const realReaddir = fs.readdirSync;
  const isFifo = (p) => typeof p === "string" && fifos.includes(p);
  fs.statSync = (p, ...r) => (isFifo(p) ? realStat(decoy, ...r) : realStat(p, ...r));
  fsp.lstat = (p, ...r) => (isFifo(p) ? realLstat(decoy, ...r) : realLstat(p, ...r));
  fs.readdirSync = (p, o) => {
    const res = realReaddir(p, o);
    if (!o?.withFileTypes || path.resolve(p) !== fs.realpathSync(repo)) return res;
    return res.map((e) => (e.name.endsWith(".txt") && e.name.startsWith("f") ? { name: e.name, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false } : e));
  };
  const tool = await mkTools(repo);
  const probe = path.join(root, "probe.txt"); fs.writeFileSync(probe, "x");
  if (scenario === "read-starve") {
    const calls = fifos.map((_p, i) => tool("repo_read_file", { path: `f${i}.txt` }));
    const t0 = performance.now();
    await fsp.stat(probe); // an unrelated async fs call must not queue behind pinned threads
    const probeMs = Math.round(performance.now() - t0);
    const results = await Promise.all(calls);
    process.stdout.write(`RESULT ${JSON.stringify({ probeMs, results })}\n`);
    process.exit(0);
  }
  if (scenario === "grep") {
    const t0 = performance.now();
    const g = await tool("repo_grep", { pattern: "x" });
    const probeMs = Math.round(performance.now() - t0);
    await fsp.stat(probe);
    process.stdout.write(`RESULT ${JSON.stringify({ probeMs, skipped: g.skipped ?? null, matches: g.matches ?? null })}\n`);
    process.exit(0);
  }
  process.exit(2);
}

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-rrb-");
process.env.LOOM_HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  (${JSON.stringify(detail)})` : ""}`); if (!cond) failures++; };
let linkMade = true;
try { fs.symlinkSync(path.join(TMP, "x"), path.join(TMP, "probe-link"), "file"); } catch { linkMade = false; }

const repo = path.join(TMP, "repo");
fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
fs.writeFileSync(path.join(repo, "ok.txt"), "alpha\nbeta needle\ngamma\n");
sparse(path.join(repo, "atcap.bin"), CAP);
sparse(path.join(repo, "overcap.bin"), CAP + 1);
fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
const tool = await mkTools(fs.realpathSync(repo));

// ---- repo_read_file: controls + each refusal's response shape ----
{
  const r = await tool("repo_read_file", { path: "ok.txt" });
  check("control: a regular file reads (totalLines/lines)", r.totalLines === 4 && r.lines[1] === "beta needle", r);
  check("absent -> {error:'file not found'}", (await tool("repo_read_file", { path: "nope.txt" })).error === "file not found");
  check("a directory -> {error:'not a file'}", (await tool("repo_read_file", { path: "sub" })).error === "not a file");
  check("a NUL-bearing file -> the binary refusal (unchanged)", (await tool("repo_read_file", { path: "bin.dat" })).error === "binary file (not text)");
  const over = await tool("repo_read_file", { path: "overcap.bin" });
  check("cap+1 -> the existing 'file too large (N bytes > CAP cap)' text, with the real size", over.error === `file too large (${CAP + 1} bytes > ${CAP} cap)`, over);
  const at = await tool("repo_read_file", { path: "atcap.bin" });
  check("exact cap (a 25 MiB sparse file) is NOT refused as too large", !(at.error ?? "").startsWith("file too large"), (at.error ?? "").slice(0, 80));
  check("a `..` escape is still refused by resolveWithin", /escapes the repo root/.test((await tool("repo_read_file", { path: "../x" })).error ?? ""));
}
if (linkMade) {
  fs.symlinkSync(path.join(repo, "ok.txt"), path.join(repo, "inlink.txt"), "file");
  const r = await tool("repo_read_file", { path: "inlink.txt" });
  check("an IN-root symlink to a regular file is still served (existing behaviour kept)", r.totalLines === 4, r);
  fs.writeFileSync(path.join(TMP, "outside.txt"), "secret");
  fs.symlinkSync(path.join(TMP, "outside.txt"), path.join(repo, "outlink.txt"), "file");
  check("a symlink resolving OUTSIDE the root is still refused", /escapes the repo root/.test((await tool("repo_read_file", { path: "outlink.txt" })).error ?? ""));
} else console.log("SKIP  symlink cases: cannot create a file symlink here (an OS-privilege property)");

// ---- repo_grep: skip reasons ----
{
  const g = await tool("repo_grep", { pattern: "needle" });
  check("control: grep finds the match in the regular file", (g.matches ?? []).some((m) => m.file === "ok.txt" && m.line === 2), g);
  const skipped = g.skipped ?? [];
  const big = skipped.find((s) => s.file === "overcap.bin");
  check("grep: the oversize file is skipped as 'too large (N bytes > CAP cap)'", big?.reason === `too large (${CAP + 1} bytes > ${CAP} cap)`, skipped);
  check("grep: a binary file is skipped as 'binary' (unchanged)", skipped.some((s) => s.file === "bin.dat" && s.reason === "binary"), skipped);
}

// ---- FIFO swap (POSIX only), in a child under a hard timeout ----
if (POSIX) {
  for (const scenario of ["read-starve", "grep"]) {
    const root = path.join(TMP, `child-${scenario}`);
    fs.mkdirSync(root, { recursive: true });
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [HERE, "child", scenario, root], { encoding: "utf8", timeout: 30000, env: { ...process.env } });
    const res = /RESULT (.*)/.exec(r.stdout ?? "");
    const o = res ? JSON.parse(res[1]) : {};
    check(`FIFO swap (${scenario}): the child RETURNS (pre-fix the async open pins a threadpool thread and the child is killed)`, r.error === undefined && r.signal === null && r.status === 0, { signal: r.signal, status: r.status, ms: Date.now() - t0 });
    check(`FIFO swap (${scenario}): an unrelated fs.promises.stat completed promptly`, typeof o.probeMs === "number" && o.probeMs < 2000, o);
    if (scenario === "read-starve") check("FIFO swap (read-starve): all 5 reads were refused as 'not a file'", Array.isArray(o.results) && o.results.length === 5 && o.results.every((x) => x.error === "not a file"), o);
    else check("FIFO swap (grep): every swapped FIFO is skipped 'read-failed', no match, no hang", Array.isArray(o.skipped) && o.skipped.filter((s) => s.reason === "read-failed").length === 5, o);
  }
} else console.log("SKIP  FIFO cases: need mkfifo (POSIX only)");

finishAndExit(failures);
