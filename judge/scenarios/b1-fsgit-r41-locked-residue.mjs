// fs-git B1 round 41: a forced worktree removal clears a LOCKED git admin record (TS test worktree-remove-locked-residue).
// The TS test calls removeWorktree in process on a locked and dirty worktree. Here the route is worker_merge_confirm with forceRemoveWorktree:true on a worker whose worktree is dirty (the force is the only way a dirty worktree is removed at a landing, mcp/orchestration.ts:5155).
// PLANTED: the lock (`git worktree lock`, the shape a killed `worktree add` leaves), the dirty files, and for the stray-directory case the unregistered directory (git removes the registration, a plain directory with a file is put at the old path; the stray worker is stopped first because Windows refuses to delete the cwd of a live engine, so that case's confirm runs on an exited worker, which no assertion distinguishes).
// The TS `-f -f` premise is out of date: the reference removes the directory itself and then runs `worktree unlock` and `worktree prune` under the canonical lock (worktrees.ts:2203-2210), so what holds is the outcome the TS test names: no directory, no admin record, and a fresh `worktree add` at the same path works.
// removeWorktree's return values (TS L67, L68, L103, L104, L125) are not returned by any route: the confirm answer carries a worktree warning when the cleanup was not complete (service.ts:24851), so the observable is that no such warning is there.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, git, setCfg } from "../lib/fsgit.mjs";

const adminDir = (worktreePath) => path.resolve(worktreePath, fs.readFileSync(path.join(worktreePath, ".git"), "utf8").match(/^gitdir:\s*(.+?)\s*$/m)[1]);
const confirmForced = async (mgr, w) => {
  const r = await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id, forceRemoveWorktree: true });
  if (r.data == null) throw new Error(`worker_merge_confirm returned no data: HTTP ${r.status} ${JSON.stringify(r.raw).slice(0, 300)}`);
  return r.data;
};

export default [
  own("forced-confirm-clears-the-admin-record-of-a-locked-dirty-worktree-and-a-plain-dirty-one-and-sweeps-an-unregistered-directory", "worker_merge_confirm with forceRemoveWorktree removes a locked dirty worktree with its admin record so the path can be added again, removes a plain dirty one, and removes a directory git does not know", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    c.status("raise the worker cap so three workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const dirty = (w, name) => {
      fs.appendFileSync(path.join(w.worktreePath, `${name}.txt`), "modified after commit\n");
      fs.writeFileSync(path.join(w.worktreePath, `${name}-untracked.txt`), "untracked\n");
    };
    const locked = await doneWorker(c, f.mgr, { "locked.txt": "tracked\n" }, "feat(judge): locked dirty");
    const plain = await doneWorker(c, f.mgr, { "plain.txt": "tracked\n" }, "feat(judge): plain dirty");
    const stray = await doneWorker(c, f.mgr, { "stray.txt": "tracked\n" }, "feat(judge): unregistered directory");
    dirty(locked, "locked"); dirty(plain, "plain");
    const lockedAdmin = adminDir(locked.worktreePath);
    git(f.repo, "worktree", "lock", locked.worktreePath, "--reason", "simulated killed add");
    c.eq("setup (PLANTED): the locked worker's worktree is listed as locked and its admin record exists, the plain one is not locked", [git(f.repo, "worktree", "list", "--porcelain").includes("locked"), fs.existsSync(lockedAdmin), fs.existsSync(locked.worktreePath), fs.existsSync(plain.worktreePath)], [true, true, true, true]);
    const plainAdmin = adminDir(plain.worktreePath);
    c.eq("setup: the plain worker's admin record exists and git lists exactly one locked worktree", [fs.existsSync(plainAdmin), (git(f.repo, "worktree", "list", "--porcelain").match(/^locked/gm) ?? []).length], [true, 1]);

    const a = await confirmForced(f.mgr, locked);
    c.eq("(locked) the forced confirm merges", [a.merged, a.reason ?? null, a.error ?? null], [true, null, null]);
    c.eq("(locked) the worktree directory is gone", fs.existsSync(locked.worktreePath), false);
    c.eq("(locked) the admin record is gone, no ghost residue", fs.existsSync(lockedAdmin), false);
    c.eq("(locked) git worktree list no longer names the worktree and lists no locked one", [git(f.repo, "worktree", "list", "--porcelain").includes(path.basename(locked.worktreePath)), git(f.repo, "worktree", "list", "--porcelain").includes("locked")], [false, false]);
    c.eq("(locked) the confirm answer carries no worktree warning (the cleanup completed)", String(a.warning ?? "").includes("worktree"), false);
    c.eq("(locked) a fresh worktree add at the same path succeeds (a probe by git, not a product route)", (() => { try { git(f.repo, "worktree", "add", "-q", "-b", "r41-readd-locked", locked.worktreePath); return fs.existsSync(locked.worktreePath); } catch { return false; } })(), true);

    const b = await confirmForced(f.mgr, plain);
    c.eq("(plain) the forced confirm merges", [b.merged, b.reason ?? null, b.error ?? null], [true, null, null]);
    c.eq("(plain) the worktree directory and its admin record are gone", [fs.existsSync(plain.worktreePath), fs.existsSync(plainAdmin)], [false, false]);
    c.eq("(plain) the confirm answer carries no worktree warning", String(b.warning ?? "").includes("worktree"), false);

    const stopped = await f.mgr.orch.call("worker_stop", { workerSessionId: stray.id });
    c.check("setup (PLANTED): the stray worker is stopped first, because Windows refuses to delete a live process's cwd", !stopped.isError, JSON.stringify(stopped.data).slice(0, 200));
    await waitFor(async () => { const r = await c.api.get(`/api/archived-sessions/${stray.id}`); return r.status === 200 && r.json.processState === "exited"; }, { what: `stray worker ${stray.id} stopped and archived`, timeoutMs: 40000 });
    git(f.repo, "worktree", "remove", "--force", stray.worktreePath);
    fs.mkdirSync(stray.worktreePath, { recursive: true });
    fs.writeFileSync(path.join(stray.worktreePath, "junk.txt"), "not a worktree\n");
    c.eq("setup (PLANTED): git no longer knows the stray worker's path and a plain directory with a file stands there", [git(f.repo, "worktree", "list", "--porcelain").includes(path.basename(stray.worktreePath)), fs.existsSync(path.join(stray.worktreePath, "junk.txt"))], [false, true]);
    const s = await confirmForced(f.mgr, stray);
    c.eq("(unregistered) the forced confirm merges", [s.merged, s.reason ?? null, s.error ?? null], [true, null, null]);
    c.eq("(unregistered) the directory is removed", fs.existsSync(stray.worktreePath), false);
  }),
];
