// fs-git B1 round 9: a latch file filed under the key a subfolder project had before the keys walked up to the enclosing repository, that names its own file name among the files its entry still needs.
// Planted state, not a product route: the judge writes the file into the stopped daemon's home. The daemon's answer is read over GET /internal/merge-quarantine/list, POST /internal/merge-quarantine/clear-by-path and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { clearPath, dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir, subdirProject } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const read = (c, name) => { try { return JSON.parse(fs.readFileSync(path.join(qdir(c), name), "utf8")); } catch { return undefined; } };

export default [
  own("merge-quarantine-boot-moves-a-stale-key-latch-and-drops-its-own-file-name-from-the-files-its-entry-still-needs", "a latch filed under the old key of a subfolder project, whose entry also lists that same file name as one it still needs, is moved at boot to the key of the enclosing repository: the old file is gone, the moved file and the listed entry no longer name the old file, and a clear of the project lifts it for good", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = {};
    for (const tag of ["selfref", "plain"]) cases[tag] = await subdirProject(c, `team-${tag}`);
    const entry = (tag, extra) => ({ repoPath: cases[tag].dir, branch: `${tag}-branch`, reason: `planted stale-key latch (${tag})`, enteredAt: Date.now(), tokens: [`${tag}-token`], ...extra });
    const stale = (tag) => `${hashOf(keyOf(cases[tag].dir))}.json`;
    const fresh = (tag) => `${hashOf(keyOf(cases[tag].repo))}.json`;
    await plantAndBoot(c, { [stale("selfref")]: entry("selfref", { orphanLatchFiles: [stale("selfref")] }), [stale("plain")]: entry("plain") });
    const l = await list(c);
    dbg("list", l);
    for (const [tag, p] of Object.entries(cases)) {
      c.eq(`(${tag}) the latch was moved: the old file is gone and a file at the enclosing repository's key is the only one for it`, [latchFiles(c).filter((f) => [stale(tag), fresh(tag)].includes(f))], [[fresh(tag)]]);
      c.eq(`(${tag}) the project is listed once, armed at the enclosing key, with no needed file named`, [l.items.filter((i) => i.repoPath === p.dir).length, itemOf(l, p.dir)?.ids, itemOf(l, p.dir)?.orphanLatchFiles], [1, [hashOf(keyOf(p.repo))], []]);
      c.eq(`(${tag}) the moved file does not name the old file as one it needs`, (read(c, fresh(tag))?.orphanLatchFiles ?? []).includes(stale(tag)), false);
    }
    for (const [tag, p] of Object.entries(cases)) {
      const cleared = await clearPath(c, p.dir);
      c.eq(`(${tag}, clear) a clear of the project lifts it and no file is left for it`, [cleared.wasQuarantined, cleared.liftedRepoPaths, latchFiles(c).includes(fresh(tag)), latchFiles(c).includes(stale(tag))], [true, [p.dir], false, false]);
    }
    await c.daemon.restart();
    c.eq("(restart) nothing is listed and the latch directory is empty", [(await list(c)).items, latchFiles(c)], [[], []]);
  }),
];
