// fs-git B1 round 26: the round 24 kept-referencer state (two registered repositories A and B, one corrupt latch file naming neither: the boot's PASS-2 fan-out) cleared BY PROJECT (POST /internal/merge-quarantine/clear {projectId:A}) instead of by path. The by-project answer is built by the Reporting wrapper (merge-quarantine.ts:10379-10391) and not by the by-path code of round 24.
// Planted state, not a product route: the corrupt file is written into the stopped daemon's home; the boot gives each registered repository an entry that names it. The daemon's answer is read over POST /internal/merge-quarantine/clear and GET /internal/merge-quarantine/list.
import { cleared, dbg, hashOf, itemOf, keyOf, latchFiles, list, pass2OrphanKeptReason, plantAndBoot, setupMissingFolders, TORN_SHAPES } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const TWO_FILE = [["json+tmp", "tmp"], ["json+safety-tmp", "safety-tmp"]];
const shapeOf = Object.fromEntries(TORN_SHAPES.map(([kind, fileOf, reasonOf]) => [kind, { fileOf, reasonOf }]));

export default [
  ...TWO_FILE.map(([name, residue]) => own(`merge-quarantine-boot-reasons-of-two-missing-folders-sharing-${name.replace("+", "-and-")}-latch-files-each-carry-their-own-files-wording`, `at the boot each of two missing folders sharing a torn json file and a torn ${residue} residue is listed once per file, and the two reasons are the wording of the json file and the wording of the ${residue} residue, the same for both folders`, ["GET /internal/merge-quarantine/list"], async (c) => {
    const t = await setupMissingFolders(c, 2, ["w1", "w2", "z"], (hash) => [shapeOf.json.fileOf(hash), shapeOf[residue].fileOf(hash)]);
    const boot = await list(c);
    dbg("boot", boot);
    const reasonsOf = (w) => boot.items.filter((i) => i.repoPath === w).map((i) => i.reason).sort();
    const wanted = (w) => [shapeOf.json.reasonOf(t.files[0], w), shapeOf[residue].reasonOf(t.files[1], w)].sort();
    c.eq("(boot) each folder is listed with the wording of the json file and the wording of the residue, each naming its own file", t.ws.map(reasonsOf), t.ws.map(wanted));
    c.eq("(boot) the repository and the unrelated repository are not listed", [itemOf(boot, t.y), itemOf(boot, t.z)], [undefined, undefined]);
  })),

  own("merge-quarantine-clear-by-project-of-one-of-two-registered-repositories-naming-an-unmatched-corrupt-latch-file-keeps-the-file-for-the-other", "a clear by project of one of two registered repositories that both name an unmatched corrupt latch file keeps the file, names the other as kept and says the cleared one may re-divert, which a restart shows", ["POST /internal/merge-quarantine/clear", "GET /internal/merge-quarantine/list"], async (c) => {
    const a = c.makeRepo();
    const b = c.makeRepo();
    const pa = await c.project(undefined, { repoPath: a });
    await c.project(undefined, { repoPath: b });
    const file = `${hashOf("/no-registered-repository-has-this-key")}.json`;
    await plantAndBoot(c, { [file]: "{" });
    const fileOf = (repo) => `${hashOf(keyOf(repo))}.json`;
    const boot = await list(c);
    c.eq("(boot, PLANTED) both repositories are listed once each, and the latch directory holds the corrupt file and one fail-closed file per repository", [boot.items.filter((i) => i.repoPath === a).length, boot.items.filter((i) => i.repoPath === b).length, latchFiles(c)], [1, 1, [file, fileOf(a), fileOf(b)].sort()]);
    const r = (await c.api.post("/internal/merge-quarantine/clear", { projectId: pa.id })).json;
    dbg("clear a by project", r);
    c.eq("(clear A by project) the answer lifts A alone and says the file is kept for B", [r.ok, r.wasQuarantined, r.liftedRepoPaths, r.latchKept, r.referencingRepoPaths], [true, true, [a], true, [b]]);
    c.eq("(clear A by project) the whole reason says A MAY RE-DIVERT too (the same pass-2 orphan text as the by-path clear)", r.reason, pass2OrphanKeptReason([b]));
    const after = await list(c);
    c.eq("(clear A by project) the corrupt file survives with B's own file, A's own file is gone, A is no longer listed and B still is", [latchFiles(c), itemOf(after, a), itemOf(after, b) !== undefined], [[file, fileOf(b)].sort(), undefined, true]);
    await c.daemon.restart();
    const back = await list(c);
    c.eq("(restart) A is listed AGAIN and B still is, as the reason says A may re-divert", [cleared(back, a), cleared(back, b)], [[[true, true]], [[true, true]]]);
  }),
];
