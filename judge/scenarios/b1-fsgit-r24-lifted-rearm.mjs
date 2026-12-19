// fs-git B1 round 24: what a clear of one of two missing folders sharing a torn latch file REPORTS AS LIFTED, and what a restart does after it (TS test merge-quarantine-7d767b90-pending-clear-kept-latch-disclosure L95 the cleared folder is lifted, L105 the sibling is not reported lifted; the strict re-arm read of round 22's by-path case).
// Planted state, not a product route: the torn file is written into the stopped daemon's home and both folders are removed while it is down (setupTwoMissingFolders). The TS test clears paths[0]; these scenarios clear the second folder, as rounds 22 and 23 do. STAND-IN: the TS in-process activeMergeQuarantineFor reads are answered by the list route, which shows what the daemon lists, not a refused merge.
import { cleared, clearPath, dbg, latchFiles, list, read, reasonPairs, setupTwoMissingFolders, sharedLatchKeptReason, TORN_SHAPES } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"];

const lifted = TORN_SHAPES.map(([kind, fileOf, reasonOf]) => own(
  `merge-quarantine-clear-by-path-of-one-of-two-missing-folders-sharing-a-torn-${kind}-latch-reports-only-the-cleared-folder-as-lifted`,
  `a clear by path of one of two missing folders sharing a torn ${kind} latch file lists only that folder as lifted, never the one that still holds the file${kind === "json" ? ", and both folders are listed again with the same whole reason after a restart" : ""}`,
  COVERS,
  async (c) => {
    const t = await setupTwoMissingFolders(c, ["w1", "w2"], fileOf);
    const one = await clearPath(c, t.w2);
    dbg(`clear w2 ${kind}`, one);
    c.eq("(clear w2 alone) the whole liftedRepoPaths is the cleared folder alone (the kept sibling is not reported lifted)", one.liftedRepoPaths, [t.w2]);
    if (kind !== "json") return;
    await c.daemon.restart();
    const back = await list(c);
    dbg("restart json", back);
    c.eq("(after a restart) both folders are listed once each as registered placeholders", [cleared(back, t.w1), cleared(back, t.w2)], [[[true, true]], [[true, true]]]);
    c.eq("(after a restart) each folder is listed with the same whole reason naming the torn file", reasonPairs(back, t, reasonOf).map(([got]) => got), reasonPairs(back, t, reasonOf).map(([, want]) => want));
    c.eq("(after a restart) the torn file is unchanged and is the only file in the latch directory", [read(c, t.file), latchFiles(c)], ["{", [t.file]]);
  },
));

const byProject = own(
  "merge-quarantine-clear-by-project-of-one-of-two-missing-folders-sharing-a-torn-latch-keeps-the-file-and-reports-only-the-cleared-folder-as-lifted",
  "a clear by project of one of two missing folders sharing a torn latch file answers that the file is kept for the other, and lists only the cleared folder as lifted",
  ["POST /internal/merge-quarantine/clear", "GET /internal/merge-quarantine/list"],
  async (c) => {
    const t = await setupTwoMissingFolders(c, ["w1", "w2"]);
    const r = (await c.api.post("/internal/merge-quarantine/clear", { projectId: t.projects.w2.id })).json;
    dbg("clear project w2", r);
    c.eq("(clear project w2) the answer says the shared file is kept and names the other folder as still referencing it", [r.ok, r.latchKept, r.referencingRepoPaths], [true, true, [t.w1]]);
    c.eq("(clear project w2) the whole liftedRepoPaths is the cleared folder alone", r.liftedRepoPaths, [t.w2]);
    c.eq("(clear project w2) the whole reason says the cleared folder shares the file and MAY RE-DIVERT, naming the other folder", r.reason, sharedLatchKeptReason(t.w1));
    const after = await list(c);
    c.eq("(clear project w2) the shared file survives, the other folder is still listed and the cleared one is not", [read(c, t.file), cleared(after, t.w1), cleared(after, t.w2)], ["{", [[true, true]], []]);
  },
);

export default [...lifted, byProject];
