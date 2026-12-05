// /ws/fleet live pushes the web e2e suite leans on: orchestration events, the contentless requests signal, status, and the REST rows a reconnect resyncs from.
import { S, own } from "../lib/runner.mjs";
import { Feed } from "../lib/feed.mjs";
import { wsProtocols } from "../lib/client.mjs";

const openFleet = async (c) => {
  const f = await new Feed(`${c.daemon.wsBase}/ws/fleet`, wsProtocols(c.daemon.token)).open();
  await f.next((x) => x?.t === "hello", { what: "hello" });
  c.onDone(() => f.close());
  return f;
};
const ask = async (mgr, title) => (await mgr.orch.call("question_ask", { title, body: "b", type: "input" })).data.questionId;
const events = async (c, managerId) => (await c.api.get(`/api/orchestration/events?managerId=${managerId}`)).json;

export default [
  S("e2e-fleet-event-push-and-resync", "/ws/fleet pushes each orchestration event as it is appended, the frame equals the REST row, and a reconnect resyncs missed events from REST", ["WS /ws/fleet", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const mid = mgr.sess.id;
    const f = await openFleet(c);
    c.eq("the first frame is hello v1", f.frames[0], { t: "hello", v: 1 });

    const m1 = f.mark();
    const q1 = await ask(mgr, "first live ask");
    const frame = await f.expect(c, "live question_asked event", (x) => x?.t === "event" && x.event?.kind === "question_asked" && x.event.detail?.questionId === q1, { from: m1 });
    c.eq("managerId repeats the event's manager", [frame.managerId, frame.event?.managerSessionId], [mid, mid]);
    const row = (await events(c, mid)).find((e) => e.id === frame.event?.id);
    c.check("the row exists on REST", !!row, "no REST row for the pushed event");
    c.eq("the pushed event IS the REST row (no seq, nothing added)", frame.event, row);
    c.check("pushed event carries no seq", !("seq" in frame.event), JSON.stringify(Object.keys(frame.event)));

    f.close();
    await f.untilClosed();
    const q2 = await ask(mgr, "asked while the socket was down");
    const missed = (await events(c, mid)).filter((e) => e.kind === "question_asked").map((e) => e.detail.questionId);
    c.eq("REST has both asks in append order for the resync", missed, [q1, q2]);

    const f2 = await openFleet(c);
    const m2 = f2.mark();
    const q3 = await ask(mgr, "after reconnect");
    const live = await f2.expect(c, "event pushed after reconnect", (x) => x?.t === "event" && x.event?.detail?.questionId === q3, { from: m2 });
    c.eq("live push resumes on the new socket", live.event?.kind, "question_asked");
    c.check("a reconnect gets no replay of the event missed while down (checked after a later live event proved the stream flowing)", !f2.frames.some((x) => x?.t === "event" && x.event?.detail?.questionId === q2), JSON.stringify(f2.frames.filter((x) => x?.t === "event").map((x) => x.event.detail?.questionId)));
    c.check("the frame arrived after the cursor, not from before it", f2.frames.indexOf(live) >= m2, "frame index before the cursor");

    const filtered = await c.api.get(`/api/orchestration/events?kinds=question_asked`);
    c.status("kinds filter", filtered, 200);
    c.check("kinds filter returns only that kind and includes this manager's asks", filtered.json.every((e) => e.kind === "question_asked") && [q1, q2, q3].every((q) => filtered.json.some((e) => e.detail.questionId === q)), JSON.stringify(filtered.json).slice(0, 200));
    c.status("an unknown kind is refused", await c.api.get(`/api/orchestration/events?kinds=question_asked,nope`), 400);
    c.eq("no managerId and no kinds returns nothing", (await c.api.get("/api/orchestration/events")).json, []);
  }),

  own("e2e-fleet-requests-signal-push", "/ws/fleet pushes a contentless {t:questions} frame on a new Request and again when it is answered", ["WS /ws/fleet", "GET /api/questions"], async (c) => {
    const mgr = await c.manager();
    const f = await openFleet(c);
    const m1 = f.mark();
    const q = await ask(mgr, "signal ask");
    const sig = await f.expect(c, "questions frame after the ask", (x) => x?.t === "questions", { from: m1 });
    c.eq("the signal carries no content at all", Object.keys(sig), ["t"]);
    const listed = (await c.api.get("/api/questions")).json;
    c.check("REST (the source of truth) lists the new Request", JSON.stringify(listed).includes(q), "ask not listed");
    const m2 = f.mark();
    c.status("the human answers", await c.api.post(`/api/questions/${q}/answer`, { note: "ok" }), 200);
    const sig2 = await f.expect(c, "questions frame after the answer", (x) => x?.t === "questions", { from: m2 });
    c.eq("a second contentless signal after the answer", Object.keys(sig2), ["t"]);
    c.check("it is a distinct frame after the first", f.frames.indexOf(sig2) >= m2, "reused an earlier frame");
  }),

  own("e2e-fleet-status-push", "/ws/fleet pushes a status frame on each pause/resume that equals GET /api/orchestration/status", ["WS /ws/fleet", "POST /api/orchestration/pause", "POST /api/orchestration/resume", "GET /api/orchestration/status"], async (c) => {
    const scope = c.uniq("judge-scope");
    c.onDone(async () => { await c.api.post("/api/orchestration/resume", { scope }); });
    const f = await openFleet(c);
    const m1 = f.mark();
    const paused = await c.api.post("/api/orchestration/pause", { scope });
    c.status("pause a scope", paused, 200);
    const st1 = await f.expect(c, "status frame naming the paused scope", (x) => x?.t === "status" && x.pausedScopes?.includes(scope), { from: m1 });
    c.eq("the frame equals the REST status", { pausedScopes: st1.pausedScopes, schedulerEnabled: st1.schedulerEnabled }, (await c.api.get("/api/orchestration/status")).json);
    c.eq("scheduler is off on this host and the frame says so", st1.schedulerEnabled, false);
    const m2 = f.mark();
    c.status("resume the scope", await c.api.post("/api/orchestration/resume", { scope }), 200);
    const st2 = await f.expect(c, "status frame without the scope", (x) => x?.t === "status" && !x.pausedScopes.includes(scope), { from: m2 });
    c.check("the resumed frame arrived after the resume, and the scope is gone from REST too", f.frames.indexOf(st2) >= m2 && !(await c.api.get("/api/orchestration/status")).json.pausedScopes.includes(scope), JSON.stringify(st2));
  }),
];
