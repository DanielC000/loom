// fs-git B1 round 24 (fix round): an orphan corrupt file that BOTH registered repositories name (the boot's PASS-2 fan-out), cleared for one of them. Since primary cb1d8ed7c (card c56b4f39) the daemon's whole reason says the cleared repository MAY RE-DIVERT, which the restart check shows (the boot mints a fresh entry for it again); at the fork it said "will NOT itself re-divert" for this state, which was false. The scenario pins that text and the re-divert, not the TS test merge-quarantine-7d767b90-pending-clear-kept-latch-disclosure L114 (a kept referencer that is not a shared claimant).
// Planted state, not a product route: the corrupt file is written into the stopped daemon's home; the boot gives each registered repository an entry that names it (merge-quarantine.ts PASS 2). The daemon's answer is read over GET /internal/merge-quarantine/list and POST /internal/merge-quarantine/clear-by-path.
import { cleared, clearPath, dbg, hashOf, itemOf, keyOf, latchFiles, list, pass2OrphanKeptReason, plantAndBoot } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("merge-quarantine-clear-keeps-an-unmatched-corrupt-latch-file-the-other-repository-still-needs-and-says-the-cleared-one-will-not-re-divert", "a clear by path of one of two registered repositories that both name an unmatched corrupt latch file keeps the file and says the cleared one may re-divert, which a restart shows", ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], async (c) => {
    const a = c.makeRepo();
    const b = c.makeRepo();
    await c.project(undefined, { repoPath: a });
    await c.project(undefined, { repoPath: b });
    const file = `${hashOf("/no-registered-repository-has-this-key")}.json`;
    await plantAndBoot(c, { [file]: "{" });
    const boot = await list(c);
    dbg("boot", boot);
    const fileOf = (repo) => `${hashOf(keyOf(repo))}.json`;
    c.eq("(boot, PLANTED) both repositories are listed once each, and the latch directory holds the corrupt file and one fail-closed file per repository", [boot.items.filter((i) => i.repoPath === a).length, boot.items.filter((i) => i.repoPath === b).length, latchFiles(c)], [1, 1, [file, fileOf(a), fileOf(b)].sort()]);
    const r = await clearPath(c, a);
    dbg("clear a", r);
    c.eq("(clear A) the answer lifts A alone and says the file is kept for B", [r.ok, r.wasQuarantined, r.liftedRepoPaths, r.latchKept, r.referencingRepoPaths], [true, true, [a], true, [b]]);
    c.eq("(clear A) the whole reason says A MAY RE-DIVERT too (the pass-2 orphan text; the restart check shows it)", r.reason, pass2OrphanKeptReason([b]));
    const after = await list(c);
    c.eq("(clear A) the corrupt file survives with B's own file, A's own file is gone, A is no longer listed and B still is", [latchFiles(c), itemOf(after, a), itemOf(after, b) !== undefined], [[file, fileOf(b)].sort(), undefined, true]);
    await c.daemon.restart();
    const back = await list(c);
    dbg("restart", back);
    c.eq("(restart) A is listed AGAIN and B still is, as the reason says: the boot fans the file out to every repository", [cleared(back, a), cleared(back, b)], [[[true, true]], [[true, true]]]);
    c.eq("(restart) the latch directory holds the corrupt file and the fail-closed file of each repository: A's file is written again", latchFiles(c), [file, fileOf(a), fileOf(b)].sort());
  }),
];
