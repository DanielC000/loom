// B1 idle-worker round 4, the periodic watcher over a worker that has reported (TS test idle-worker-watcher, the done-parked and blocked-parked variants). Own daemons with the watcher tick at its five-second floor and the
// project's idle-worker window at one minute; the manager sleeps through the whole run so every notice stays in its queue to be read whole (a queued-kind copy reaches only a BUSY manager on this reference, see lib/idle.mjs).
import { postHook, waitFor } from "../lib/client.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { driveEdge, holdManager, idleWorker, parkedCopy, queueOf, report } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const WATCH_ENV = { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const NO_PARK_LANE = [{ key: "backlog", label: "Backlog", role: "defaultLanding" }, { key: "todo", label: "To Do", role: "workReady" }, { key: "in_progress", label: "In Progress", role: "active" }, { key: "done", label: "Done", role: "terminal" }];
const idleNoticesOf = async (c, mgr, id) => (await queueOf(c, mgr.sess.id)).map((q) => q.text).filter((t) => t.startsWith(`[loom:worker-idle] worker ${id} `));
const column = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey;

const DONE = { status: "done", summary: "shipped it" };
const BLOCKED = { status: "blocked", summary: "need a decision", needs: "manager input" };

/** A worker with a commit that has reported `args`. */
async function reportedWorker(c, mgr, name, args) {
  const w = await idleWorker(c, mgr, `feat(judge): idle watcher ${name}`);
  c.commitIn(w.worktreePath, `${name}.txt`, "x\n", `feat(judge): ${name} work`);
  c.check(`(setup) the ${name} report is accepted`, (await report(w, args)).data?.reported === true);
  return w;
}

/** One manager asleep for the whole run, a one-minute window, then each reported worker and an unreported control created last; resolves once the control has drawn a notice (not necessarily the watcher's). */
async function run(c, mgr, reports) {
  c.status("(setup) room for four workers", await setCfg(c, mgr.p, { maxConcurrentWorkers: 4 }), 200);
  const workers = [];
  for (const [name, args] of reports) workers.push([name, await reportedWorker(c, mgr, name, args)]);
  const control = await idleWorker(c, mgr, "feat(judge): idle watcher unreported control");
  await holdManager(c, mgr, 170000);
  c.status("(setup) a one-minute idle-worker window, set once the manager sleeps so no first-turn edge notice is queued", await setCfg(c, mgr.p, { idleWorkerMinutes: 1 }), 200);
  const arrived = await waitFor(async () => (await idleNoticesOf(c, mgr, control.id)).length > 0, { what: `the watcher's notice for the control ${control.id}`, timeoutMs: 120000, intervalMs: 500 }).then(() => true, () => false);
  c.check("(setup) the unreported control drew a notice", arrived);
  return { workers, control };
}

/** A second project on a board with no review or parked lane whose worker reported done and stays in the active lane, created after every other worker: the parked copy on its manager is the watcher's own notice (a watcher that never notifies cannot draw it, see runs/idle-r4), and ONE watcher pass is synchronous (the TS tickIdleWorkers has no await and listLiveWorkers is a synchronous .all()), so a queue read cannot interleave mid-pass: once the marker's notice is visible the pass that sent it has finished walking every worker, the first project's older ones included, whatever order they came in. A Rust watcher that awaits per worker would break that: see the README. */
async function parkedMarker(c) {
  const mgr = await c.manager();
  c.status("(marker setup) a board with no review lane and no parked lane", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { kanbanColumns: NO_PARK_LANE }), 200);
  return { mgr, w: await reportedWorker(c, mgr, "marker", DONE) };
}

/** Both managers asleep for the whole run, then a one-minute window on both projects; resolves once the marker's parked copy is in its manager's queue. */
async function windowUntilMarker(c, mgr, marker) {
  await holdManager(c, mgr, 170000);
  await holdManager(c, marker.mgr, 170000);
  for (const m of [mgr, marker.mgr]) c.status("(setup) a one-minute idle-worker window, set once the managers sleep so no first-turn edge notice is queued", await setCfg(c, m.p, { idleWorkerMinutes: 1 }), 200);
  const drawn = await waitFor(async () => (await idleNoticesOf(c, marker.mgr, marker.w.id)).some((t) => parkedCopy(marker.w.id, marker.w.task.id, "done").test(t.trimEnd())), { what: `the watcher's parked copy for the marker ${marker.w.id}`, timeoutMs: 120000, intervalMs: 500 }).then(() => true, () => false);
  c.check("(marker) the watcher's parked-after-done copy for the marker reached its sleeping manager, so a pass that walks the first project's older workers has run", drawn);
}

export default [
  S("idle-watcher-says-nothing-of-a-worker-that-reported-done-or-blocked-once-its-card-left-the-active-lane", "with a one-minute window and the default board, a worker that reported done and one that reported blocked have their cards moved out of the active lane and the periodic watcher tells their manager nothing about either, read after the same pass drew the watcher's parked copy for a worker on another project", ["IdleWatcher.tickIdleWorkers", "worker_report", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) room for four workers", await setCfg(c, mgr.p, { maxConcurrentWorkers: 4 }), 200);
    const workers = [["done", await reportedWorker(c, mgr, "done", DONE)], ["blocked", await reportedWorker(c, mgr, "blocked", BLOCKED)]];
    const marker = await parkedMarker(c);
    await windowUntilMarker(c, mgr, marker);
    const lanes = await Promise.all(workers.map(([, w]) => column(c, w)));
    c.check("(setup) the reports moved neither card to the active lane", lanes.every((k) => k !== "in_progress"), JSON.stringify(lanes));
    for (const [name, w] of workers) c.eq(`(a) the ${name}-reported worker drew no idle notice from the watcher`, (await idleNoticesOf(c, mgr, w.id)).length, 0);
  }, { own: true, env: WATCH_ENV }),

  S("idle-watcher-tells-a-manager-its-worker-that-reported-done-or-blocked-on-a-board-with-no-review-or-parked-lane-is-parked-awaiting-a-reply", "on a board with no review or parked lane a done or blocked report leaves the card in the active lane, and the periodic watcher then tells the manager that worker is parked awaiting a reply after worker_report with that status, while a worker that never reported draws the did-NOT-report notice", ["IdleWatcher.tickIdleWorkers", "worker_report", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) a board with no review lane and no parked lane", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { kanbanColumns: NO_PARK_LANE }), 200);
    const { workers, control } = await run(c, mgr, [["done", DONE], ["blocked", BLOCKED]]);
    c.check("(control) the unreported worker's notice is the did-NOT-report copy naming its task", /^\[loom:worker-idle\] worker \S+ \(task \S+\) finished a turn and is idle but did NOT call worker_report/.test((await idleNoticesOf(c, mgr, control.id))[0] ?? "") && (await idleNoticesOf(c, mgr, control.id))[0].includes(`(task ${control.task.id})`));
    for (const [name, w] of workers) {
      c.eq(`(setup) the ${name} report left the card in the active lane`, await column(c, w), "in_progress");
      const notices = await idleNoticesOf(c, mgr, w.id);
      c.check(`(a) the ${name}-reported worker drew the whole parked-after-${name} copy from the watcher`, notices.length >= 1 && notices.every((t) => parkedCopy(w.id, w.task.id, name).test(t.trimEnd())), JSON.stringify(notices));
    }
  }, { own: true, env: WATCH_ENV }),

  S("idle-notice-of-a-usage-capped-worker-that-never-reported-reaches-its-manager-at-the-turn-end-the-cap-ended", "a worker that never reported and whose engine hit its usage cap is parked until the cap resets: its manager, asleep, is told once, when the turn the cap ended finished (the park lands after the turn ends); the whole run is under the daemon-wide usage latch the hook arms, which keeps the periodic watcher from walking any worker, so it says nothing of the watcher", ["POST /api/internal/hook", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const w = await idleWorker(c, mgr, "feat(judge): idle capped");
    await holdManager(c, mgr, 60000);
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    c.status("(setup) the engine of the worker reports its usage cap an hour out", await postHook(c.daemon, w.id, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt }, c.hookToken({ boot: () => c.bootOf(w.id) })), 200);
    await waitFor(async () => !!(await c.sessionRow(w.id)).rateLimitedUntil, { what: `worker ${w.id} parked by the cap`, timeoutMs: 20000 });
    await waitFor(async () => (await idleNoticesOf(c, mgr, w.id)).length > 0, { what: `the turn-end notice for the capped worker ${w.id}`, timeoutMs: 30000, intervalMs: 250 });
    c.check("(setup) the capped worker is parked, live and not busy", await c.sessionRow(w.id).then((r) => !!r.rateLimitedUntil && r.processState === "live" && r.busy === false));
    const own = await idleNoticesOf(c, mgr, w.id);
    c.check("(a) the capped worker's manager holds exactly one notice of it when it arrives, the one of the turn end the cap itself produced (prefix read, ~0 minutes since last activity)", own.length === 1 && /^\[loom:worker-idle\] worker \S+ \(task \S+\) finished a turn and is idle but did NOT call worker_report/.test(own[0]) && /~0 min since last activity/.test(own[0]), JSON.stringify(own));
  }, { own: true }),

  S("idle-watcher-says-nothing-of-a-worker-parked-by-its-own-usage-cap-while-no-daemon-wide-latch-is-armed", "a worker that never reported and whose own row says it is parked by its usage cap, with no daemon-wide usage latch armed (the state is planted in the row: the engine's own cap report arms the latch too), is walked by the periodic watcher past its one-minute window and its manager is told nothing, read after the same pass drew the watcher's parked copy for a worker on another project", ["IdleWatcher.tickIdleWorkers", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const w = await idleWorker(c, mgr, "feat(judge): idle planted park");
    const marker = await parkedMarker(c);
    const until = new Date(Date.now() + 3600000).toISOString();
    editLive(c, (db) => db.prepare("UPDATE sessions SET rate_limited_until = ? WHERE id = ?").run(until, w.id));
    await windowUntilMarker(c, mgr, marker);
    c.check("(setup) the planted worker is still parked in its row, live and not busy", await c.sessionRow(w.id).then((r) => !!r.rateLimitedUntil && r.processState === "live" && r.busy === false));
    c.eq("(a) the worker parked by its own cap drew no idle notice from the watcher", (await idleNoticesOf(c, mgr, w.id)).length, 0);
  }, { own: true, env: WATCH_ENV }),

  S("idle-notice-says-nothing-of-a-worker-that-reported-done-once-its-card-left-the-active-lane-at-the-end-of-its-next-turn", "with the default board a worker that reported done has its card moved out of the active lane, and when it then takes another turn its sleeping manager is told nothing of it, read after a worker that never reported took its own turn and was told of", ["worker_report", "POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) room for four workers", await setCfg(c, mgr.p, { maxConcurrentWorkers: 4 }), 200);
    const a = await reportedWorker(c, mgr, "done", DONE);
    const b = await idleWorker(c, mgr, "feat(judge): idle later marker");
    c.check("(setup) the report moved the card out of the active lane", (await column(c, a)) !== "in_progress");
    await holdManager(c, mgr, 60000);
    await driveEdge(c, a, mgr);
    await driveEdge(c, b, mgr);
    await waitFor(async () => (await idleNoticesOf(c, mgr, b.id)).length > 0, { what: `the turn-end notice for the later worker ${b.id}`, timeoutMs: 30000, intervalMs: 250 });
    const n = (await idleNoticesOf(c, mgr, b.id))[0];
    c.check("(marker) the later worker's turn end drew the did-NOT-report notice (prefix read), so the earlier worker's turn end had been handled", /^\[loom:worker-idle\] worker \S+ \(task \S+\) finished a turn and is idle but did NOT call worker_report \(its task is still in_progress\)\./.test(n) && n.includes(`(task ${b.task.id})`), n);
    c.eq("(a) the done-reported worker drew no notice at its own turn end", (await idleNoticesOf(c, mgr, a.id)).length, 0);
  }, { own: true }),
];
