// B1 idle-worker round 5, the queued [loom:worker-report] copy a busy manager holds (TS tests worker-report-nudge-purge and worker-report-nudge-purge-on-merge): it is dropped when the manager reads that exact report with worker_report_get, carried to a
// recycled manager's successor and dropped there too, and dropped for every report of a worker once that worker's branch lands, but not by a merge review alone. The manager sleeps through each scenario so the copies stay queued; a worker whose report nobody reads or lands is the
// in-scenario control that an unpurged copy does reach the manager.
// The last scenario is the worker's own [loom:worker-report-reminder] (TS test worker-report-nudge, the once-per-episode and fresh-direction half): no seam shortens its two minutes, so it is read through a later worker's own reminder as the marker.
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { assertManagerBusy, calm, drained, driveEdge, holdManager, idleSpans, idleWorker, parkedCopy, queueOf, report } from "../lib/idle.mjs";
import { rowOf } from "../lib/never-started.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S, own } from "../lib/runner.mjs";
import { batchResultOfLanded, soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const REMINDER = "[loom:worker-report-reminder]";
const PASS = 'node -e "process.exit(0)"';
const events = async (c, kind) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json ?? [];
const mark = (c, n) => c.uniq(n).toUpperCase();
const reportTag = (w) => `[loom:worker-report] worker ${w.id} `;
const heldFor = async (c, mgr, text) => (await queueOf(c, mgr.sess.id)).filter((q) => q.text.includes(text));
const queuedRecord = async (c, text) => (await events(c, "session_message_queued")).find((e) => typeof e.detail?.text === "string" && e.detail.text.includes(text));
const handedOff = async (c, msgId) => (await events(c, "session_message_delivered")).filter((e) => e.detail?.msgId === msgId);
/** The given message ids in the order their events of that kind were written (the events route lists newest first, ties broken by insertion). */
const writtenOrder = async (c, kind, msgIds) => {
  const listed = (await events(c, kind)).map((e) => e.detail?.msgId);
  return msgIds.filter((id) => listed.includes(id)).sort((a, b) => listed.indexOf(b) - listed.indexOf(a));
};
/** The same order read from the listing filed under one sender id (a hand-off event is filed under the worker whose message it resolves), which is oldest first with ties broken by insertion: on the TS daemon the two listings are exact reverses, so comparing them can fail only when the first read fails and guards only a port that implements the two routes separately. */
const writtenOrderBySender = async (c, senderId, kind, msgIds) => {
  const listed = ((await c.api.get(`/api/orchestration/events?managerId=${senderId}`)).json ?? []).filter((e) => e.kind === kind).map((e) => e.detail?.msgId);
  return msgIds.filter((id) => listed.includes(id)).sort((a, b) => listed.indexOf(a) - listed.indexOf(b));
};
const reportEvents = async (c, w) => (await events(c, "worker_report")).filter((e) => e.workerSessionId === w.id).reverse();
/** Everything the manager was handed once it woke and took the held copy of `last` (the report expected to arrive), then went calm; copies of different senders drain one per turn, so a marker queued behind them proves nothing. */
const receivedThrough = async (c, mgr, last) => {
  await waitFor(() => c.promptsOf(mgr.sess.id).some((p) => p.includes(last)), { what: "the held report reaching the woken manager", timeoutMs: 90000 });
  await calm(c, mgr.sess.id);
  return c.promptsOf(mgr.sess.id).join("\n---\n");
};
const read = async (mcp, w, eventId) => (await mcp.call("worker_report_get", eventId ? { workerSessionId: w.id, eventId } : { workerSessionId: w.id })).data;
/** A manager asleep long enough for the whole scenario's reads, and a worker that has committed one file. */
const committed = async (c, mgr, name) => {
  const w = await idleWorker(c, mgr, `feat(judge): ${name}`);
  c.commitIn(w.worktreePath, `${name}.txt`, "x\n", `feat(judge): ${name} work`);
  return w;
};

export default [
  S("report-nudge-held-for-a-busy-manager-is-dropped-when-it-reads-that-exact-report-and-not-an-unread-earlier-one", "a manager asleep holds the copies of a worker's progress report and its later done report; reading the latest report with worker_report_get drops only that copy, an unrelated queued message survives, reading the earlier report by id drops that copy too, re-reading changes nothing, the dropped copies' stored messages are marked handed off, and a third worker's unread report still reaches the manager", ["worker_report", "worker_report_get", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const w = await idleWorker(c, mgr, "feat(judge): purge by read");
    const control = await idleWorker(c, mgr, "feat(judge): purge by read control");
    await holdManager(c, mgr, 45000);
    const one = mark(c, "ONE"), two = mark(c, "TWO"), unread = mark(c, "UNREAD"), direction = mark(c, "DIRECTION");
    c.eq("(setup) a message from the human is queued behind the sleep", (await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: direction })).json?.delivered, false);
    for (const [who, summary, status] of [[w, one, "progress"], [w, two, "done"], [control, unread, "progress"]]) {
      const r = (await report(who, status === "done" ? { status, summary, noChanges: true } : { status, summary })).data;
      c.eq(`(setup) the ${status} report ${summary} is held behind the sleeping manager`, [r?.reported, r?.deliveryStatus], [true, "queued"]);
    }
    const stored = Object.fromEntries(await Promise.all([one, two, unread].map(async (m) => [m, await queuedRecord(c, m)])));
    c.check("(setup) each of the three held reports has a stored queued message", Object.values(stored).every((s) => !!s?.detail?.msgId), JSON.stringify(stored));
    const [first, second] = await reportEvents(c, w);
    c.eq("(setup) the worker has two report events, in order", [first?.detail?.summary, second?.detail?.summary], [one, two]);
    c.eq("(setup) the queue holds the direction and the three report copies", await Promise.all([direction, one, two, unread].map(async (m) => (await heldFor(c, mgr, m)).length)), [1, 1, 1, 1]);

    const latest = await read(mgr.orch, w);
    c.eq("(a) reading the worker's report without an id returns the later one", [latest?.eventId, latest?.summary], [second?.id, two]);
    c.eq("(a) its copy left the queue and the earlier report's copy, the direction and the control's copy stayed", await Promise.all([two, one, direction, unread].map(async (m) => (await heldFor(c, mgr, m)).length)), [0, 1, 1, 1]);
    c.eq("(a) the dropped copy's stored message is marked handed off once and the unread ones' are not", await Promise.all([two, one, unread].map(async (m) => (await handedOff(c, stored[m].detail.msgId)).length)), [1, 0, 0]);

    const earlier = await read(mgr.orch, w, first.id);
    c.eq("(b) reading the earlier report by its event id returns it", [earlier?.eventId, earlier?.summary], [first.id, one]);
    c.eq("(b) its copy left the queue as well, the direction and the control's copy stayed", await Promise.all([one, direction, unread].map(async (m) => (await heldFor(c, mgr, m)).length)), [0, 1, 1]);
    c.eq("(b) its stored message is marked handed off once", (await handedOff(c, stored[one].detail.msgId)).length, 1);

    const again = await read(mgr.orch, w);
    c.eq("(c) reading the latest report again returns it and drops nothing more", [again?.eventId, (await queueOf(c, mgr.sess.id)).length, (await handedOff(c, stored[two].detail.msgId)).length], [second?.id, 2, 1]);

    const text = await receivedThrough(c, mgr, unread);
    c.eq("(d) the manager received neither dropped report once it woke", [text.includes(two), text.includes(one)], [false, false]);
    c.check("(d) it received the control's unread report, so a held copy does reach the manager when nothing drops it", text.includes(`${reportTag(control)}`) && text.includes(unread));
    c.check("(d) it received the unrelated message", text.includes(direction));
  }, { own: true }),

  own("report-nudge-carried-to-a-recycled-managers-successor-is-dropped-when-the-successor-reads-the-report", "a done report held behind a sleeping manager that then recycles follows it to the successor, and the successor reading that report with worker_report_get drops the carried copy from its queue and marks its stored message handed off", ["worker_report", "recycle_me", "worker_report_get", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const w = await committed(c, mgr, "purge-after-recycle");
    await holdManager(c, mgr, 30000);
    const ask = await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: 'FAKE:MCP loom-orchestration recycle_me {"continuationPrompt":"successor: carry on FAKE:HOLD_CONFIRM 70000"}' });
    c.eq("(setup) the recycle request queues behind the sleep", [ask.status, ask.json?.delivered], [200, false]);
    const done = mark(c, "RECYCLED");
    const r = (await report(w, { status: "done", summary: done })).data;
    c.eq("(setup) the done report is held behind the sleeping manager", [r?.reported, r?.deliveryStatus], [true, "queued"]);
    const old = await queuedRecord(c, done);
    const reportEvent = (await reportEvents(c, w)).find((e) => e.detail?.summary === done);
    c.eq("(setup) the held report is stored for the predecessor and its report event is on record", [old?.workerSessionId, !!reportEvent], [mgr.sess.id, true]);
    const next = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgr.sess.id), { what: "the manager's successor", timeoutMs: 150000 });
    await waitFor(() => c.bootOf(next.id), { what: "the successor's engine boot", timeoutMs: 60000 });
    const succ = c.mcp({ id: next.id, boot: () => c.bootOf(next.id) }, "loom-orchestration");
    await succ.init();
    const carried = await waitFor(async () => (await events(c, "session_message_queued")).find((e) => e.workerSessionId === next.id && e.detail?.text?.includes(done)), { what: "the carried report stored for the successor", timeoutMs: 40000 });
    c.eq("(carry) the carried message is the worker's report copy and names the report's own event", [carried.detail.sender, carried.detail.text.includes(reportTag(w)), carried.detail.reportEventId], [w.id, true, reportEvent.id]);
    c.eq("(carry) the worker now reports to the successor and the predecessor's stored message is marked handed off as superseded", [(await rowOf(c, w.id))?.parentSessionId, (await handedOff(c, old.detail.msgId)).map((e) => e.detail?.reason)], [next.id, ["superseded"]]);
    c.eq("(setup) the copy is still held in the successor's queue", (await heldFor(c, { sess: next }, done)).length, 1);
    const got = await read(succ, w);
    c.eq("(a) the successor reading the worker's report gets the report the carried copy announces", [got?.eventId, got?.summary], [reportEvent?.id, done]);
    c.eq("(a) the carried copy left the successor's queue", (await heldFor(c, { sess: next }, done)).length, 0);
    c.eq("(a) the carried message's stored record is marked handed off once", (await handedOff(c, carried.detail.msgId)).length, 1);
    await waitFor(async () => (await c.sessionRow(next.id)).busy === false && (await queueOf(c, next.id)).length === 0, { what: "the successor's kickoff turn over", timeoutMs: 120000 });
    c.eq("(b) the successor was handed its own kickoff (the absence check can see a prompt)", c.promptsOf(next.id).filter((p) => p.includes("successor: carry on")).length > 0, true);
    c.eq("(b) the successor was never handed the report once its kickoff turn ended",c.promptsOf(next.id).filter((p) => p.includes(reportTag(w))).length, 0);
  }, { own: true }),

  S("report-nudge-held-for-a-busy-manager-is-dropped-for-every-report-of-a-worker-once-its-branch-lands-and-not-for-another-worker", "a manager asleep holds a human message and the copies of one worker's progress and done reports and of another worker's done report; landing the first worker with worker_merge_confirm drops both of its copies and marks their stored messages handed off in the order they were queued, while the human message and the other worker's copy stay, as the only two left, and reach the manager when it wakes", ["worker_report", "worker_merge", "worker_merge_confirm", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) a passing gate command", await setCfg(c, mgr.p, { gateCommand: PASS }), 200);
    const landed = await committed(c, mgr, "landed");
    const other = await committed(c, mgr, "other");
    await holdManager(c, mgr, 60000);
    const progress = mark(c, "PROGRESS"), done = mark(c, "DONE"), kept = mark(c, "KEPT"), direction = mark(c, "DIRECTION");
    c.eq("(setup) a message from the human, carrying no report id, is queued behind the sleep", (await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: direction })).json?.delivered, false);
    for (const [who, args] of [[landed, { status: "progress", summary: progress }], [landed, { status: "done", summary: done }], [other, { status: "done", summary: kept }]]) {
      const r = (await report(who, args)).data;
      c.eq(`(setup) the ${args.status} report ${args.summary} is held behind the sleeping manager`, [r?.reported, r?.deliveryStatus], [true, "queued"]);
    }
    const stored = Object.fromEntries(await Promise.all([progress, done, kept].map(async (m) => [m, await queuedRecord(c, m)])));
    c.check("(setup) each held report has a stored queued message", Object.values(stored).every((s) => !!s?.detail?.msgId), JSON.stringify(stored));
    c.eq("(setup) all three copies are queued", await Promise.all([progress, done, kept].map(async (m) => (await heldFor(c, mgr, m)).length)), [1, 1, 1]);
    const queuedIds = [progress, done].map((m) => stored[m].detail.msgId);
    c.eq("(setup) the events route lists the landed worker's two stored messages in the order they were queued, the earlier report first", await writtenOrder(c, "session_message_queued", [...queuedIds].reverse()), queuedIds);
    c.eq("(setup) the queue holds the human message and the three copies, nothing else", (await queueOf(c, mgr.sess.id)).length, 4);
    await mgr.orch.call("worker_merge", { workerSessionId: landed.id });
    c.eq("(setup) the merge review dropped nothing", await Promise.all([progress, done, kept].map(async (m) => (await heldFor(c, mgr, m)).length)), [1, 1, 1]);
    const merged = (await soloVerdictOfOp(c.api, landed.id));
    c.eq("(setup) the first worker's branch landed", merged?.merged, true);
    c.eq("(a) both copies of the landed worker left the queue and the other worker's copy stayed", await Promise.all([progress, done, kept].map(async (m) => (await heldFor(c, mgr, m)).length)), [0, 0, 1]);
    const left = (await queueOf(c, mgr.sess.id)).map((q) => q.text);
    c.eq("(a) the queue now holds exactly the human message, which carries no report id, and the other worker's copy, in that order", [left.length, left[0]?.includes(direction), left[1]?.includes(kept)], [2, true, true]);
    c.eq("(a) the landed worker's two stored messages were handed off in the order they were queued, the earlier report first", await writtenOrderBySender(c, landed.id, "session_message_delivered", queuedIds), queuedIds);
    c.eq("(control) the newest-first listing, read back oldest first, agrees with the listing filed under the landed worker on the handed-off pair, so a tie between them is broken the same way by both routes", await writtenOrder(c, "session_message_delivered", queuedIds), queuedIds);
    c.eq("(a) the landed worker's stored messages are marked handed off once each and the other worker's is not", await Promise.all([progress, done, kept].map(async (m) => (await handedOff(c, stored[m].detail.msgId)).length)), [1, 1, 0]);
    const text = await receivedThrough(c, mgr, kept);
    c.eq("(b) the manager received none of the landed worker's reports once it woke", [text.includes(progress), text.includes(done), text.includes(reportTag(landed))], [false, false, false]);
    c.check("(b) it received the other worker's report", text.includes(reportTag(other)) && text.includes(kept));
    c.check("(b) and the human message", text.includes(direction));
  }, { own: true }),

  S("worker-merge-review-alone-does-not-drop-the-report-copy-a-busy-manager-holds", "a worker's done report held behind a sleeping manager stays queued, and stays unhandled in its stored message, through the manager's worker_merge review and reaches the manager when it wakes", ["worker_report", "worker_merge", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const w = await committed(c, mgr, "reviewed");
    await holdManager(c, mgr, 40000);
    const done = mark(c, "REVIEWED");
    const r = (await report(w, { status: "done", summary: done })).data;
    c.eq("(setup) the done report is held behind the sleeping manager", [r?.reported, r?.deliveryStatus], [true, "queued"]);
    const stored = await queuedRecord(c, done);
    c.check("(setup) it has a stored queued message", !!stored?.detail?.msgId, JSON.stringify(stored));
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.check("(setup) the review ran over the worker's commit", review?.filesChanged >= 1, JSON.stringify(review).slice(0, 300));
    c.eq("(a) the report copy is still queued after the review", (await heldFor(c, mgr, done)).length, 1);
    c.eq("(a) its stored message is not marked handed off", (await handedOff(c, stored.detail.msgId)).length, 0);
    const text = await receivedThrough(c, mgr, done);
    c.check("(a) the manager received the report once it woke", text.includes(reportTag(w)) && text.includes(done));
  }, { own: true }),

  S("report-nudge-held-for-a-busy-manager-is-dropped-for-each-worker-a-batch-landing-lands-and-not-for-another-worker", "a manager asleep holds the done-report copies of two workers landed together by merge_batch and of a third worker left unlanded; once the batch has landed both, their copies are gone and their stored messages marked handed off, while the third worker's copy stays and reaches the manager when it wakes", ["worker_report", "merge_batch", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    try { execFileSync("git", ["merge-tree", "--write-tree", "HEAD", "HEAD"], { cwd: c.knownPaths.repo, stdio: "ignore" }); } catch { c.skip("the batch landing's report copies", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("(setup) a passing gate command", await setCfg(c, mgr.p, { gateCommand: PASS }), 200);
    c.status("(setup) room for four workers", await setCfg(c, mgr.p, { maxConcurrentWorkers: 4 }), 200);
    const first = await committed(c, mgr, "batch-first");
    const second = await committed(c, mgr, "batch-second");
    const kept = await committed(c, mgr, "batch-kept");
    await holdManager(c, mgr, 70000);
    const marks = new Map([[first, mark(c, "FIRST")], [second, mark(c, "SECOND")], [kept, mark(c, "KEPT")]]);
    for (const [who, summary] of marks) {
      const r = (await report(who, { status: "done", summary })).data;
      c.eq(`(setup) the done report ${summary} is held behind the sleeping manager`, [r?.reported, r?.deliveryStatus], [true, "queued"]);
    }
    const stored = Object.fromEntries(await Promise.all([...marks.values()].map(async (m) => [m, await queuedRecord(c, m)])));
    c.check("(setup) each held report has a stored queued message", Object.values(stored).every((s) => !!s?.detail?.msgId), JSON.stringify(stored));
    const all = [...marks.values()];
    c.eq("(setup) all three copies are queued", await Promise.all(all.map(async (m) => (await heldFor(c, mgr, m)).length)), [1, 1, 1]);
    const batch = (await batchResultOfLanded(mgr.orch, [first.id, second.id])).data;
    c.eq("(setup) the batch landed both workers", (batch?.landed ?? []).map((x) => x.workerSessionId).sort(), [first.id, second.id].sort());
    c.eq("(a) both landed workers' copies left the queue and the third worker's copy stayed", await Promise.all(all.map(async (m) => (await heldFor(c, mgr, m)).length)), [0, 0, 1]);
    c.eq("(a) the landed workers' stored messages are marked handed off once each and the third worker's is not", await Promise.all(all.map(async (m) => (await handedOff(c, stored[m].detail.msgId)).length)), [1, 1, 0]);
    const text = await receivedThrough(c, mgr, marks.get(kept));
    c.eq("(b) the manager received neither landed worker's report once it woke", [text.includes(reportTag(first)), text.includes(reportTag(second))], [false, false]);
    c.check("(b) it received the third worker's report", text.includes(reportTag(kept)) && text.includes(marks.get(kept)));
  }, { own: true }),

  S("idle-notice-saying-a-worker-awaits-the-managers-reply-is-dropped-from-a-busy-managers-queue-once-the-manager-answers-and-the-worker-re-engages", "with the manager asleep, two workers that reported progress each leave the whole awaiting-your-reply notice in its queue; the manager then answers one of them, and after that worker takes its turn and goes idle again the drain holds no awaiting-your-reply notice for it, only the later did-NOT-report one, while the worker that was never answered keeps its one notice unmodified", ["worker_report", "worker_message", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const a = await idleWorker(c, mgr, "feat(judge): answered after progress");
    const b = await idleWorker(c, mgr, "feat(judge): never answered after progress");
    for (const w of [a, b]) c.check(`(setup) the progress report of ${w.id} is accepted`, (await report(w, { status: "progress", summary: "approach X, will proceed unless redirected" })).data?.reported === true);
    await calm(c, mgr.sess.id);
    const from = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr, 30000);
    await driveEdge(c, a, mgr);
    await driveEdge(c, b, mgr);
    const held = async (w) => (await queueOf(c, mgr.sess.id)).map((q) => q.text).filter((t) => t.startsWith(`[loom:worker-idle] worker ${w.id} `));
    c.eq("(setup) each worker's held notice is the whole awaiting-your-reply copy and only that", await Promise.all([a, b].map(async (w) => { const n = await held(w); return n.length === 1 && parkedCopy(w.id, w.task.id, "progress").test(n[0].trimEnd()); })), [true, true]);
    const answer = await mgr.orch.call("worker_message", { workerSessionId: a.id, message: "keep going on the second half" });
    c.check("(setup) the manager's message is accepted", !answer.isError, JSON.stringify(answer.data));
    await waitFor(async () => c.promptsOf(a.id).some((p) => p.includes("keep going on the second half")) && (await c.sessionRow(a.id)).busy === false, { what: `worker ${a.id} took the message and ended its turn`, timeoutMs: 30000 });
    await assertManagerBusy(c, mgr);
    const text = await drained(c, mgr, from);
    const ta = idleSpans(text, a.id);
    const tb = idleSpans(text, b.id);
    c.eq("(a) the answered worker has one notice left in the drain, and it is the did-NOT-report one of its later idle edge, not the awaiting-your-reply one it held", [ta.length, /awaiting your reply/.test(ta[0] ?? ""), /did NOT call worker_report/.test(ta[0] ?? "")], [1, false, true]);
    c.eq("(b) the worker that was never answered keeps its one held notice, the whole awaiting-your-reply copy", [tb.length, tb.length === 1 && parkedCopy(b.id, b.task.id, "progress").test(tb[0].trimEnd())], [1, true]);
  }, { own: true }),

  S("worker-report-reminder-is-sent-once-per-episode-and-again-once-the-manager-sends-fresh-direction", "a worker whose turn ended on an in-progress card with no report is reminded to call worker_report once; the turn that reminder starts ends unreported too and draws no second reminder, read after a worker spawned later has drawn its own first reminder; a worker_message from its manager then re-opens the episode and the next turn end draws one more reminder", ["worker_report", "worker_message", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) room for four workers", await setCfg(c, mgr.p, { maxConcurrentWorkers: 4 }), 200);
    const reminders = (id) => notesOf(c.promptsOf(id), REMINDER);
    const w = await idleWorker(c, mgr, "feat(judge): reminder episode");
    await waitFor(() => reminders(w.id).length >= 1, { what: `worker ${w.id} given Loom's first reminder`, timeoutMs: 200000 });
    await waitFor(async () => c.promptsOf(w.id).some((p) => p.includes(REMINDER)) && (await c.sessionRow(w.id)).busy === false, { what: `worker ${w.id} through the reminder's own turn`, timeoutMs: 60000 });
    await calm(c, w.id);
    const marker = await idleWorker(c, mgr, "feat(judge): reminder episode marker");
    await waitFor(() => reminders(marker.id).length >= 1, { what: `the later worker ${marker.id} given its first reminder`, timeoutMs: 200000 });
    c.eq("(a) the later worker's first reminder came after the first worker's reminder turn ended, so the first worker's second timer had expired and drew nothing: it was told once", reminders(w.id).length, 1);
    const sent = (await mgr.orch.call("worker_message", { workerSessionId: w.id, message: "carry on with the card" })).data;
    c.check("(setup) the manager's direction is sent", !sent?.error, JSON.stringify(sent));
    await waitFor(() => reminders(w.id).length >= 2, { what: `worker ${w.id} given a second reminder after fresh direction`, timeoutMs: 200000 }).catch(() => null);
    c.eq("(b) fresh manager direction re-opened the episode: the first worker is told a second time and the later worker is not", [reminders(w.id).length, reminders(marker.id).length], [2, 1]);
  }, { own: true }),
];
