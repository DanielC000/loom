// fs-git B1 round 14, the boot reconcile's merge_done lookup stays current within one boot (TS tests latest-event-seq-map-in-run-staleness and
// latest-event-seq-map-a2-in-run-staleness): two session rows share one branch, and one boot must file ONE merge_done for them, not one per row.
// PLANTED state, not a product route: while the daemon is dead the judge copies the worker's session row and its merge_request event under new ids.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["GET /api/orchestration/events", "GET /api/tasks/:id", "POST /api/tasks/:id", "daemon boot (merge reconciliation)"];
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const eventsOf = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;
const taskOf = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;

async function reviewed(c, mgr, title, file) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.commitIn(w.worktreePath, file, `${file}\n`, title);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });
  const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
  c.check(`(setup) ${title}: the merge request is filed`, !review.error, JSON.stringify(review).slice(0, 200));
  c.check(`(setup) ${title}: the worker is stopped`, (await mgr.orch.call("worker_stop", { workerSessionId: w.id })).data.stopped === true);
  return w;
}

/** Copies one row of `table` under a new id with the given column overrides (every other column as the original has it). */
const cloneRow = (db, table, id, over) => {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  const next = { ...row, ...over };
  const cols = Object.keys(next);
  db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((k) => next[k]));
};
const plantRows = (db, w, clones) => {
  const request = db.prepare("SELECT id FROM orchestration_events WHERE worker_session_id = ? AND kind = 'merge_request' ORDER BY seq DESC").get(w.id);
  const original = db.prepare("SELECT last_activity FROM sessions WHERE id = ?").get(w.id);
  for (const [i, { id, offsetMs, cwd }] of clones.entries()) {
    // worktree_path NULL: the row is then no rival generation of the original's worktree path (the boot skips a stale generation), as in the TS test whose rows carry only a cwd
    cloneRow(db, "sessions", w.id, { id, worktree_path: null, ...(cwd ? { cwd } : {}), last_activity: new Date(Date.parse(original.last_activity) + (offsetMs ?? -5000 * (i + 1))).toISOString() });
    cloneRow(db, "orchestration_events", request.id, { id: `${id}-request`, worker_session_id: id, seq: db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM orchestration_events").get().n });
  }
};

export default [
  own("db-reconcile-a-landing-found-for-one-row-in-a-boot-is-not-finished-again-for-a-second-row-sharing-its-branch", "two stopped session rows share one worktree and branch whose squash landed while the daemon was down: the boot files one merge_done, for the row it visits first, and none for the other", COVERS, async (c) => {
    const p = await c.project(c.uniq("lm"), { config: { orchestration: { maxConcurrentWorkers: 6 } } });
    const mgr = await c.manager(p);
    const w = await reviewed(c, mgr, "feat(judge): landed once, two rows", "live.txt");
    git(p.repoPath, "merge", "--squash", w.branch);
    git(p.repoPath, "commit", "-q", "-m", w.task.title, "-m", `Loom-Worker-Branch: ${w.branch}`);
    const last = await reviewed(c, mgr, "feat(judge): landed once, visited last", "last.txt"); // its own landing is the last thing the boot's pass finishes: the signal that the pass has been through both rows above
    git(p.repoPath, "merge", "--squash", last.branch);
    git(p.repoPath, "commit", "-q", "-m", last.task.title, "-m", `Loom-Worker-Branch: ${last.branch}`);
    const second = `${w.id}-second`;
    const before = c.bootCount(mgr.sess.id);
    await c.daemon.killEditStart((db) => {
      plantRows(db, w, [{ id: second }]);
      db.prepare("UPDATE sessions SET engine_session_id = NULL, resumability = 'unknown' WHERE id IN (?, ?, ?)").run(w.id, second, last.id); // rows the boot does not resume: a resumable worker's worktree is protected from the reconcile
      db.prepare("UPDATE sessions SET last_activity = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(last.id);
    });
    await c.bootAfter(mgr.sess.id, before, { timeoutMs: 60000 });
    const again = c.bootCount(mgr.sess.id); // the TS daemon finishes a landing that happened while it was down on a later boot (see b1-db-r7-reconcile), so the rows are booted over twice
    await c.daemon.killEditStart(() => {});
    await c.bootAfter(mgr.sess.id, again, { timeoutMs: 60000 });
    const done = async () => (await eventsOf(c, "merge_done")).filter((e) => e.workerSessionId === w.id || e.workerSessionId === second);
    const lastDone = async () => (await eventsOf(c, "merge_done")).filter((e) => e.workerSessionId === last.id);
    await waitFor(async () => (await lastDone()).length > 0 && (await done()).length > 0 ? true : null, { what: "the boot's reconciliation filing the merge_done of the row it visits last", timeoutMs: 60000 }).catch(async () => {
      const all = (await eventsOf(c, "merge_request,merge_done,merge_rejected,merge_landing_started")).filter((e) => e.workerSessionId === w.id || e.workerSessionId === second);
      c.check("(diag) what the boot left", false, JSON.stringify({ events: all.map((e) => [e.kind, e.workerSessionId === w.id ? "orig" : "second", e.detail]), task: (await taskOf(c, w.task.id)).columnKey, branches: git(p.repoPath, "branch", "--list", "loom/*") }).slice(0, 1500));
    });
    const events = await done();
    c.eq("(Pass A) exactly one merge_done is filed for the two rows, and it is the first-visited row's (the one active last)", [events.length, events[0]?.workerSessionId], [1, w.id]);
    c.check("(Pass A) the finalize did the real bookkeeping: the card left the review lane", (await taskOf(c, w.task.id)).columnKey !== "review", JSON.stringify(await taskOf(c, w.task.id)).slice(0, 200));
  }),

  own("db-reconcile-b-a-dangling-request-resolved-for-one-row-in-a-boot-is-not-resolved-again-for-the-other-rows-sharing-its-branch", "three stopped session rows share one branch whose card is done and none has a merge_done: the boot files one reconciling merge_done for the three", COVERS, async (c) => {
    const p = await c.project(c.uniq("lm"), { config: { orchestration: { maxConcurrentWorkers: 6 } } });
    const mgr = await c.manager(p);
    const w = await reviewed(c, mgr, "feat(judge): dangling on three rows", "dangling.txt");
    const [first, last] = [`${w.id}-p`, `${w.id}-q`], ids = [first, last];
    const before = c.bootCount(mgr.sess.id);
    await c.daemon.killEditStart((db) => {
      db.prepare("UPDATE tasks SET column_key = 'done' WHERE id = ?").run(w.task.id);
      plantRows(db, w, [{ id: first, offsetMs: 2000, cwd: path.join(p.repoPath, "never-on-disk-p") }, { id: last, offsetMs: -5000, cwd: path.join(p.repoPath, "never-on-disk-q") }]);
    });
    await c.bootAfter(mgr.sess.id, before, { timeoutMs: 60000 });
    const rows = [w.id, ...ids];
    const done = async () => (await eventsOf(c, "merge_done")).filter((e) => rows.includes(e.workerSessionId));
    await waitFor(async () => (await done()).length > 0 ? true : null, { what: "the boot's reconciliation filing a merge_done", timeoutMs: 60000 });
    const events = await done();
    c.eq("(Pass A2) exactly one merge_done is filed for the three rows, flagged as reconciled and filed for the row visited first (the one active last)", [events.length, events[0]?.detail?.reconciled, events[0]?.workerSessionId], [1, true, first]);
  }),
];
