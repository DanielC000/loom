// fs-git B1 round 24: a stale-key latch whose migrate WRITE fails at boot (TS test merge-quarantine-failed-migrate-latch-owner, scenarios 1 and 2: a raw clear by id of the stale hash keeps the only durable copy, a legitimate clear deletes it).
// The TS test makes the write fail by replacing fs.openSync in-process; the judge cannot, so the latch directory is made read-only (chmod 0555) while the daemon boots: reading and listing it keep working, creating the temp file for the new key fails. Linux only: skipped on win32 and wherever a write into a read-only directory succeeds (root); the skip carries the probe's result.
// Scenario 2 clears with POST /internal/merge-quarantine/clear (clearMergeQuarantineReporting, the function the TS S2 calls on a resolvable folder), not by path. Cleanup hazard: a run killed while the latch directory is read-only (`<run root>/h/merge-quarantines` at 0555) leaves a directory a non-root rm -rf cannot delete; run chmod -R u+w on it first. The judge's teardown and the box's run-folder cleanup do not do that.
// Planted state, not a product route: a valid latch file named by the old key of a subfolder project is written into the stopped daemon's home. The permissions are restored in a finally and before any clear.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { clearId, dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir, read, subdirProject } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"];

/** The result of writing into a throwaway read-only directory: "denied" when the write fails, so the permission trick works on this host. */
function probeReadOnlyDir() {
  const dir = tempDir("ljr-ro-");
  try {
    fs.chmodSync(dir, 0o555);
    try { fs.writeFileSync(path.join(dir, "probe"), "x"); return "write succeeded"; } catch (e) { return e.code === "EACCES" || e.code === "EPERM" ? "denied" : `error ${e.code}`; }
  } finally { fs.chmodSync(dir, 0o755); fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Runs `body` with a stale-key latch planted and the daemon booted over a read-only latch directory, and restores the permissions before `body` runs. When this host cannot run it the skip is recorded and `body` does not run. */
async function withFailedMigrate(c, tag, body) {
  if (process.platform === "win32") { c.skip(`(failed migrate, ${tag})`, "win32: directory permission bits do not stop a file create there"); return; }
  const probe = probeReadOnlyDir();
  if (probe !== "denied") { c.skip(`(failed migrate, ${tag})`, `a write into a read-only directory did not fail on this host (probe: ${probe})`); return; }
  const p = await subdirProject(c, `team-${tag}`);
  const stale = `${hashOf(keyOf(p.dir))}.json`;
  const t = { ...p, stale, fresh: `${hashOf(keyOf(p.repo))}.json`, reason: `planted stale-key latch (${tag})` };
  const planted = { repoPath: p.dir, branch: `${tag}-branch`, reason: t.reason, enteredAt: Date.now(), tokens: [`${tag}-token`] };
  try {
    await plantAndBoot(c, { [stale]: planted }, { between: () => fs.chmodSync(qdir(c), 0o555) });
    const l = await list(c);
    dbg("boot", l);
    c.eq("(boot over a read-only latch directory, PLANTED) the directory holds only the stale file and its bytes are the planted ones", [latchFiles(c), read(c, stale)], [[stale], JSON.stringify(planted, null, 2) + "\n"]);
    c.eq("(boot) the project is listed once, with the planted reason and the stale file named as one its entry still needs", [l.items.filter((i) => i.repoPath === p.dir).length, itemOf(l, p.dir)?.reason, itemOf(l, p.dir)?.orphanLatchFiles], [1, t.reason, [stale]]);
  } finally {
    try { fs.chmodSync(qdir(c), 0o755); } catch { /* the directory may not exist when the plant itself failed */ }
  }
  await body(t);
}

export default [
  own("merge-quarantine-failed-migrate-keeps-the-stale-latch-as-owned-so-a-clear-by-its-id-keeps-it-and-a-restart-moves-it", "a stale-key latch whose move to the new key could not be written is still listed, a clear by the stale file's id keeps it and names the project, and a restart then moves it", COVERS, (c) => withFailedMigrate(c, "s1", async (t) => {
    const r = (await clearId(c, t.stale.slice(0, -".json".length))).json;
    dbg("clear by stale id", r);
    c.eq("(clear by the stale id) the answer says the file is kept and names the project as the one that still needs it", [r.ok, r.latchKept, r.referencingRepoPaths], [true, true, [t.dir]]);
    c.eq("(clear by the stale id) the stale file survives and the project is still listed", [latchFiles(c), itemOf(await list(c), t.dir)?.reason], [[t.stale], t.reason]);
    await c.daemon.restart();
    const back = await list(c);
    c.eq("(restart, directory writable again) the latch was moved: the directory holds only the file of the new key", latchFiles(c), [t.fresh]);
    c.eq("(restart) the project is listed once with the same reason and no file named as one its entry still needs", [back.items.filter((i) => i.repoPath === t.dir).length, itemOf(back, t.dir)?.reason, itemOf(back, t.dir)?.orphanLatchFiles], [1, t.reason, []]);
  })),
  own("merge-quarantine-failed-migrate-then-a-clear-of-the-project-deletes-the-stale-latch-so-it-does-not-come-back", "a stale-key latch whose move to the new key could not be written is deleted by a clear of its project, and nothing is armed after a restart", ["POST /internal/merge-quarantine/clear", "GET /internal/merge-quarantine/list"], (c) => withFailedMigrate(c, "s2", async (t) => {
    const r = (await c.api.post("/internal/merge-quarantine/clear", { projectId: t.p.id })).json;
    dbg("clear by project", r);
    c.eq("(clear the project) the answer lifts the project alone and does not report a kept file", [r.ok, r.wasQuarantined, r.liftedRepoPaths, r.latchKept ?? false], [true, true, [t.dir], false]);
    c.eq("(clear the project) the stale file is deleted and nothing is listed", [latchFiles(c), (await list(c)).items], [[], []]);
    await c.daemon.restart();
    c.eq("(restart) nothing is listed and the latch directory is empty: the cleared quarantine did not come back", [(await list(c)).items, latchFiles(c)], [[], []]);
  })),
];
