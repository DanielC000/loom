// fs-git B1 round 7: merge-quarantine latch files the judge PLANTS in the daemon's own home that the boot moves to the key of their repository's current identity.
// Planted state, not a product route. What the boot kept armed is read over GET /internal/merge-quarantine/list (the `ids` of an item are the file ids of every key it is armed at)
// and over POST /internal/merge-quarantine/clear-by-path, whose answer says whether the repository addressed was quarantined.
import fs from "node:fs";
import path from "node:path";
import { git } from "../lib/fsgit.mjs";
import { blockedText, clearPath, dbg, freeText, hashOf, itemOf, keyOf, latchFiles, list, newRepo, plantAndBoot, readLatch } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const idsOf = (l, repoPath) => [...(itemOf(l, repoPath)?.ids ?? [])].sort();
const sorted = (...keys) => keys.map(hashOf).sort();
/** What clearing `other` by path answers while `owner`'s latch still holds it, then what clearing `owner` lifts, then what clearing `other` answers once that is done. */
async function clearBoth(c, label, other, owner, ownerId) {
  const first = await clearPath(c, other);
  dbg(`clear other ${label}`, first);
  c.eq(`(${label}) a clear of the other repository is answered as quarantined by the owner's latch and lifts nothing`, [first.ok, first.wasQuarantined, first.stillQuarantined, first.liftedRepoPaths, first.reason], [true, false, true, [], blockedText(owner, ownerId)]);
  const lifted = await clearPath(c, owner);
  dbg(`clear owner ${label}`, lifted);
  c.eq(`(${label}) a clear of the owner lifts its latch`, [lifted.ok, lifted.wasQuarantined, lifted.liftedRepoPaths], [true, true, [owner]]);
  const again = await clearPath(c, other);
  c.eq(`(${label}) the other repository is then free: a clear of it is answered as not quarantined, with nothing stored under its path`, [again.ok, again.wasQuarantined, again.stillQuarantined, again.liftedRepoPaths, again.reason], [true, false, undefined, [], freeText(other)]);
}

export default [
  own("merge-quarantine-boot-keeps-the-other-repository-a-moved-latch-was-armed-at-blocked-whether-its-key-is-in-the-scalar-or-the-list-field", "a latch file filed under a name that is no key's hash, recording another repository's key in its scalar field alone or in its list field, is re-filed under its own repository's key at boot and stays armed at the other repository's key too, on that boot and on two later boots, so a clear of the other repository lifts it", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = {};
    for (const tag of ["legacy", "current"]) {
      const x = c.makeRepo();
      const y = c.makeRepo();
      await c.project(undefined, { repoPath: x });
      await c.project(undefined, { repoPath: y });
      cases[tag] = { x, y };
    }
    const entry = (tag) => ({ repoPath: cases[tag].x, branch: `${tag}-x-branch`, reason: `planted latch of ${tag} x`, enteredAt: Date.now() - 60000, tokens: ["token-x"] });
    await plantAndBoot(c, {
      "stale-legacy-x.json": { ...entry("legacy"), resolvedKey: keyOf(cases.legacy.y) },
      "stale-current-x.json": { ...entry("current"), resolvedKey: keyOf(cases.current.y), resolvedKeys: [keyOf(cases.current.y)] },
    });
    const expected = (tag) => sorted(keyOf(cases[tag].x), keyOf(cases[tag].y));
    for (const boot of ["boot", "reboot 1", "reboot 2"]) {
      if (boot !== "boot") await c.daemon.restart();
      const l = await list(c);
      dbg(boot, l);
      c.eq(`(${boot}) exactly the two moved latches are listed, one per x repository`, l.items.map((i) => i.repoPath).sort(), [cases.legacy.x, cases.current.x].sort());
      for (const tag of ["legacy", "current"]) c.eq(`(${boot}, ${tag}) the latch is armed at its own repository's key and at the other repository's key`, idsOf(l, cases[tag].x), expected(tag));
    }
    c.eq("(files) the stale file names are gone and each moved latch is filed under its own repository's key", [latchFiles(c).includes("stale-legacy-x.json"), latchFiles(c).includes("stale-current-x.json"), latchFiles(c).includes(`${hashOf(keyOf(cases.legacy.x))}.json`), latchFiles(c).includes(`${hashOf(keyOf(cases.current.x))}.json`)], [false, false, true, true]);
    for (const tag of ["legacy", "current"]) c.eq(`(files, ${tag}) the moved latch's file still carries the other repository's key in its list field`, [...(readLatch(c, `${hashOf(keyOf(cases[tag].x))}.json`)?.resolvedKeys ?? [])], [keyOf(cases[tag].y)]);
    const last = await list(c);
    for (const tag of ["legacy", "current"]) await clearBoth(c, tag, cases[tag].y, cases[tag].x, itemOf(last, cases[tag].x)?.id);
    c.eq("(clear) nothing is listed and no latch file is left", [(await list(c)).items, latchFiles(c)], [[], []]);
  }),

  own("merge-quarantine-boot-never-blocks-the-unrelated-ancestor-repository-when-a-moved-latch-names-the-key-of-a-folder-that-has-since-stopped-being-a-repository", "a latch of a subfolder raised while it shared the key of its enclosing repository T is, after T stops being a repository and the subfolder gets one of its own, kept on the subfolder alone through three boots, and the repository enclosing T, whose own key was never the latch's, is never quarantined by it", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const p = c.makeRepo();
    const t = path.join(p, "t");
    newRepo(t);
    const x = path.join(t, "sub");
    fs.mkdirSync(x, { recursive: true });
    for (const d of [p, t, x]) await c.project(undefined, { repoPath: d });
    const kt = keyOf(t);
    const planted = { repoPath: x, branch: "x-branch", reason: "planted raise of the subfolder while it shared T's key", enteredAt: Date.now() - 60000, tokens: ["token-x"] };
    await plantAndBoot(c, { [`${hashOf(kt)}.json`]: planted });
    const first = await list(c);
    dbg("first", first);
    c.eq("(first boot) the latch is listed once for the subfolder, armed at T's key", [first.items.map((i) => i.repoPath), idsOf(first, x)], [[x], sorted(kt)]);
    fs.rmSync(path.join(t, ".git"), { recursive: true, force: true });
    newRepo(x);
    c.eq("(setup) the subfolder's key is now its own folder and no longer T's", [keyOf(x) !== kt, fs.existsSync(path.join(t, ".git"))], [true, false]);
    for (const boot of [1, 2, 3]) {
      if (boot === 1) await plantAndBoot(c, {}); else await c.daemon.restart();
      const l = await list(c);
      dbg(`boot ${boot}`, l);
      c.eq(`(boot ${boot}) the latch is listed once, for the subfolder, and is not armed at the key of the repository enclosing T`, [l.items.map((i) => i.repoPath), idsOf(l, x).includes(hashOf(keyOf(p)))], [[x], false]);
    }
    const l = await list(c);
    for (const [label, repo] of [["enclosing repository", p], ["T", t]]) {
      const r = await clearPath(c, repo);
      c.eq(`(${label}) a clear is answered as not quarantined, with nothing stored under its path`, [r.ok, r.wasQuarantined, r.stillQuarantined, r.liftedRepoPaths, r.reason], [true, false, undefined, [], freeText(repo)]);
    }
    const lifted = await clearPath(c, x);
    c.eq("(subfolder) the latch is still held: a clear of the subfolder lifts it", [lifted.ok, lifted.wasQuarantined, lifted.liftedRepoPaths, itemOf(l, x) !== undefined], [true, true, [x], true]);
    c.eq("(clear) nothing is listed and no latch file is left", [(await list(c)).items, latchFiles(c)], [[], []]);
  }),

  own("merge-quarantine-boot-keeps-a-parent-repository-blocked-when-the-subfolder-that-raised-its-latch-gets-a-repository-of-its-own", "a latch of a plain subfolder filed under its parent repository's key stays armed at the parent's key after the subfolder gets its own repository and the daemon boots again, whether or not the latch records the parent's key itself, on the boot and on a later one, and a clear of the parent lifts it", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = {};
    for (const tag of ["plain", "stamped"]) {
      const r = c.makeRepo();
      const sub = path.join(r, "teamA");
      fs.mkdirSync(sub, { recursive: true });
      await c.project(undefined, { repoPath: r });
      await c.project(undefined, { repoPath: sub });
      cases[tag] = { r, sub, kr: keyOf(r) };
    }
    const file = (tag, extra) => ({ [`${hashOf(cases[tag].kr)}.json`]: { repoPath: cases[tag].sub, branch: `${tag}-branch`, reason: `planted latch of ${tag}`, enteredAt: Date.now() - 60000, tokens: ["token-a"], ...extra } });
    const raised = (tag) => ({ resolvedKey: cases[tag].kr, provenanceTracked: true, identityAtRaise: keyOf(cases[tag].sub), genuineContributorKeys: [] });
    await plantAndBoot(c, { ...file("plain"), ...file("stamped", raised("stamped")) });
    const before = await list(c);
    dbg("before", before);
    c.eq("(before) each latch is armed at the parent's key alone", ["plain", "stamped"].map((t) => idsOf(before, cases[t].sub)), ["plain", "stamped"].map((t) => sorted(cases[t].kr)));
    for (const tag of ["plain", "stamped"]) { git(cases[tag].sub, "init", "-q"); fs.writeFileSync(path.join(cases[tag].sub, "x.txt"), "x\n"); git(cases[tag].sub, "add", "-A"); git(cases[tag].sub, "commit", "-q", "-m", "chore(judge): init"); }
    c.eq("(setup) each subfolder now has a key of its own", ["plain", "stamped"].map((t) => keyOf(cases[t].sub) !== cases[t].kr), [true, true]);
    for (const boot of ["boot", "reboot"]) {
      if (boot === "boot") await plantAndBoot(c, {}); else await c.daemon.restart();
      const l = await list(c);
      dbg(boot, l);
      for (const tag of ["plain", "stamped"]) c.eq(`(${boot}, ${tag}) the latch is armed at the parent's key and at the subfolder's own key`, idsOf(l, cases[tag].sub), sorted(cases[tag].kr, keyOf(cases[tag].sub)));
    }
    const last = await list(c);
    for (const tag of ["plain", "stamped"]) await clearBoth(c, tag, cases[tag].r, cases[tag].sub, itemOf(last, cases[tag].sub)?.id);
    c.eq("(clear) nothing is listed and no latch file is left", [(await list(c)).items, latchFiles(c)], [[], []]);
  }),
];
