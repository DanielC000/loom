// fs-git B1 round 6: merge-quarantine latch files the judge PLANTS in the daemon's own home while it is stopped, read back after the daemon boots over them.
// Planted state, not a product route: the files are what an older daemon left behind. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { dbg, hashOf, itemSummary, keyOf, latchFiles, list, plantAndBoot, qdir, readLatch, subdirProject } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

/** A latch of a subfolder project's repository filed under the top-level hash with its resolved key, as a daemon that raised it while the repository was present wrote it; the repository is moved away while the daemon is down and the daemon is booted without it. */
async function latchedThenAbsent(c, branch, reason) {
  const { repo, dir } = await subdirProject(c);
  const parked = `${repo}-parked`;
  c._cleanup.push(parked);
  const name = `${hashOf(keyOf(repo))}.json`;
  const entry = { repoPath: dir, branch, reason, enteredAt: Date.now(), tokens: ["raise-token"], resolvedKey: keyOf(repo) };
  const planted = JSON.stringify(entry, null, 2) + "\n";
  await plantAndBoot(c, { [name]: planted }, { between: () => fs.renameSync(repo, parked) });
  c.eq("(setup) the repository is absent while the daemon runs", fs.existsSync(dir), false);
  return { repo, dir, parked, name, entry, planted, restore: () => plantAndBoot(c, {}, { between: () => fs.renameSync(parked, repo) }) };
}

export default [
  own("merge-quarantine-boot-migrates-a-latch-filed-under-a-stale-subfolder-key-so-a-clear-removes-it-for-good", "a latch a daemon filed under the hash of a subfolder-bound project's own folder is read at boot with its own fields, re-filed under the hash of the repository's top level with the stale file removed, lifted by a clear by its new id, and not brought back by a later boot", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const { repo, dir } = await subdirProject(c);
    const staleName = `${hashOf(keyOf(dir))}.json`;
    const freshName = `${hashOf(keyOf(repo))}.json`;
    c.check("(setup) the stale and the top-level hash differ", staleName !== freshName);
    const entry = { repoPath: dir, branch: "pre-upgrade-branch", reason: "planted latch filed under the subfolder's own hash", enteredAt: Date.now(), tokens: ["pre-upgrade-token"] };
    await plantAndBoot(c, { [staleName]: entry });
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) exactly the planted latch is listed, with its own branch and reason, bound to the registered project", [l.items.length, l.items.map(itemSummary)], [1, [{ repoPath: dir, branch: entry.branch, reason: entry.reason, registered: true, placeholder: false }]]);
    c.eq("(boot) it is listed under the top-level hash, not the stale one", l.items[0]?.id, freshName.replace(/\.json$/, ""));
    c.eq("(boot) the latch directory holds the top-level file with the planted fields and no stale file", [latchFiles(c), readLatch(c, freshName)?.repoPath, readLatch(c, freshName)?.branch, readLatch(c, freshName)?.reason], [[freshName], dir, entry.branch, entry.reason]);
    const cleared = await c.api.post("/internal/merge-quarantine/clear-by-path", { id: l.items[0]?.id });
    dbg("clear", cleared.json);
    c.eq("(clear) a clear by the listed id lifts it and the latch directory is empty", [cleared.status, cleared.json?.ok, cleared.json?.wasQuarantined, (await list(c)).items, latchFiles(c)], [200, true, true, [], []]);
    await c.daemon.restart();
    c.eq("(restart) a later boot does not bring the lifted latch back", [(await list(c)).items, latchFiles(c)], [[], []]);
  }),

  own("merge-quarantine-boot-leaves-a-latch-of-a-repository-top-level-project-where-it-is", "a latch filed under the hash of a top-level project's own repository is listed after boot under the same id with no second file filed, so the stale-key re-filing does not touch a latch whose key never changed", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const repo = c.makeRepo();
    await c.project(undefined, { repoPath: repo });
    const name =`${hashOf(keyOf(repo))}.json`;
    const entry = { repoPath: repo, branch: "top-level-branch", reason: "planted latch filed under the repository's own hash", enteredAt: Date.now(), tokens: ["top-level-token"] };
    await plantAndBoot(c, { [name]: entry });
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) the planted latch is listed with its own fields under its own id", [l.items.length, l.items.map(itemSummary), l.items[0]?.id], [1, [{ repoPath: repo, branch: entry.branch, reason: entry.reason, registered: true, placeholder: false }], name.replace(/\.json$/, "")]);
    c.eq("(boot) the latch directory still holds exactly that one file", [latchFiles(c), readLatch(c, name)?.branch], [[name], entry.branch]);
  }),

  own("merge-quarantine-boot-keeps-an-unreadable-latch-under-a-subfolder-hash-with-its-own-project-and-not-the-others", "a latch file that is not valid JSON, filed under the hash of one subfolder-bound project's own folder, quarantines that project's repository with a corrupt-latch reason and leaves an unrelated registered repository free, and the same holds for a leftover temp file of that hash", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const { dir } = await subdirProject(c);
    const other = c.makeRepo();
    await c.project(undefined, { repoPath: other });
    const staleHash = hashOf(keyOf(dir));
    await plantAndBoot(c, { [`${staleHash}.json`]: "{not valid json" });
    const l = await list(c);
    dbg("list json", l);
    c.eq("(final) exactly one latch is listed and it is the subfolder project's, as a placeholder with a corrupt-latch reason", [l.items.length, l.items.map((i) => [i.repoPath, i.registered, i.placeholder, /corrupt|unparsable/i.test(i.reason)])], [1, [[dir, true, true, true]]]);
    c.eq("(final) the unrelated repository is not listed", l.items.some((i) => i.repoPath === other), false);
    const cleared = await c.api.post("/internal/merge-quarantine/clear-by-path", { repoPath: dir });
    c.eq("(final) a clear by the project's path lifts it", [cleared.json?.ok, cleared.json?.wasQuarantined, (await list(c)).items.length], [true, true, 0]);
    for (const n of latchFiles(c)) fs.rmSync(path.join(qdir(c), n), { force: true });
    await plantAndBoot(c, { [`${staleHash}.json.tmp-999999`]: "{not valid json" });
    const t = await list(c);
    dbg("list tmp", t);
    c.eq("(tmp) a leftover temp file that is not valid JSON narrows the same way: only the subfolder project's repository is listed", [t.items.length, t.items.map((i) => [i.repoPath, i.registered]), t.items.some((i) => i.repoPath === other)], [1, [[dir, true]], false]);
  }),

  own("merge-quarantine-boot-unites-latches-of-two-subfolder-projects-of-one-repository-keeping-the-earlier-raise", "two valid latches filed for two subfolder-bound projects of one repository are read at boot as one quarantine of that repository carrying the earlier latch's branch, reason and time, never the later one's", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const repo = c.makeRepo();
    const teamA = path.join(repo, "teamA");
    const teamB = path.join(repo, "teamB");
    for (const d of [teamA, teamB]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, "note.txt"), `${path.basename(d)}\n`); }
    await c.project(undefined, { repoPath: teamA });
    await c.project(undefined, { repoPath: teamB });
    const older = { repoPath: teamA, branch: "older-branch", reason: "the older, longest-outstanding raise", enteredAt: Date.now() - 60000, tokens: ["token-older"] };
    const newer = { repoPath: teamB, branch: "newer-branch", reason: "a second, newer raise on the sibling folder", enteredAt: Date.now(), tokens: ["token-newer"] };
    await plantAndBoot(c, { "collapse-a.json": older, "collapse-b.json": newer });
    const l = await list(c);
    dbg("list", l);
    c.eq("(boot) one quarantine is listed with the earlier latch's identity and time", [l.items.length, l.items[0]?.branch, l.items[0]?.reason, l.items[0]?.enteredAt], [1, older.branch, older.reason, older.enteredAt]);
    c.eq("(boot) it is bound to a registered project", l.items[0]?.registered, true);
  }),

  own("merge-quarantine-boot-keeps-a-latch-of-a-repository-that-is-absent-untouched-and-still-listed-once-it-is-back", "a latch filed under the top-level hash of a repository that is missing when the daemon boots is listed with its own fields and its file is neither deleted nor rewritten, and after the repository is back and the daemon is booted again the same latch is still listed under its own branch and reason", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const s = await latchedThenAbsent(c, "real-branch", "a genuine unconfirmed-kill raise, filed while the repository was present");
    const l = await list(c);
    dbg("absent", l);
    c.eq("(absent) the latch is listed with its own repository, branch and reason, not as a placeholder", [l.items.length, l.items.map((i) => [i.repoPath, i.branch, i.reason, i.placeholder])], [1, [[s.dir, s.entry.branch, s.entry.reason, false]]]);
    c.eq("(absent) it is listed under the id of the key it was filed under and no other, not a degraded one", [l.items[0]?.id, l.items[0]?.ids], [s.name.replace(/\.json$/, ""), [s.name.replace(/\.json$/, "")]]);
    c.eq("(absent) its file is still there, byte for byte as filed, and is the only one", [latchFiles(c), fs.readFileSync(path.join(qdir(c), s.name), "utf8") === s.planted], [[s.name], true]);
    await s.restore();
    const back = await list(c);
    dbg("back", back);
    c.eq("(back) once the repository is back and the daemon is booted again the same latch is listed as registered with its own branch and reason", [back.items.length, back.items.map((i) => [i.repoPath, i.branch, i.reason, i.registered, i.placeholder])], [1, [[s.dir, s.entry.branch, s.entry.reason, true, false]]]);
    c.eq("(back) the repository is on disk again", fs.existsSync(s.dir), true);
  }),

  own("merge-quarantine-boot-clear-while-the-repository-is-absent-lifts-the-real-latch-file-for-good", "a latch of a repository that is missing at boot is lifted by a clear by its path while the repository is still missing, the latch file is gone with it, and after the repository is back and the daemon is booted again nothing is quarantined", ["daemon boot (merge quarantine)", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const s = await latchedThenAbsent(c, "e-branch", "clear while absent");
    c.eq("(setup) the latch is listed while the repository is absent", (await list(c)).items.map((i) => i.repoPath), [s.dir]);
    const cleared = await c.api.post("/internal/merge-quarantine/clear-by-path", { repoPath: s.dir });
    dbg("clear", cleared.json);
    c.eq("(clear) the clear lifts it, the list is empty and the latch file is gone", [cleared.status, cleared.json?.ok, cleared.json?.wasQuarantined, (await list(c)).items, latchFiles(c)], [200, true, true, [], []]);
    await s.restore();
    c.eq("(back) once the repository is back and the daemon is booted again nothing is quarantined and no latch file exists", [(await list(c)).items, latchFiles(c), fs.existsSync(s.dir)], [[], [], true]);
  }),
];
