// fs-git B1 round 41: boot Pass B resolves a worker's project fresh (TS test reconcile-pass-b-stale-project-map).
// The TS test wraps Db.prototype.listAllProjectsIncludingArchived to delete the victim project right after Pass A's snapshot. Here Pass A's git read of the victim's repository is HELD inside git (the git stand-in's release mode, whose calls.log record is the event anchor) while the victim project is deleted over REST (DELETE /api/projects/:id/permanent), then released.
// Pass A and Pass B walk the sessions newest activity first (docs/cutover-notes.md), so the control worker is stopped FIRST and the victim worker SECOND: the victim is visited before the control, and the control worktree's removal (the anchor of the victim read) comes after the victim was decided.
// PLANTED: nothing; the stopped workers keep their clean worktrees, the state the boot's Pass B reclaims.
// NOT asserted: TS L117 (`worktreesPruned === 1`), the count is returned to index.ts and logged only (judge/runs/fsgit-r41/no-route-greps.txt, grep 1); the control's removal (L108) is the observable of the pruned count.
import fs from "node:fs";
import path from "node:path";
import { shimOwn } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { finishCards, fixture } from "../lib/fsgit.mjs";

const exited = async (c, id) => ((await c.api.get("/api/sessions")).json.find((s) => s.id === id)?.processState ?? "exited") === "exited";

export default [
  shimOwn("boot-pass-b-leaves-the-worktree-of-a-project-deleted-during-pass-a-and-removes-the-clean-worktree-of-a-project-kept", "after a restart, with the boot's first git read of one project held while that project is deleted, its stopped worker's clean worktree is left on disk and another project's clean worktree is removed", ["worker_stop"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const shim = c.daemon.gitShim;
    const control = await fixture(c, undefined, { gate: false });
    const victim = await fixture(c, undefined, { gate: false });
    const wc = await c.worker(control.mgr, { title: "feat(judge): control clean worktree" });
    const wv = await c.worker(victim.mgr, { title: "feat(judge): victim clean worktree" });
    await c.idle(wc.id); await c.idle(wv.id);
    for (const [mgr, w] of [[control.mgr, wc], [victim.mgr, wv]]) {
      const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
      await waitFor(() => exited(c, w.id), { what: `worker ${w.id} exited` });
    }
    await finishCards(c, [wc, wv]);
    for (const m of [control.mgr, victim.mgr]) {
      c.status("a manager is stopped so its project can be deleted", await c.api.post(`/api/sessions/${m.sess.id}/stop`, { mode: "hard" }), 200);
      await waitFor(() => exited(c, m.sess.id), { what: `manager ${m.sess.id} exited` });
    }
    const listed = async () => ((await c.api.get("/api/projects")).json ?? []).some((p) => p.id === victim.p.id);
    c.eq("setup: both clean worktrees are on disk and the victim project is listed", [fs.existsSync(wc.worktreePath), fs.existsSync(wv.worktreePath), await listed()], [true, true, true]);
    const releaseFile = path.join(fs.mkdtempSync(path.join(shim.dir, "rel-")), "release.txt");
    c.onDone(async () => { fs.writeFileSync(releaseFile, "go\n"); });
    const held = () => shim.calls().filter((x) => x.mode === "release");
    shim.arm({ sub: "log", mode: "release", releaseFile, holdMs: 120000, once: true, cwdHas: victim.repo.replaceAll("\\", "/") });
    await c.daemon.restart();
    try { await waitFor(() => held().length === 1, { what: "the boot's first log read of the victim's repository held inside git", timeoutMs: 60000 }); } catch { /* the check below fails by assertion */ }
    c.eq("setup: one git log read of the victim's repository is held by the boot", [held().length, held()[0]?.sub], [1, "log"]);
    const gone = await c.api.del(`/api/projects/${victim.p.id}/permanent`);
    c.eq("the victim project is deleted while the read is held", [gone.status, await listed()], [200, false]);
    fs.writeFileSync(releaseFile, "go\n");
    try { await waitFor(() => !fs.existsSync(wc.worktreePath), { what: "the boot's removal of the control project's clean worktree", timeoutMs: 60000 }); } catch { /* the checks below fail by assertion */ }
    c.eq("(control) the clean worktree of the project that was kept is removed", fs.existsSync(wc.worktreePath), false);
    c.eq("(victim) the worktree of the deleted project is left on disk", fs.existsSync(wv.worktreePath), true);
  }),
];
