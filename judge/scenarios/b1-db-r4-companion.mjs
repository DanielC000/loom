// B1 DB round 4, companion history (TS test companion-ack-not-recorded): a transport-chrome command ack is delivered live but never stored as a history row.
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("db-companion-command-acks-are-not-history-except-the-new-conversation-marker", "an owner's /status in the in-app chat leaves no companion row in the history, the /new marker is stored as a companion row of the history, and an agent's real reply through chat_reply is stored as before", ["GET /api/companion/messages/:sessionId", "chat_reply", "POST /api/companion/provision"], async (c) => {
    const k = await rig(c, []);
    try {
      k.say("/new");
      const marker = await waitFor(async () => (await k.chat()).find((m) => m.author === "companion" && m.text === "🆕 Started a fresh conversation."), { timeoutMs: 8000, what: "the new-conversation marker in the history" }).catch(() => undefined);
      c.check("the /new marker is stored as a companion row", !!marker, JSON.stringify(await k.chat()));
      k.say("/status");
      const replyText = "a genuine agent reply, not an ack";
      await k.turn("chat_reply", { text: replyText });
      const rows = await waitFor(async () => { const r = await k.chat(); return r.some((m) => m.text === replyText) ? r : null; }, { what: "the real reply in the history" });
      c.eq("the real reply is stored as a companion row", rows.filter((m) => m.text === replyText).map((m) => m.author), ["companion"]);
      c.eq("no companion row holds the /status acknowledgement, said after the marker and before the reply this waits for", rows.filter((m) => m.author === "companion" && /Voice replies/.test(m.text)), []);
    } finally { await k.close(); }
  }),
];
