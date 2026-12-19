// fs-git B1 round 17: a human clear of an active latch A whose record references a foreign orphan file O that also holds A's token (TS test merge-quarantine-189ea483-identity-clear-foreign-token, scenarios (a) L55-L84, (a-control) L97-L111, driven over BOTH POST /internal/merge-quarantine/clear (the project route, the TS test's clearMergeQuarantineReporting at L89/L132) and /clear-by-path (a different entry point and sweep), plus the direct clear of O in (c) L158-L193 for the clear-by-path route; O is no project's repoPath, so the project route cannot reach L206's clearMergeQuarantine(O)).
// Planted state, not a product route: A's latch file (with its orphan back-reference) is written into the stopped daemon's home, and O's file, which holds A's token and one of its own, is written into the running daemon's latch directory after the boot, as a crashed older writer leaves it. The daemon's answers are read over POST /internal/merge-quarantine/clear-by-path and GET /internal/merge-quarantine/list.
import fs from "node:fs";
import path from "node:path";
import { clearPath, clearProject, dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir } from "../lib/quarantine-plant.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";

const TOKEN_A = "00000000-0000-4000-8000-0000000000a1";
const TOKEN_F = "00000000-0000-4000-8000-0000000000f1";

export default [
  own("merge-quarantine-identity-clear-of-a-latch-strands-the-foreign-orphan-holding-its-token-and-says-so-and-clearing-the-orphan-directly-lifts-it", "a clear by path of A lifts A, reports the latch kept and names the foreign orphan O and the clear-by-path route in its reason, leaves O held with both tokens (also after a restart), and a clear by path of O then lifts it", ["POST /internal/merge-quarantine/clear-by-path", "GET /internal/merge-quarantine/list"], async (c) => {
    const a = c.makeRepo();
    await c.project(undefined, { repoPath: a });
    const gone = path.join(tempDir("ljq-orphan-"), "never-exists");
    c.onDone(() => fs.rmSync(path.dirname(gone), { recursive: true, force: true }));
    const hash = hashOf(keyOf(a));
    const orphanName = `${hashOf(`orphan-of-${a}`)}.json`;
    await plantAndBoot(c, { [`${hash}.json`]: { repoPath: a, branch: "loom/a-branch", reason: "A's own raise", enteredAt: Date.now() - 5000, tokens: [TOKEN_A], orphanLatchFiles: [orphanName] } });
    fs.writeFileSync(path.join(qdir(c), orphanName), JSON.stringify({ repoPath: gone, branch: "loom/o-branch", reason: "O's own raise", enteredAt: Date.now() - 4000, tokens: [TOKEN_A, TOKEN_F] }));
    const cleared = await clearPath(c, a);
    dbg("clear A", cleared);
    c.eq("(1) the clear lifts A and reports the latch kept", [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths, cleared.latchKept], [true, true, [a], true]);
    c.eq("(1) the reason names the foreign orphan and the clear-by-path route", [cleared.reason?.includes(gone), cleared.reason?.includes("clear-by-path")], [true, true]);
    const held = await list(c);
    dbg("list", held);
    c.eq("(2) A is no longer listed and O is held", [itemOf(held, a), itemOf(held, gone)?.repoPath], [undefined, gone]);
    c.eq("(2) O's file is still on disk, with both tokens", [latchFiles(c).includes(orphanName), JSON.parse(fs.readFileSync(path.join(qdir(c), orphanName), "utf8")).tokens], [true, [TOKEN_A, TOKEN_F]]);
    await c.daemon.restart();
    const back = await list(c);
    c.eq("(3) after a restart A is still not listed and O is still held", [itemOf(back, a), itemOf(back, gone)?.repoPath], [undefined, gone]);
    const direct = await clearPath(c, gone);
    dbg("clear O", direct);
    c.eq("(4) a clear by path of O lifts O", [direct.ok, direct.wasQuarantined, direct.liftedRepoPaths], [true, true, [gone]]);
    c.eq("(4) nothing is held and no latch file is left", [(await list(c)).items.length, latchFiles(c)], [0, []]);
  }),

  own("merge-quarantine-clear-of-a-latch-no-orphan-references-reports-no-kept-latch-and-no-reason", "a clear by path of a latch whose record references no orphan file lifts it, reports no kept latch, no co-occupant and no reason", ["POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const a = c.makeRepo();
    await c.project(undefined, { repoPath: a });
    const hash = hashOf(keyOf(a));
    await plantAndBoot(c, { [`${hash}.json`]: { repoPath: a, branch: "loom/a-branch", reason: "A's own raise", enteredAt: Date.now() - 5000, tokens: [TOKEN_A] } });
    const cleared = await clearPath(c, a);
    dbg("clear A", cleared);
    c.eq("(1) the clear lifts A and reports no kept latch, no co-occupant and no reason", [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths, "latchKept" in cleared, cleared.stillBlockedCoOccupants, "reason" in cleared], [true, true, [a], false, [], false]);
  }),

  own("merge-quarantine-project-clear-of-a-latch-strands-the-foreign-orphan-holding-its-token-and-says-so", "a clear of A through its project (POST /internal/merge-quarantine/clear) lifts A, reports the latch kept and names the foreign orphan O and the clear-by-path route in its reason, and leaves O held with both tokens, also after a restart", ["POST /internal/merge-quarantine/clear", "GET /internal/merge-quarantine/list"], async (c) => {
    const a = c.makeRepo();
    const project = await c.project(undefined, { repoPath: a });
    const gone = path.join(tempDir("ljq-orphan-"), "never-exists");
    c.onDone(() => fs.rmSync(path.dirname(gone), { recursive: true, force: true }));
    const hash = hashOf(keyOf(a));
    const orphanName = `${hashOf(`orphan-of-${a}`)}.json`;
    await plantAndBoot(c, { [`${hash}.json`]: { repoPath: a, branch: "loom/a-branch", reason: "A's own raise", enteredAt: Date.now() - 5000, tokens: [TOKEN_A], orphanLatchFiles: [orphanName] } });
    fs.writeFileSync(path.join(qdir(c), orphanName), JSON.stringify({ repoPath: gone, branch: "loom/o-branch", reason: "O's own raise", enteredAt: Date.now() - 4000, tokens: [TOKEN_A, TOKEN_F] }));
    const cleared = await clearProject(c, project.id);
    dbg("project clear A", cleared);
    c.eq("(1) the project clear lifts A and reports the latch kept", [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths, cleared.latchKept], [true, true, [a], true]);
    c.eq("(1) the reason names the foreign orphan and the clear-by-path route", [cleared.reason?.includes(gone), cleared.reason?.includes("clear-by-path")], [true, true]);
    const held = await list(c);
    dbg("list", held);
    c.eq("(2) A is no longer listed and O is held", [itemOf(held, a), itemOf(held, gone)?.repoPath], [undefined, gone]);
    c.eq("(2) O's file is still on disk, with both tokens", [latchFiles(c).includes(orphanName), JSON.parse(fs.readFileSync(path.join(qdir(c), orphanName), "utf8")).tokens], [true, [TOKEN_A, TOKEN_F]]);
    await c.daemon.restart();
    const back = await list(c);
    c.eq("(3) after a restart A is still not listed and O is still held", [itemOf(back, a), itemOf(back, gone)?.repoPath], [undefined, gone]);
  }),

  own("merge-quarantine-project-clear-of-a-latch-no-orphan-references-reports-no-kept-latch-and-no-reason", "a clear of A through its project of a latch whose record references no orphan file lifts it, reports no kept latch, no co-occupant and no reason", ["POST /internal/merge-quarantine/clear"], async (c) => {
    const a = c.makeRepo();
    const project = await c.project(undefined, { repoPath: a });
    const hash = hashOf(keyOf(a));
    await plantAndBoot(c, { [`${hash}.json`]: { repoPath: a, branch: "loom/a-branch", reason: "A's own raise", enteredAt: Date.now() - 5000, tokens: [TOKEN_A] } });
    const cleared = await clearProject(c, project.id);
    dbg("project clear A", cleared);
    c.eq("(1) the project clear lifts A and reports no kept latch, no co-occupant and no reason", [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths, "latchKept" in cleared, cleared.stillBlockedCoOccupants, "reason" in cleared], [true, true, [a], false, [], false]);
  }),
];
