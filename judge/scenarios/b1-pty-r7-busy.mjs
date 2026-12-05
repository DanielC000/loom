// B1 pty round 7, the busy-worker watchdog (TS test busy-worker-watcher): a worker that stays in one turn past its project's stuckWorkerMinutes window draws one advisory to its manager and
// one worker_stuck event, an idle worker and a worker of a project that turned the watchdog off draw none, and a second pass of the watcher over the same long turn adds nothing.
// The advisory is queued to the manager, so it is held busy across the whole scenario (as in lib/idle.mjs); the watcher ticks every 5 s (own daemon, LOOM_IDLE_WATCH_INTERVAL_MS at its floor).
import { waitFor } from "../lib/client.mjs";
import { calm, holdManager, idleWorker } from "../lib/idle.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { S } from "../lib/runner.mjs";

const WATCH_ENV = { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const TICK_MS = 5000;
const LONG_MS = 100000;
const MANAGER_MS = 115000;
const TAG = "[loom:worker-busy-long] worker ";
const logLine = (c, id) => c.daemon.stdoutAll.split("\n").find((l) => l.includes(`[busy-worker-watcher] worker ${id} busy ~`));
const stuckOf = async (c, ids) => (await c.api.get("/api/orchestration/events?kinds=worker_stuck")).json.filter((e) => ids.includes(e.workerSessionId));

export default [
  S("pty-worker-in-one-turn-past-its-projects-window-draws-one-busy-long-advisory-and-one-worker-stuck-event-and-an-idle-one-or-one-of-a-project-with-the-watchdog-off-draws-none", "with a one-minute window a worker that stays in one turn draws the busy-long advisory in its manager's next turn naming the worker, its card and the minutes, and one worker_stuck event, once however many passes follow, while an idle sibling and a worker of a project whose window is 0 draw nothing", ["POST /api/sessions/:id/input", "PATCH /api/projects/:id/config"], async (c) => {
    const A = await c.manager();
    const B = await c.manager();
    c.status("(setup) a one-minute window on the first project", await setCfg(c, A.p, { stuckWorkerMinutes: 1 }), 200);
    c.status("(setup) the watchdog off on the second", await setCfg(c, B.p, { stuckWorkerMinutes: 0 }), 200);
    const a = await idleWorker(c, A, "feat(judge): long turn");
    const idle = await idleWorker(c, A, "feat(judge): idle sibling");
    const b = await idleWorker(c, B, "feat(judge): long turn, watchdog off");
    await calm(c, A.sess.id);
    const from = c.promptsOf(A.sess.id).length;
    await calm(c, B.sess.id);
    const fromB = c.promptsOf(B.sess.id).length;
    await holdManager(c, A, MANAGER_MS);
    await holdManager(c, B, MANAGER_MS);
    for (const w of [a, b]) {
      c.status(`(setup) worker ${w.id} is told to stay in one turn`, await c.api.post(`/api/sessions/${w.id}/input`, { text: `FAKE:SLEEP ${LONG_MS}` }), 200);
      await waitFor(async () => (await c.sessionRow(w.id)).busy === true, { what: `worker ${w.id} busy` });
    }
    await waitFor(() => logLine(c, a.id), { what: "the watcher's advisory for the long-turn worker", timeoutMs: 100000, intervalMs: 500 });
    const firedAt = Date.now();
    const sibling = await c.sessionRow(idle.id);
    c.check("(setup) the idle sibling is idle and its last activity is older than the one-minute window, so it is skipped for being idle, not for being recent", sibling.busy === false && Date.now() - Date.parse(sibling.lastActivity) > 60000, `${sibling.busy} ${sibling.lastActivity}`);
    const n = Number(/busy ~(\d+)m in one turn/.exec(logLine(c, a.id))?.[1]);
    c.check("(fires) the watcher logged the worker busy for at least the one-minute window", n >= 1, logLine(c, a.id));
    await waitFor(() => Date.now() - firedAt >= 2 * TICK_MS + 1000, { what: "two full watcher ticks after the advisory", timeoutMs: 30000, intervalMs: 500 });
    c.eq("(setup) two full ticks later both long-turn workers are still in their one turn, so a second pass saw each of them past the window", [(await c.sessionRow(a.id)).busy, (await c.sessionRow(b.id)).busy], [true, true]);
    await waitFor(async () => (await c.sessionRow(a.id)).busy === false, { what: "the long-turn worker's turn ending", timeoutMs: 120000, intervalMs: 500 });

    const marker = c.uniq("MARK");
    c.status("(setup) a marker is queued behind the held advisory", await c.api.post(`/api/sessions/${A.sess.id}/input`, { text: marker }), 200);
    await waitFor(() => c.promptsOf(A.sess.id).some((p) => p.includes(marker)), { what: "the marker reaching the first manager", timeoutMs: 120000 });
    const text = c.promptsOf(A.sess.id).slice(from).join("\n---\n");
    const spans = [...text.matchAll(new RegExp(`\\[loom:worker-busy-long\\] worker ${a.id}`, "g"))].map((m) => {
      const rest = text.slice(m.index);
      const cut = rest.slice(1).search(/\[loom:|\n---\n|──────/);
      return (cut < 0 ? rest : rest.slice(0, cut + 1)).trimEnd();
    });
    c.eq("(advisory) exactly one advisory for the worker reached its manager, however many watcher passes followed", spans.length, 1);
    const copy = new RegExp(`^${TAG.replace(/[[\]]/g, "\\$&")}${a.id} \\(task ${a.task.id.slice(0, 8)}\\) has been in a single turn ~(\\d+)min \\(context: (?:unknown|~\\d+%)\\) — likely a long build/test gate\\. If that's unexpected, check on it with worker_status; re-nudge \\(worker_message\\) or recycle if it's genuinely stuck\\. \\(Informational — Loom does not auto-kill the worker\\.\\)$`);
    const m = copy.exec(spans[0] ?? "");
    c.check("(advisory) it names the worker and the first eight characters of its card, the whole minutes, the context and the advice, whole", !!m, spans[0]);
    c.eq("(advisory) its minutes are the ones the watcher logged", Number(m?.[1]), n);
    c.check("(advisory) the idle sibling is named in nothing the first manager received", !text.includes(`${TAG}${idle.id}`));
    const markerB = c.uniq("MARKB");
    c.status("(setup) a marker is queued behind whatever the second manager holds", await c.api.post(`/api/sessions/${B.sess.id}/input`, { text: markerB }), 200);
    await waitFor(() => c.promptsOf(B.sess.id).some((p) => p.includes(markerB)), { what: "the marker reaching the second manager", timeoutMs: 120000 });
    c.check("(off) nothing the second manager received names its worker's long turn", !c.promptsOf(B.sess.id).slice(fromB).some((p) => p.includes(`${TAG}${b.id}`)));

    const events = await stuckOf(c, [a.id, idle.id, b.id]);
    c.eq("(event) one worker_stuck event, for the long-turn worker, filed under its manager, with the reason, the minutes and the context", events.map((e) => [e.workerSessionId, e.managerSessionId, e.detail?.reason, e.detail?.minutesBusy === n, "ctxPct" in (e.detail ?? {})]), [[a.id, A.sess.id, "busy_no_progress", true, true]]);
    c.check("(off) the watchdog never logged the idle sibling or the worker of the project that turned it off", !logLine(c, idle.id) && !logLine(c, b.id), `${logLine(c, idle.id)} | ${logLine(c, b.id)}`);
  }, { own: true, env: WATCH_ENV }),
];
