// B1 pty round 7, held FYI notices (TS test fyi-held-notice): a no-action notice is held on the session, wakes nothing, rides the next real turn first with the real text last,
// is not carried by a slash-command turn, is dropped when its worker starts a turn again, and rides a drained turn too. The notice here is the wake-parked worker-idle copy, the one
// FYI producer a worker's idle edge reaches over the wire.
import { waitFor } from "../lib/client.mjs";
import { calm, driveEdge, holdManager, idleWorker, report, wake } from "../lib/idle.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { S } from "../lib/runner.mjs";

const WATCH_ENV = { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };

const BLOCK_HEAD = (n) => `[loom:fyi, no action needed] ${n} background notice(s) held until this turn — informational only, nothing below this block asks you to reply to them:\n`;
const BLOCK_TAIL = "\n[/loom:fyi]\n\n";
const nl = (s) => s.replace(/\r\n/g, "\n");

const parked = async (c, mgr, title) => {
  const w = await idleWorker(c, mgr, title);
  c.check(`(setup) ${title}: the progress report is accepted`, (await report(w, { status: "progress", summary: "waiting on a long build" })).data?.reported === true);
  w.firstWakeAt = (await wake(c, w, "check the build")).wakeAt;
  await calm(c, w.id);
  return w;
};
const post = async (c, id, text) => {
  const n = c.promptsOf(id).length;
  c.status(`(setup) ${text.slice(0, 20)} is posted`, await c.api.post(`/api/sessions/${id}/input`, { text }), 200);
  await waitFor(() => c.promptsOf(id).length > n, { what: `the turn of ${text.slice(0, 20)} reaching ${id}`, timeoutMs: 60000 });
};
/** The held notice of one worker as the one line the block carries for it, or null. */
const lineOf = (turn, w) => nl(turn).split("\n").find((l) => l.startsWith(`- [loom:worker-idle] worker ${w.id} `)) ?? null;

export default [
  S("pty-held-fyi-wakes-no-turn-and-rides-the-next-ordinary-turn-first-with-the-real-text-last-but-never-a-slash-command-turn", "the wake-parked idle notice of a worker whose turn ended is held on an idle manager and starts no turn, a slash command typed to the manager reaches it bare, and the next ordinary turn carries the notice in one block ahead of its own text", ["worker_report", "wake_me", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const m = mgr.sess.id;
    const w = await parked(c, mgr, "feat(judge): held fyi");
    await calm(c, m);
    const from = c.promptsOf(m).length;
    await driveEdge(c, w);

    await post(c, m, "/compact");
    await calm(c, m);
    c.eq("(slash) the turns since the worker's edge are the slash command alone, bare: no block ahead of it, and the notice started no turn of its own", c.promptsOf(m).slice(from).map(nl), ["/compact"]);

    const marker = c.uniq("ORD");
    await post(c, m, marker);
    await calm(c, m);
    const turns = c.promptsOf(m).slice(from).map(nl);
    c.eq("(rides) the turns since the edge are the slash command and ONE ordinary turn", turns.length, 2);
    const t = turns[1] ?? "";
    c.check("(rides) the ordinary turn starts with the block header counting one held notice", t.startsWith(BLOCK_HEAD(1)), t.slice(0, 200));
    c.check("(rides) the block ends at its closing tag and the turn's own text follows it, last and alone", t.endsWith(`${BLOCK_TAIL}${marker}`) && t.indexOf(BLOCK_TAIL) === t.lastIndexOf(BLOCK_TAIL), t.slice(-200));
    const body = t.slice(BLOCK_HEAD(1).length, t.length - `${BLOCK_TAIL}${marker}`.length);
    c.check("(rides) the block carries the worker's wake-parked notice as its one line", !body.includes("\n") && body.startsWith(`- [loom:worker-idle] worker ${w.id} `) && body.includes("no reply owed"), body);
    c.eq("(rides) the notice rode no other turn", c.promptsOf(m).slice(from).filter((p) => p.includes(`[loom:worker-idle] worker ${w.id}`)).length, 1);
  }),

  S("pty-held-fyi-is-dropped-when-its-worker-starts-another-turn-while-another-workers-copy-stays-held", "of two held wake-parked idle notices, the one whose worker then starts a turn is gone from the next turn's block while the other worker's notice, held the same way, is still there", ["worker_report", "wake_me", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const m = mgr.sess.id;
    const a = await parked(c, mgr, "feat(judge): held fyi kept");
    const b = await parked(c, mgr, "feat(judge): held fyi dropped");
    await calm(c, m);
    const from = c.promptsOf(m).length;
    await driveEdge(c, a);
    await driveEdge(c, b);

    await post(c, b.id, "FAKE:SLEEP 14000");
    await waitFor(async () => (await c.sessionRow(b.id)).busy === true, { what: "the second worker busy" });
    const marker = c.uniq("ORD");
    await post(c, m, marker);
    await calm(c, m);
    c.check("(purge setup) the second worker was still in its turn when the manager's turn ended, so no new notice for it can exist", (await c.sessionRow(b.id)).busy === true);
    const turns = c.promptsOf(m).slice(from).map(nl);
    c.eq("(purge) one turn since the edges, the ordinary one", turns.length, 1);
    const t = turns[0] ?? "";
    c.check("(purge) the block counts ONE held notice: the first worker's", t.startsWith(BLOCK_HEAD(1)) && lineOf(t, a) !== null, t.slice(0, 300));
    c.eq("(purge) the second worker's held notice is gone from it", lineOf(t, b), null);
    c.check("(purge) the turn ends with its own text after the block", t.endsWith(`${BLOCK_TAIL}${marker}`), t.slice(-120));
  }),

  S("pty-held-fyi-rides-the-drained-turn-of-a-busy-manager-first-with-the-queued-text-last", "a wake-parked idle notice held while the manager sleeps is carried, at the end of that turn, by the turn that drains the one line queued behind it, in one block ahead of that line", ["worker_report", "wake_me", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const m = mgr.sess.id;
    const w = await parked(c, mgr, "feat(judge): held fyi drained");
    await calm(c, m);
    const from = c.promptsOf(m).length;
    await holdManager(c, mgr, 14000);
    await driveEdge(c, w, mgr);
    const queued = c.uniq("DRAIN");
    const posted = await c.api.post(`/api/sessions/${m}/input`, { text: queued });
    c.status("(setup) a line is queued behind the manager's turn", posted, 200);
    c.check("(setup) the line was queued behind the sleeping turn, not delivered at once", posted.json?.queued === true && posted.json?.delivered === false, JSON.stringify(posted.json));
    await waitFor(() => c.promptsOf(m).some((p) => p.includes(queued)), { what: "the queued line reaching the manager", timeoutMs: 60000 });
    await calm(c, m);
    const turns = c.promptsOf(m).slice(from).map(nl);
    c.eq("(drain) the turns since the sleep began are the sleep and ONE drained turn", turns.length, 2);
    const t = turns[1] ?? "";
    c.check("(drain) the drained turn carries the block, counting one notice, ahead of the queued line", t.startsWith(BLOCK_HEAD(1)) && t.endsWith(`${BLOCK_TAIL}${queued}`) && lineOf(t, w) !== null, t.slice(0, 300));
  }),

  S("pty-held-fyi-of-a-still-idle-worker-is-superseded-by-the-watchers-renudge-not-added-to", "a wake-parked worker that stays idle past a one-minute window gets the idle watcher's periodic re-nudge of the same notice, and the block the manager's next turn carries still holds exactly one line for that worker", ["worker_report", "wake_me", "IdleWatcher.tickIdleWorkers", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    const m = mgr.sess.id;
    c.status("(setup) a one-minute idle-worker window", await setCfg(c, mgr.p, { idleWorkerMinutes: 1 }), 200);
    const w = await parked(c, mgr, "feat(judge): held fyi renudged");
    await calm(c, m);
    const from = c.promptsOf(m).length;
    await driveEdge(c, w);
    const second = await (await w.mcp("loom-tasks")).call("wake_me", { minutes: 300, note: "check the build sooner" });
    const newWakeAt = second.data?.wakeAt;
    c.check("(setup) a second, sooner wake is scheduled after the edge copy was held, with a wake time of its own", !second.isError && typeof newWakeAt === "string" && typeof w.firstWakeAt === "string" && newWakeAt < w.firstWakeAt, JSON.stringify([w.firstWakeAt, second.data]));
    const renudged = () => c.daemon.stdoutAll.includes(`[idle-watcher] re-nudged idle-unreported worker ${w.id}`);
    c.check("(setup) the watcher had not re-nudged the worker before its turn edge held the first copy", !renudged());
    await waitFor(renudged, { what: `the watcher's periodic re-nudge of ${w.id}`, timeoutMs: 120000, intervalMs: 500 });
    c.eq("(setup) neither copy started a turn on the idle manager", c.promptsOf(m).slice(from), []);

    const marker = c.uniq("ORD");
    await post(c, m, marker);
    await calm(c, m);
    const turns = c.promptsOf(m).slice(from).map(nl);
    c.eq("(supersede) one turn since the edge, the ordinary one", turns.length, 1);
    const t = turns[0] ?? "";
    c.check("(supersede) its block counts ONE held notice and ends at its closing tag with the turn's own text after it", t.startsWith(BLOCK_HEAD(1)) && t.endsWith(`${BLOCK_TAIL}${marker}`), t.slice(0, 300));
    c.eq("(supersede) the worker's line appears once in everything the manager received", t.split(`[loom:worker-idle] worker ${w.id} `).length - 1, 1);
    const line = lineOf(t, w) ?? "";
    c.check("(supersede) that one line is still the wake-parked copy, now naming the second wake's time", line.includes("parked on its OWN scheduled wake") && line.includes(`(self-resumes at ${newWakeAt})`), line);
    c.check("(supersede) the line no longer names the first wake's time: it is the re-nudge's copy, not the edge's", !line.includes(w.firstWakeAt), line);
  }, { own: true, env: WATCH_ENV }),
];
