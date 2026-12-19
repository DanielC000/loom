// fs-git B1 round 29: batch assembly (TS test batch-merge-robustness-redundancy, cases 11 and 12).
// The TS test calls assembleBatchBranches directly. Here each worker is a real spawned worker whose branch holds hand-made commits (author dates set by the scenario), and the batch is the merge_batch tool.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, landByHand, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
/** The settled batch op, whether the call answered inline or went pending (which one happens depends on host speed). */
const settled = async (f, v) => (v.pending ? v.status : (await f.mgr.orch.call("gate_status", { opId: v.opId })).data);
const canBatch =(repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const ID = ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false"];

/** A worker that committed each of `commits` ({file, text, subject, date}) on its branch with that author date, then reported done. */
async function datedWorker(c, mgr, commits, title) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  for (const { file, text, subject, date } of commits) {
    fs.writeFileSync(path.join(w.worktreePath, file), text);
    execFileSync("git", [...ID, "add", "-A"], { cwd: w.worktreePath });
    execFileSync("git", [...ID, "commit", "-q", "-m", subject], { cwd: w.worktreePath, env: { ...process.env, GIT_AUTHOR_DATE: date } });
  }
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  return w;
}

export default [
  S("merge-batch-drops-a-multi-commit-branch-whole-when-one-of-its-commits-is-already-in-the-batch-tree", "a branch whose second commit repeats a file another branch already landed is dropped whole at assembly with an empty-commit reason, and its first commit does not reach the batch", ["merge_batch"], async (c) => {
    const f = await fixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so three workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const shared = await doneWorker(c, f.mgr, { "mc-shared.txt": "shared fix\n" }, "feat(judge): shared fix");
    const mixed = await datedWorker(c, f.mgr, [
      { file: "mc-mixed-new.txt", text: "genuinely new\n", subject: "feat(judge): mixed new", date: "2020-01-01T08:00:00+00:00" },
      { file: "mc-shared.txt", text: "shared fix\n", subject: "feat(judge): mixed repeats the shared file", date: "2020-01-01T08:05:00+00:00" },
    ], "feat(judge): mixed");
    c.eq("setup: the shared fix lands on its own first", (await confirm(f.mgr, shared)).merged, true);
    const fresh = await doneWorker(c, f.mgr, { "mc-fresh.txt": "fresh\n" }, "feat(judge): fresh");
    const tip7 = git(f.repo, "rev-parse", "--short=7", mixed.branch);
    const base = git(f.repo, "rev-parse", "HEAD");
    const v = await batchVerdictOfOp(f.mgr.orch, [fresh.id, mixed.id]);
    dbg("v", v);
    const reason = `${mixed.branch}: cherry-pick of ${tip7} produced an empty commit — its content was already present in the batch tree; dropping this branch rather than risk amending an unrelated commit`;
    const st = await settled(f, v);
    c.eq("the batch passed with ONE branch assembled and landed, and the fresh file is on main", [st.outcome, st.batchBranchCount, st.batchLanded, gitOk(f.repo, "cat-file", "-e", "HEAD:mc-fresh.txt")], ["pass", 1, true, true]);
    const drops = (await events(c, f.mgr, "batch_merge_dropped")).filter((e) => e.workerSessionId === mixed.id);
    dbg("drops", drops);
    c.eq("one drop event names the mixed branch with the same reason, not a conflict", [drops.length, drops[0]?.detail?.reason, drops[0]?.detail?.conflict], [1, reason, false]);
    // main moves on after the batch (the dropped branch is gated and landed alone), so the batch's own commit is found by its trailer, never by HEAD.
    const batchCommit = git(f.repo, "log", "-1", "--format=%H", `--grep=Loom-Worker-Branch: ${fresh.branch}`);
    c.eq("the batch's own commit sits directly on the base and its tree has the fresh file but not the dropped branch's first file (TS L252, L259, L261)", [git(f.repo, "rev-parse", `${batchCommit}^`), gitOk(f.repo, "cat-file", "-e", `${batchCommit}:mc-mixed-new.txt`), gitOk(f.repo, "cat-file", "-e", `${batchCommit}:mc-fresh.txt`)], [base, false, true]);
  }),
  S("merge-batch-drops-a-stale-branch-whose-content-main-already-holds-and-leaves-the-new-branch-untouched", "a branch whose content main already holds under other commits, batched after a branch cut once main held it, is dropped at assembly with an empty-commit reason and the new branch's commit keeps its own trailer", ["merge_batch"], async (c) => {
    const f = await fixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const stale = await doneWorker(c, f.mgr, { "ec-stale-b.txt": "stale content\n" }, "feat(judge): stale b");
    landByHand(f.repo, stale.branch, "feat(judge): stale b landed by hand", { trailer: false });
    const fresh = await doneWorker(c, f.mgr, { "ec-new-a.txt": "new content\n" }, "feat(judge): new a");
    const tip7 = git(f.repo, "rev-parse", "--short=7", stale.branch);
    const base = git(f.repo, "rev-parse", "HEAD");
    const v = await batchVerdictOfOp(f.mgr.orch, [fresh.id, stale.id]);
    dbg("v", v);
    const reason = `${stale.branch}: cherry-pick of ${tip7} produced an empty commit — its content was already present in the batch tree; dropping this branch rather than risk amending an unrelated commit`;
    const st = await settled(f, v);
    c.eq("the batch passed with ONE branch assembled and landed", [st.outcome, st.batchBranchCount, st.batchLanded], ["pass", 1, true]);
    const drops = (await events(c, f.mgr, "batch_merge_dropped")).filter((e) => e.workerSessionId === stale.id);
    c.eq("one drop event names the stale branch with the empty-commit reason, not a conflict", [drops.length, drops[0]?.detail?.reason, drops[0]?.detail?.conflict], [1, reason, false]);
    const landed = git(f.repo, "log", "--format=%B%x00", `${base}..HEAD`).split("\0").map((b) => b.trim()).filter(Boolean);
    c.eq("main gained one commit from the batch, carrying the new branch's trailer and not the stale one's, and the new file is on main", [landed.length, landed[0]?.includes(`Loom-Worker-Branch: ${fresh.branch}`), landed[0]?.includes(`Loom-Worker-Branch: ${stale.branch}`), gitOk(f.repo, "cat-file", "-e", "HEAD:ec-new-a.txt")], [1, true, false, true]);
  }),
  S("merge-batch-lands-each-branchs-own-commits-contiguously-in-order-of-the-earliest-author-date", "three branches handed to merge_batch latest first land in order of each branch's earliest author date, a two-commit branch's commits stay together, and only its last commit carries its branch trailer", ["merge_batch"], async (c) => {
    const f = await fixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so three workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const sortC = await datedWorker(c, f.mgr, [{ file: "sort-c.txt", text: "c\n", subject: "sortC", date: "2020-01-01T10:00:00+00:00" }], "feat(judge): sort c");
    const sortA = await datedWorker(c, f.mgr, [
      { file: "sort-a1.txt", text: "a1\n", subject: "sortA-1", date: "2020-01-01T09:00:00+00:00" },
      { file: "sort-a2.txt", text: "a2\n", subject: "sortA-2", date: "2020-01-01T09:05:00+00:00" },
    ], "feat(judge): sort a");
    const sortB = await datedWorker(c, f.mgr, [{ file: "sort-b.txt", text: "b\n", subject: "sortB", date: "2020-01-01T08:00:00+00:00" }], "feat(judge): sort b");
    const base = git(f.repo, "rev-parse", "HEAD");
    const v = await batchVerdictOfOp(f.mgr.orch, [sortC.id, sortA.id, sortB.id]);
    dbg("v", v);
    const st = await settled(f, v);
    c.eq("the batch passed with all three branches assembled and landed", [st.outcome, st.batchBranchCount, st.batchLanded], ["pass", 3, true]);
    const subjects = git(f.repo, "log", "--reverse", "--format=%s", `${base}..HEAD`).split("\n");
    c.eq("main gained the four commits in author-date order, the two-commit branch's together", subjects, ["sortB", "sortA-1", "sortA-2", "sortC"]);
    const bodies = git(f.repo, "log", "--reverse", "--format=%B%x00", `${base}..HEAD`).split("\0").map((b) => b.trim()).filter(Boolean);
    const trailer = (w) => `Loom-Worker-Branch: ${w.branch}`;
    c.eq("each landed commit carries a branch trailer only on that branch's last commit", bodies.map((b) => [sortB, sortA, sortC].map((w) => b.includes(trailer(w)))), [[true, false, false], [false, false, false], [false, true, false], [false, false, true]]);
  }),
];
