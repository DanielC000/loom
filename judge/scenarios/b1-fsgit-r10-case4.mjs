// fs-git B1 round 10: the latch of a registered repository x that names the key of another registered repository sub as a secondary, beside the latch of a never-resolvable path z that claims the same key.
// Planted state, not a product route: the judge writes the latch files into the stopped daemon's home. The daemon's answer is read over GET /internal/merge-quarantine/list,
// POST /internal/merge-quarantine/clear-by-path and the latch directory. The two files are named so that z's sorts after x's or before it, and the directory order is checked before the boot.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { clearId, clearPath, dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir, rawDirOrder, unknownProvenanceRefusal } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

export const CASE4_FIRST = "merge-quarantine-boot-unions-a-registered-repository-latch-and-an-unresolvable-path-latch-that-both-claim-the-key-of-a-third-registered-repository-when-the-registered-one-is-read-first";
export const CASE4_LAST = "merge-quarantine-boot-unions-a-registered-repository-latch-and-an-unresolvable-path-latch-that-both-claim-the-key-of-a-third-registered-repository-when-the-unresolvable-one-is-read-first";

const variant = (id, zFirst) => own(id, `the latch of a registered repository x that names the key of another registered repository sub as a secondary, and the latch of a path that never resolves whose recorded key is sub's key too, ${zFirst ? "read first" : "read second"}, are joined at boot into one entry holding both tokens, which is of unknown provenance: a clear by id is refused, a clear by x's path lifts it, every latch file of it goes, and a later boot holds nothing`, ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
  const sub = c.makeRepo();
  const x = c.makeRepo();
  for (const r of [sub, x]) await c.project(undefined, { repoPath: r });
  const [kSub, kX] = [keyOf(sub), keyOf(x)];
  const z = `${c.makeRepo()}-never-exists`;
  const xFile = `${hashOf(kX)}.json`;
  const zName = () => `${zFirst ? "0-" : "stale-"}${randomBytes(6).toString("hex")}-c4-z.json`;
  let zFile = zName();
  const xEntry = { repoPath: x, branch: "x-branch", reason: "x's own secondary claim on sub's key", enteredAt: Date.now() - 60000, tokens: ["c4-x-token"], resolvedKey: kX, resolvedKeys: [kX, kSub] };
  const zEntry = { repoPath: z, branch: "z-branch", reason: "z's own degraded claim on sub's key", enteredAt: Date.now(), tokens: ["c4-z-token"], resolvedKey: kSub };
  let order;
  let tries = 0;
  const arrange = () => {
    for (tries = 1; tries <= 20000; tries++) {
      order = rawDirOrder(qdir(c));
      if (order.indexOf(zFile) < order.indexOf(xFile) === zFirst) return;
      fs.renameSync(path.join(qdir(c), zFile), path.join(qdir(c), zFile = zName()));
    }
  };
  await plantAndBoot(c, { [xFile]: xEntry, [zFile]: zEntry }, { between: arrange });
  dbg("directory order", { tries, order });
  const want = zFirst ? [zFile, xFile] : [xFile, zFile];
  c.eq(`(setup) the directory hands out ${zFirst ? "z before x" : "x before z"} in its own order and sorted too (tries = draws spent)`, { order, sorted: [...order].sort(), tries }, { order: want, sorted: want, tries });
  const l = await list(c);
  dbg("boot", l);
  const tokensOnDisk = () => latchFiles(c).flatMap((f) => { try { return JSON.parse(fs.readFileSync(path.join(qdir(c), f), "utf8")).tokens ?? []; } catch { return []; } }).sort();
  const item = itemOf(l, x);
  c.eq("(boot) one entry is listed, for x, held at x's key and at sub's key, and nothing is listed for z", [l.items.length, item?.id, [...(item?.ids ?? [])].sort(), itemOf(l, z)], [1, hashOf(kX), [hashOf(kSub), hashOf(kX)].sort(), undefined]);
  c.eq("(boot) the files together hold both tokens", tokensOnDisk(), ["c4-x-token", "c4-z-token"]);
  const byId = await clearId(c, hashOf(kX));
  dbg("clear by id", byId.json);
  c.eq("(clear by id) is refused as of incomplete provenance, naming sub's key, and x stays held", [byId.status, byId.json?.error, (await list(c)).items.map((i) => i.repoPath)], [400, unknownProvenanceRefusal(hashOf(kX), x, [kSub]), [x]]);
  const byPath = await clearPath(c, x);
  dbg("clear by path", byPath);
  c.eq("(clear by path) x's path lifts the whole entry, z with it and flagged as released with it, the answer says the provenance was unknown, and no latch file is left", [byPath.ok, byPath.wasQuarantined, [...byPath.liftedRepoPaths].sort(), byPath.alsoReleasedRepoPaths, byPath.provenanceUnknown, latchFiles(c)], [true, true, [x, z].sort(), [z], true, []]);
  await c.daemon.restart();
  c.eq("(restart) nothing is held and no latch file is back", [(await list(c)).items, latchFiles(c)], [[], []]);
});

export default [variant(CASE4_FIRST, false), variant(CASE4_LAST, true)];
