// fs-git B1 round 23: a torn temp or safety-temp latch file shared by two missing registered folders (TS test merge-quarantine-7d767b90-pending-clear-kept-latch-disclosure, shapes tmp and safety-tmp at L72-L75, L89-L105; the TS test clears paths[0] (w1) and this scenario clears the second folder (w2), as round 22's CLEAR_ONE does: an action difference, the claimants are symmetric).
// Planted state, not a product route: the torn file is written into the stopped daemon's home and both folders are removed while it is down; Y is a real repository that is not registered. The daemon's answer is read over GET /internal/merge-quarantine/list and POST /internal/merge-quarantine/clear-by-path.
import { cleared, clearPath, dbg, latchFiles, list, read, reasonPairs, setupTwoMissingFolders, sharedLatchKeptReason, TORN_SHAPES } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"];

export default TORN_SHAPES.filter(([kind]) => kind !== "json").map(([kind, fileOf, reasonOf]) => own(
  `merge-quarantine-clear-of-one-of-two-missing-folders-sharing-a-torn-${kind}-latch-keeps-the-file-and-both-return-on-a-restart`,
  `a clear by path of one of two missing folders sharing a torn ${kind} latch file answers that the file is kept for the other, and both folders are listed again after a restart`,
  COVERS,
  async (c) => {
    const t = await setupTwoMissingFolders(c, ["w1", "w2"], fileOf);
    const boot = await list(c);
    dbg("boot", boot);
    c.eq(`(boot, PLANTED ${kind}) both missing folders are listed once each as registered placeholders; the enclosing repository is not listed`, [cleared(boot, t.w1), cleared(boot, t.w2), cleared(boot, t.y)], [[[true, true]], [[true, true]], []]);
    c.eq("(boot) each folder is listed with the whole reason naming the torn file", reasonPairs(boot, t, reasonOf).map(([got]) => got), reasonPairs(boot, t, reasonOf).map(([, want]) => want));
    c.eq("(boot) the torn file is left as written and is the only file in the latch directory", [read(c, t.file), latchFiles(c)], ["{", [t.file]]);

    const one = await clearPath(c, t.w2);
    dbg("clear w2", one);
    c.eq("(clear w2 alone) the answer says the shared file is kept and names the other folder as still referencing it", [one.ok, one.latchKept, one.referencingRepoPaths], [true, true, [t.w1]]);
    c.eq("(clear w2 alone) the whole reason says the cleared folder shares the file and MAY RE-DIVERT, naming the other folder (the shared-file mark)", one.reason, sharedLatchKeptReason(t.w1));
    const after = await list(c);
    c.eq("(clear w2 alone) the shared file survives on disk, the other folder is still listed and the cleared one is not", [read(c, t.file), cleared(after, t.w1), cleared(after, t.w2)], ["{", [[true, true]], []]);

    await c.daemon.restart();
    const back = await list(c);
    dbg("restart", back);
    c.eq("(after a restart) both folders are listed again: one clear of one claimant does not outlive a restart", [cleared(back, t.w1), cleared(back, t.w2)], [[[true, true]], [[true, true]]]);
    c.eq("(after a restart) each folder is listed with the same whole reason and the file is unchanged", [...reasonPairs(back, t, reasonOf).map(([got]) => got), read(c, t.file)], [...reasonPairs(back, t, reasonOf).map(([, want]) => want), "{"]);
  },
));
