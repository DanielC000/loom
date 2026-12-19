// fs-git B1 round 27: a re-confirm of a worker whose merge already completed while its worktree DIRECTORY lingers on disk (TS test merge-confirm-leaked-worktree-idempotent, case I).
// The TS test leaves the directory behind through the daemon's removeDir test seam; the judge PLANTS the same end state by recreating the empty worktree directory after the first confirm (branch deleted, card done, main advanced).
import fs from "node:fs";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, git, gitOk } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };

export default [
  S("merge-confirm-of-an-already-merged-worker-whose-worktree-directory-lingers-reports-merged-without-a-second-gate-or-commit", "after a worker's merge completed, a re-confirm while an (empty) worktree directory is back on disk reports merged true without running the gate again and without a new commit on main", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c);
    const w = await doneWorker(c, f.mgr, { "feat.txt": "work\n" });
    const r1 = await confirm(f.mgr, w);
    dbg("first", r1);
    const headAfter = git(f.repo, "rev-parse", "HEAD");
    c.eq("(setup) the first confirm merges, the card is done, the branch and the worktree are gone, and the gate ran", [r1.merged, (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey, git(f.repo, "branch", "--list", w.branch), fs.existsSync(w.worktreePath), f.gate.ran()], [true, "done", "", false, true]);
    fs.mkdirSync(w.worktreePath, { recursive: true });
    f.gate.reset();
    const r2 = await confirm(f.mgr, w);
    dbg("second", r2);
    c.eq("(PLANTED directory) the re-confirm reports merged true, not a failed gate, and answers with the first confirm's op (a replay of its verdict)", [r2.merged, r2.reason, r2.opId === r1.opId], [true, undefined, true]);
    c.eq("the gate did not run again and main did not move", [f.gate.ran(), git(f.repo, "rev-parse", "HEAD"), gitOk(f.repo, "cat-file", "-e", "HEAD:feat.txt")], [false, headAfter, true]);
  }),
];
