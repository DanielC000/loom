import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card 36d9306f — the claimed home's identity is pinned right after the post-lock re-check and asserted before every boot
// write stage (src/boot-precheck.ts pinHome; index.ts, Db `afterOpen`, takeBackup `guard`).
//
// Everything below runs in-process against REAL files, with the exit injected to throw (no sleeps, no daemon, no real home):
// the swap is performed by the test between the pin and the stage, which is exactly the window the card closes.
//   (1) swap `x` (plain dir at pin time) for a link to a stamped "real" home: assertHome refuses, releases the claim, names the stage;
//       stat through the link reports the real home's inode (the Windows junction proof);
//   (2) Db(file, {afterOpen}) opened through the swap refuses BEFORE any pragma/SCHEMA/migration: the real DB bytes and its
//       table list are unchanged. CONTROL: the same open without afterOpen on a copy DOES migrate it (the instrument can see it);
//   (3) takeBackup with the guard refuses before writing a snapshot or its directory into the real home;
//   (4) a swap reverted to a NEW directory of the same name is refused by dev/ino, where recheckHomeAfterLock alone is fooled;
//   (5) innocent boot: nothing swapped, every assertion passes, the Db opens and migrates;
//   (6) static: on comment-stripped index.ts every boot write stage is preceded by assertHome, afterOpen/guard are wired, and no
//       await sits between the re-check and the pin.
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

useOwnLoomHome("loom-home-pin-");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = (f) => pathToFileURL(path.join(here, "..", "dist", f)).href;
const { pinHome, recheckHomeAfterLock } = await import(dist("boot-precheck.js"));
const { acquireHomeLock } = await import(dist("home-lock.js"));
const { Db } = await import(dist("db.js"));
const { takeBackup } = await import(dist("orchestration/db-backup.js"));
const linkType = process.platform === "win32" ? "junction" : "dir";
const exit = (code) => { throw new Error("EXIT-" + code); };
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const tables = (f) => { const c = new Database(f, { readonly: true }); try { return c.prepare("select name from sqlite_master where type='table' order by name").all().map((r) => r.name).join(","); } finally { c.close(); } };

/** A fresh scenario: root/x is a plain dir, the home is root/x/.loom; root/real/.loom holds a bare sqlite DB with ONE table. */
async function scenario(givenRoot, realExit = false) {
  const root = givenRoot ?? mkdtempManaged("loom-hp-");
  const real = path.join(root, "real"), x = path.join(root, "x");
  const realHome = path.join(real, ".loom");
  fs.mkdirSync(realHome, { recursive: true });
  const realDb = path.join(realHome, "loom.db");
  const seed = new Database(realDb);
  seed.exec("create table sentinel(v text); insert into sentinel values ('real');");
  seed.close();
  fs.mkdirSync(x);
  const raw = path.join(x, ".loom");
  const claimed = await acquireHomeLock(raw);
  let released = false;
  const lock = { endpoint: claimed.endpoint, release() { released = true; claimed.release(); } };
  const assertHome = pinHome(lock, raw, raw, realExit ? { env: {} } : { env: {}, exit }); // realExit: the REAL process.exit(1)
  const swapToReal = () => { fs.rmSync(x, { recursive: true, force: true }); fs.symlinkSync(real, x, linkType); };
  return { root, real, realHome, realDb, x, raw, lock, assertHome, swapToReal, wasReleased: () => released, claimed };
}
const snapshotNames = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort().join(",") : "(absent)");

// Child mode: the two cases that leave a deliberately-unclosed handle on the real DB. Prints one RESULT line and exits.
// Crash-log child modes: this process's LOOM_HOME is the scratch home root/x/.loom (set by the parent), so CRASHLOG_PATH resolves
// through `x`. The REAL crash handlers are installed, then `x` is swapped for a link to the real home and the process exits for real.
if (process.argv[2] === "crash-refused" || process.argv[2] === "crash-control") {
  const { installCrashHandlers } = await import(dist("crashlog.js"));
  const s = await scenario(process.env.HP_ROOT, true);
  installCrashHandlers();
  s.swapToReal();
  console.error = () => {};
  if (process.argv[2] === "crash-refused") s.assertHome("ensureDirs"); // refuses: real process.exit(1) with the exit hook armed
  process.exit(1); // control: the same exit with nothing suppressing the hook
}
if (process.argv[2] === "db" || process.argv[2] === "backup-opened") {
  const s = await scenario(process.env.HP_ROOT);
  const quiet = console.error; console.error = () => {};
  let result;
  if (process.argv[2] === "db") {
    const bytesBefore = sha(s.realDb), tablesBefore = tables(s.realDb);
    const control = path.join(s.root, "control.db");
    fs.copyFileSync(s.realDb, control);
    new Db(control, {}).close(); // the control: no afterOpen, so the migrations run on the copy
    s.swapToReal();
    let threw = "";
    try { new Db(path.join(s.raw, "loom.db"), { afterOpen: () => s.assertHome("loom.db migrations") }); } catch (e) { threw = e.message; }
    result = { controlMigrated: tables(control) !== tablesBefore, threw, tablesBefore, tablesAfter: tables(s.realDb), bytesBefore, bytesAfter: sha(s.realDb) };
  } else {
    let calls = 0;
    const guard = () => { calls++; if (calls === 2) s.assertHome("the backup (opened)"); };
    s.swapToReal();
    const out = await takeBackup({ reason: "boot", keep: 3, srcDbPath: path.join(s.raw, "loom.db"), destDir: path.join(s.raw, "backups", "auto"), guard });
    const auto = path.join(s.realHome, "backups", "auto");
    const snaps = fs.existsSync(auto) ? fs.readdirSync(auto).filter((f) => /^loom-.*\.db$/.test(f)).length : 0;
    result = { calls, out, snaps };
  }
  console.error = quiet;
  console.log("RESULT " + JSON.stringify(result));
  process.exit(0);
}
function runCrashChild(mode) {
  const root = mkdtempManaged("loom-hpc-");
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode], {
    env: hermeticSpawnEnv({ loomHome: root, loomHomeEnv: path.join(root, "x", ".loom"), extra: { HP_ROOT: root } }), encoding: "utf8", timeout: 120_000,
  });
  const realHome = path.join(root, "real", ".loom");
  return { status: r.status, stderr: r.stderr || "", crash: fs.existsSync(realHome) ? fs.readdirSync(realHome).filter((f) => /^crash\.log/.test(f)) : ["(real home missing)"] };
}
function runChild(mode) {
  const root = mkdtempManaged("loom-hpc-");
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode], { env: hermeticSpawnEnv({ loomHome: root, extra: { HP_ROOT: root } }), encoding: "utf8", timeout: 120_000 });
  const line = (r.stdout || "").split(/\r?\n/).find((l) => l.startsWith("RESULT "));
  if (!line) console.log(`child ${mode} produced no RESULT (status=${r.status}) stderr: ${(r.stderr || "").slice(0, 400)}`);
  return line ? JSON.parse(line.slice(7)) : {};
}

{
  const s = await scenario();
  check("(0) before any swap the assertion passes", (() => { try { s.assertHome("noop"); return true; } catch { return false; } })());
  const pinnedIno = fs.statSync(s.raw, { bigint: true }).ino;
  s.swapToReal();
  const through = fs.statSync(s.raw, { bigint: true }), realStat = fs.statSync(s.realHome, { bigint: true });
  check(`(1) stat through the swapped path reports the REAL home's inode (platform ${process.platform}, ${linkType}): ${through.ino} == ${realStat.ino} != pinned ${pinnedIno}`, through.ino === realStat.ino && through.ino !== pinnedIno);
  const before = snapshotNames(s.realHome);
  const errLines = [];
  const origErr = console.error; console.error = (m) => errLines.push(String(m));
  let threw = "";
  try { s.assertHome("ensureDirs"); } catch (e) { threw = e.message; } finally { console.error = origErr; }
  check("(1) assertHome refuses the swapped home through the injected exit(1)", threw === "EXIT-1");
  check("(1) ...with the REFUSING message naming the stage", errLines.some((l) => l.includes("[boot] REFUSING to start") && l.includes("(before: ensureDirs)")));
  check("(1) ...and released the claim", s.wasReleased());
  check("(1) ...and wrote nothing into the real home", snapshotNames(s.realHome) === before);

  // (3) takeBackup: guard refuses before the first write.
  let backupThrew = "";
  try {
    await takeBackup({ reason: "boot", keep: 3, srcDbPath: path.join(s.raw, "loom.db"), destDir: path.join(s.raw, "backups", "auto"), guard: () => s.assertHome("the backup") });
  } catch (e) { backupThrew = e.message; }
  check("(3) takeBackup's guard refuses through the swap", backupThrew === "EXIT-1");
  check("(3) ...and no backups dir or snapshot reached the real home", !fs.existsSync(path.join(s.realHome, "backups")));
}
{
  // (2) the Db open through the swap: refused before any pragma/SCHEMA/migration. A refusal leaves the opened handle open
  // (never closed), so this runs in a child whose exit releases it and lets the parent clean the temp dir.
  const r = runChild("db");
  check("(2) CONTROL: opening the same DB without afterOpen DOES migrate it (the instrument sees a migration)", r.controlMigrated === true);
  check("(2) Db opened through the swapped home refuses in afterOpen", r.threw === "EXIT-1");
  check("(2) ...and the REAL loom.db table list is unchanged (no SCHEMA / migration ran)", r.tablesBefore === r.tablesAfter);
  check("(2) ...and its bytes are unchanged", r.bytesBefore === r.bytesAfter);
}
{
  // (3b) the second guard (after the source is opened) also refuses: the first passes, the swap lands, the second refuses.
  const r = runChild("backup-opened");
  check("(3b) the guard ran a second time after the open and refused (the injected throw is swallowed by takeBackup's best-effort catch: null result)", r.calls === 2 && r.out === null);
  check("(3b) ...and no snapshot was written", r.snaps === 0);
}
{
  // (3c) a refusal with the REAL crash handlers armed must not write crash.log through the swapped path into the real home.
  const ctl = runCrashChild("crash-control");
  check(`(3c) CONTROL: the same swap + real exit(1) with nothing suppressing the exit hook DOES write crash.log into the real home (status=${ctl.status}, files=${ctl.crash.join(",")})`, ctl.status === 1 && ctl.crash.includes("crash.log"));
  const ref = runCrashChild("crash-refused");
  check(`(3c) a refused boot exits 1 through the real process.exit (status=${ref.status})`, ref.status === 1);
  check(`(3c) ...and NO crash.log or crash.log.* reached the real home (files=${ref.crash.join(",") || "none"})`, ref.crash.length === 0);
}
{
  // (4) swap reverted to a NEW dir of the same name.
  const s = await scenario();
  fs.renameSync(s.x, s.x + "-old");
  fs.mkdirSync(s.raw, { recursive: true });
  let t = ""; const origErr = console.error; console.error = () => {};
  try { s.assertHome("ensureDirs"); } catch (e) { t = e.message; } finally { console.error = origErr; }
  check("(4) a same-name replacement directory is refused by the dev/ino pin", t === "EXIT-1");
  let rc = "";
  try { recheckHomeAfterLock(s.lock, s.raw, s.raw, { env: {}, exit }); rc = "passed"; } catch (e) { rc = e.message; }
  check("(4) ...where recheckHomeAfterLock (predicate + endpoint only) is fooled: it passes", rc === "passed");
}
{
  // (5) innocent boot.
  const s = await scenario();
  let ok = true;
  try { s.assertHome("a"); s.assertHome("b"); } catch { ok = false; }
  check("(5) nothing swapped: repeated assertions pass", ok && !s.wasReleased());
  const db = new Db(path.join(s.raw, "loom.db"), { afterOpen: () => s.assertHome("loom.db migrations") });
  check("(5) ...and the Db opens and migrates", tables(path.join(s.raw, "loom.db")).split(",").length > 5);
  db.close();
  s.claimed.release();
}
{
  // (6) static order in index.ts.
  const src = fs.readFileSync(path.join(here, "..", "src", "index.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const at = (needle, from = 0) => src.indexOf(needle, from);
  const recheck = at("recheckHomeAfterLock(homeLock, LOOM_HOME_RAW, LOOM_HOME);");
  const pin = at("pinHome(homeLock, LOOM_HOME_RAW, LOOM_HOME)");
  const between = recheck >= 0 && pin > recheck ? src.slice(recheck + "recheckHomeAfterLock(homeLock, LOOM_HOME_RAW, LOOM_HOME);".length, pin) : "x";
  check("(6) pinHome follows the re-check with no await/other call between", recheck >= 0 && pin > recheck && /^\s*(const assertHome =\s*)?$/.test(between));
  const stages = [
    ['assertHome("the crash handlers")', "installCrashHandlers();"],
    ['assertHome("ensureDirs")', "ensureDirs();"],
    ['assertHome("seedGlobalSkills")', "seedGlobalSkills()"],
    ['assertHome("takeBackup")', "await takeBackup("],
    ['assertHome("the DB open")', "new Db("],
  ];
  let prev = pin;
  for (const [guardCall, stage] of stages) {
    const g = at(guardCall, prev), st = at(stage, prev);
    check(`(6) ${guardCall} precedes ${stage}, in order`, g > prev && st > g);
    prev = st;
  }
  check("(6) takeBackup is passed the guard and Db the afterOpen assertion",
    /await takeBackup\(\{[^}]*guard: \((opened)?\) => assertHome\([^)]*\)/.test(src) && /new Db\(undefined, \{ afterOpen: \((opened)?\) => assertHome\(/.test(src));
  check("(6) both opens hand the OPENED handle to assertHome (07f2acd2)",
    /guard: \(opened\) => assertHome\("the backup", opened\)/.test(src) && /afterOpen: \(opened\) => assertHome\("loom\.db migrations", opened\)/.test(src));
}

await finishAndExit(failures === 0 ? 0 : 1);
