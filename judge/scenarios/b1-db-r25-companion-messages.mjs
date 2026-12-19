// B1 DB round 25, the companion chat history (TS test companion-messages, card 0f01f234, sections 1 to 3 through GET /api/companion/messages/:sessionId): rows come back chronological with their author, one companion's rows never appear in another's, a reply is recorded with or without a viewer attached, and a conversation keeps its newest two hundred rows.
// The TS test drives the Db, InAppChannel and CompanionController in process; here the owner is the in-app chat socket, a reply is the companion's own chat_reply call inside a turn (a FAKE:MCP line, which is itself an owner row), and the history is read through the REST route.
// Not asserted: the throwing recorder and the throwing database insert (TS L125 and L186: no route makes either fail), the channel isolation of a second channel (only the in-app channel is written).
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

const lines = (k) => k.chat().then((rows) => rows.map((m) => [m.author, m.text]));
const until = (k, test, what) => waitFor(async () => { const r = await lines(k); return test(r) ? r : null; }, { what, timeoutMs: 45000 }).catch(() => lines(k));
const replyLine = (text) => `FAKE:MCP loom-orchestration chat_reply ${JSON.stringify({ text })}`;
const SLEEPING = "FAKE:SLEEP 20000 hist-a-sleeping";

export default [
  S("db-the-companion-chat-history-is-chronological-isolated-per-session-records-a-reply-with-or-without-a-viewer-and-keeps-the-newest-two-hundred", "two companions' histories list their owner lines and replies in the order they happened with the right author, one never shows the other's rows, a reply is stored once with the owner's chat socket attached and again after it is closed, and 205 owner lines leave the newest 200 in order", ["GET /api/companion/messages/:sessionId", "WS /ws/companion/:sessionId", "chat_reply", "POST /api/companion/provision"], async (c) => {
    const a = await rig(c, []);
    const b = await rig(c, []);
    const cap = await rig(c, []);
    try {
      a.say("hist-a-1");
      await until(a, (r) => r.some(([, t]) => t === "hist-a-1"), "the first owner line of the first companion");
      await a.turn("chat_reply", { text: "hist-a-2" });
      await until(a, (r) => r.some(([, t]) => t === "hist-a-2"), "the reply of the first companion with its owner's socket attached");
      a.say("hist-a-3");
      b.say("hist-b-1");
      const first = await until(a, (r) => r.some(([, t]) => t === "hist-a-3"), "the second owner line of the first companion");
      const second = await until(b, (r) => r.some(([, t]) => t === "hist-b-1"), "the owner line of the second companion");
      c.eq("(1) the first companion's history lists its owner lines and its reply in the order they happened with their authors (TS L78, L79)", first, [["user", "hist-a-1"], ["user", replyLine("hist-a-2")], ["companion", "hist-a-2"], ["user", "hist-a-3"]]);
      c.eq("(1) the second companion's history is only its own line, none of the first's (TS L80 to L86)", second, [["user", "hist-b-1"]]);

      a.say(SLEEPING);
      await waitFor(() => c.eventsOfBoot(c.bootOf(a.sid)).some((e) => e.ev === "sleep-start"), { what: "the first companion's engine holding the sleeping turn", timeoutMs: 45000 });
      await a.close();
      await a.direct("chat_reply", { text: "hist-a-unwatched" });
      const after = await until(a, (r) => r.some(([, t]) => t === "hist-a-unwatched"), "the reply sent after the owner's socket was closed");
      c.eq("(2) a reply is stored exactly once with nobody attached, after the owner's earlier rows (TS L108, L115)", after, [...first, ["user", SLEEPING], ["companion", "hist-a-unwatched"]]);
      c.eq("(1) and the second companion's history did not change", await lines(b), [["user", "hist-b-1"]]);

      for (let i = 0; i < 205; i++) cap.say(`cap-${String(i).padStart(3, "0")}`);
      const full = await until(cap, (r) => r.some(([, t]) => t === "cap-204"), "the last of 205 owner lines");
      c.eq("(3) 205 owner lines leave the newest 200, the oldest five dropped, in order (TS L93 to L95)", full, Array.from({ length: 200 }, (_, i) => ["user", `cap-${String(i + 5).padStart(3, "0")}`]));
    } finally { await Promise.allSettled([a.close(), b.close(), cap.close()]); }
  }),
];
