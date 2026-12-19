// B1 pty round 2: the worktree-vanished watchdog (TS test worktree-vanished-watcher). The judge's own daemon ticks its watchers every 5 seconds (LOOM_IDLE_WATCH_INTERVAL_MS, the floor),
// the scenario damages the git pointer of two workers' worktrees and waits for the notices, an event being the signal that a tick judged them.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const OPTS = { own: true, env: { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" } };
const VANISHED = "[loom:worktree-vanished]";
const noticesOf = (c, id) => notesOf(c.promptsOf(id), VANISHED);
const RESUME_DOC_WARN_BYTES = 45 * 1024;
const BIG_DOC = "resume doc line\n".repeat(Math.ceil(RESUME_DOC_WARN_BYTES / 16) + 100);
const sizeNotesOf = (c, id) => notesOf(c.promptsOf(id), "[loom:resume-doc-size]");
const vanishedEvents =async (c, workerId) => (await c.api.get("/api/orchestration/events?kinds=worktree_vanished")).json.filter((e) => e.workerSessionId === workerId);

export default [
  S("pty-worktree-vanished-notices-reach-the-worker-and-its-manager-once-per-damaged-worktree", "a worker whose worktree lost its git pointer file or whose pointer names a git directory that is gone is told to stop and report blocked, its manager is told to check it and recycle or re-dispatch, one worktree_vanished event with the reason and path is recorded, nothing repeats on later ticks, and a worker whose worktree is intact hears nothing", ["worker_spawn", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const lost = await c.worker(mgr, { title: "feat(judge): worker that loses its git file" });
    const dangling = await c.worker(mgr, { title: "feat(judge): worker with a dangling git directory" });
    const intact = await c.worker(mgr, { title: "feat(judge): worker that stays intact" });
    for (const w of [lost, dangling, intact]) await w.mcp();
    c.check("(setup) the worktrees are linked worktrees, their .git a file that names a gitdir", [lost, dangling, intact].every((w) => /^gitdir:/m.test(fs.readFileSync(path.join(w.worktreePath, ".git"), "utf8"))));
    fs.rmSync(path.join(lost.worktreePath, ".git"));
    const missing = path.join(path.dirname(lost.worktreePath), "no-such-gitdir-for-the-judge");
    fs.rmSync(path.join(dangling.worktreePath, ".git"));
    fs.writeFileSync(path.join(dangling.worktreePath, ".git"), `gitdir: ${missing}\n`);

    const lostEvent = await waitFor(async () => (await vanishedEvents(c, lost.id))[0], { what: "the worktree_vanished event of the worker without a git file", timeoutMs: 40000 }).catch(() => null);
    const danglingEvent = await waitFor(async () => (await vanishedEvents(c, dangling.id))[0], { what: "the worktree_vanished event of the worker with a dangling pointer", timeoutMs: 40000 }).catch(() => null);
    c.eq("the worker without a git file is recorded with the reason git_file_missing and its path", [lostEvent?.detail?.reason, lostEvent?.detail?.worktreePath, lostEvent?.managerSessionId], ["git_file_missing", lost.worktreePath, mgr.sess.id]);
    c.eq("the worker whose pointer names a missing git directory is recorded with the reason gitdir_target_missing", [danglingEvent?.detail?.reason, danglingEvent?.detail?.worktreePath], ["gitdir_target_missing", dangling.worktreePath]);

    const forWorker = await waitFor(() => noticesOf(c, lost.id)[0], { what: "the notice to the damaged worker", timeoutMs: 40000 }).catch(() => "");
    c.check("the worker is told its worktree looks gone or broken, with the reason, and to stop and report blocked", forWorker.includes(`Your worktree at ${lost.worktreePath} appears gone or broken (git_file_missing)`) && /Stop and worker_report\(\{status:"blocked"\}\) now\./.test(forWorker), forWorker);
    const forManager = await waitFor(() => noticesOf(c, mgr.sess.id).find((n) => n.includes(lost.id)), { what: "the notice to the manager", timeoutMs: 40000 }).catch(() => "");
    c.check("the manager is told which worker, its card prefix, the reason and the path, to check worker_status then worker_recycle or re-dispatch, and that nothing is recovered automatically", forManager.includes(`worker ${lost.id} (task ${lost.task.id.slice(0, 8)})'s worktree appears gone or broken (git_file_missing) at ${lost.worktreePath}`) && forManager.includes("Check worker_status, then worker_recycle or re-dispatch the task. (Informational — Loom does not auto-recover.)"), forManager);
    c.check("the manager got a notice for the second damaged worker as well", !!(await waitFor(() => noticesOf(c, mgr.sess.id).find((n) => n.includes(dangling.id) && n.includes("gitdir_target_missing")), { what: "the manager's second notice", timeoutMs: 40000 }).catch(() => null)));
    c.check("the second damaged worker was told as well", !!(await waitFor(() => noticesOf(c, dangling.id)[0], { what: "the notice to the second damaged worker", timeoutMs: 40000 }).catch(() => null)));
    c.eq("a worker with an intact worktree has no event and no notice although the watcher judged the others", [(await vanishedEvents(c, intact.id)).length, noticesOf(c, intact.id).length], [0, 0]);
    fs.rmSync(path.join(intact.worktreePath, ".git"));
    c.check("the intact worker is flagged once its own pointer is removed, in a later tick", !!(await waitFor(async () => (await vanishedEvents(c, intact.id))[0], { what: "the third worker's event", timeoutMs: 40000 }).catch(() => null)));
    for (const id of [mgr.sess.id, lost.id, dangling.id]) await afterQueued(c, id);
    c.eq("the two earlier workers still have exactly one event and one notice each after that later tick", [(await vanishedEvents(c, lost.id)).length, noticesOf(c, lost.id).length, (await vanishedEvents(c, dangling.id)).length, noticesOf(c, dangling.id).length], [1, 1, 1, 1]);
    c.eq("and their manager was told exactly once about each of the three workers, counted by note", [lost, dangling, intact].map((w) => noticesOf(c, mgr.sess.id).filter((n) => n.includes(`worker ${w.id} `)).length), [1, 1, 1]);
  }, OPTS),

  S("pty-resume-doc-growing-past-the-size-budget-draws-one-note-to-a-live-manager-until-it-shrinks", "a live manager whose resume doc grows past the size budget while it runs is sent the size note once, with the doc's path, and not again while the doc stays large, a manager whose project has a vault with no resume doc is never sent one, and after the doc shrinks and grows again the manager is sent a fresh note", ["POST /api/agents/:id/sessions"], async (c) => {
    const makeManager = async (withVault = true) => {
      const vault = c.makeRepo();
      const p = await c.project(c.uniq("rdw"), withVault ? { repoPath: c.makeRepo(), vaultPath: vault } : {});
      return { vault, doc: path.join(vault, "Orchestrator Log.md"), mgr: await c.manager(p) };
    };
    const a = await makeManager();
    const b = await makeManager();
    const none = await makeManager();
    for (const m of [a, b, none]) await c.idle(m.mgr.sess.id);
    fs.writeFileSync(a.doc, BIG_DOC);
    const first = await waitFor(() => sizeNotesOf(c, a.mgr.sess.id)[0], { what: "the size note for the first manager", timeoutMs: 40000 }).catch(() => "");
    c.check("the first manager is sent the size note, which names its resume doc's path", first.startsWith("[loom:resume-doc-size]") && first.includes(a.doc), first);
    fs.writeFileSync(b.doc, BIG_DOC);
    const second = await waitFor(() => sizeNotesOf(c, b.mgr.sess.id)[0], { what: "the size note for the second manager", timeoutMs: 40000 }).catch(() => "");
    c.check("a second manager whose doc grew later is sent its own note", second.includes(b.doc), second);
    c.eq("the watcher judged the first manager again in that later tick and sent it nothing more, and sent the one without a doc nothing", [sizeNotesOf(c, a.mgr.sess.id).length, sizeNotesOf(c, none.mgr.sess.id).length], [1, 0]);

    fs.writeFileSync(a.doc, "short again\n");
    fs.writeFileSync(none.doc, BIG_DOC);
    c.check("(setup) the watcher ticked after the shrink: the third manager's own doc, grown at the same time, drew its note", !!(await waitFor(() => sizeNotesOf(c, none.mgr.sess.id)[0], { what: "the third manager's note", timeoutMs: 40000 }).catch(() => null)));
    fs.writeFileSync(a.doc, BIG_DOC);
    const again = await waitFor(() => (sizeNotesOf(c, a.mgr.sess.id).length >= 2 ? sizeNotesOf(c, a.mgr.sess.id)[1] : null), { what: "a fresh size note after the doc shrank and grew", timeoutMs: 40000 }).catch(() => "");
    c.check("after the doc shrank and grew again the first manager is sent a fresh note", again.includes(a.doc), again);
  }, OPTS),
];
