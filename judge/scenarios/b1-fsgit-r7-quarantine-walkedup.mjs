// fs-git B1 round 7: corrupt merge-quarantine latch files (a torn final, a torn temp file, a torn safety temp file) the judge PLANTS in the daemon's own home, matched at boot to a repository by its old direct path.
// Planted state, not a product route: the files are what a crashed older daemon left behind. The daemon's answer is read over GET /internal/merge-quarantine/list, POST /internal/merge-quarantine/clear-by-path and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { git } from "../lib/fsgit.mjs";
import { blockedText, clearId, clearPath, dbg, freeText, hashOf, itemOf, keyOf, latchFiles, list, newRepo, plantAndBoot, qdir, readLatch, unknownProvenanceRefusal } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const SHAPES = {
  json: { file: (h) => `${h}.json`, what: (f) => `CORRUPT/unparsable quarantine latch (${f})`, own: " — fail-closed rather than risk discarding a real quarantine" },
  tmp: { file: (h) => `${h}.json.tmp-999999`, what: (f) => `CORRUPT/unparsable torn-write quarantine latch (${f})`, own: ", with no real sibling data — fail-closed rather than risk discarding a real quarantine" },
  safety: { file: (h) => `${h}.json.tmp-safety-999999-abc123`, what: (f) => `CORRUPT/unreadable SAFETY-TMP residue (${f})`, own: " — fail-closed rather than risk discarding a real quarantine" },
};
const OWN = (shape, file) => `boot found a ${SHAPES[shape].what(file)} matching this repo's hash${SHAPES[shape].own}`;
const WALKED = (what, t, armedKey) => `boot found a ${what} matched only by a legacy (direct-path) identity — ${t}'s own direct-path identity matches this file's hash, but its current canonical key no longer does (walked up, or a pre-7673d096 subdir binding); fail-closed by arming its current key (${armedKey}) anyway, but this is NOT a verified match for whatever currently owns it`;

/** P is a repository, T a repository inside it, X a plain folder inside T; all three are registered projects. */
async function threeProjects(c) {
  const p = c.makeRepo();
  const t = path.join(p, "t");
  newRepo(t);
  const x = path.join(t, "sub");
  fs.mkdirSync(x, { recursive: true });
  for (const d of [p, t, x]) await c.project(undefined, { repoPath: d });
  return { p, t, x, kt: keyOf(t) };
}

export default [
  own("merge-quarantine-boot-arms-a-torn-latch-of-a-folder-that-stopped-being-a-repository-at-its-enclosing-repository-and-marks-its-origin-unknown", "a torn latch file, as a final, a temp file or a safety temp file, filed under the key T had before T stopped being a repository, is armed at boot as a placeholder for T at the key of the repository enclosing T, the plain folder inside T stays free, a clear of T by its id is refused as of incomplete provenance and a clear by its path lifts it for good, with the torn file gone and nothing quarantined on a later boot", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = {};
    for (const shape of Object.keys(SHAPES)) cases[shape] = await threeProjects(c);
    const planted = (k, shape) => SHAPES[shape].file(hashOf(k.kt));
    await plantAndBoot(c, Object.fromEntries(Object.entries(cases).map(([shape, k]) => [planted(k, shape), "{ torn"])), {
      between: () => { for (const k of Object.values(cases)) { fs.rmSync(path.join(k.t, ".git"), { recursive: true, force: true }); git(k.x, "init", "-q"); } },
    });
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) exactly one placeholder is listed per shape, for T and not for the plain folder inside it", l.items.map((i) => i.repoPath).sort(), Object.values(cases).map((k) => k.t).sort());
    for (const [shape, k] of Object.entries(cases)) {
      const item = itemOf(l, k.t);
      const kp = hashOf(keyOf(k.p));
      c.eq(`(${shape}) the placeholder is armed at the enclosing repository's key, bound to the project, with the whole reason that says the match is legacy only`, [item?.id, item?.ids, item?.branch, item?.placeholder, item?.registered, item?.reason], [kp, [kp], "(unknown — corrupt boot-time latch)", true, true, WALKED(SHAPES[shape].what(planted(k, shape)), k.t, keyOf(k.p))]);
      const free = await clearPath(c, k.x);
      c.eq(`(${shape}) the plain folder inside T is free: a clear of it finds nothing stored under its path`, [free.ok, free.wasQuarantined, free.stillQuarantined, free.liftedRepoPaths, free.reason], [true, false, undefined, [], freeText(k.x)]);
      const held = await clearPath(c, k.p);
      c.eq(`(${shape}) the enclosing repository is held by T's placeholder: a clear of it lifts nothing and names T's latch, without the id route`, [held.ok, held.wasQuarantined, held.stillQuarantined, held.liftedRepoPaths, held.reason], [true, false, true, [], blockedText(k.t, kp, false)]);
      const byId = await clearId(c, item?.id);
      c.eq(`(${shape}) a clear of T by its bare id is refused as of incomplete provenance and nothing is cleared`, [byId.status, byId.json?.error, itemOf(await list(c), k.t) !== undefined], [400, unknownProvenanceRefusal(kp, k.t, []), true]);
      const lifted = await clearPath(c, k.t);
      c.eq(`(${shape}) a clear of T by its path lifts the placeholder and reports its unknown provenance`, [lifted.ok, lifted.wasQuarantined, lifted.liftedRepoPaths, lifted.provenanceUnknown], [true, true, [k.t], true]);
    }
    c.eq("(clear) nothing is listed and no torn file is left in the latch directory", [(await list(c)).items, latchFiles(c)], [[], []]);
    await c.daemon.restart();
    c.eq("(restart) a later boot quarantines nothing and the latch directory is still empty", [(await list(c)).items, latchFiles(c)], [[], []]);
  }),

  own("merge-quarantine-boot-arms-a-torn-latch-of-a-folder-that-is-still-a-repository-at-its-own-key-without-marking-its-origin-unknown", "a torn latch file, as a final, a temp file or a safety temp file, filed under the key of a folder that is still a repository is armed at boot as a placeholder for that folder alone, with a reason that does not claim a legacy match, the repository enclosing it is not quarantined, and a clear of it by its id succeeds", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = {};
    for (const shape of Object.keys(SHAPES)) {
      const p = c.makeRepo();
      const t = path.join(p, "t");
      newRepo(t);
      for (const d of [p, t]) await c.project(undefined, { repoPath: d });
      cases[shape] = { p, t, kt: keyOf(t) };
    }
    await plantAndBoot(c, Object.fromEntries(Object.entries(cases).map(([shape, k]) => [SHAPES[shape].file(hashOf(k.kt)), "{ torn"])));
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) exactly one placeholder is listed per shape, for T", l.items.map((i) => i.repoPath).sort(), Object.values(cases).map((k) => k.t).sort());
    for (const [shape, k] of Object.entries(cases)) {
      const item = itemOf(l, k.t);
      c.eq(`(${shape}) the placeholder is armed at T's own key, bound to the project, with the whole reason that says the hash matches and does not say the match is legacy only`, [item?.id, item?.ids, item?.branch, item?.placeholder, item?.registered, item?.reason], [hashOf(k.kt), [hashOf(k.kt)], "(unknown — corrupt boot-time latch)", true, true, OWN(shape, SHAPES[shape].file(hashOf(k.kt)))]);
      const free = await clearPath(c, k.p);
      c.eq(`(${shape}) the enclosing repository is free`, [free.ok, free.wasQuarantined, free.stillQuarantined, free.liftedRepoPaths, free.reason], [true, false, undefined, [], freeText(k.p)]);
      const byId = await clearId(c, item?.id);
      c.eq(`(${shape}) a clear of T by its bare id succeeds, lifts T and does not report unknown provenance`, [byId.status, byId.json?.ok, byId.json?.wasQuarantined, byId.json?.liftedRepoPaths, byId.json?.provenanceUnknown], [200, true, true, [k.t], undefined]);
    }
  }),

  own("merge-quarantine-boot-reads-a-torn-temp-latch-of-a-repository-once-and-keeps-an-undeletable-residue-listed-for-the-entry", "a torn temp latch file of a repository that is still a repository is deleted at the first boot and leaves one token in the latch it is folded into however often the daemon boots again, and a residue that cannot be deleted (a folder named like the temp file or like the safety temp file) is listed among the entry's orphan latch files and stays on disk, for a repository that is still one and for one that walked up", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const grow = c.makeRepo();
    await c.project(undefined, { repoPath: grow });
    const growFile = SHAPES.tmp.file(hashOf(keyOf(grow)));
    const own1 = c.makeRepo();
    await c.project(undefined, { repoPath: own1 });
    const ownDir = SHAPES.safety.file(hashOf(keyOf(own1)));
    const p = c.makeRepo();
    const t = path.join(p, "t");
    newRepo(t);
    for (const d of [p, t]) await c.project(undefined, { repoPath: d });
    const walkedDir = SHAPES.tmp.file(hashOf(keyOf(t)));
    await c.daemon.stop({ keep: true });
    fs.mkdirSync(qdir(c), { recursive: true });
    fs.writeFileSync(path.join(qdir(c), growFile), "{ torn");
    for (const d of [ownDir, walkedDir]) fs.mkdirSync(path.join(qdir(c), d));
    fs.rmSync(path.join(t, ".git"), { recursive: true, force: true });
    await c.daemon.start();
    for (const boot of [1, 2, 3, 4]) {
      if (boot > 1) await c.daemon.restart();
      const l = await list(c);
      dbg(`boot ${boot}`, l);
      const latch = readLatch(c, `${hashOf(keyOf(grow))}.json`);
      c.eq(`(boot ${boot}, growth) the repository is quarantined once, its torn temp file is gone and the latch it was folded into holds exactly one token`, [l.items.filter((i) => i.repoPath === grow).length, latchFiles(c).includes(growFile), latch?.tokens?.length], [1, false, 1]);
      c.eq(`(boot ${boot}, undeletable) the folder named like a safety temp file is listed among its repository's orphan latch files and is still on disk`, [itemOf(l, own1)?.orphanLatchFiles, fs.existsSync(path.join(qdir(c), ownDir))], [[ownDir], true]);
      c.eq(`(boot ${boot}, undeletable, walked up) the temp-named folder is an orphan latch file of T, armed at the enclosing key, and is on disk`, [itemOf(l, t)?.orphanLatchFiles, itemOf(l, t)?.ids, fs.existsSync(path.join(qdir(c), walkedDir))], [[walkedDir], [hashOf(keyOf(p))], true]);
    }
    const lifted = await clearPath(c, t);
    c.eq("(clear) a clear of the folder that walked up still reports it was quarantined, and it is no longer listed", [lifted.ok, lifted.wasQuarantined, itemOf(await list(c), t)], [true, true, undefined]);
    await c.daemon.restart();
    const back = await list(c);
    c.eq("(residual) the folder that cannot be deleted brings the quarantine back at the next boot and is still on disk", [itemOf(back, t) !== undefined, fs.existsSync(path.join(qdir(c), walkedDir))], [true, true]);
  }),
];
