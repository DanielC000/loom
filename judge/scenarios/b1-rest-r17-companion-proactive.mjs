// B1 REST/WS round 17, the proactive tag on a companion's in-app reply (TS test companion-proactive-tagging, legs (a) L110-L115 and (b) L139-L143 over the in-app channel): a reply the companion gives inside a heartbeat turn the daemon started
// itself is pushed as a chat frame carrying proactive:true and is recorded with proactive:true, while a reply to the owner's own line carries no proactive key and is recorded with proactive:false.
// The heartbeat prompt is the judge's own FAKE:MCP chat_reply line (the fake engine accepts the daemon's `[loom:heartbeat] ` frame tag in front of it only under JUDGE_FAKE_FRAMED_MCP=1, a fixture opt-in).
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

const reply = (text) => `FAKE:MCP loom-orchestration chat_reply ${JSON.stringify({ text })}`;

export default [
  S("ws-companion-reply-in-a-daemon-started-heartbeat-turn-is-tagged-proactive-in-the-frame-and-the-history-and-an-owner-turn-reply-is-not", "an in-app reply given inside a heartbeat turn is a chat frame with proactive true and a history row with proactive true, and a reply to the owner's own line has no proactive key in its frame and proactive false in its row", ["PUT /api/companion/config/:sessionId", "WS /ws/companion/:sessionId", "GET /api/companion/messages/:sessionId"], async (c) => {
    const R = await rig(c);
    const sid = R.sid;
    await waitFor(async () => (await c.sessionRow(sid))?.busy === false, { what: "the companion idle after its kickoff turn" });
    const viewer = await new Feed(`${c.daemon.wsBase}/ws/companion/${sid}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => viewer.close());
    const textFrame = (text) => (f) => f?.type === "chat" && f.text === text;
    const rowOf = async (text) => (await R.chat()).filter((m) => m.author === "companion" && m.text === text).map((m) => m.proactive);

    const from = viewer.mark();
    viewer.send({ type: "chat", text: reply("an ordinary reply") });
    const ordinary = await viewer.next(textFrame("an ordinary reply"), { from, timeoutMs: 45000, what: "the reply to the owner's line" });
    c.eq("(b) the frame of a reply to the owner's own line has no proactive key at all", "proactive" in ordinary, false);
    c.eq("(b) it is recorded once, with proactive false", await rowOf("an ordinary reply"), [false]);

    const fromHeartbeat = viewer.mark();
    const cfg = await c.api.put(`/api/companion/config/${sid}`, { heartbeatIntervalMinutes: 1, heartbeatPrompt: reply("a heartbeat reply") });
    c.status("(a setup) the heartbeat cadence and prompt are stored", cfg, 200);
    const beat = await viewer.next(textFrame("a heartbeat reply"), { from: fromHeartbeat, timeoutMs: 150000, what: "the reply inside the first heartbeat turn" });
    c.eq("(a) the frame of a reply given inside the heartbeat turn carries proactive true", beat.proactive, true);
    c.eq("(a) it is recorded once, with proactive true", await rowOf("a heartbeat reply"), [true]);
  }, { own: true, env: { JUDGE_FAKE_FRAMED_MCP: "1" } }),
];
