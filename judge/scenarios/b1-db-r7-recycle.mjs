// B1 DB round 7, what a recycle carries onto the successor (TS tests recycle-carries-wake-targets, manager-recycle-cap-queue-reparent, cut-base-sha-recycle-carry,
// platform-lead-question-recycle-survival, peer-message-recycle-inheritance, carry-pending-to-successor-dropped-fields).
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";
import { orchOf, sessionsOf, successorOf } from "../lib/recycle.mjs";
import { own } from "../lib/runner.mjs";

const SHA = /^[0-9a-f]{40}$/;
const eventsOf = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;

/** A poll job, an event trigger and a webhook endpoint that all target one session. */
async function targetsOf(c, conn, sessionId) {
  const poll = (await c.api.post("/api/poll-jobs", { connectionId: conn.id, path: "/items", intervalMs: 3600000, mode: "wake", sessionId })).json;
  const trig = (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake", targetSessionId: sessionId })).json;
  const hook = (await c.api.post("/api/webhook-endpoints", { name: c.uniq("hook"), sourceType: "generic", secret: "hook-secret-1234567890", mode: "wake", targetSessionId: sessionId })).json;
  return { pollId: poll.id, trigId: trig.id, hookId: hook.id };
}
async function targetsNow(c, t) {
  const poll = (await c.api.get("/api/poll-jobs")).json.find((x) => x.id === t.pollId);
  const trig = (await c.api.get("/api/event-triggers")).json.find((x) => x.id === t.trigId);
  const hook = (await c.api.get("/api/webhook-endpoints")).json.find((x) => x.id === t.hookId);
  return { poll: poll?.sessionId, trigger: trig?.targetSessionId, webhook: hook?.targetSessionId };
}
const connection = async (c) => (await c.api.post("/api/connections", { name: c.uniq("recycle"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json;

/** Insert a stored queued message for a recipient through a second writer on the judge-owned DB. */
function plantQueued(c, recipientId, detail) {
  const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, kind, detail_json) VALUES (?, ?, ?, ?, 'session_message_queued', ?)")
      .run(`planted-${detail.msgId}`, "2026-01-01T00:00:00.000Z", recipientId, recipientId, JSON.stringify(detail));
  } finally { db.close(); }
}

export default [
  own("db-a-manager-recycle-moves-its-wake-targets-and-its-cap-queued-spawn-onto-the-successor", "a poll job, an event trigger and a webhook endpoint that target a manager, and a spawn queued behind the worker cap, follow the manager to its successor on a recycle: the targets name the successor, the queued spawn is listed for the successor only and starts as a worker of the successor once the slot frees", ["recycle_me", "worker_spawn", "worker_list", "GET /api/poll-jobs", "GET /api/event-triggers", "GET /api/webhook-endpoints"], async (c) => {
    const p = await c.project(c.uniq("mr"), { config: { orchestration: { maxConcurrentWorkers: 1 } } });
    const mgr = await c.manager(p);
    const conn = await connection(c);
    const t = await targetsOf(c, conn, mgr.sess.id);
    c.eq("(setup) the manager is the target of a poll job, a trigger and a webhook", await targetsNow(c, t), { poll: mgr.sess.id, trigger: mgr.sess.id, webhook: mgr.sess.id });
    const a = await c.worker(mgr, { title: "feat(judge): holds the only slot" });
    await c.idle(a.id);
    const taskB = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): queued behind the cap", body: "b" })).json;
    const agentB = await c.agent(p.id, c.uniq("dev"));
    const rej = (await mgr.orch.call("worker_spawn", { taskId: taskB.id, agentId: agentB.id, kickoffPrompt: "GO B" })).data;
    c.check("(setup) the second spawn is refused at the cap and recorded as queued", rej.capQueued?.taskId === taskB.id && typeof rej.capQueued?.opId === "string", JSON.stringify(rej).slice(0, 300));
    const queuedIn = async (orch) => ((await orch.call("worker_list")).data ?? []).filter((w) => w.capQueued || w.taskId === taskB.id && w.processState === undefined);

    const before = (await queuedIn(mgr.orch)).length;
    const recycled = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: one spawn is queued behind the cap" })).data;
    c.check("the manager recycles", !recycled.error, JSON.stringify(recycled).slice(0, 300));
    const next = await successorOf(c, mgr.sess.id);
    const nextOrch = await orchOf(c, next.id);
    c.eq("the poll job, the trigger and the webhook now target the successor", await targetsNow(c, t), { poll: next.id, trigger: next.id, webhook: next.id });
    const listed = (await nextOrch.call("worker_list")).data;
    c.check("(setup) the predecessor listed the queued spawn before the recycle", before >= 1, `before=${before}`);
    c.eq("the successor lists worker A as its own and the queued spawn for task B", [listed.some((w) => w.workerSessionId === a.id), listed.some((w) => w.taskId === taskB.id)], [true, true]);
    const stopped = (await nextOrch.call("worker_stop", { workerSessionId: a.id })).data;
    c.check("the successor stops worker A, freeing the slot", stopped.stopped === true, JSON.stringify(stopped).slice(0, 200));
    const started = await waitFor(async () => (await sessionsOf(c)).find((s) => s.taskId === taskB.id && s.processState === "live"), { what: "the queued spawn starting", timeoutMs: 40000 }).catch(() => null);
    c.eq("the queued spawn starts as a live worker of the successor, not of the predecessor", [started?.role, started?.parentSessionId], ["worker", next.id]);
    c.eq("no queued placeholder is left in the successor's list", (await queuedIn(nextOrch)).length, 0);
    if (started) await waitFor(() => c.bootOf(started.id), { what: "the started worker's engine boot" });
    for (const w of ((await nextOrch.call("worker_list")).data ?? []).filter((x) => x.processState === "live")) await nextOrch.call("worker_stop", { workerSessionId: w.workerSessionId });
  }),

  own("db-a-worker-recycle-moves-its-wake-targets-and-keeps-its-cut-base", "a poll job, an event trigger and a webhook endpoint that target a worker follow it to its recycle successor, the successor carries the predecessor's recorded cut base, and a successor of a worker whose cut base is null keeps it null", ["worker_recycle", "GET /api/sessions", "GET /api/poll-jobs", "GET /api/event-triggers", "GET /api/webhook-endpoints"], async (c) => {
    const mgr = await c.manager();
    const conn = await connection(c);
    const w = await c.worker(mgr, { title: "feat(judge): recycled twice" });
    await c.idle(w.id);
    const cut = (await c.sessionRow(w.id)).cutBaseSha;
    c.check("(setup) the worker records a cut base", SHA.test(cut ?? ""), String(cut));
    const t = await targetsOf(c, conn, w.id);
    const first = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on" })).data;
    const bId = first.newWorkerSessionId;
    c.check("the worker is recycled into a successor", typeof bId === "string", JSON.stringify(first).slice(0, 300));
    await waitFor(() => c.bootOf(bId), { what: "the successor's engine boot" });
    c.eq("the poll job, the trigger and the webhook now target the successor", await targetsNow(c, t), { poll: bId, trigger: bId, webhook: bId });
    c.eq("the successor carries the predecessor's cut base, in its stored row too", [(await c.sessionRow(bId)).cutBaseSha], [cut]);

    await c.idle(bId);
    const live = await c.api.post(`/api/sessions/${bId}/resume`, {});
    c.eq("a resume of the live successor answers the same row and leaves its cut base alone", [live.status, live.json?.id, live.json?.cutBaseSha, (await c.sessionRow(bId)).cutBaseSha], [200, bId, cut, cut]);
    const bootsB = c.bootCount(bId);
    await rebootManager(c, mgr, (db) => { db.prepare("UPDATE sessions SET cut_base_sha = NULL WHERE id = ?").run(bId); });
    await c.bootAfter(bId, bootsB, { timeoutMs: 60000 });
    const edited = await c.sessionRow(bId);
    c.eq("(setup) the successor's row exists and its cut base reads null after the edit", [!!edited, edited?.cutBaseSha ?? null], [true, null]);
    const second = (await mgr.orch.call("worker_recycle", { workerSessionId: bId, handoffSummary: "carry on again" })).data;
    const cId = second.newWorkerSessionId;
    c.check("(setup) the worker with no cut base is recycled", typeof cId === "string", JSON.stringify(second).slice(0, 300));
    const third = await c.sessionRow(cId);
    c.eq("its successor's row exists and its cut base is null too, never a value made up", [!!third, third?.cutBaseSha ?? null], [true, null]);
    if (cId) { await waitFor(() => c.bootOf(cId), { what: "the second successor's engine boot" }); await mgr.orch.call("worker_stop", { workerSessionId: cId }); }
  }),

  own("db-a-platform-lead-recycle-keeps-its-question-and-wake-targets-with-the-successor", "a pending question a Platform Lead asked, and the poll job, event trigger and webhook endpoint that target it, follow the Lead to its recycle successor and the question stays pending", ["recycle_me (platform)", "question_ask (platform)", "GET /api/questions/:id"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const pred = await c.session(home.agents[0].id, "platform");
    const lead = c.mcp(pred, "loom-platform");
    await lead.init();
    const conn = await connection(c);
    const t = await targetsOf(c, conn, pred.id);
    const ask = (await lead.call("question_ask", { title: "Authorize the rollout?", body: "judge question", options: ["yes", "no"] })).data;
    c.check("(setup) the Lead asks a question", typeof ask.questionId === "string", JSON.stringify(ask).slice(0, 300));
    const q = async () => (await c.api.get(`/api/questions/${ask.questionId}`)).json;
    c.eq("(setup) it is pending and belongs to the Lead", [(await q()).state, (await q()).sessionId], ["pending", pred.id]);
    const recycled = (await lead.call("recycle_me", { continuationPrompt: "HANDOFF: one owner question is outstanding" })).data;
    const succId = recycled.newPlatformSessionId;
    c.check("the Lead recycles", typeof succId === "string", JSON.stringify(recycled).slice(0, 300));
    const now = await q();
    c.eq("the question now belongs to the successor and is still pending", [now.sessionId, now.state], [succId, "pending"]);
    c.eq("the poll job, the trigger and the webhook now target the successor", await targetsNow(c, t), { poll: succId, trigger: succId, webhook: succId });
  }),

  own("db-a-peer-message-held-for-a-recycled-manager-reaches-the-successor-labelled-as-inherited", "a peer message held for a busy manager that recycles before reading it is stored again for the successor with the sender unchanged, led by an inherited-by-recycle label naming the predecessor with the original peer frame intact behind it, while a plain manager direction held for a recycled worker is carried without any label", ["peer_message", "recycle_me", "worker_message", "worker_recycle", "GET /api/orchestration/events"], async (c) => {
    const a = await c.manager();
    const b = await c.manager();
    c.status("(setup) the owner links the two projects", await c.api.post("/api/project-links", { projectA: a.p.id, projectB: b.p.id }), 201);
    const aOrch = c.mcp(a.sess, "loom-orchestration"); await aOrch.init();
    const bOrch = c.mcp(b.sess, "loom-orchestration"); await bOrch.init();
    await c.idle(b.sess.id);
    c.status("(setup) the peer's manager is told to sleep", await c.api.post(`/api/sessions/${b.sess.id}/input`, { text: "FAKE:SLEEP 30000" }), 200);
    await waitFor(async () => (await c.sessionRow(b.sess.id)).busy === true, { what: "the peer's manager busy" });
    const sent = (await aOrch.call("peer_message", { targetProjectId: b.p.id, text: "farewell: closing out this thread" })).data;
    c.eq("(setup) the message is held for the busy manager", sent.deliveryStatus, "queued");
    const stored = async (recipient) => (await eventsOf(c, "session_message_queued")).filter((e) => e.workerSessionId === recipient && typeof e.detail?.text === "string" && e.detail.text.includes("farewell: closing out this thread"));
    const frame = `[loom:from-manager · ${a.p.name} · projectId:${a.p.id} · sessionId:${a.sess.id}`;
    const pre = await stored(b.sess.id);
    c.eq("(setup) the stored message carries the original peer frame and no label", [pre.length, pre[0]?.detail?.text?.startsWith(frame), pre[0]?.detail?.text?.includes("inherited-by-recycle")], [1, true, false]);

    const recycled = (await bOrch.call("recycle_me", { continuationPrompt: "successor: nothing else in flight" })).data;
    c.check("the peer's manager recycles", !recycled.error, JSON.stringify(recycled).slice(0, 300));
    const next = await successorOf(c, b.sess.id);
    await waitFor(async () => (await stored(next.id)).length > 0, { what: "the message stored again for the successor", timeoutMs: 30000 }).catch(() => null);
    const again = await stored(next.id);
    const label = `[loom:inherited-by-recycle · predecessor:${b.sess.id.slice(0, 8)}]\n`;
    c.eq("the successor's copy starts with the inherited label naming the predecessor and keeps the sender", [again.length, again[0]?.detail?.text?.startsWith(label), again[0]?.detail?.sender], [1, true, a.sess.id]);
    c.check("the original peer frame and text survive intact behind the label", again[0]?.detail?.text?.includes(`${frame} · last-inbound-this-session:none · last-inbound-project:none]\nfarewell: closing out this thread`), String(again[0]?.detail?.text).slice(0, 300));
    const superseded = (await eventsOf(c, "session_message_delivered")).filter((e) => e.detail?.msgId === pre[0]?.detail?.msgId);
    c.eq("the predecessor's stored copy is marked delivered as superseded", [superseded.length, superseded[0]?.detail?.reason], [1, "superseded"]);
    await waitFor(() => c.promptsOf(next.id).some((x) => x.includes("farewell: closing out this thread")), { what: "the message reaching the successor", timeoutMs: 40000 }).catch(() => null);
    const got = c.promptsOf(next.id).filter((x) => x.includes("farewell: closing out this thread"));
    c.eq("the successor's engine receives it once, with the label", [got.length, got[0]?.includes("[loom:inherited-by-recycle · predecessor:")], [1, true]);

    const nextOrch = await orchOf(c, next.id);
    const w = await c.worker({ p: b.p, orch: nextOrch }, { title: "feat(judge): direction carried" });
    await c.idle(w.id);
    c.status("(setup) the worker is told to sleep", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 30000" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id)).busy === true, { what: "the worker busy" });
    const dir =(await nextOrch.call("worker_message", { workerSessionId: w.id, message: "build the widget please" })).data;
    c.check("(setup) the successor's direction to the busy worker is held", dir.delivered === false || dir.deliveryStatus === "queued" || dir.queued === true, JSON.stringify(dir).slice(0, 300));
    const heldDirection = async (recipient) => (await eventsOf(c, "session_message_queued")).filter((e) => e.workerSessionId === recipient && typeof e.detail?.text === "string" && e.detail.text.includes("build the widget please"));
    c.eq("(setup) a stored direction names the worker", (await heldDirection(w.id)).length, 1);
    const wr = (await nextOrch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "continue the widget" })).data;
    const wNext = wr.newWorkerSessionId;
    c.check("the worker recycles", typeof wNext === "string", JSON.stringify(wr).slice(0, 300));
    await waitFor(async () => (await heldDirection(wNext)).length > 0, { what: "the direction stored again for the worker's successor", timeoutMs: 30000 }).catch(() => null);
    const carried = await heldDirection(wNext);
    c.eq("the worker's successor holds the direction without an inherited label", [carried.length, carried[0]?.detail?.text?.includes("inherited-by-recycle"), carried[0]?.detail?.text?.includes("build the widget please")], [1, false, true]);
  }),

  own("db-a-held-warning-message-keeps-its-kind-and-its-give-up-lineage-across-a-manager-recycle", "a stored warning-kind message of a manager that recycles before it is delivered is stored again for the successor still of kind warning, with its root message id and its give-up chain depth carried as they were, and the old copy is marked delivered as superseded", ["recycle_me", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const msgId = `planted-${c.uniq("m")}`;
    plantQueued(c, mgr.sess.id, { msgId, text: "[loom:idle] a stored warning", sender: "system", kind: "warning", rootMsgId: "root-planted", chainDepth: 2 });
    const stored = async (recipient) => (await eventsOf(c, "session_message_queued")).filter((e) => e.workerSessionId === recipient && e.detail?.msgId !== msgId && typeof e.detail?.text === "string" && e.detail.text.includes("a stored warning"));
    const recycled = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: carry the stored warning" })).data;
    c.check("the manager recycles", !recycled.error, JSON.stringify(recycled).slice(0, 300));
    const next = await successorOf(c, mgr.sess.id);
    await waitFor(async () => (await stored(next.id)).length > 0, { what: "the warning stored again for the successor", timeoutMs: 30000 }).catch(() => null);
    const again = await stored(next.id);
    c.eq("the successor holds one copy, still warning-kind, with its root id and chain depth as planted", [again.length, again[0]?.detail?.kind, again[0]?.detail?.rootMsgId, again[0]?.detail?.chainDepth], [1, "warning", "root-planted", 2]);
    const delivered = (await eventsOf(c, "session_message_delivered")).filter((e) => e.detail?.msgId === msgId);
    c.eq("the old copy is marked delivered as superseded", [delivered.length, delivered[0]?.detail?.reason], [1, "superseded"]);
  }),
];
