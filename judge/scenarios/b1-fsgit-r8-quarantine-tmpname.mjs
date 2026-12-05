// fs-git B1 round 8: which leftover temp latch names a boot reads. The judge PLANTS temp latch files of foreign records at the hash of a repository's own key, in the daemon's own home while it is stopped.
// Planted state, not a product route. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const foreign = (repoPath, token) => ({ repoPath, branch: "zb", reason: "foreign record", enteredAt: Date.now() - 1000, tokens: [token] });

export default [
  own("merge-quarantine-boot-reads-a-foreign-record-in-a-writer-shaped-or-safety-temp-name-and-leaves-one-in-any-other-temp-name-untouched", "a leftover temp latch at a repository's own hash that holds the record of another, resolvable or missing folder is armed at boot for that folder when its name is `.tmp-<pid>-<hex>` or `.tmp-safety-<pid>-<hex>`, while the same record under `.tmp-foo` is neither armed nor touched", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const make = (tag) => {
      const r = c.makeRepo();
      const u = path.join(r, `ghost-${tag}`);
      fs.mkdirSync(u, { recursive: true });
      return { r, u, hash: hashOf(keyOf(r)) };
    };
    const lax = make("lax");
    const strict = make("strict");
    const safety = make("safety");
    const missing = path.join(c.daemon.root, "judge-r8-never-exists");
    const laxZ = c.makeRepo();
    const strictZ = c.makeRepo();
    for (const r of [lax.r, strict.r, safety.r, laxZ, strictZ]) await c.project(undefined, { repoPath: r });
    const names = { lax: `${lax.hash}.json.tmp-foo`, strict: `${strict.hash}.json.tmp-80001-bbbb0001`, safety: `${safety.hash}.json.tmp-safety-80003-dddd0003`, laxZ: `${hashOf(keyOf(laxZ))}.json.tmp-foo`, strictZ: `${hashOf(keyOf(strictZ))}.json.tmp-80002-cccc0002` };
    const files = {
      [names.lax]: foreign(lax.u, "tok-lax"),
      [names.strict]: foreign(strict.u, "tok-strict"),
      [names.safety]: foreign(safety.u, "tok-safety"),
      [names.laxZ]: foreign(missing, "tok-z-lax"),
      [names.strictZ]: foreign(`${missing}-2`, "tok-z-strict"),
    };
    const asWritten = Object.fromEntries(Object.keys(files).map((n) => [n, JSON.stringify(files[n], null, 2) + "\n"]));
    let planted;
    await plantAndBoot(c, files, { between: () => { planted = latchFiles(c); } });
    const l = await list(c);
    dbg("list", l);
    const onDisk = (n) => { try { return fs.readFileSync(path.join(qdir(c), n), "utf8"); } catch { return undefined; } };
    c.eq("(setup) all five temp files are in the directory before the boot", planted, Object.values(names).sort());
    c.eq("(lax) the record under `.tmp-foo` is not armed: its folder is not listed", itemOf(l, lax.u), undefined);
    c.eq("(lax) and the file is left on disk byte for byte as it was written", onDisk(names.lax), asWritten[names.lax]);
    c.eq("(lax, missing folder) the record of a folder that does not exist under `.tmp-foo` is not armed either", [itemOf(l, missing), onDisk(names.laxZ)], [undefined, asWritten[names.laxZ]]);
    c.eq("(strict, control) the same record under `.tmp-<pid>-<hex>` IS armed: its folder is listed once", l.items.filter((i) => i.repoPath === strict.u).length, 1);
    c.eq("(safety) the record under `.tmp-safety-<pid>-<hex>` is armed: its folder is listed once", l.items.filter((i) => i.repoPath === safety.u).length, 1);
    c.eq("(strict, missing folder, control) the record of a folder that does not exist under `.tmp-<pid>-<hex>` IS armed: it is listed once", l.items.filter((i) => i.repoPath === `${missing}-2`).length, 1);
  }),
];
