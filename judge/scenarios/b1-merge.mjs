// B1 strengthening: landing paths (TS tests merge-gate, batch-merge).
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";
import { batchSettleNote, batchVerdictOfOp, soloVerdictOfOp, batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const git = (repo, ...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(3)"';
const setCfg = (c, p, o) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: o });
const idleWorker = async (c, mgr, title) => { const w = await c.worker(mgr, { title }); await c.idle(w.id); return w; };
const doneWorker = async (c, mgr, n, file = `l${n}.txt`, text = `${n}\n`) => {
  const w = await idleWorker(c, mgr, `feat(judge): landing ${n}`);
  c.commitIn(w.worktreePath, file, text, `feat(judge): landing ${n}`);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  return w;
};

export default [
  S("worker-run-gate-result-detail-and-manager-surface", "run_gate results carry timing, steps and the op id for pass and fail, a failing run records its exit status and output, the op shows in the manager's gate history, and run_gate is not on the manager surface", ["run_gate", "gate_status (worker)", "gate_history"], async (c) => {
    const mgr = await c.manager();
    const names = (await mgr.orch.listTools()).map((t) => t.name);
    c.check("the manager surface lists real tools and not run_gate", names.length > 10 && !names.includes("run_gate"), names.join());
    const w = await idleWorker(c, mgr, "feat(judge): gate detail");
    const wm = await w.mcp();
    c.eq("a worker's surface does carry run_gate", (await wm.listTools()).some((t) => t.name === "run_gate"), true);
    await setCfg(c, mgr.p, { gateCommand: PASS });
    c.commitIn(w.worktreePath, "d.txt", "d\n", "feat(judge): gate detail");
    const green = (await wm.call("run_gate", {})).data;
    c.check("a pass carries a numeric duration, its step list and an op id", green.ran === true && typeof green.durationMs === "number" && green.durationMs >= 0 && Array.isArray(green.steps) && typeof green.opId === "string", JSON.stringify(green).slice(0, 400));
    c.status("the gate command is switched to a failing one", await setCfg(c, mgr.p, { gateCommand: FAIL }), 200);
    const w2 = await idleWorker(c, mgr, "feat(judge): gate detail red");
    c.commitIn(w2.worktreePath, "d2.txt", "d2\n", "feat(judge): gate detail red");
    const wm2 = await w2.mcp();
    const red = (await wm2.call("run_gate", {})).data;
    c.eq("a failing run is reported as run and not passed with its exit status", [red.ran, red.passed, red.steps.map((s) => s.status)], [true, false, [3]]);
    c.check("it carries a duration too", typeof red.durationMs === "number" && red.durationMs >= 0, JSON.stringify(red).slice(0, 300));
    const st = (await wm2.call("gate_status", { opId: red.opId })).data;
    c.eq("gate_status reads the failed op back as settled and not passed", [st.state, st.passed, typeof st.durationMs], ["settled", false, "number"]);
    const hist = (await mgr.orch.call("gate_history", {})).data;
    c.eq("both runs are in the manager's gate history under their op ids", hist.items.map((i) => i.opId).sort(), [green.opId, red.opId].sort());
  }),

  S("merge-gate-interval-counter-resets-after-a-green-periodic-gate", "with interval 2 the first two landings are ungated, the third runs the real gate, and the counter then restarts so the fourth is ungated again", ["worker_merge_confirm (merge gate)", "orchestration.mergeGateInterval"], async (c) => {
    const mgr = await c.manager();
    await setCfg(c, mgr.p, { gateCommand: PASS, mergeGate: "off", mergeGateInterval: 2 });
    const land = async (n) => {
      const w = await doneWorker(c, mgr, n);
      await mgr.orch.call("worker_merge", { workerSessionId: w.id });
      return (await soloVerdictOfOp(c.api, w.id));
    };
    const rows = [];
    for (const n of [1, 2, 3, 4]) {
      const r = await land(n);
      rows.push([r.merged, r.gateRan, r.skipReason ?? null]);
    }
    c.eq("ungated, ungated, gated, ungated again", rows, [[true, false, "gate-interval"], [true, false, "gate-interval"], [true, true, null], [true, false, "gate-interval"]]);
  }),

  S("merge-review-diff-green-cleanup-and-conflict-path", "worker_merge reports the branch's files and diff, a green confirm removes the worktree and moves the card to done, and a conflicting branch is refused with the repo clean, nothing landed and the worktree kept", ["worker_merge", "worker_merge_confirm"], async (c) => {
    const mgr = await c.manager();
    await setCfg(c, mgr.p, { gateCommand: PASS });
    const repo = c.knownPaths.repo;
    const subjects = () => git(repo, "log", "--format=%s").trim().split("\n");

    const w1 = await doneWorker(c, mgr, 1, "README.md", "from one\n");
    const w2 = await doneWorker(c, mgr, 2, "README.md", "from two\n");
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w1.id })).data;
    c.check("the review names the changed file", JSON.stringify(review).includes("README.md"), JSON.stringify(review).slice(0, 400));
    c.check("the default review carries no patch, only a note that points at fullDiff", review.patch === undefined && typeof review.note === "string" && review.note.includes("fullDiff"), JSON.stringify(review).slice(0, 400));
    const full = (await mgr.orch.call("worker_merge", { workerSessionId: w1.id, fullDiff: true })).data;
    c.check("fullDiff returns the patch text itself", JSON.stringify(full).includes("+from one") && JSON.stringify(full).length > JSON.stringify(review).length - 50, JSON.stringify(full).slice(0, 400));
    const confirm = (await soloVerdictOfOp(c.api, w1.id));
    c.eq("the green confirm lands", [confirm.merged, confirm.gateRan], [true, true]);
    await new Promise((r) => setTimeout(r, 0));
    c.eq("the worker's worktree is removed", fs.existsSync(w1.worktreePath), false);
    c.eq("the card moved to done", (await c.api.get(`/api/tasks/${w1.task.id}`)).json.columnKey, "done");

    const before = subjects();
    const head = git(repo, "rev-parse", "HEAD").trim();
    const res = (await mgr.orch.call("worker_merge", { workerSessionId: w2.id })).data;
    c.check("the review of the stale branch is not itself a landing", res.merged !== true, JSON.stringify(res).slice(0, 300));
    const out = (await soloVerdictOfOp(c.api, w2.id));
    c.check("the confirm of the conflicting branch does not merge and names the conflict", out.merged === false && /conflict/i.test(out.reason ?? ""), JSON.stringify(out).slice(0, 500));
    c.eq("main did not move and stayed clean", [git(repo, "rev-parse", "HEAD").trim(), git(repo, "status", "--porcelain").trim(), subjects().length], [head, "", before.length]);
    c.eq("the worktree of the refused branch is kept", fs.existsSync(w2.worktreePath), true);
    c.eq("and its merge attempt was aborted, leaving no unmerged paths", /(^|\n)(UU|AA|DU|UD) /.test(git(w2.worktreePath, "status", "--porcelain")), false);
    c.check("the card did not move to done", (await c.api.get(`/api/tasks/${w2.task.id}`)).json.columnKey !== "done");
  }),

  S("batch-merge-red-gate-conflict-drop-order-and-authorship", "merge_batch lands several branches in order without squashing, keeps each author and commit subject, drops a conflicting branch, and a red gate leaves main untouched", ["merge_batch"], async (c) => {
    const mgr = await c.manager();
    await setCfg(c, mgr.p, { gateCommand: PASS });
    const repo = c.knownPaths.repo;
    const log = () => git(repo, "log", "--format=%s|%an").trim().split("\n");
    let hostCanBatch = true;
    try { git(repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch { hostCanBatch = false; }
    if (!hostCanBatch) {
      c.skip("the multi-branch merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)");
      return;
    }
    const a = await idleWorker(c, mgr, "feat(judge): landing A");
    c.commitIn(a.worktreePath, "a.txt", "a\n", "feat(judge): landing A");
    c.commitIn(a.worktreePath, "a2.txt", "a2\n", "feat(judge): landing A second");
    await (await a.mcp()).call("worker_report", { status: "done", summary: "s" });
    const cc = await doneWorker(c, mgr, "C", "README.md", "from c\n");
    const w0 = await doneWorker(c, mgr, "W0", "README.md", "from w0\n");
    await mgr.orch.call("worker_merge", { workerSessionId: w0.id });
    c.eq("a solo landing of the README change goes first", (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w0.id })).data.merged, true);
    const base = log().length;
    const batch = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, cc.id] })).data;
    c.check("the batch reports exactly the clean branch as landed", JSON.stringify((batch.landed ?? []).map((x) => x.branch)) === JSON.stringify([a.branch]), JSON.stringify(batch).slice(0, 900));
    c.check("the conflicting branch is dropped with a conflict reason", /conflict/i.test((batch.fallback ?? batch.dropped ?? []).find((x) => x.workerSessionId === cc.id)?.reason ?? ""), JSON.stringify(batch).slice(0, 700));
    c.check("and the conflicting branch is not among the landed ones", !(batch.landed ?? []).some((x) => x.branch === cc.branch), JSON.stringify(batch).slice(0, 700));
    const after = log();
    c.eq("main gained one commit per landed branch commit, not one squash, and nothing of the dropped branch", [after.length - base, after.some((l) => l.includes("landing C"))], [2, false]);
    c.eq("the branch's own commits survive, oldest first, with the author kept", after.slice(0, 2).reverse(), ["feat(judge): landing A|judge", "feat(judge): landing A second|judge"]);
    c.eq("only the branch's tip commit carries its Loom-Worker-Branch trailer", [git(repo, "log", "-1", "--format=%B", "HEAD").includes(`Loom-Worker-Branch: ${a.branch}`), git(repo, "log", "-1", "--format=%B", "HEAD~1").includes("Loom-Worker-Branch")], [true, false]);

    await setCfg(c, mgr.p, { gateCommand: FAIL });
    const r = await doneWorker(c, mgr, "R", "r.txt", "r\n");
    const r2 = await doneWorker(c, mgr, "R2", "r2.txt", "r2\n");
    const head = git(repo, "rev-parse", "HEAD").trim();
    const red = await batchVerdictOfOp(mgr.orch, [r.id, r2.id]);
    c.check("a red gate does not land the batch", red.pending ? red.status.outcome === "fail" && red.status.passed === false && red.status.batchLanded !== true : red.verdict.ok === false && (red.verdict.landed ?? []).length === 0, JSON.stringify(red).slice(0, 400));
    c.eq("main is untouched by the red gate", git(repo, "rev-parse", "HEAD").trim(), head);
  }),

  own("batch-merge-lands-oldest-work-first-skips-a-main-forward-merge-drops-a-content-merge-and-forfeits-when-main-moves", "merge_batch lands branches oldest author date first whatever order they are named in, a branch carrying only a main-forward merge lands without it, a branch carrying a merge of other content is dropped, and a batch whose main moved during the gate is forfeited and lands nothing", ["merge_batch"], async (c) => {
    const mgr = await c.manager();
    await setCfg(c, mgr.p, { gateCommand: PASS });
    const repo = c.knownPaths.repo;
    try { git(repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch {
      c.skip("the multi-branch merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)");
      return;
    }
    const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" });
    const subjects = () => git(repo, "log", "--format=%s").trim().split("\n");
    const mainBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim();

    const fwd = await idleWorker(c, mgr, "feat(judge): forward merger");
    c.commitIn(fwd.worktreePath, "fwd.txt", "fwd\n", "feat(judge): forward merger");
    await (await fwd.mcp()).call("worker_report", { status: "done", summary: "s" });
    const older = await doneWorker(c, mgr, "older");
    await new Promise((r) => setTimeout(r, 1500)); // author dates have one-second resolution
    const newer = await doneWorker(c, mgr, "newer");
    const base = subjects().length;
    const ordered = (await batchResultOfLanded(mgr.orch, [newer.id, older.id])).data;
    c.eq("both clean branches land", (ordered.landed ?? []).map((x) => x.workerSessionId).sort(), [newer.id, older.id].sort());
    c.eq("the older work is on main first although it was named second", [subjects().length - base, ...subjects().slice(0, 2).reverse()], [2, "feat(judge): landing older", "feat(judge): landing newer"]);

    gitIn(fwd.worktreePath, "merge", "--no-edit", mainBranch);
    c.eq("the forward merger's branch now carries a merge commit of main", git(fwd.worktreePath, "rev-list", "--merges", "-1", "HEAD").trim().length > 0, true);
    const afterOrder = subjects().length;
    const mate = await doneWorker(c, mgr, "mate");
    const forwarded = (await batchResultOfLanded(mgr.orch, [fwd.id, mate.id])).data;
    c.check("a branch whose only merge commit is a main-forward merge lands", (forwarded.landed ?? []).some((x) => x.workerSessionId === fwd.id), JSON.stringify(forwarded).slice(0, 500));
    c.eq("it lands its own commit alone, with no merge commit: one commit per branch, merges none", [subjects().length - afterOrder, subjects().includes("feat(judge): forward merger"), git(repo, "rev-list", "--merges", "--count", "HEAD").trim()], [2, true, "0"]);

    const mixed = await idleWorker(c, mgr, "feat(judge): content merger");
    c.commitIn(mixed.worktreePath, "m1.txt", "m1\n", "feat(judge): content merger");
    gitIn(mixed.worktreePath, "checkout", "-q", "-b", "judge-side");
    c.commitIn(mixed.worktreePath, "side.txt", "side\n", "feat(judge): side work");
    gitIn(mixed.worktreePath, "checkout", "-q", mixed.branch);
    gitIn(mixed.worktreePath, "merge", "--no-ff", "-m", "chore(judge): merge side", "judge-side");
    await (await mixed.mcp()).call("worker_report", { status: "done", summary: "s" });
    const clean = await doneWorker(c, mgr, "clean");
    const dropped = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [mixed.id, clean.id] })).data;
    c.eq("only the clean branch lands", (dropped.landed ?? []).map((x) => x.branch), [clean.branch]);
    const why = JSON.stringify((dropped.fallback ?? dropped.dropped ?? []).find((x) => x.workerSessionId === mixed.id) ?? null);
    c.check("the content-merge branch is dropped for its merge commit and told to rebase", /merge commit/i.test(why) && /rebase onto main/.test(why), why);
    c.eq("it was not landed commit by commit: neither the side branch's own commit nor the merge commit is on main", subjects().some((s) => s.includes("side work") || s.includes("merge side")), false);

    await setCfg(c, mgr.p, { gateCommand: `node -e "setTimeout(()=>{},15000)"` });
    const slow = await doneWorker(c, mgr, "slow");
    const slow2 = await doneWorker(c, mgr, "slow2");
    const pending = batchVerdictOfOp(mgr.orch, [slow.id, slow2.id]);
    await waitFor(async () => ((await mgr.orch.call("gate_queue", {})).data?.running ?? []).length > 0, { what: "the batch gate running", timeoutMs: 60000 });
    fs.writeFileSync(`${repo}/moved.txt`, "main moved while the gate ran\n");
    gitIn(repo, "add", "moved.txt");
    gitIn(repo, "commit", "-q", "-m", "chore(judge): main moves during the gate");
    const movedHead = git(repo, "rev-parse", "HEAD").trim();
    const held = await pending;
    if (!held.pending) {
      const forfeited = held.verdict;
      c.eq("the batch landed nothing as a batch", [forfeited.ok, (forfeited.landed ?? []).length], [false, 0]);
      c.eq("every candidate is handed to a per-branch re-gate because main advanced during the gate", (forfeited.fallback ?? []).map((x) => [x.workerSessionId, /canonical main advanced/.test(x.reason), x.started === true]).sort(), [[slow.id, true, true], [slow2.id, true, true]].sort());
    } else {
      c.eq("the gate passed and the batch landed nothing", [held.status.state, held.status.outcome, held.status.passed, held.status.batchBranchCount, held.status.batchLanded], ["settled", "pass", true, 2, false]);
      const note = await batchSettleNote(c, mgr, held.opId);
      const reasonOf = (w) => new RegExp(`worker ${w.id.slice(0, 8)}: [^;]*canonical main advanced`).test(note);
      c.eq("the settle note says the batch landed nothing, routes both candidates to a per-branch re-gate and names main advancing as each one's reason", [note.startsWith(`[loom:merge-batch-failed] merge_batch [op ${held.opId}] landed nothing via the batch path (`), /\) — 2 candidate\(s\) routed to an individual worker_merge_confirm instead/.test(note), /NOT started/.test(note), reasonOf(slow), reasonOf(slow2)], [true, true, false, true, true]);
    }
    const kept = (() => { try { execFileSync("git", ["merge-base", "--is-ancestor", movedHead, "HEAD"], { cwd: repo, stdio: "ignore" }); return true; } catch { return false; } })();
    c.eq("the commit made on main during the gate is still on main", kept, true);
  }),
];
