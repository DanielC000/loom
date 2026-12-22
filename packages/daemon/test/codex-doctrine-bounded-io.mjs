import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2da42e7f (sites 2, 3, 3b, 3c) — pty/codex-doctrine.ts I/O on worker-writable paths:
//   2  pruneStaleCodexDoctrineExclude wrote the fixed-name `<commonDir>/info/exclude.loom-tmp` with a plain async
//      writeFile + by-path chmod: a FIFO there pins a libuv threadpool thread, a link there is written through and
//      chmod'ed. Now an exclusive create + fchmod on the created fd.
//   3  injectCodexDoctrine read `<cwd>/AGENTS.md` with a bare readFileSync (a FIFO freezes the spawn path's event loop).
//   3b injectCodexDoctrine wrote `<cwd>/AGENTS.md.loom-tmp` with a plain writeFileSync (same two hazards).
//   3c removeStaleCodexDoctrineArtifact read `<cwd>/AGENTS.md` with an async readFile (a FIFO pins a thread).
// Failure policy asserted on what SURVIVES: 3 — a refused AGENTS.md (FIFO/oversize) is treated as repo-owned: NOT
// overwritten, doctrine skipped, logged; an absent one is the normal first spawn; a link to a regular file is still
// read THROUGH (existing behaviour). 3c — absent -> "skip-foreign", any other refusal -> "skip-error" (never delete).
// 2 — any create failure -> "error" (done-marker not stamped), exclude untouched.
// FIFO / symlink scenarios are POSIX-only (declared SKIP on win32). FIFO scenarios run in a CHILD under a hard
// parent timeout: pre-fix a sync read of a FIFO never returns and an async one pins the threadpool.
// Run after build: node test/codex-doctrine-bounded-io.mjs
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const DIST = path.resolve(path.dirname(HERE), "../dist");
const imp = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);
const POSIX = process.platform !== "win32";
const HEADER = "# loom-managed exclusions (injected per session; do not commit)\n";
const STALE = `${HEADER}/AGENTS.md\n`;
const AGENTS_CAP = 256 * 1024;
// The marker `injectCodexDoctrine` keys on (a module-private const in codex-doctrine.ts, copied here on purpose:
// if it drifts, the "control: ... written with the Loom block" check below fails).
const BEGIN = "<!-- LOOM:CODEX-DOCTRINE:BEGIN (managed by Loom — regenerated every spawn; do not edit by hand) -->";
const sparse = (p, size) => { const fd = fs.openSync(p, "w"); fs.ftruncateSync(fd, size); fs.closeSync(fd); };
const mkfifo = (p) => execFileSync("mkfifo", [p]);
const store = () => { const m = new Map(); return { getMeta: (k) => m.get(k), setMeta: (k, v) => { m.set(k, v); } }; };
/** A plain repo (a `.git` directory) with a stale-line exclude. */
function mkRepo(root, name, { exclude = STALE } = {}) {
  const repo = path.join(root, name);
  const gd = path.join(repo, ".git");
  fs.mkdirSync(path.join(gd, "info"), { recursive: true });
  fs.writeFileSync(path.join(gd, "HEAD"), "ref: refs/heads/main\n");
  if (exclude !== null) fs.writeFileSync(path.join(gd, "info", "exclude"), exclude);
  return { repo, gd, exclude: path.join(gd, "info", "exclude") };
}

if (process.argv[2] === "child") {
  const [, , , scenario, root] = process.argv;
  const logs = [];
  console.log = (...a) => { logs.push(a.join(" ")); };
  const doc = await imp("pty/codex-doctrine.js");
  const out = (o) => { process.stdout.write(`RESULT ${JSON.stringify(o)}\n`); process.exit(0); };
  const ticker = () => { const ticks = [performance.now()]; const iv = setInterval(() => ticks.push(performance.now()), 5); return () => { clearInterval(iv); let g = 0; for (let i = 1; i < ticks.length; i++) g = Math.max(g, ticks[i] - ticks[i - 1]); return Math.round(g); }; };
  if (scenario === "inject-fifo-agents") {
    const { repo } = mkRepo(root, "r", { exclude: null });
    mkfifo(path.join(repo, "AGENTS.md"));
    const stop = ticker();
    doc.injectCodexDoctrine(repo, "worker");
    await new Promise((r) => setTimeout(r, 30));
    out({ gap: stop(), stillFifo: !fs.lstatSync(path.join(repo, "AGENTS.md")).isFile(), skipped: logs.some((l) => /could not be read safely \(not-regular\)/.test(l)), noTmp: !fs.existsSync(path.join(repo, "AGENTS.md.loom-tmp")) });
  }
  if (scenario === "inject-swap-agents") {
    // regular at lstat/stat time, FIFO at open time: O_NONBLOCK + fstat must refuse it
    const { repo } = mkRepo(root, "r", { exclude: null });
    const target = path.join(repo, "AGENTS.md");
    mkfifo(target);
    fs.writeFileSync(path.join(root, "decoy.txt"), "small and regular");
    const realStat = fs.statSync;
    fs.statSync = (p, ...rest) => (p === target ? realStat(path.join(root, "decoy.txt"), ...rest) : realStat(p, ...rest));
    const stop = ticker();
    doc.injectCodexDoctrine(repo, "worker");
    await new Promise((r) => setTimeout(r, 30));
    out({ gap: stop(), stillFifo: !fs.lstatSync(target).isFile(), skipped: logs.some((l) => /could not be read safely \(not-regular\)/.test(l)) });
  }
  if (scenario === "inject-fifo-tmp") {
    const { repo } = mkRepo(root, "r", { exclude: null });
    mkfifo(path.join(repo, "AGENTS.md.loom-tmp"));
    const stop = ticker();
    doc.injectCodexDoctrine(repo, "worker");
    await new Promise((r) => setTimeout(r, 30));
    const written = fs.existsSync(path.join(repo, "AGENTS.md")) ? fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8") : null;
    out({ gap: stop(), written: written !== null && written.startsWith(BEGIN), tmpGone: !fs.existsSync(path.join(repo, "AGENTS.md.loom-tmp")) });
  }
  if (scenario === "prune-fifo-tmp") {
    // 5 repos, each with a FIFO at exclude.loom-tmp: more than the default 4 threadpool threads.
    const repos = [];
    for (let i = 0; i < 5; i++) { const r = mkRepo(root, `r${i}`); mkfifo(`${r.exclude}.loom-tmp`); repos.push(r); }
    const probe = path.join(root, "probe.txt"); fs.writeFileSync(probe, "x");
    const calls = repos.map((r) => doc.pruneStaleCodexDoctrineExclude(r.gd, store()));
    const t0 = performance.now();
    await fsp.stat(probe); // unrelated async fs call: must not queue behind pinned threads
    const probeMs = Math.round(performance.now() - t0);
    const outcomes = await Promise.all(calls);
    out({ probeMs, outcomes, pruned: repos.every((r) => !fs.readFileSync(r.exclude, "utf8").includes("/AGENTS.md")), tmpGone: repos.every((r) => !fs.existsSync(`${r.exclude}.loom-tmp`)) });
  }
  if (scenario === "stale-artifact-fifo") {
    const repos = [];
    for (let i = 0; i < 5; i++) { const r = mkRepo(root, `r${i}`, { exclude: null }); mkfifo(path.join(r.repo, "AGENTS.md")); repos.push(r); }
    const probe = path.join(root, "probe.txt"); fs.writeFileSync(probe, "x");
    const calls = repos.map((r) => doc.removeStaleCodexDoctrineArtifact(r.repo, () => false));
    const t0 = performance.now();
    await fsp.stat(probe);
    const probeMs = Math.round(performance.now() - t0);
    const outcomes = await Promise.all(calls);
    out({ probeMs, outcomes, stillFifo: repos.every((r) => !fs.lstatSync(path.join(r.repo, "AGENTS.md")).isFile()) });
  }
  process.exit(2);
}

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-cdb-");
process.env.LOOM_HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();
const doc = await imp("pty/codex-doctrine.js");
const fbr = await imp("fs-bounded-read.js");
const logs = [];
const realLog = console.log;
console.log = (...a) => { logs.push(a.join(" ")); };

let failures = 0;
const check = (label, cond, detail) => { realLog(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  (${JSON.stringify(detail)})` : ""}`); if (!cond) failures++; };
let linkMade = true;
try { fs.symlinkSync(path.join(TMP, "x"), path.join(TMP, "probe-link"), "file"); } catch { linkMade = false; }

// ---- site 3 / 3b: injectCodexDoctrine ----
{
  const { repo } = mkRepo(TMP, "inj-ctl", { exclude: null });
  doc.injectCodexDoctrine(repo, "worker");
  const first = fs.existsSync(path.join(repo, "AGENTS.md")) ? fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8") : null;
  check("control: an absent AGENTS.md is written with the Loom block", first !== null && first.startsWith(BEGIN));
  check("control: no tmp file is left behind", !fs.existsSync(path.join(repo, "AGENTS.md.loom-tmp")));
  fs.writeFileSync(path.join(repo, "AGENTS.md"), `${BEGIN}\nold stale body\n`);
  doc.injectCodexDoctrine(repo, "worker");
  check("control: a stale Loom-managed AGENTS.md is refreshed to the current block", fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8") === first);
}
{
  const { repo } = mkRepo(TMP, "inj-foreign", { exclude: null });
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "# the repo's own AGENTS.md\n");
  logs.length = 0;
  doc.injectCodexDoctrine(repo, "worker", { sessionId: "s", projectId: "p" });
  check("a foreign AGENTS.md is never overwritten (existing behaviour kept)", fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8") === "# the repo's own AGENTS.md\n" && logs.some((l) => /repo-owned/.test(l)));
}
{
  const { repo } = mkRepo(TMP, "inj-big", { exclude: null });
  sparse(path.join(repo, "AGENTS.md"), AGENTS_CAP + 1);
  logs.length = 0;
  doc.injectCodexDoctrine(repo, "worker");
  check("cap+1: an oversize AGENTS.md is refused (treated as repo-owned): not overwritten, logged with the reason", fs.statSync(path.join(repo, "AGENTS.md")).size === AGENTS_CAP + 1 && logs.some((l) => /could not be read safely \(oversize\)/.test(l)) && !fs.existsSync(path.join(repo, "AGENTS.md.loom-tmp")), logs);
  const r2 = mkRepo(TMP, "inj-atcap", { exclude: null });
  fs.writeFileSync(path.join(r2.repo, "AGENTS.md"), `${BEGIN}${"x".repeat(AGENTS_CAP - Buffer.byteLength(BEGIN))}`); // BYTES: the marker has a multi-byte dash
  check("(fixture) the boundary file is exactly the cap in bytes", fs.statSync(path.join(r2.repo, "AGENTS.md")).size === AGENTS_CAP);
  doc.injectCodexDoctrine(r2.repo, "worker");
  check("exact cap: a 256 KiB Loom-managed AGENTS.md is still read and refreshed", fs.readFileSync(path.join(r2.repo, "AGENTS.md"), "utf8").length < AGENTS_CAP);
}
if (linkMade) {
  const { repo } = mkRepo(TMP, "inj-link", { exclude: null });
  fs.writeFileSync(path.join(TMP, "other-doc.txt"), "# claude doc\n");
  fs.symlinkSync(path.join(TMP, "other-doc.txt"), path.join(repo, "AGENTS.md"), "file");
  logs.length = 0;
  doc.injectCodexDoctrine(repo, "worker");
  check("a symlinked AGENTS.md (-> a regular foreign file) is still read THROUGH and treated as repo-owned (existing behaviour)", logs.some((l) => /repo-owned/.test(l)) && fs.readFileSync(path.join(TMP, "other-doc.txt"), "utf8") === "# claude doc\n");
  const r2 = mkRepo(TMP, "inj-tmplink", { exclude: null });
  fs.writeFileSync(path.join(TMP, "victim.txt"), "victim");
  fs.symlinkSync(path.join(TMP, "victim.txt"), path.join(r2.repo, "AGENTS.md.loom-tmp"), "file");
  doc.injectCodexDoctrine(r2.repo, "worker");
  check("3b: a symlink at AGENTS.md.loom-tmp is NOT written through (victim untouched), the doctrine still lands", fs.readFileSync(path.join(TMP, "victim.txt"), "utf8") === "victim" && fs.readFileSync(path.join(r2.repo, "AGENTS.md"), "utf8").startsWith(BEGIN));
} else realLog("SKIP  symlink cases: cannot create a file symlink here (an OS-privilege property)");

// ---- site 3c: removeStaleCodexDoctrineArtifact ----
{
  const a = mkRepo(TMP, "rm-absent", { exclude: null });
  check("3c: an absent AGENTS.md -> skip-foreign (the common case)", (await doc.removeStaleCodexDoctrineArtifact(a.repo, () => false)) === "skip-foreign");
  const b = mkRepo(TMP, "rm-foreign", { exclude: null });
  fs.writeFileSync(path.join(b.repo, "AGENTS.md"), "# repo-owned\n");
  check("3c: a foreign AGENTS.md -> skip-foreign, untouched", (await doc.removeStaleCodexDoctrineArtifact(b.repo, () => false)) === "skip-foreign" && fs.existsSync(path.join(b.repo, "AGENTS.md")));
  const c = mkRepo(TMP, "rm-big", { exclude: null });
  sparse(path.join(c.repo, "AGENTS.md"), AGENTS_CAP + 1);
  check("3c: an oversize AGENTS.md -> skip-error (fail closed, never deleted)", (await doc.removeStaleCodexDoctrineArtifact(c.repo, () => false)) === "skip-error" && fs.existsSync(path.join(c.repo, "AGENTS.md")));
}

// ---- site 2: pruneStaleCodexDoctrineExclude ----
{
  const r = mkRepo(TMP, "prune-ctl");
  if (POSIX) fs.chmodSync(r.exclude, 0o640);
  const outcome = await doc.pruneStaleCodexDoctrineExclude(r.gd, store());
  check("control: the stale /AGENTS.md line is removed", outcome === "removed" && !fs.readFileSync(r.exclude, "utf8").includes("/AGENTS.md"), outcome);
  if (POSIX) check("control: the original file mode survives the rewrite (exact, via fchmod on the created fd)", (fs.statSync(r.exclude).mode & 0o777) === 0o640);
  check("control: no tmp file left", !fs.existsSync(`${r.exclude}.loom-tmp`));
  const r2 = mkRepo(TMP, "prune-stale-tmp");
  fs.writeFileSync(`${r2.exclude}.loom-tmp`, "leftover from a crashed run");
  check("a stale regular file at the tmp name is replaced and the prune succeeds", (await doc.pruneStaleCodexDoctrineExclude(r2.gd, store())) === "removed");
}
if (linkMade) {
  const r = mkRepo(TMP, "prune-link");
  fs.writeFileSync(path.join(TMP, "victim2.txt"), "victim2");
  fs.symlinkSync(path.join(TMP, "victim2.txt"), `${r.exclude}.loom-tmp`, "file");
  const outcome = await doc.pruneStaleCodexDoctrineExclude(r.gd, store());
  check("a symlink at exclude.loom-tmp is NOT written through: the victim file keeps its content", fs.readFileSync(path.join(TMP, "victim2.txt"), "utf8") === "victim2" && outcome === "removed", outcome);
}

// ---- the exactMode extension of the one exclusive-create helper ----
{
  const p = path.join(TMP, "exact.txt");
  const oldUmask = POSIX ? process.umask(0o077) : null;
  try {
    fbr.writeNewFileExclusiveSync(p, "hello", 0o666, 0o644);
    check("exactMode: content written", fs.readFileSync(p, "utf8") === "hello");
    if (POSIX) check("exactMode: the exact mode is applied despite a restrictive umask", (fs.statSync(p).mode & 0o777) === 0o644);
    fbr.writeNewFileExclusiveSync(p, "again");
    check("default (no exactMode): unchanged behaviour — replaced, content written", fs.readFileSync(p, "utf8") === "again");
  } finally { if (oldUmask !== null) process.umask(oldUmask); }
  // a link swapped in AFTER the create is never chmod'ed: the mode goes through fchmod on the fd, never a path chmod
  const realChmod = fs.chmodSync; const realFchmod = fs.fchmodSync; let pathChmods = 0; let fchmods = 0;
  fs.chmodSync = (...a) => { pathChmods++; return realChmod(...a); };
  fs.fchmodSync = (...a) => { fchmods++; return realFchmod(...a); };
  try { fbr.writeNewFileExclusiveSync(path.join(TMP, "exact2.txt"), "x", 0o666, 0o600); } finally { fs.chmodSync = realChmod; fs.fchmodSync = realFchmod; }
  check("exactMode: applied with fchmod on the created fd (1 call) and NEVER a by-path chmod", fchmods === 1 && pathChmods === 0, { fchmods, pathChmods });
}

// ---- FIFO (POSIX only), in a child under a hard timeout ----
if (POSIX) {
  const run = (scenario) => {
    const root = path.join(TMP, `child-${scenario}`);
    fs.mkdirSync(root, { recursive: true });
    const r = spawnSync(process.execPath, [HERE, "child", scenario, root], { encoding: "utf8", timeout: 30000, env: { ...process.env } });
    const res = /RESULT (.*)/.exec(r.stdout ?? "");
    return { returned: r.error === undefined && r.signal === null && r.status === 0, o: res ? JSON.parse(res[1]) : {}, r };
  };
  for (const s of ["inject-fifo-agents", "inject-swap-agents"]) {
    const { returned, o, r } = run(s);
    check(`${s}: the call RETURNS (pre-fix a bare readFileSync on a FIFO blocks forever and the child is killed)`, returned, { signal: r.signal, status: r.status });
    check(`${s}: the FIFO is refused as repo-owned: left alone, doctrine skipped + logged, no tmp`, o.stillFifo === true && o.skipped === true, o);
    check(`${s}: the main thread was held for at most ${o.gap}ms`, typeof o.gap === "number" && o.gap < 3000);
  }
  { const { returned, o } = run("inject-fifo-tmp");
    check("3b inject-fifo-tmp: a FIFO at AGENTS.md.loom-tmp does not block; it is unlinked and the doctrine lands (pre-fix writeFileSync blocks)", returned && o.written === true && o.tmpGone === true, o);
    check("3b inject-fifo-tmp: the main thread was held for a bounded time", typeof o.gap === "number" && o.gap < 3000); }
  { const { returned, o } = run("prune-fifo-tmp");
    check("2 prune-fifo-tmp: the child RETURNS with 5 FIFO tmp names (pre-fix the threadpool is pinned and it is killed)", returned);
    check("2 prune-fifo-tmp: an unrelated fs.promises.stat completed promptly while 5 prunes were in flight", typeof o.probeMs === "number" && o.probeMs < 2000, o);
    check("2 prune-fifo-tmp: every prune still SUCCEEDS (removed), the stale line is gone, no tmp left", Array.isArray(o.outcomes) && o.outcomes.every((x) => x === "removed") && o.pruned === true && o.tmpGone === true, o); }
  { const { returned, o } = run("stale-artifact-fifo");
    check("3c stale-artifact-fifo: the child RETURNS with 5 FIFO AGENTS.md (pre-fix the threadpool is pinned)", returned);
    check("3c stale-artifact-fifo: an unrelated fs.promises.stat completed promptly", typeof o.probeMs === "number" && o.probeMs < 2000, o);
    check("3c stale-artifact-fifo: every outcome is skip-error and the FIFOs are untouched", Array.isArray(o.outcomes) && o.outcomes.every((x) => x === "skip-error") && o.stillFifo === true, o); }
} else realLog("SKIP  FIFO cases: need mkfifo (POSIX only)");

console.log = realLog;
finishAndExit(failures);
