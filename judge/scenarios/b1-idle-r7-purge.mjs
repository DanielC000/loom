// B1 idle-worker round 7 (TS test worker-report-nudge-purge-on-merge, the purge's own report-id guard): landing a worker drops only the queued copies that carry a report id AND that worker as sender.
// No product route queues a worker-sent message without a report id today (every worker_report copy is tagged, see service.ts:16548; a redrive and a recycle carry the tag from the stored record), so the untagged
// worker-sent copy is what a DB written by an older release leaves behind: a stored queued message with the worker as sender and no report id, redriven into the resumed manager's queue at boot (service.ts:9929).
import { waitFor } from "../lib/client.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { holdManager, idleWorker, queueOf, report } from "../lib/idle.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";

const PASS = 'node -e "process.exit(0)"';
const SLEEP_MS = 120000;
const kindsHeld = async (c, mgr) => (await queueOf(c, mgr.sess.id)).map((q) => (q.text.startsWith("[loom:possible-duplicate") ? "redriven" : q.text.startsWith("[loom:worker-report]") ? "report" : q.text.startsWith("[loom:daemon-restarted]") ? "restart" : "other")).sort();
const heldFor = async (c, mgr, text) => (await queueOf(c, mgr.sess.id)).filter((q) => q.text.includes(text));

export default [
  S("landing-a-worker-keeps-a-queued-message-it-sent-that-carries-no-report-id-and-drops-its-tagged-report-copy", "a manager asleep holds a worker's report copy and, redriven from a DB an older release wrote, a queued message sent by that worker with no report id; landing the worker drops the tagged report copy and keeps the untagged one", ["worker_merge_confirm", "GET /api/sessions/:id/queue", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) a passing gate command", await setCfg(c, mgr.p, { gateCommand: PASS }), 200);
    const w = await idleWorker(c, mgr, "feat(judge): landed with a legacy copy");
    c.commitIn(w.worktreePath, "legacy-copy.txt", "x\n", "feat(judge): landed with a legacy copy work");
    await c.idle(mgr.sess.id);
    const keep = c.uniq("LEGACY").toUpperCase();
    const keepText = `[loom:worker-report] worker ${w.id} legacy copy ${keep}`;
    const insert = (db, id, ts, text, sender, kind) => db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, kind, detail_json) VALUES (?, ?, ?, ?, 'session_message_queued', ?)")
      .run(`legacy-ev-${id}`, ts, mgr.sess.id, mgr.sess.id, JSON.stringify({ msgId: id, text, sender, kind }));
    await rebootManager(c, mgr, (db) => {
      insert(db, `legacy-${c.uniq("sleep")}`, "2026-01-01T00:00:00.000Z", `legacy sleeper FAKE:HOLD_CONFIRM ${SLEEP_MS}`, "system", "warning");
      insert(db, `legacy-${c.uniq("keep")}`, "2026-01-01T00:00:01.000Z", keepText, w.id, "agent");
    });
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the resumed manager busy on the redriven turn whose confirmation is held", timeoutMs: 60000 });
    await waitFor(async () => (await heldFor(c, mgr, keep)).length === 1, { what: "the redriven worker message queued behind the sleep", timeoutMs: 30000 }).catch(() => null);
    c.eq("(setup) the redriven message text is held in the sleeping manager's queue (the queue view shows no sender; m3669's kill pins it)", await heldFor(c, mgr, keep).then((h) => h.length), 1);
    await waitFor(async () => { const r = await c.sessionRow(w.id); return r?.processState === "live" && r.busy === false; }, { what: "the worker resumed and idle", timeoutMs: 60000 });
    const sent = (await report(w, { status: "done", summary: "REPORT AFTER THE BOOT" })).data;
    c.eq("(setup) the worker's own report is held behind the sleeping manager", [sent?.reported, sent?.deliveryStatus], [true, "queued"]);
    const tagged = async () => (await queueOf(c, mgr.sess.id)).filter((q) => q.text.startsWith(`[loom:worker-report] worker ${w.id} `) && q.text.includes("REPORT AFTER THE BOOT")).length;
    c.eq("(setup) the queue holds the redriven message, the worker's report copy and the daemon's restart note, nothing else", await kindsHeld(c, mgr), ["redriven", "report", "restart"]);
    c.check("(setup) the worker's branch is reviewed", !(await mgr.orch.call("worker_merge", { workerSessionId: w.id })).isError);
    const landing = mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
    landing.catch(() => null);
    c.onDone(() => landing.catch(() => null));
    await waitFor(async () => ((await c.api.get(`/api/orchestration/events?managerId=${mgr.sess.id}&kinds=merge_done`)).json ?? []).some((e) => e.workerSessionId === w.id), { what: "the worker's merge landed", timeoutMs: 90000 });
    c.eq("(a) landing dropped the worker's tagged report copy", await tagged(), 0);
    c.eq("(a) the message the worker sent without a report id is still held, once", (await heldFor(c, mgr, keep)).length, 1);
    c.eq("(a) the queue holds the redriven message and the restart note, nothing else", await kindsHeld(c, mgr), ["redriven", "restart"]);
    c.eq("(a) the manager is still asleep, so the kept message has not been handed over", (await c.sessionRow(mgr.sess.id)).busy, true);
  }, { own: true }),
];
