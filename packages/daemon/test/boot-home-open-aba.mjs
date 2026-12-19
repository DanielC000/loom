import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card 07f2acd2 — a home retargeted A -> real -> A INSIDE the loom.db / backup-source open (src/boot-precheck.ts openedFileRefusal).
//
// The path-level pin of 36d9306f stats the home by path AFTER the open; when the link is back on A by then it passes while the handle
// is on the REAL home's loom.db. The fix reads `PRAGMA database_list` (POSIX: the canonical path of the directory the open landed in)
// and compares that directory's dev/ino with the pin. POSIX only: on win32 the stored name still runs through the junction (a past
// retarget is invisible to JS), the documented residual (rust card f7c02809, docs/decisions/36d9306f-*.md), so this file SKIPs there.
//   (1) CONTROL: Db opened on the real home, link flipped back to A inside afterOpen, path-only assertHome PASSES and the real DB migrates
//       (the instrument sees the ABA the old check was blind to);
//   (2) the same ABA with the handle passed to assertHome is refused BEFORE any pragma/SCHEMA/migration: the real DB bytes are unchanged;
//   (3) takeBackup: CONTROL (path-only guard) snapshots the REAL DB; with the handle the second guard refuses and no snapshot is written;
//   (4) innocent boot: nothing swapped, the handle check passes and the Db opens and migrates;
//   (5) an empty stored file name fails closed; (6) a loom.db that is itself a symlink to another directory is refused (unsupported).
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform === "win32") {
  console.log("SKIP  boot-home-open-aba: POSIX-only (win32 residual: see docs/decisions/36d9306f-*.md, rust card f7c02809)");
  process.exit(0);
}

useOwnLoomHome("loom-home-open-aba-");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = (f) => pathToFileURL(path.join(here, "..", "dist", f)).href;
const { pinHome } = await import(dist("boot-precheck.js"));
const { acquireHomeLock } = await import(dist("home-lock.js"));
const { Db } = await import(dist("db.js"));
const { takeBackup } = await import(dist("orchestration/db-backup.js"));
const exit = (code) => { throw new Error("EXIT-" + code); };
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const tables = (f) => { const c = new Database(f, { readonly: true }); try { return c.prepare("select name from sqlite_master where type='table' order by name").all().map((r) => r.name).join(","); } finally { c.close(); } };

/** root/link is a symlink to root/a (the claimed home is root/link/.loom, pinned to a/.loom); root/r/.loom holds the "real" one-table DB. */
async function scenario() {
  const root = mkdtempManaged("loom-aba-");
  const a = path.join(root, "a"), r = path.join(root, "r"), link = path.join(root, "link");
  fs.mkdirSync(path.join(a, ".loom"), { recursive: true });
  fs.mkdirSync(path.join(r, ".loom"), { recursive: true });
  const realDb = path.join(r, ".loom", "loom.db");
  const seed = new Database(realDb);
  seed.exec("create table sentinel(v text); insert into sentinel values ('real');");
  seed.close();
  // takeBackup skips a source that does not exist yet (a fresh install), so the pinned home needs its own DB for the first guard to run.
  const own = new Database(path.join(a, ".loom", "loom.db"));
  own.exec("create table own(v text);");
  own.close();
  fs.symlinkSync(a, link);
  const raw = path.join(link, ".loom");
  const claimed = await acquireHomeLock(raw);
  const lock = { endpoint: claimed.endpoint, release() { claimed.release(); } };
  const assertHome = pinHome(lock, raw, raw, { env: {}, exit });
  const point = (target) => { fs.unlinkSync(link); fs.symlinkSync(target, link); };
  return { root, a, r, link, raw, realDb, assertHome, claimed, toReal: () => point(r), toA: () => point(a) };
}

const quiet = console.error;
{
  // (1) CONTROL: the path-only assertion is blind to the ABA.
  const s = await scenario();
  const before = tables(s.realDb);
  s.toReal();
  let threw = "";
  try { new Db(path.join(s.raw, "loom.db"), { afterOpen: () => { s.toA(); s.assertHome("loom.db migrations"); } }); } catch (e) { threw = e.message; }
  check("(1) CONTROL: the path-only assertion PASSES an open that landed on the real home (the ABA is invisible to it)", threw === "");
  check("(1) CONTROL: ...and the REAL loom.db was migrated through it (the harm is real)", tables(s.realDb) !== before);
  s.claimed.release();
}
{
  // (2) the same ABA with the handle: refused before any pragma/SCHEMA/migration.
  const s = await scenario();
  const bytes = sha(s.realDb), before = tables(s.realDb);
  s.toReal();
  const lines = []; console.error = (m) => lines.push(String(m));
  let threw = "";
  try { new Db(path.join(s.raw, "loom.db"), { afterOpen: (h) => { s.toA(); s.assertHome("loom.db migrations", h); } }); } catch (e) { threw = e.message; } finally { console.error = quiet; }
  check("(2) the handle check refuses the ABA through the injected exit(1)", threw === "EXIT-1");
  check("(2) ...naming the stage and the opened database's directory", lines.some((l) => l.includes("opened in a different directory") && l.includes("(before: loom.db migrations)")));
  check("(2) ...and the REAL loom.db table list and bytes are unchanged", tables(s.realDb) === before && sha(s.realDb) === bytes);
}
{
  // (3) takeBackup: the source is opened on the real home between the two guard calls.
  const control = await scenario();
  let calls = 0;
  const guardControl = () => { calls++; if (calls === 1) { control.assertHome("the backup"); control.toReal(); } else { control.toA(); control.assertHome("the backup (opened)"); } };
  const outControl = await takeBackup({ reason: "boot", keep: 3, srcDbPath: path.join(control.raw, "loom.db"), destDir: path.join(control.a, ".loom", "backups"), guard: guardControl });
  check("(3) CONTROL: with a path-only guard the backup SNAPSHOTS the real home's DB", typeof outControl === "string" && fs.existsSync(outControl));
  control.claimed.release();

  const s = await scenario();
  calls = 0;
  const dest = path.join(s.a, ".loom", "backups");
  const guard = (opened) => { calls++; if (calls === 1) { s.assertHome("the backup"); s.toReal(); } else { s.toA(); s.assertHome("the backup (opened)", opened); } };
  console.error = () => {};
  let out;
  try { out = await takeBackup({ reason: "boot", keep: 3, srcDbPath: path.join(s.raw, "loom.db"), destDir: dest, guard }); } finally { console.error = quiet; }
  check("(3) with the handle the second guard ran and refused (takeBackup swallows the injected throw: null)", calls === 2 && out === null);
  check("(3) ...and no snapshot was written", !fs.existsSync(dest) || fs.readdirSync(dest).filter((f) => /^loom-.*\.db$/.test(f)).length === 0);
}
{
  // (4) innocent boot.
  const s = await scenario();
  let threw = "";
  let db;
  try { db = new Db(path.join(s.raw, "loom.db"), { afterOpen: (h) => s.assertHome("loom.db migrations", h) }); } catch (e) { threw = e.message; }
  check("(4) nothing swapped: the handle check passes and the Db opens and migrates", threw === "" && tables(path.join(s.a, ".loom", "loom.db")).split(",").length > 5);
  db?.close();
  s.claimed.release();
}

{
  // (5) fail closed when the handle reports no file name (a seam: a fake handle; real boot opens always store a name).
  const s = await scenario();
  console.error = () => {};
  let threw = "";
  try { s.assertHome("loom.db migrations", { pragma: () => [{ seq: 0, name: "main", file: "" }] }); } catch (e) { threw = e.message; } finally { console.error = quiet; }
  check("(5) an opened handle with an empty stored file name is refused (fail closed)", threw === "EXIT-1");
  s.claimed.release();
}
{
  // (6) accepted-unsupported: a loom.db that is itself a symlink into another directory resolves to that directory and is refused,
  // with the remedy in the message (link or relocate the whole LOOM_HOME instead).
  const s = await scenario();
  fs.rmSync(path.join(s.a, ".loom", "loom.db"));
  fs.symlinkSync(s.realDb, path.join(s.a, ".loom", "loom.db"));
  const lines = []; console.error = (m) => lines.push(String(m));
  let threw = "";
  try { new Db(path.join(s.raw, "loom.db"), { afterOpen: (h) => s.assertHome("loom.db migrations", h) }); } catch (e) { threw = e.message; } finally { console.error = quiet; }
  check("(6) a symlinked loom.db leaf is refused (SQLite stores the leaf-resolved path)", threw === "EXIT-1");
  check("(6) ...with the remedy hint naming the whole LOOM_HOME", lines.some((l) => l.includes("link or relocate the whole LOOM_HOME")));
}

await finishAndExit(failures === 0 ? 0 : 1);
