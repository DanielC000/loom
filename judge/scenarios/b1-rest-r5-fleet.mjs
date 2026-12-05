// B1 WS round 5, the Request-inbox change signal on /ws/fleet (TS test ws-fleet-questions-signal): each inbox mutation the REST routes can reach pushes exactly one contentless frame, and a mutation that changes nothing pushes none.
import { Feed } from "../lib/feed.mjs";
import { wsProtocols } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const SETTLE_MS = 1000;

export default [
  own("ws-fleet-questions-signal-is-one-contentless-frame-per-inbox-change-and-none-for-a-no-op", "on /ws/fleet a new Request, a mark-read, an acknowledge, an answer and a dismiss each push exactly one frame that is only {t:questions}, and a repeated mark-read, an unknown acknowledge and dismiss and an empty notice dismiss push none", ["WS /ws/fleet", "POST /api/questions/mark-read", "POST /api/questions/:id/acknowledge", "POST /api/questions/:id/answer", "POST /api/questions/:id/dismiss", "POST /api/questions/dismiss-notices"], async (c) => {
    const mgr = await c.manager();
    const f = await new Feed(`${c.daemon.wsBase}/ws/fleet`, wsProtocols(c.daemon.token)).open();
    await f.next((x) => x?.t === "hello", { what: "hello" });
    c.onDone(() => f.close());
    const ask = async (title) => (await mgr.orch.call("question_ask", { title, body: "SECRET-body", type: "input" })).data.questionId;
    let cursor = f.mark();
    const around = async (action) => {
      const from = cursor;
      const result = await action();
      const tag = c.uniq("sentinel");
      await mgr.orch.call("idle_report", { state: "working", detail: tag });
      const sentinel = await f.next((x) => x?.t === "event" && x.event?.kind === "idle_report" && x.event.detail?.detail === tag, { from, what: "the sentinel event" });
      const end = f.frames.indexOf(sentinel, from);
      cursor = end + 1;
      const between = f.frames.slice(from, end);
      return { result, signals: between.filter((x) => x?.t === "questions") };
    };

    let q1;
    const asked = await around(async () => { q1 = await ask("signal one"); return q1; });
    c.eq("(1) a new Request pushes exactly one frame and it is exactly {t:questions}", asked.signals, [{ t: "questions" }]);
    c.eq("(1) the frame text carries nothing of the row", JSON.stringify(asked.signals).includes(q1) || JSON.stringify(asked.signals).includes("SECRET"), false);

    const read = await around(() => c.api.post("/api/questions/mark-read", { ids: [q1] }));
    c.eq("(2) marking the Request read reports that row's id and pushes one frame", [read.result.status, read.result.json, read.signals], [200, { updated: [q1] }, [{ t: "questions" }]]);
    const reread = await around(() => c.api.post("/api/questions/mark-read", { ids: [q1] }));
    c.eq("(2) marking it read again changes nothing and pushes none", [reread.result.status, reread.result.json, reread.signals], [200, { updated: [] }, []]);

    const ack = await around(() => c.api.post(`/api/questions/${q1}/acknowledge`, { until: new Date(Date.now() + 3600_000).toISOString() }));
    c.eq("(3) acknowledging pushes one frame", [ack.result.status, ack.signals], [200, [{ t: "questions" }]]);
    const ackUnknown = await around(() => c.api.post("/api/questions/no-such-question/acknowledge", { until: null }));
    c.eq("(3) acknowledging an unknown Request is a 404 and pushes none", [ackUnknown.result.status, ackUnknown.result.json, ackUnknown.signals], [404, { error: "question not found" }, []]);

    const answered = await around(() => c.api.post(`/api/questions/${q1}/answer`, { note: "ok" }));
    c.eq("(4) answering pushes one frame", [answered.result.status, answered.signals], [200, [{ t: "questions" }]]);

    const second = await around(() => ask("signal two"));
    const q2 = second.result;
    c.eq("(5) the second Request pushes its own one frame before it is dismissed", second.signals, [{ t: "questions" }]);
    const dismissed = await around(() => c.api.post(`/api/questions/${q2}/dismiss`, {}));
    c.eq("(5) dismissing a pending Request pushes one frame", [dismissed.result.status, dismissed.signals], [200, [{ t: "questions" }]]);
    const dismissUnknown = await around(() => c.api.post("/api/questions/no-such-question/dismiss", {}));
    c.eq("(5) dismissing an unknown Request is a 404 and pushes none", [dismissUnknown.result.status, dismissUnknown.result.json, dismissUnknown.signals], [404, { error: "question not found" }, []]);
    const notices = await around(() => c.api.post("/api/questions/dismiss-notices", { ids: [q1] }));
    c.eq("(5) dismissing notices with an id that is not a notice changes nothing and pushes none", [notices.result.status, notices.result.json, notices.signals], [200, { updated: [] }, []]);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const tail = await around(async () => null);
    c.eq(`(5) a trailing quiet round, after a ${SETTLE_MS} ms settle that bounds how late a frame from the last no-op can be, sees no late frame either`, tail.signals, []);
    const total = f.frames.slice(0, cursor).filter((x) => x?.t === "questions");
    c.eq("(6) from hello to the last sentinel the feed carried exactly six frames, one per Request change (new, mark-read, acknowledge, answer, new, dismiss), all bare {t:questions}", total, Array.from({ length: 6 }, () => ({ t: "questions" })));
  }),
];
