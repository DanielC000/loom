// B1 idle-worker round 6 (TS test idle-worker-watcher, the manager's own idle message, cases d1 and e): what an idle manager is told about a live worker that has reported done or blocked. Own daemon, the manager idle timer at its seam
// (LOOM_IDLE_NUDGE_MINUTES) as in the round 2 scenario of the stranded and progress-parked managers, which this one reuses as its in-scenario control.
import { waitFor } from "../lib/client.mjs";
import { holdManager, idleWorker, report } from "../lib/idle.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const MANAGER_ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const NO_PARK_LANE = [{ key: "backlog", label: "Backlog", role: "defaultLanding" }, { key: "todo", label: "To Do", role: "workReady" }, { key: "in_progress", label: "In Progress", role: "active" }, { key: "done", label: "Done", role: "terminal" }];
const UNREPORTED = /unreported|nobody else watches|no live workers/;

export default [
  S("manager-idle-message-does-not-call-a-worker-unreported-once-it-reported-done-or-blocked", "an idle manager whose one live worker reported done and an idle manager whose one live worker reported blocked are each sent their own idle message and it neither calls the worker unreported nor says nobody else watches it nor says there are no live workers, while an idle manager whose one live worker never reported is told its worker is ALSO idle and unreported", ["IdleWatcher.tick", "worker_report"], async (c) => {
    const managers = { stranded: await c.manager(), done: await c.manager(), blocked: await c.manager() };
    c.status("(setup) the blocked manager's board has no parked lane, so a blocked report leaves its card in the active lane as in the TS case", await c.api.patch(`/api/projects/${managers.blocked.p.id}/config`, { kanbanColumns: NO_PARK_LANE }), 200);
    for (const m of Object.values(managers)) await c.api.post(`/api/projects/${m.p.id}/tasks`, { title: "feat(judge): open card", body: "judge body" });
    const froms = new Map();
    for (const m of Object.values(managers)) {
      await holdManager(c, m, 80000);
      froms.set(m.sess.id, c.promptsOf(m.sess.id).length);
    }
    await idleWorker(c, managers.stranded, "feat(judge): stranded worker");
    const workers = {};
    for (const [name, m, args] of [["done", managers.done, { status: "done", summary: "shipped it" }], ["blocked", managers.blocked, { status: "blocked", summary: "need a decision", needs: "manager input" }]]) {
      const w = await idleWorker(c, m, `feat(judge): ${name} worker`);
      c.commitIn(w.worktreePath, `${name}.txt`, "x\n", `feat(judge): ${name} work`);
      c.check(`(setup) the ${name} report is accepted`, (await report(w, args)).data?.reported === true);
      workers[name] = w;
      if (name === "blocked") c.eq("(setup) the blocked report left the card in the active lane, the state the parked-ack branch of the watcher exists for", (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey, "in_progress");
    }
    c.eq("(setup) every manager is still asleep once its worker exists, so its idle message can only follow the worker", await Promise.all(Object.values(managers).map(async (m) => (await c.sessionRow(m.sess.id)).busy)), [true, true, true]);
    const nudgesOf = (m) => notesOf(c.promptsOf(m.sess.id).slice(froms.get(m.sess.id)), "[loom:idle]");
    await waitFor(() => Object.values(managers).every((m) => nudgesOf(m).length >= 1), { what: "an idle message for each manager once its sleep ended", timeoutMs: 90000 }).catch(() => null);
    c.eq("(setup) every manager was sent an idle message once its sleep ended", Object.fromEntries(Object.entries(managers).map(([k, m]) => [k, nudgesOf(m).length >= 1])), { stranded: true, done: true, blocked: true });
    c.eq("(setup) both reported workers are still live when their manager's message is read", await Promise.all(Object.values(workers).map(async (w) => (await c.sessionRow(w.id)).processState)), ["live", "live"]);
    const s = nudgesOf(managers.stranded)[0] ?? "";
    c.check("(control) the manager whose worker never reported is told its 1 live worker is ALSO idle and unreported, so the message can carry that claim in this daemon", /your 1 live worker\(s\) are ALSO idle and unreported — nobody else watches this/.test(s), s);
    for (const name of ["done", "blocked"]) {
      const msg = nudgesOf(managers[name])[0] ?? "";
      c.check(`(${name}) the manager's own idle message about its ${name}-reported worker was sent and is the idle message`, /^\[loom:idle\] You've been idle ~\d+ min/.test(msg), msg);
      c.check(`(${name}) it does not call the worker unreported, say nobody else watches it or say there are no live workers`, !UNREPORTED.test(msg), msg);
    }
  }, { own: true, env: MANAGER_ENV }),
];
