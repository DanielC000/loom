// fs-git B1 round 28: the already-merged branch of a re-confirm (TS test merge-confirm-leaked-worktree-idempotent, case I), reached across a daemon restart.
// The first confirm's verdict is process-local, so after a restart the second confirm mints a fresh op and reaches the early already-merged check (the `taskAlreadyTerminal` half of its condition).
// The directory the check looks at is PLANTED after the boot; the TS test leaves it behind through the daemon's removeDir seam.
import fs from "node:fs";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, git, gitOk } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };

export default [
  S("merge-confirm-after-a-restart-of-an-already-merged-worker-whose-worktree-directory-is-back-mints-a-fresh-op-that-reports-merged-without-the-gate", "a re-confirm after the daemon restarted, with an empty worktree directory planted after the boot, is a fresh op that reports merged true, runs no gate and adds no commit", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c);
    const w = await doneWorker(c, f.mgr, { "feat.txt": "work\n" });
    const r1 = await confirm(f.mgr, w);
    dbg("first", r1);
    const headAfter = git(f.repo, "rev-parse", "HEAD");
    c.eq("(setup) the first confirm merges, the card is done, the branch and the worktree are gone, and the gate ran", [r1.merged, (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey, git(f.repo, "branch", "--list", w.branch), fs.existsSync(w.worktreePath), f.gate.ran()], [true, "done", "", false, true]);
    await c.daemon.restart();
    fs.mkdirSync(w.worktreePath, { recursive: true });
    f.gate.reset();
    const r2 = await confirm(f.mgr, w);
    dbg("second", r2);
    c.eq("(PLANTED directory, after the boot) the re-confirm reports merged true and is a fresh op, not a replay of the first one", [r2.merged, r2.reason, typeof r1.opId === "string" && typeof r2.opId === "string" && r2.opId !== r1.opId], [true, undefined, true]);
    c.eq("the answer is the already-merged shape, not a landing of its own", r2.emptyKind, "ALREADY_MERGED");
    c.eq("the gate did not run again and main did not move", [f.gate.ran(), git(f.repo, "rev-parse", "HEAD"), gitOk(f.repo, "cat-file", "-e", "HEAD:feat.txt")], [false, headAfter, true]);
  }),
];
