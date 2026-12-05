// fs-git B1 round 10: what a clear of a repository's latch does to the temp files beside it, which the judge writes into the running daemon's latch directory after the boot.
// Planted state, not a product route: the files are what a crashed older writer leaves. The daemon's answer is read over POST /internal/merge-quarantine/clear-by-path, GET /internal/merge-quarantine/list and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { blockedText, clearPath, dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("merge-quarantine-clear-sweeps-a-temp-file-that-only-repeats-the-cleared-tokens-and-keeps-one-with-no-repository-and-one-of-a-folder-that-shares-the-key", "a clear by path of a repository R lifts its latch and sweeps a temp file beside it whose tokens R's latch already held, and keeps a temp file whose record names no repository and a temp file of a registered folder D that shares R's key, which stays held as an entry of its own", ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], async (c) => {
    const r = c.makeRepo();
    const d = path.join(r, "teamA");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "note.txt"), "teamA\n");
    for (const p of [r, d]) await c.project(undefined, { repoPath: p });
    const hash = hashOf(keyOf(r));
    await plantAndBoot(c, { [`${hash}.json`]: { repoPath: r, branch: "r-branch", reason: "R's own raise", enteredAt: Date.now() - 5000, tokens: ["r-token"] } });
    const names = { subset: `${hash}.json.tmp-88884-cafed004`, noRepo: `${hash}.json.tmp-88883-cafed003`, foreign: `${hash}.json.tmp-88881-cafed001` };
    const write = (name, rec) => fs.writeFileSync(path.join(qdir(c), name), JSON.stringify(rec, null, 2) + "\n");
    write(names.subset, { repoPath: r, branch: "stale-earlier-attempt", reason: "a superseded earlier attempt", enteredAt: Date.now() - 1000, tokens: ["r-token"] });
    write(names.noRepo, { branch: "d-branch", reason: "no repoPath on this record", enteredAt: Date.now() - 1000, tokens: ["no-repopath-disjoint-token"] });
    write(names.foreign, { repoPath: d, branch: "d-branch", reason: "D's own stranded raise", enteredAt: Date.now() - 1000, tokens: ["d-token"] });
    c.eq("(setup) the latch, the three temp files and nothing else are in the directory before the clear", latchFiles(c), [`${hash}.json`, ...Object.values(names)].sort());
    const cleared = await clearPath(c, r);
    dbg("clear", cleared);
    c.eq("(clear) R's clear answers, whole, that it lifted R's latch and names no lifted repository because D holds the key, and reports D as the blocked co-occupant with a route by its id", cleared, { ok: true, wasQuarantined: true, repoPath: r, reason: blockedText(d, hash), liftedRepoPaths: [], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [{ repoPath: d, route: { repoPath: d, id: hash } }], stillQuarantined: true, latchKept: true, referencingRepoPaths: [d] });
    c.eq("(clear) R's own file and the subset temp file are gone, the other two temp files are still there", latchFiles(c), [names.noRepo, names.foreign].sort());
    const l = await list(c);
    dbg("list", l);
    c.eq("(list) D is held as an entry of its own, R is not listed, and nothing else is", [itemOf(l, d)?.registered, itemOf(l, r), l.items.length], [true, undefined, 1]);
  }),
  own("merge-quarantine-clear-sweeps-a-temp-file-that-only-repeats-the-cleared-tokens-when-no-folder-shares-the-key", "a clear by path of a repository R that no other registered folder shares the key of lifts its latch and sweeps a temp file beside it whose tokens R's latch already held, so no file is left and nothing is held", ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], async (c) => {
    const r = c.makeRepo();
    await c.project(undefined, { repoPath: r });
    const hash = hashOf(keyOf(r));
    await plantAndBoot(c, { [`${hash}.json`]: { repoPath: r, branch: "r-branch", reason: "R's own raise", enteredAt: Date.now() - 5000, tokens: ["r-token"] } });
    const subset = `${hash}.json.tmp-88884-cafed004`;
    fs.writeFileSync(path.join(qdir(c), subset), JSON.stringify({ repoPath: r, branch: "stale-earlier-attempt", reason: "a superseded earlier attempt", enteredAt: Date.now() - 1000, tokens: ["r-token"] }, null, 2) + "\n");
    c.eq("(setup) the latch, the temp file and nothing else are in the directory before the clear", latchFiles(c), [`${hash}.json`, subset].sort());
    const cleared = await clearPath(c, r);
    dbg("clear", cleared);
    c.eq("(clear) R's latch is lifted, R is named as lifted, and no co-occupant is reported", cleared, { ok: true, wasQuarantined: true, repoPath: r, liftedRepoPaths: [r], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [] });
    c.eq("(clear) no file is left, and nothing is held", [latchFiles(c), (await list(c)).items.length], [[], 0]);
  }),
];
