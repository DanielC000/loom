// B1 idle-worker round 3 (TS test role-less-taskless-idle-worker). The state is PLANTED, not produced by any released version: before the Operator role was retired it was a standalone Elevated Operator session with no
// parent, so the boot demotion (retireOperatorSessionRoles) only ever made parentless rows, which the live-worker list leaves out. Here worker rows are rewritten through a second DB writer as retired `operator`
// rows, demoted by the next boot, and resumed: v0.32.0 has no product route to a role-less child of a manager, so this pins the TS test's intent on a synthetic row, the same class as the TS test's own seeding seam.
// The queued-kind copy reaches only a BUSY manager on this reference (see lib/idle.mjs).
import { waitFor } from "../lib/client.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { editLive, openRead, rebootManager } from "../lib/legacy-db.mjs";
import { calm, driveEdge, drained, holdManager, idleLines, idleWorker, queueOf, report, wholeCopy } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const MINUTES = /~\d+ min/;
const COUNTER = /turnSeq=\d+/;
const WATCH_ENV = { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const MERGE_NOTE = "⚠️ an empty branch closes done via worker_merge_confirm with full credit and no visible error EITHER WAY — confirm WHY it's empty (nothing to do vs. blocked/unable) before confirming, not just that it's empty";
const taskless = (id) => wholeCopy(`[loom:worker-idle] worker ${id} finished a turn and is idle but has never called worker_report (taskless — no board card to check). It may be done-but-unreported or stalled — pull it: worker_transcript ${id} to see what it did, then worker_message it or worker_stop it once reviewed.`);
const unreportedCopy = (id, task) => wholeCopy(`[loom:worker-idle] worker ${id} (task ${task}) finished a turn and is idle but did NOT call worker_report (its task is still in_progress). Observed (single point-in-time read): `, COUNTER, ", ", MINUTES, ` since last activity — check these against how long this worker's turns normally take before treating either as decisive. It may be done-but-unreported or stalled — pull it: worker_transcript ${id} to see what it did, then worker_merge ${id} to review the diff before confirming (${MERGE_NOTE}), or worker_message it.`);
const parked = (id, task) => wholeCopy(`[loom:worker-idle] worker ${id} (task ${task}) is idle after calling worker_report(progress) — it IS parked awaiting your reply, not stalled. If you haven't replied yet, worker_message it with direction; if it looks stuck anyway, pull it first: worker_transcript ${id}.`);

const stored = (c, id) => {
  const d = openRead(c.daemon.loomHome);
  try { return { ...d.prepare("SELECT role, task_id, parent_session_id, process_state FROM sessions WHERE id = ?").get(id) }; } finally { d.close(); }
};

/** Stores each child as a retired-operator row (the taskless one with its task cleared), boots, reads the demoted rows and resumes them; returns the rows as they were before. */
async function demote(c, mgr, children, taskless) {
  const before = Object.fromEntries(children.map((w) => [w.id, stored(c, w.id)]));
  c.eq("(setup) the children start as workers of the manager, each with its task", children.map((w) => [before[w.id].role, before[w.id].parent_session_id, before[w.id].task_id !== null]), children.map(() => ["worker", mgr.sess.id, true]));
  editLive(c, (db) => { for (const w of children) db.prepare(`UPDATE sessions SET role = 'operator'${w === taskless ? ", task_id = NULL" : ""} WHERE id = ?`).run(w.id); });
  await rebootManager(c, mgr, () => {});
  const after = Object.fromEntries(children.map((w) => [w.id, stored(c, w.id)]));
  c.eq("the boot demotes the retired role to no role and leaves the manager as parent, the task as stored and the session stopped (the stored row is read: a stopped child is archived and not listed)", children.map((w) => [after[w.id].role, after[w.id].parent_session_id, after[w.id].task_id, after[w.id].process_state]), children.map((w) => [null, mgr.sess.id, w === taskless ? null : before[w.id].task_id, "exited"]));
  for (const w of children) {
    c.status(`(setup) the demoted session ${w.id} is resumed`, await c.api.post(`/api/sessions/${w.id}/resume`, {}), 200);
    await waitFor(async () => (await c.sessionRow(w.id)).processState === "live", { what: `the demoted session ${w.id} live`, timeoutMs: 40000 });
    await calm(c, w.id);
  }
  await calm(c, mgr.sess.id);
  return before;
}

/** The notices of one held-manager drain after each demoted child's turn ends. */
async function demotedEdges(c, mgr, children, taskless) {
  const before = await demote(c, mgr, children, taskless);
  const from = c.promptsOf(mgr.sess.id).length;
  await holdManager(c, mgr, 40000);
  for (const w of children) await driveEdge(c, w, mgr);
  const text = await drained(c, mgr, from);
  c.eq("one notice for each role-less child and no spawn-broken notice for any", children.map((w) => [idleLines(text, w.id).length, text.includes(`[loom:worker-spawn-broken] worker ${w.id}`)]), children.map(() => [1, false]));
  return { before, note: (w) => idleLines(text, w.id)[0] ?? "" };
}

export default [
  S("idle-notice-for-a-taskless-child-of-a-manager-that-a-boot-demoted-from-the-retired-operator-role-says-it-has-no-card", "a session stored with the retired operator role, a manager parent and no task is demoted to no role at the next boot and keeps its parent, and once resumed its manager is told when its turn ends that it finished a turn with no card to check", ["POST /api/sessions/:id/resume", "POST /api/sessions/:id/input", "GET /api/sessions"], async (c) => {
    const mgr = await c.manager();
    const bare = await idleWorker(c, mgr, "feat(judge): legacy operator child, no card");
    c.commitIn(bare.worktreePath, "bare.txt", "x\n", "feat(judge): no-card work");
    const { note } = await demotedEdges(c, mgr, [bare], bare);
    const a = note(bare);
    c.check("the notice is the whole completed-turn copy that says it has no card to check, from its tag to its closing sentence, and names no task", taskless(bare.id).test(a.trimEnd()) && !/\(task /.test(a), a);
  }),

  S("idle-notice-for-a-tasked-child-of-a-manager-that-a-boot-demoted-from-the-retired-operator-role-names-its-task-and-whether-it-reported", "workers stored with the retired operator role keep their task through the next boot; once resumed, the manager is told when each ends a turn: the one that never reported did not report, the one that had reported is parked awaiting a reply", ["POST /api/sessions/:id/resume", "POST /api/sessions/:id/input", "worker_report"], async (c) => {
    const mgr = await c.manager();
    const unreported = await idleWorker(c, mgr, "feat(judge): legacy operator child, unreported");
    const reported = await idleWorker(c, mgr, "feat(judge): legacy operator child, reported");
    c.commitIn(unreported.worktreePath, "unreported.txt", "x\n", "feat(judge): unreported work");
    c.commitIn(reported.worktreePath, "reported.txt", "x\n", "feat(judge): reported work");
    c.check("(setup) the second child's progress report is accepted", (await report(reported, { status: "progress", summary: "approach X, awaiting your word" })).data?.reported === true);
    await calm(c, reported.id);
    const { before, note } = await demotedEdges(c, mgr, [unreported, reported], null);
    const b = note(unreported);
    c.check("the child that never reported: the whole did-NOT-report copy naming its task, to its closing clause", unreportedCopy(unreported.id, before[unreported.id].task_id).test(b.trimEnd()), b);
    const r = note(reported);
    c.check("the child that had reported: the whole parked-after-its-report copy to its closing sentence, not a stall alarm", parked(reported.id, before[reported.id].task_id).test(r.trimEnd()) && !/did NOT call worker_report/.test(r), r);
  }),

  S("idle-watcher-renudges-a-tasked-child-of-a-manager-that-a-boot-demoted-from-the-retired-operator-role-after-its-idle-window", "a child stored with the retired operator role and a task, demoted to no role at the next boot and resumed, is on the live-worker list the periodic watcher walks: with a one-minute window it draws the did-NOT-report notice from the watcher while it sits idle", ["IdleWatcher.tickIdleWorkers", "POST /api/sessions/:id/resume", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    const child = await idleWorker(c, mgr, "feat(judge): legacy operator child, periodic");
    c.commitIn(child.worktreePath, "periodic.txt", "x\n", "feat(judge): periodic work");
    const before = await demote(c, mgr, [child], null);
    c.status("(setup) a one-minute idle-worker window", await setCfg(c, mgr.p, { idleWorkerMinutes: 1 }), 200);
    await calm(c, child.id);
    const from = c.promptsOf(mgr.sess.id).length;
    const idleSince = Date.parse((await c.sessionRow(child.id)).lastActivity);
    await holdManager(c, mgr, 95000);
    const held = () => queueOf(c, mgr.sess.id).then((q) => q.some((e) => e.text.includes(`[loom:worker-idle] worker ${child.id}`)));
    const queued = await waitFor(held, { what: `the watcher's notice for the demoted child ${child.id} in the sleeping manager's queue`, timeoutMs: 85000, intervalMs: 500 }).then(() => true, () => false);
    const seenAt = Date.now();
    c.check("the periodic watcher's pass reaches the role-less child: its notice is queued on the sleeping manager", queued);
    c.check("(window) the notice was not queued before the child's one-minute window since its last activity", seenAt - idleSince >= 50000, String(seenAt - idleSince));
    c.check("(setup) the manager was still busy when the watcher's notice was queued", (await c.sessionRow(mgr.sess.id)).busy === true);
    const spans = idleLines(await drained(c, mgr, from), child.id);
    c.eq("the watcher's pass over the role-less child draws one notice", spans.length, 1);
    c.check("it is the whole did-NOT-report copy naming the child's task", unreportedCopy(child.id, before[child.id].task_id).test((spans[0] ?? "").trimEnd()), spans[0]);
  }, { own: true, env: WATCH_ENV }),
];
