// fs-git B1 round 17: the route a clear hands back for a pending sharer of a torn latch (TS test merge-quarantine-b6f573cf-active-co-occupant-route-id, its S2 leg L124-L137).
// Planted state, not a product route: one torn latch file at the key of an enclosing repository Y that two missing registered folders of Y walk up to, written into the stopped daemon's home while both folders are gone. The answer is read over POST /internal/merge-quarantine/clear-by-path.
import { clearId, clearPath, dbg, latchFiles, list, setupTwoMissingFolders } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("merge-quarantine-clear-of-one-of-two-folders-sharing-a-torn-latch-hands-back-the-other-with-a-route-by-the-latch-id-and-following-it-lifts-it", "a clear by path of one of two missing folders sharing a torn latch names the other as a still-blocked co-occupant whose route carries the shared latch id, and a clear by that id lifts the other and removes the file", ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], async (c) => {
    const t = await setupTwoMissingFolders(c, ["w1", "w2"]);
    const one = await clearPath(c, t.w2);
    dbg("clear w2", one);
    c.eq("(1) the clear names the other folder as the one co-occupant, its route holding the folder and the shared latch id", one.stillBlockedCoOccupants, [{ repoPath: t.w1, route: { repoPath: t.w1, id: t.hash } }]);
    const route = one.stillBlockedCoOccupants?.[0]?.route;
    const followed = typeof route?.id === "string" ? (await clearId(c, route.id)).json : undefined;
    dbg("follow", followed);
    c.eq("(2) following the id route is ok, lifts exactly the other folder and keeps nothing", [followed?.ok, followed?.liftedRepoPaths, followed?.latchKept ?? false], [true, [t.w1], false]);
    c.eq("(2) the shared file is gone and neither folder is listed", [latchFiles(c), (await list(c)).items.length], [[], 0]);
  }),
];
