// fs-git B1 round 28: a canonical index.lock that appears AFTER the batch's pre-gate check and its gate run (TS test batch-merge-index-lock-post-gate-toctou).
// The TS test plants the lock from a fake gate callback. The judge's gate command writes the lock file itself on its first run, which is the same moment: after assembly, before the fast-forward.
// The lock file is a plant (a leaked git lock), removed by the scenario as the refusal tells a human to.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { batchResultOfLanded, batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { doneWorker, fixture, git, gitOk, scriptGate, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

export default [
  S("merge-batch-refuses-an-index-lock-that-appears-during-its-gate-with-the-real-gate-verdict-and-lands-on-a-re-call", "a canonical index.lock written by the batch's own gate run refuses the batch as indexLockPresent after a passing gate, moves nothing, and the same batch lands both branches with a second gate run once the lock is removed", ["merge_batch"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const lock = path.join(f.repo, ".git", "index.lock");
    const g = scriptGate(c);
    g.plan([{ steps: [{ write: [lock.replaceAll("\\", "/"), ""] }] }, {}]);
    await g.install(f.p);
    c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const a = await doneWorker(c, f.mgr, { "a.txt": "a\n" }, "feat(judge): batch a");
    const b = await doneWorker(c, f.mgr, { "b.txt": "b\n" }, "feat(judge): batch b");
    const head0 = git(f.repo, "rev-parse", "HEAD");
    const tips0 = [git(f.repo, "rev-parse", a.branch), git(f.repo, "rev-parse", b.branch)];
    const refused = await batchVerdictOfOp(f.mgr.orch, [a.id, b.id]);
    dbg("refused", refused);
    c.eq("the first batch call answered without going pending", refused.pending, false);
    const r = refused.verdict;
    c.eq("it is refused as an index-lock refusal after the gate ran once, landing nothing", [r.ok, r.indexLockPresent, g.runs(), r.landed], [false, true, 1, []]);
    c.check("its reason names the reason code and the lock file", /canonical_index_lock_present/.test(r.reason ?? "") && (r.reason ?? "").replaceAll("\\", "/").includes(".git/index.lock"), r.reason);
    c.eq("neither branch moved and main did not move", [git(f.repo, "rev-parse", a.branch), git(f.repo, "rev-parse", b.branch), git(f.repo, "rev-parse", "HEAD")], [...tips0, head0]);
    const settled = (await f.mgr.orch.call("gate_status", { opId: refused.opId })).data;
    dbg("settled", settled);
    c.eq("the settled op keeps the real gate verdict, not a synthesized skipped one", [settled.outcome, settled.skipReason], ["pass", undefined]);
    fs.rmSync(lock, { force: true });
    const landed = (await batchResultOfLanded(f.mgr.orch, [a.id, b.id])).data;
    dbg("landed", landed);
    c.eq("with the lock gone the same batch is a fresh op that lands both branches, and the gate ran a second time", [landed.ok, landed.landedCount, landed.opId !== refused.opId, g.runs()], [true, 2, true, 2]);
    c.eq("main holds both landings", git(f.repo, "log", "--format=%s", "-2").split("\n").sort(), ["feat(judge): batch a", "feat(judge): batch b"]);
  }),
];
