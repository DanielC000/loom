// fs-git B1 round 34: the boot GC keeps a worktree whose dirty-tree read fails or never settles (TS test boot-reconcile-keep-work, section (e): L127, L144-L148; L142 stays unbuilt; L152 is read as a lower bound since round 35: Pass B (service.ts, `for (const s of all)` awaiting worktreeHasWorkDetailed per worker) is serial and Pass C starts after the loop, so the control's branch cannot be reclaimed before the last hung status call returned; the stand-in records when each hung call started).
// The TS test calls worktreeHasWork in process with a throwing client and with a never-settling one (neverGit, bounded only by the outer withTimeout). Here the daemon is restarted over four stopped, CLEAN workers (no commit ahead, nothing uncommitted), so that only the failed read can keep one:
//   a control whose read is untouched (its worktree and merged branch are removed), a worker whose `git status --porcelain -z` hangs SILENTLY (the git stand-in's sleep mode, armed for that worktree's directory only), a worker whose `git status` call hangs while writing to stderr every few seconds (drip mode: the client's idle timer never fires, only the outer bound can end it, as with neverGit), and a worker whose worktree git cannot read (its git admin directory lost its HEAD file; writing the worktree's .git link file is refused by Windows, EPERM).
// The repo gets a resolvable origin/HEAD (withMainlineRef): without one the branch-ref sweep is inert, no merged branch is ever reclaimed, and the anchors below timed out silently (found in round 35: the round 34 runs waited out their 150 s and 90 s limits and read after them; both waits are now asserted).
// Anchors (never a sleep): the boot's worktree pass has finished when the control's worktree directory AND its merged branch are gone (the branch is reclaimed by Pass C, which runs after the whole Pass B loop, so no visit order among the workers can matter) and the unreadable worker is on the retained list. The retained list is NOT read for the two hung workers: getRetainedWorktrees classifies each record again when read, and finds a worker whose hang is over clean. Their keep is read from the worktree directory itself.
// The hang is proven by the stand-in's own call records, which name each hung worktree. A second boot with nothing armed removes the two formerly hung workers' worktrees and, after that, their branches (Pass C again anchors the pass), so their first keep was the failed read and not their content; the unreadable worker is still kept.
// What the second boot proves: the first boot's keep was the failed read, since the same clean worktrees are removed once nothing is hung. The first boot's check (the worktree directories still exist after the boot's worktree pass) is what shows no stand-in held a worktree then. Whether a stand-in still holds a worktree at the second boot depends on time (the stand-ins live up to holdMs, 60 s, from their call), and the second boot's wait does NOT discriminate that: a removal timed to a stand-in's expiry can still land inside it. That is a recorded residual, not a checked property.
// PLANTED: the two hangs (stand-in rules), the unreadable worktree (its admin directory's HEAD removed).
import fs from "node:fs";
import path from "node:path";
import { shimOwn } from "../lib/runner.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { waitFor } from "../lib/client.mjs";
import { finishCards, fixture, git, gitOk, setCfg, withMainlineRef } from "../lib/fsgit.mjs";

const retainedIds = async (c) => ((await c.api.get("/api/worktrees/retained")).json?.entries ?? []).map((e) => e.sessionId).sort();
const norm = (p) => p.replaceAll("\\", "/");
const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();

export default [
  shimOwn("boot-reconcile-keeps-a-clean-worktree-whose-dirty-tree-read-hangs-or-cannot-be-read", "after a restart, clean stopped workers whose git status call hangs (silent or dripping) or whose worktree git cannot read keep their worktree and a clean control is removed; a second restart removes the two formerly hung ones", ["worker_merge"], async (c) => {
    if (!gitShimAvailable()) { c.skip("hanging a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const { repo, p, mgr } = await fixture(c);
    withMainlineRef(repo);
    c.status("raise the worker cap so four workers can be live", await setCfg(c, p, { maxConcurrentWorkers: 50 }), 200);
    const control = await c.worker(mgr, { title: "feat(judge): clean control" });
    const hung = await c.worker(mgr, { title: "feat(judge): silent hung status" });
    const dripping = await c.worker(mgr, { title: "feat(judge): dripping hung status" });
    const unreadable = await c.worker(mgr, { title: "feat(judge): unreadable worktree" });
    const all = [control, hung, dripping, unreadable];
    for (const w of all) await c.idle(w.id);
    for (const w of all) {
      const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
      await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
    }
    await finishCards(c, all);
    const link = path.join(unreadable.worktreePath, ".git");
    const adminDir = fs.readFileSync(link, "utf8").trim().replace(/^gitdir:\s*/, "");
    fs.rmSync(path.join(adminDir, "HEAD"));
    c.eq("setup (PLANTED): the unreadable worker's .git link file is still there but git cannot read its worktree, while the control's is read", [fs.existsSync(link), gitOk(unreadable.worktreePath, "status"), gitOk(control.worktreePath, "status")], [true, false, true]);
    const shim = c.daemon.gitShim;
    const before = shim.calls().length;
    const statusRule = { sub: "status", has: ["--porcelain", "-z"], once: true, holdMs: 60000 };
    shim.arm({ ...statusRule, cwdHas: norm(hung.worktreePath), mode: "sleep" }, { ...statusRule, cwdHas: norm(dripping.worktreePath), mode: "drip", dripMs: 3000 });
    await c.daemon.restart();
    let passDoneAt = null;
    try {
      await waitFor(async () => (await retainedIds(c)).includes(unreadable.id) && !fs.existsSync(control.worktreePath) && git(repo, "branch", "--list", control.branch) === "", { what: "the boot's worktree pass finishing (the control's worktree and then its merged branch are gone, the unreadable worker is retained)", timeoutMs: 150000 });
      passDoneAt = Date.now();
    } catch { /* the pinned reads below fail by assertion */ } finally { shim.disarm(); }
    const hangs = shim.calls().slice(before).filter((r) => r.mode === "sleep" || r.mode === "drip");
    c.eq("the boot's worktree pass finished: the control's worktree and its merged branch are gone and the unreadable worker is retained", passDoneAt !== null, true);
    c.eq("the control's merged branch was reclaimed only after the last hung status call's own time bound had passed (a lower bound, as in the TS test)", passDoneAt !== null && hangs.length > 0 && passDoneAt - Math.max(...hangs.map((r) => r.t)) >= 10000, true);
    c.eq("the stand-in hung exactly two git status calls, one silent in the first hung worker's worktree and one dripping in the second's", hangs.map((r) => [r.sub, r.mode, same(r.cwd, hung.worktreePath) ? "hung" : same(r.cwd, dripping.worktreePath) ? "dripping" : r.cwd]).sort(), [["status", "drip", "dripping"], ["status", "sleep", "hung"]]);
    c.eq("the retained list names the unreadable worker", (await retainedIds(c)).includes(unreadable.id), true);
    c.eq("the two hung workers and the unreadable one keep their worktree directory", [hung, dripping, unreadable].map((w) => fs.existsSync(w.worktreePath)), [true, true, true]);
    c.eq("the clean control's worktree is removed", fs.existsSync(control.worktreePath), false);
    await c.daemon.restart();
    let secondPassDone = false;
    try {
      await waitFor(async () => !fs.existsSync(hung.worktreePath) && !fs.existsSync(dripping.worktreePath) && git(repo, "branch", "--list", hung.branch) === "" && git(repo, "branch", "--list", dripping.branch) === "", { what: "the second boot removing the formerly hung workers' clean worktrees and then their merged branches", timeoutMs: 90000 });
      secondPassDone = true;
    } catch { /* the pinned reads below fail by assertion */ }
    c.eq("the second boot's worktree pass finished: both formerly hung workers' worktrees and then their merged branches are gone", secondPassDone, true);
    c.eq("a second restart with nothing hung removes both formerly hung workers' worktrees and still keeps the unreadable one", [fs.existsSync(hung.worktreePath), fs.existsSync(dripping.worktreePath), fs.existsSync(unreadable.worktreePath), await retainedIds(c)], [false, false, true, [unreadable.id]]);
  }),
];
