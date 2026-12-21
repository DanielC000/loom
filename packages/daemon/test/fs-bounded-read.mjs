import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 9a6776fb — the shared bounded, non-following, regular-file-only read helper (src/fs-bounded-read.ts).
// Unit level: classification of every refusal, the size boundary (cap passes, cap+1 refused), the async
// twin agreeing with the sync one, and the exclusive-create write over a planted tmp path. The FIFO cases
// (a static FIFO, and a regular-at-lstat/FIFO-at-open swap) run in a CHILD under a hard parent timeout —
// pre-fix a sync read of a FIFO never returns — and are POSIX-only: a declared SKIP on win32 (no mkfifo),
// everything else runs everywhere.
// Run after build: node test/fs-bounded-read.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const MOD = pathToFileURL(path.resolve(path.dirname(HERE), "../dist/fs-bounded-read.js")).href;

if (process.argv[2] === "child") {
  const [, , , mode, target, decoy] = process.argv;
  const m = await import(MOD);
  if (mode === "swap") {
    const realLstat = fs.lstatSync; // a regular file at lstat time; the FIFO is what the open actually meets
    fs.lstatSync = (p, ...rest) => (p === target ? realLstat(decoy, ...rest) : realLstat(p, ...rest));
  }
  const ticks = [performance.now()];
  const iv = setInterval(() => ticks.push(performance.now()), 5);
  const r = m.readBoundedRegularFileSync(target, 1024);
  const ra = mode === "static" ? await m.readBoundedRegularFile(target, 1024) : null;
  await new Promise((res) => setTimeout(res, 40));
  clearInterval(iv);
  let gap = 0; for (let i = 1; i < ticks.length; i++) gap = Math.max(gap, ticks[i] - ticks[i - 1]);
  console.log(`RESULT ${JSON.stringify({ ok: r.ok, reason: r.ok ? null : r.reason, asyncReason: ra && !ra.ok ? ra.reason : null, gap: Math.round(gap) })}`);
  process.exit(0);
}

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-fbr-");
process.env.LOOM_HOME = TMP;
requireHermeticEnv();
const m = await import(MOD);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const POSIX = process.platform !== "win32";
const sparse = (p, size) => { const fd = fs.openSync(p, "w"); fs.ftruncateSync(fd, size); fs.closeSync(fd); };
const CAP = 4096;
const f = (n) => path.join(TMP, n);

// ---- classification (sync + async twin must agree) ----
fs.writeFileSync(f("ok.txt"), "héllo\n");
sparse(f("atcap.bin"), CAP);
sparse(f("overcap.bin"), CAP + 1);
fs.mkdirSync(f("adir"));
fs.writeFileSync(f("hl-a"), "x"); fs.linkSync(f("hl-a"), f("hl-b"));
let linkMade = true;
try { fs.symlinkSync(f("ok.txt"), f("link.txt"), "file"); } catch { linkMade = false; }

const cases = [
  ["a regular file reads, utf8 intact", "ok.txt", (r) => r.ok && r.text === "héllo\n" && r.bytes.length === 7],
  ["an absent path is 'absent' (the ordinary case)", "nope.txt", (r) => !r.ok && r.reason === "absent"],
  ["exactly the cap is allowed (boundary)", "atcap.bin", (r) => r.ok && r.bytes.length === CAP],
  ["cap+1 is refused as oversize (sparse file, never allocated)", "overcap.bin", (r) => !r.ok && r.reason === "oversize"],
  ["a directory is not-regular", "adir", (r) => !r.ok && r.reason === "not-regular"],
];
for (const [label, name, pred] of cases) {
  check(`sync: ${label}`, pred(m.readBoundedRegularFileSync(f(name), CAP)));
  check(`async: ${label}`, pred(await m.readBoundedRegularFile(f(name), CAP)));
}
if (linkMade) {
  check("sync: a symlink is refused as link (never followed)", (() => { const r = m.readBoundedRegularFileSync(f("link.txt"), CAP); return !r.ok && r.reason === "link"; })());
  check("async: a symlink is refused as link", (await m.readBoundedRegularFile(f("link.txt"), CAP)).reason === "link");
} else console.log("SKIP  symlink cases: cannot create a file symlink here (an OS-privilege property)");
{ // a junction/dir-link is also a link, on every OS
  const target = f("adir");
  fs.symlinkSync(target, f("dirlink"), "junction");
  const r = m.readBoundedRegularFileSync(f("dirlink"), CAP);
  check("sync: a directory link/junction is refused (link or not-regular), never read", !r.ok && (r.reason === "link" || r.reason === "not-regular"));
}
{
  const o = m.openRegularNoBlockSync(f("hl-a"), { maxBytes: CAP, refuseHardLinks: true });
  check("openRegularNoBlockSync: refuseHardLinks refuses nlink>1", !o.ok && o.reason === "hardlink");
  const o2 = m.openRegularNoBlockSync(f("hl-a"), { maxBytes: CAP });
  check("openRegularNoBlockSync: a hard link is allowed when not asked to refuse it", o2.ok === true);
  if (o2.ok) fs.closeSync(o2.fd);
}
{ // a file that GROWS past the cap after the size check is still bounded by the read loop
  const r = (() => {
    const o = m.openRegularNoBlockSync(f("ok.txt"), { maxBytes: CAP });
    if (!o.ok) return null;
    try { fs.writeFileSync(f("ok.txt"), "y".repeat(CAP + 10)); return m.readFdBoundedSync(o.fd, CAP); }
    finally { fs.closeSync(o.fd); }
  })();
  check("readFdBoundedSync: a file that grew past the cap after the size check returns null (never half-read)", r === null);
}
{ const o = m.openRegularNoBlockSync(f("created.txt"), { maxBytes: CAP, create: true, mode: 0o644, access: fs.constants.O_RDWR | fs.constants.O_APPEND });
  check("openRegularNoBlockSync: create:true makes an absent file", o.ok === true && fs.existsSync(f("created.txt")));
  if (o.ok) fs.closeSync(o.fd); }

// ---- FIFO (POSIX only), in a child under a hard timeout ----
if (POSIX) {
  const fifo = f("a.fifo");
  execFileSync("mkfifo", [fifo]);
  fs.writeFileSync(f("decoy.txt"), "small and regular"); // the "regular at lstat time" stand-in (ok.txt was grown above)
  for (const mode of ["static", "swap"]) {
    const r = spawnSync(process.execPath, [HERE, "child", mode, fifo, f("decoy.txt")], { encoding: "utf8", timeout: 30000 });
    const res = /RESULT (.*)/.exec(r.stdout ?? "");
    const o = res ? JSON.parse(res[1]) : {};
    check(`FIFO (${mode}): the sync read RETURNS (pre-fix / without O_NONBLOCK it blocks forever and the child is killed)`, r.error === undefined && r.signal === null && r.status === 0);
    check(`FIFO (${mode}): refused as not-regular`, o.ok === false && o.reason === "not-regular");
    check(`FIFO (${mode}): the call returned and held the main thread for at most ${o.gap}ms`, typeof o.gap === "number" && o.gap < 3000);
    if (mode === "static") check("FIFO (static): the async twin refuses it too", o.asyncReason === "not-regular");
  }
} else console.log("SKIP  FIFO cases: need mkfifo (POSIX only)");

// ---- writeNewFileExclusiveSync over a planted tmp path ----
{
  fs.writeFileSync(f("tmp-stale"), "stale");
  m.writeNewFileExclusiveSync(f("tmp-stale"), "fresh");
  check("exclusive write: a stale regular file at the tmp name is replaced", fs.readFileSync(f("tmp-stale"), "utf8") === "fresh");
  if (linkMade) {
    fs.writeFileSync(f("victim.txt"), "victim");
    fs.rmSync(f("tmp-link"), { force: true });
    fs.symlinkSync(f("victim.txt"), f("tmp-link"), "file");
    m.writeNewFileExclusiveSync(f("tmp-link"), "fresh");
    check("exclusive write: a symlink at the tmp name is replaced, its target is NOT written through", fs.readFileSync(f("victim.txt"), "utf8") === "victim" && fs.lstatSync(f("tmp-link")).isFile());
  }
  fs.mkdirSync(f("tmp-dir"));
  let threw = false; try { m.writeNewFileExclusiveSync(f("tmp-dir"), "x"); } catch { threw = true; }
  check("exclusive write: a directory at the tmp name is never removed — the write throws", threw && fs.statSync(f("tmp-dir")).isDirectory());
  if (POSIX) {
    execFileSync("mkfifo", [f("tmp-fifo")]);
    const r = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(MOD)}).then(m => { m.writeNewFileExclusiveSync(${JSON.stringify(f("tmp-fifo"))}, "fresh"); console.log("DONE"); })`], { encoding: "utf8", timeout: 30000 });
    check("exclusive write: a FIFO at the tmp name is unlinked and replaced (pre-fix writeFileSync on it blocks forever)", r.status === 0 && /DONE/.test(r.stdout ?? "") && fs.lstatSync(f("tmp-fifo")).isFile());
  }
}

// ---- copyTreeExclusiveSync ----
{
  fs.mkdirSync(f("tree-src/sub"), { recursive: true });
  fs.writeFileSync(f("tree-src/a.txt"), "A"); fs.writeFileSync(f("tree-src/sub/b.txt"), "B");
  m.copyTreeExclusiveSync(f("tree-src"), f("tree-dst"));
  check("copyTreeExclusiveSync: copies nested files byte-for-byte", fs.readFileSync(f("tree-dst/a.txt"), "utf8") === "A" && fs.readFileSync(f("tree-dst/sub/b.txt"), "utf8") === "B");
  let threw = false; try { m.copyTreeExclusiveSync(f("tree-src"), f("tree-dst")); } catch (e) { threw = e.code === "EEXIST"; }
  check("copyTreeExclusiveSync: an existing destination root is refused (EEXIST), never merged into", threw);
  // (a planted entry INSIDE the fresh root is exercised end-to-end in skills-inject-bounded-reads.mjs, where the
  // plant is timed right after the daemon's own mkdir)
}

finishAndExit(failures);
