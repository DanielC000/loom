// fs-git B1 round 14, the automatic database backup (TS test db-backup): a boot snapshot, the periodic one, rotation and a destination that cannot be written.
// The judge reads the snapshot files in LOOM_HOME/backups/auto with node:sqlite and plants files there while the daemon is stopped.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const sqlite = createRequire(import.meta.url)("node:sqlite");
const COVERS = ["POST /api/projects", "POST /api/projects/:id/tasks", "PATCH /api/platform/config", "GET /api/version", "daemon boot (database backup)", "periodic database backup"];
const SNAPSHOT = /^loom-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.db$/;

const autoDir = (c) => path.join(c.daemon.loomHome, "backups", "auto");
const loomFiles = (c) => { try { return fs.readdirSync(autoDir(c)).filter((n) => /^loom-.*\.db$/.test(n)).sort(); } catch { return []; } };
// A snapshot that is missing, empty or short of a table reads as "unreadable", so the check that compares it fails by its own label instead of throwing.
const unreadable = (fn) => { try { return fn(); } catch { return "unreadable"; } };
const query = (file, sql) => unreadable(() => { const db = new sqlite.DatabaseSync(file, { readOnly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } });
const count = (file, table) => { const rows = query(file, `SELECT COUNT(*) AS n FROM ${table}`); return rows === "unreadable" ? rows : rows[0].n; };
const titles = (file) => { const rows = query(file, "SELECT title FROM tasks"); return rows === "unreadable" ? rows : rows.map((r) => r.title); };
const readOr = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };
const reached = (cond, what, timeoutMs = 20000) => waitFor(cond, { what, timeoutMs }).then(() => true, () => false);
const newest = (c) => path.join(autoDir(c), loomFiles(c).at(-1));
const age = (file, iso) => { const t = new Date(iso); fs.utimesSync(file, t, t); };

export default [
  own("db-backup-a-boot-snapshots-an-existing-database-with-the-data-a-crash-left-in-the-write-ahead-log-and-a-fresh-install-writes-none", "a first boot of an empty home writes no snapshot; after a crash the next boot writes a snapshot with every committed row, named without a colon", COVERS, async (c) => {
    c.eq("(fresh install) the first boot of an empty home wrote no snapshot", loomFiles(c), []);
    const p = await c.project();
    for (let i = 0; i < 3; i++) c.status(`(setup) task ${i}`, await c.api.post(`/api/projects/${p.id}/tasks`, { title: `BACKUP-MARK-${i}` }), 201);
    const live = new sqlite.DatabaseSync(path.join(c.daemon.loomHome, "loom.db"), { readOnly: true });
    const before = { projects: live.prepare("SELECT COUNT(*) AS n FROM projects").get().n, tasks: live.prepare("SELECT COUNT(*) AS n FROM tasks").get().n };
    live.close();
    await c.daemon.crashAndRestart();
    const written = await reached(() => loomFiles(c).length >= 1, "the boot snapshot");
    c.check("(boot) the boot after the crash wrote a snapshot", written);
    if (!written) return;
    const names = loomFiles(c);
    const file = newest(c);
    c.check("(boot) the snapshot's name has the loom-<timestamp>.db shape and no colon", names.every((n) => SNAPSHOT.test(n)) && !names.some((n) => n.includes(":")));
    c.eq("(boot) the snapshot opens as a database with the rows the crashed daemon had committed", [count(file, "projects"), count(file, "tasks")], [before.projects, before.tasks]);
    c.eq("(boot) the three tasks written just before the crash are in it", (titles(file) === "unreadable" ? [] : titles(file)).filter((t) => t.startsWith("BACKUP-MARK-")).sort(), ["BACKUP-MARK-0", "BACKUP-MARK-1", "BACKUP-MARK-2"]);
  }),

  own("db-backup-b-the-periodic-snapshot-keeps-only-the-newest-by-modified-time-and-never-touches-another-file-and-is-off-when-disabled", "with the platform backup keep and interval set, a daemon with a short tick prunes older snapshots by modified time and leaves other files; a disabled or zero interval writes only the boot one", COVERS, async (c) => {
    c.status("(setup) a keep of three and an interval of one minute", await c.api.patch("/api/platform/config", { backup: { keep: 3, intervalMinutes: 1 } }), 200);
    const dir = autoDir(c);
    await c.daemon.stop({ keep: true });
    fs.mkdirSync(dir, { recursive: true });
    const planted = [];
    for (let i = 0; i < 5; i++) { const f = path.join(dir, `loom-2026-06-04T00-00-0${i}.000Z.db`); fs.writeFileSync(f, `snapshot ${i}`); age(f, `2026-06-04T00:00:0${i}Z`); planted.push(path.basename(f)); }
    const lastByName = path.join(dir, "loom-2099-01-01T00-00-00.000Z.db"); // sorts after every real snapshot, modified long ago
    fs.writeFileSync(lastByName, "named last, old"); age(lastByName, "2026-06-03T00:00:00Z"); planted.push(path.basename(lastByName));
    const sentinel = path.join(dir, "pre-manual-keepme.db.txt"); fs.writeFileSync(sentinel, "do not delete");
    const manual = path.join(dir, "backup-old.db"); fs.writeFileSync(manual, "manual");
    c.daemon.extraEnv.LOOM_BACKUP_INTERVAL_MS = "400";
    await c.daemon.start();
    await reached(() => { const f = loomFiles(c); return f.length === 3 && !f.some((n) => planted.includes(n)); }, "only the three newest snapshots left", 30000);
    const kept = loomFiles(c);
    c.eq("(rotation) three snapshots are left and none of the planted ones, whatever their names sort as, so the pruning went by modified time", { left: kept.length, plantedLeft: kept.filter((n) => planted.includes(n)), shapes: kept.every((n) => SNAPSHOT.test(n)) }, { left: 3, plantedLeft: [], shapes: true });
    c.eq("(rotation) a file that is not loom-*.db was left alone, whatever it looks like", [readOr(sentinel), readOr(manual)], ["do not delete", "manual"]);
    c.check("(periodic) a periodic snapshot opens as a database with the projects in it", kept.length > 0 && count(path.join(dir, kept[0]), "projects") !== "unreadable" && count(path.join(dir, kept[0]), "projects") >= 1);

    for (const [label, backup] of [["interval 0", { intervalMinutes: 0 }], ["disabled", { enabled: false }]]) {
      c.status(`(${label}) the override`, await c.api.patch("/api/platform/config", { backup: { keep: 3, intervalMinutes: 1, enabled: true, ...backup } }), 200); // written while the daemon is up
      await c.daemon.stop({ keep: true });
      for (const n of loomFiles(c)) fs.rmSync(path.join(dir, n), { force: true });
      await c.daemon.start();
      c.check(`(${label}) the boot wrote a snapshot`, await reached(() => loomFiles(c).length >= 1, `the boot snapshot (${label})`));
      const first = loomFiles(c);
      await new Promise((r) => setTimeout(r, 2400)); // six ticks of the 400 ms test cadence would have passed
      c.eq(`(${label}) no periodic snapshot followed the boot one`, loomFiles(c), first);
    }
  }),

  own("db-backup-c-a-backup-directory-that-cannot-be-made-does-not-stop-the-daemon", "when the backups path is a plain file the boot snapshot fails and the daemon still comes up and keeps answering", COVERS, async (c) => {
    await c.daemon.stop({ keep: true });
    const blocked = path.join(c.daemon.loomHome, "backups");
    fs.rmSync(blocked, { recursive: true, force: true });
    fs.writeFileSync(blocked, "I am a file, not a directory");
    let up = true;
    try { await c.daemon.start(); } catch { up = false; }
    c.check("(blocked) the daemon comes up although its backup directory cannot be made", up);
    if (!up) return;
    c.status("(blocked) the daemon is up", await c.api.get("/api/version"), 200);
    c.status("(blocked) it still serves writes", await c.api.post("/api/projects", { name: c.uniq("p"), repoPath: c.makeRepo() }), 201);
    c.eq("(blocked) the file in the way is untouched", fs.readFileSync(blocked, "utf8"), "I am a file, not a directory");
  }),
];
