// fs-git B1 round 8: a latch already on disk whose list field names another registered repository's key (what an older build left behind) is armed at boot only where its claim is fresh.
// Planted state, not a product route: the judge writes the latch files into the stopped daemon's home. The daemon's answer is read over GET /internal/merge-quarantine/list,
// POST /internal/merge-quarantine/clear-by-path and the latch directory. Every repository is a real git repository registered as a project, so each is resolvable at the boot.
import fs from "node:fs";
import path from "node:path";
import { blockedText, clearPath, dbg, freeText, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir, readLatch } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const idsOf = (l, repoPath) => [...(itemOf(l, repoPath)?.ids ?? [])].sort();
const sorted = (...keys) => keys.map(hashOf).sort();
/** A repository whose latch hash is in the low (first hex digit below 8) or the high half, so that a low one's file sorts before a high one's in the directory (half of all repositories qualify, 60 tries). */
async function repoInHalf(c, low) {
  for (let i = 0; i < 60; i++) {
    const r = c.makeRepo();
    if ((hashOf(keyOf(r))[0] < "8") === low) return r;
  }
  throw new Error("no repository in the wanted half of the hash space in 60 tries");
}
const genuine = (repo, tag, token) => ({ repoPath: repo, branch: `${tag}-branch`, reason: `planted genuine latch of ${tag}`, enteredAt: Date.now() - 60000, tokens: [token], resolvedKey: keyOf(repo), provenanceTracked: true, identityAtRaise: keyOf(repo), genuineContributorKeys: [] });
const contaminated = (repo, tag, token, foreignKey) => ({ repoPath: repo, branch: `${tag}-branch`, reason: `planted contaminated latch of ${tag}`, enteredAt: Date.now(), tokens: [token], resolvedKey: keyOf(repo), resolvedKeys: [keyOf(repo), foreignKey] });

/** F holds a genuine latch and Y a latch that also names F's key in its list field; the two are read in the order given by which one sorts first. */
function separate(id, yFirst) {
  return own(id, `${yFirst ? "a latch that names another registered repository's key in its list field is read BEFORE that repository's own genuine latch" : "a genuine latch is read BEFORE a latch of another registered repository that names its key in its list field"}: at boot each stays armed at its own key alone, neither carries the other's token, a clear of the genuine one frees only it and the other stays held`, ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const first = await repoInHalf(c, true);
    const second = await repoInHalf(c, false);
    const [y, f] = yFirst ? [first, second] : [second, first];
    for (const r of [f, y]) await c.project(undefined, { repoPath: r });
    const fTok = "tok-f";
    const yTok = "tok-y";
    let order;
    await plantAndBoot(c, { [`${hashOf(keyOf(f))}.json`]: genuine(f, "f", fTok), [`${hashOf(keyOf(y))}.json`]: contaminated(y, "y", yTok, keyOf(f)) }, { between: () => { order = latchFiles(c); } });
    c.eq(`(setup) the two latch files are in the directory as planted, ${yFirst ? "Y's" : "F's"} first`, order, [`${hashOf(keyOf(first))}.json`, `${hashOf(keyOf(second))}.json`]);
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) both repositories are listed once, F armed at its own key alone and Y at its own key alone", [l.items.map((i) => i.repoPath).sort(), idsOf(l, f), idsOf(l, y)], [[f, y].sort(), sorted(keyOf(f)), sorted(keyOf(y))]);
    c.eq("(files) F's latch still holds its own token only and Y's holds its own token only", [readLatch(c, `${hashOf(keyOf(f))}.json`)?.tokens, readLatch(c, `${hashOf(keyOf(y))}.json`)?.tokens], [[fTok], [yTok]]);
    const lifted = await clearPath(c, f);
    dbg("clear f", lifted);
    c.eq("(clear F) clearing F lifts its own latch", [lifted.ok, lifted.wasQuarantined, lifted.liftedRepoPaths], [true, true, [f]]);
    const again = await clearPath(c, f);
    c.eq("(clear F) F is then free: a second clear answers as not quarantined, with nothing stored under its path", [again.ok, again.wasQuarantined, again.liftedRepoPaths, again.reason], [true, false, [], freeText(f)]);
    const after = await list(c);
    c.eq("(clear F) Y is still held, listed at its own key, and its file still holds its token", [after.items.map((i) => i.repoPath), idsOf(after, y), readLatch(c, `${hashOf(keyOf(y))}.json`)?.tokens], [[y], sorted(keyOf(y)), [yTok]]);
    const last = await clearPath(c, y);
    c.eq("(clear Y) clearing Y lifts it and no latch file is left", [last.ok, last.liftedRepoPaths, latchFiles(c)], [true, [y], []]);
  });
}

export default [
  separate("merge-quarantine-boot-keeps-a-contaminated-latch-and-a-genuine-latch-of-two-registered-repositories-apart-when-the-genuine-one-is-read-first", false),
  separate("merge-quarantine-boot-keeps-a-contaminated-latch-and-a-genuine-latch-of-two-registered-repositories-apart-when-the-contaminated-one-is-read-first", true),

  own("merge-quarantine-boot-unions-the-latch-of-a-folder-that-lost-its-repository-into-its-enclosing-repository-latch-so-both-stay-held", "the latch of a plain subfolder S filed under a key that was its own before it lost its repository is moved at boot to the key it now shares with the enclosing repository R and joined with R's genuine latch: one entry holding both tokens, held for R and for S, lifted together by one clear", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const r = c.makeRepo();
    const s = path.join(r, "legacy-submodule-subdir");
    fs.mkdirSync(s, { recursive: true });
    fs.writeFileSync(path.join(s, "marker.txt"), "was once its own toplevel\n");
    for (const d of [r, s]) await c.project(undefined, { repoPath: d });
    const kOld = path.join(r, "..", `judge-r8-historical-toplevel-of-${path.basename(r)}`);
    const rEntry = { ...genuine(r, "r", "tok-r"), enteredAt: Date.now() };
    const sEntry = { repoPath: s, branch: "s-branch", reason: "planted latch of S filed back when it had its own repository", enteredAt: Date.now() - 60000, tokens: ["tok-s"], resolvedKey: kOld };
    await plantAndBoot(c, { [`${hashOf(keyOf(r))}.json`]: rEntry, [`${hashOf(kOld)}.json`]: sEntry });
    const l = await list(c);
    dbg("list", l);
    const owner = l.items[0]?.repoPath;
    c.eq("(boot) one entry is listed, for S or for R, armed at R's key and still at the old key S's latch was filed under", [l.items.length, [r, s].includes(owner), idsOf(l, owner)], [1, true, sorted(keyOf(r), kOld)]);
    c.eq("(files) the file filed under the old key is gone and R's file holds both tokens", [latchFiles(c), [...(readLatch(c, `${hashOf(keyOf(r))}.json`)?.tokens ?? [])].sort()], [[`${hashOf(keyOf(r))}.json`], ["tok-r", "tok-s"]]);
    const other = owner === r ? s : r;
    const blocked = await clearPath(c, other);
    dbg("clear other", blocked);
    c.eq("(held for both) a clear of the repository the entry is not listed under is answered as quarantined by the entry and lifts nothing", [blocked.ok, blocked.wasQuarantined, blocked.stillQuarantined, blocked.liftedRepoPaths, blocked.reason], [true, false, true, [], blockedText(owner, hashOf(keyOf(r)))]);
    const lifted = await clearPath(c, owner);
    c.eq("(clear) a clear of the listed repository lifts the whole entry and no latch file is left", [lifted.ok, lifted.wasQuarantined, lifted.liftedRepoPaths, latchFiles(c)], [true, true, [owner], []]);
  }),
];
