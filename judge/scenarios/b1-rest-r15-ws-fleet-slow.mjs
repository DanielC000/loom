// B1 WS round 15, a /ws/fleet client that stops reading (TS test ws-fleet-slow-consumer): the daemon closes it instead of buffering every frame, and the other fleet clients keep their feed.
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { rawWs } from "../lib/raw-ws.mjs";
import { own } from "../lib/runner.mjs";

const FRAME_KB = 600;
const FRAMES = 40;
const DRAIN_MS = 20000;

export default [
  own("ws-fleet-closes-a-client-that-stops-reading-and-keeps-serving-the-others", "a /ws/fleet client that stops reading while far more event frames are pushed than the daemon will buffer is torn down once it reads again (any close frame it gets is 1013) and receives only part of what was pushed, a healthy fleet client gets every frame and stays open, and an event pushed after the drop still reaches it", ["WS /ws/fleet", "idle_report"], async (c) => {
    const mgr = await c.manager();
    const healthy = await new Feed(`${c.daemon.wsBase}/ws/fleet`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => healthy.close());
    await healthy.next((x) => x?.t === "hello", { what: "the healthy client's hello" });
    const slow = await rawWs({ port: c.daemon.port, path: "/ws/fleet", protocols: wsProtocols(c.daemon.token) });
    c.onDone(() => slow.destroy());
    await waitFor(() => slow.state.texts.some((t) => t.includes('"hello"')), { what: "the slow client attached (its hello frame)" });
    slow.pause();

    const idle = (detail) => mgr.orch.call("idle_report", { state: "working", detail });
    const isIdle = (tag) => (x) => x?.t === "event" && x.event?.kind === "idle_report" && typeof x.event.detail?.detail === "string" && x.event.detail.detail.startsWith(tag);
    const fill = "x".repeat(FRAME_KB * 1024);
    const from = healthy.mark();
    const tag = c.uniq("flood");
    for (let i = 0; i < FRAMES; i++) await idle(`${tag}-${i}-${fill}`);
    const last = await healthy.next(isIdle(`${tag}-${FRAMES - 1}-`), { from, timeoutMs: 60000, soft: true });
    c.check("(2) the healthy client received the last flood event", last !== undefined, "no last flood event within 60 s");
    const seen = healthy.frames.slice(from).filter(isIdle(tag)).map((x) => x.event.detail.detail.slice(tag.length + 1).split("-")[0]);
    c.eq("(2) the healthy client received every flood event, in order", seen, Array.from({ length: FRAMES }, (_, i) => String(i)));
    c.eq("(2) and it is still open", healthy.closed, null);

    slow.resume();
    const end = await Promise.race([slow.died, new Promise((r) => setTimeout(() => r("still-open"), DRAIN_MS))]);
    c.check("(1) the paused client's connection ends within 20 s of its resuming, before ws's own 30 s close timeout (timing-dependent)", end !== "still-open", String(end));
    c.check("(1) any close frame that did reach it carries 1013 (it queues behind the backlog, so its arrival is not asserted)", slow.state.close === null || slow.state.close.code === 1013, JSON.stringify(slow.state.close));
    const got = slow.state.texts.filter((t) => t.includes(tag)).length;
    c.check("(1) the client's connection ended holding fewer than all the flood frames", got < FRAMES, `${got} of ${FRAMES} flood frames`);

    const after = healthy.mark();
    const tag2 = c.uniq("after");
    await idle(tag2);
    await healthy.expect(c, "(3) an event pushed after the drop still reaches the remaining client", isIdle(tag2), { from: after, timeoutMs: 20000 });
    c.eq("(3) and that client is still open", healthy.closed, null);
  }),
];
