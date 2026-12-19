// fs-git B1 round 22: one torn latch file at the key of an enclosing repository Y that TWO missing registered folders of Y (Y/a and Y/b) walk up to (TS test merge-quarantine-pass1-degraded-key-writes, site-b multi-claimant order a/b L575-L606, and the clear of one claimant L680-L706).
// Planted state, not a product route: the torn file is written into the stopped daemon's home and both folders are removed while it is down; Y is a real repository that is not registered. The daemon's answer is read over GET /internal/merge-quarantine/list, POST /internal/merge-quarantine/clear-by-path and clear-by-id, and the latch directory. STAND-IN: the TS in-process activeMergeQuarantineFor reads L688, L695, L696 and L706 are answered by the list read, which shows what the daemon lists as quarantined and not a refused merge. The TS ENFORCEMENT checks L593 and L594 are NOT asserted: no black-box enforcement read is built (a refused merge would be its twin).
import { cleared, clearId, clearPath, dbg, itemOf, latchFiles, list, read, setupTwoMissingFolders, sharedLatchKeptReason, TORN_SHAPES } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const placeholderReason = TORN_SHAPES[0][2];

const BOOT = (order) => async (c) => {
  const t = await setupTwoMissingFolders(c, order);
  const l = await list(c);
  dbg("list", l);
  c.eq("(boot, PLANTED) both missing folders of Y are listed once each, as registered placeholders; Y and the unrelated repository Z are not listed", [cleared(l, t.w1), cleared(l, t.w2), cleared(l, t.y), cleared(l, t.z)], [[[true, true]], [[true, true]], [], []]);
  c.eq("(boot) each missing folder is listed with the whole reason that it is not armed under any walked-up key, naming the torn file", [itemOf(l, t.w1)?.reason, itemOf(l, t.w2)?.reason], [placeholderReason(t.file, t.w1), placeholderReason(t.file, t.w2)]);
  c.eq("(boot) the torn file is left as written and is the only file in the latch directory", [read(c, t.file), latchFiles(c)], ["{", [t.file]]);
};

export default [
  own("merge-quarantine-boot-attributes-a-torn-latch-to-every-missing-folder-sharing-its-key-registered-first-or-second-order-a", "a torn latch at the key two missing registered folders walk up to is listed for both, never only the first registered, and the unrelated repository is not quarantined (first folder registered first)", ["GET /internal/merge-quarantine/list"], BOOT(["w1", "w2", "z"])),
  own("merge-quarantine-boot-attributes-a-torn-latch-to-every-missing-folder-sharing-its-key-registered-first-or-second-order-b", "a torn latch at the key two missing registered folders walk up to is listed for both, never only the first registered, and the unrelated repository is not quarantined (second folder registered first)", ["GET /internal/merge-quarantine/list"], BOOT(["w2", "w1", "z"])),
  own("merge-quarantine-clear-of-one-of-two-missing-folders-sharing-a-torn-latch-keeps-the-file-and-both-return-on-a-restart-until-it-is-cleared-by-id", "a clear by path of one of two missing folders sharing a torn latch answers that the latch is kept for the other and both are listed again after a restart; a clear by the latch id lifts both for good", ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], async (c) => {
    const t = await setupTwoMissingFolders(c, ["w1", "w2"]);
    const one = await clearPath(c, t.w2);
    dbg("clear w2", one);
    c.eq("(clear w2 alone) the answer says the shared latch is kept and names the other folder as still referencing it", [one.ok, one.latchKept, one.referencingRepoPaths], [true, true, [t.w1]]);
    c.eq("(clear w2 alone) the whole reason says the cleared folder shares the file and MAY RE-DIVERT, naming the other folder (the shared-file mark)", one.reason, sharedLatchKeptReason(t.w1));
    c.eq("(clear w2 alone) the shared file survives on disk and the other folder is still listed", [read(c, t.file), cleared(await list(c), t.w1)], ["{", [[true, true]]]);
    await c.daemon.restart();
    const back = await list(c);
    c.eq("(after a restart) both folders are listed again: one clear of one claimant does not outlive a restart", [cleared(back, t.w1), cleared(back, t.w2)], [[[true, true]], [[true, true]]]);
    const byId = (await clearId(c, t.hash)).json;
    dbg("clear by id", byId);
    c.eq("(clear by the latch id) the answer lifts both folders and does not report the latch as kept", [byId.ok, byId.latchKept ?? false, [...(byId.liftedRepoPaths ?? [])].sort()], [true, false, [t.w1, t.w2].sort()]);
    c.eq("(clear by the latch id) the shared file is gone", latchFiles(c), []);
    await c.daemon.restart();
    const gone = await list(c);
    c.eq("(after a further restart) neither folder comes back", [cleared(gone, t.w1), cleared(gone, t.w2)], [[], []]);
  }),
];
