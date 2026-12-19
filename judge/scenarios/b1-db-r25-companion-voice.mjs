// B1 DB round 25, the companion's voice preference commands (TS test companion-voice, sections 2, 4, 5 and 6 through the in-app chat): the owner's /lang and /voice in the chat socket write the per-route preference rows the human-only read lists, a partial write keeps the other field, a malformed command only answers a usage line, and an unknown /word is still an ordinary turn.
// The TS test drives ChatGateway with fake adapters; here the owner is a chat socket of its own that keeps every frame and the commands go through the real in-app channel. The gateway dispatches each message without waiting for the previous one, so the judge sends one command, waits for its acknowledgement frame, and only then sends the next; each batch ends with /whoami, and the acknowledgements of a batch are compared as one list in the order they were awaited.
// Not asserted: the parseCommand unit cases, the group-route gating and the per-sender rows (a group binding needs a channel the judge cannot hold), the Telegram command menu and the voice-reply delivery itself.
import { waitFor, wsCollect, wsProtocols } from "../lib/client.mjs";
import { typedLinesOf } from "../lib/engine-events.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "/frobnicate now";

async function owner(c, sid) {
  const frames = [];
  let socket;
  const open = wsCollect(`${c.daemon.wsBase}/ws/companion/${sid}`, { protocols: wsProtocols(c.daemon.token), timeoutMs: 170000, onOpen: (ws) => { socket = ws; ws.addEventListener("message", (ev) => { try { frames.push(JSON.parse(ev.data)); } catch { /* binary */ } }); } });
  await waitFor(() => socket, { what: "the owner's chat socket" });
  const say = (text) => socket.send(JSON.stringify({ type: "chat", text }));
  const chatTexts = () => frames.filter((f) => f.type === "chat" && typeof f.text === "string").map((f) => f.text);
  let mark = 0;
  /** Sends the commands, then /whoami, waits for the /whoami answer and returns every chat frame text that arrived for the batch, the marker last. */
  const batch = async (...lines) => {
    for (const l of [...lines, "/whoami"]) {
      if (l === UNKNOWN) { say(l); continue; }
      const before = chatTexts().length;
      say(l);
      await waitFor(() => chatTexts().length > before, { what: `the acknowledgement of ${l}`, timeoutMs: 30000 });
    }
    const got = chatTexts().slice(mark);
    mark = chatTexts().length;
    return got;
  };
  return { frames, say, batch, close: async () => { socket.close(); await open; } };
}

const prefsOf = (c, sid) => c.api.get(`/api/companion/voice-prefs/${sid}`);
const shape = (p) => ({ channel: p.channel, chatId: p.chatId, senderId: p.senderId, sttLang: p.sttLang, ttsLang: p.ttsLang, ttsVoice: p.ttsVoice, voiceReplies: p.voiceReplies });

export default [
  S("db-companion-lang-and-voice-commands-write-the-per-route-preference-row-keep-each-others-field-and-answer-a-usage-line-when-malformed", "the owner's /lang and /voice in the in-app chat answer an acknowledgement and write one preference row that the read route lists, a later command keeps the other field, a malformed command answers its usage line and writes nothing, and an unknown /word is still sent to the companion as a turn", ["WS /ws/companion/:sessionId", "GET /api/companion/voice-prefs/:sessionId", "GET /api/companion/messages/:sessionId", "POST /api/companion/provision"], async (c) => {
    const k = await rig(c, []);
    const o = await owner(c, k.sid);
    const who = `🪪 Channel: in-app\nChat: ${k.sid}`;
    const row = (sttLang, voiceReplies) => [{ channel: "in-app", chatId: k.sid, senderId: null, sttLang, ttsLang: sttLang, ttsVoice: null, voiceReplies }];
    try {
      const empty = await prefsOf(c, k.sid);
      c.eq("(premise) a new companion has no preference row (TS L256 default-unset)", [empty.status, empty.json], [200, { prefs: [] }]);

      const first = await o.batch("/lang pt-br");
      c.eq("(2) /lang pt-br is answered with the normalized code (TS L106 to L109 and L129)", first, ["✅ Language set to pt-BR.", who]);
      const afterLang = await prefsOf(c, k.sid);
      c.eq("(2) and writes one row for the in-app route with both languages and voice replies off (TS L109)", [afterLang.status, afterLang.json.prefs.map(shape)], [200, row("pt-BR", "off")]);

      const second = await o.batch("/voice on");
      c.eq("(2) /voice on is answered as turned on (TS L113 and L114)", second, ["✅ Voice replies turned on.", who]);
      c.eq("(2) /voice on keeps the language the earlier /lang wrote, a partial write (TS L115 and L260)", (await prefsOf(c, k.sid)).json.prefs.map(shape), row("pt-BR", "on"));

      const third = await o.batch("/lang EN");
      c.eq("(2) a later /lang is answered and replaces both languages, keeps voice replies on and leaves one row (TS L106 to L109 and L129)", [third, (await prefsOf(c, k.sid)).json.prefs.map(shape)], [["✅ Language set to en.", who], row("en", "on")]);

      const bad = await o.batch("/voice maybe", "/lang", "/lang english");
      c.eq("(2) a malformed /voice or /lang answers its usage line each and leaves the row as it was (TS L134, L137 and L140)", [bad, (await prefsOf(c, k.sid)).json.prefs.map(shape)], [["Usage: /voice on|off|auto", "Usage: /lang <code> — e.g. /lang en, /lang pt-BR", "Usage: /lang <code> — e.g. /lang en, /lang pt-BR", who], row("en", "on")]);

      const auto = await o.batch("/voice auto");
      c.eq("(2) /voice auto is answered with its own message and persists the mode without clobbering the language (TS L121 to L123)", [auto, (await prefsOf(c, k.sid)).json.prefs.map(shape)], [["✅ Voice replies set to auto — I'll decide when to speak.", who], row("en", "auto")]);

      const off = await o.batch("/voice off");
      c.eq("(2) /voice off is the last write: voice replies off, the language kept, one row", [off, (await prefsOf(c, k.sid)).json.prefs.map(shape)], [["✅ Voice replies turned off.", who], row("en", "off")]);

      const unknown = await o.batch(UNKNOWN);
      c.eq("(4) an unknown /word is not answered as a command (TS L144 and L145)", unknown, [who]);
      const typed = await waitFor(() => { const l = typedLinesOf(c.eventsOfBoot(c.bootOf(k.sid))).filter((x) => /frobnicate/i.test(x)); return l.length ? l : null; }, { what: "the companion's engine typed the unknown command", timeoutMs: 30000 }).catch(() => []);
      c.eq("(4) the companion's engine was typed the line whole and unchanged, once (TS L145: submitted verbatim)", typed, [UNKNOWN]);
      const history = await waitFor(async () => { const r = (await k.chat()).map((m) => [m.author, m.text]); return r.some(([a, t]) => a === "user" && t === UNKNOWN) ? r : null; }, { what: "the unknown command recorded as an owner line", timeoutMs: 30000 }).catch(async () => (await k.chat()).map((m) => [m.author, m.text]));
      c.eq("(4) and it is recorded as the only owner line of the history, while no recognized command became one", history.filter(([a]) => a === "user").map(([, t]) => t), [UNKNOWN]);
      c.eq("(2) and no preference row changed", (await prefsOf(c, k.sid)).json.prefs.map(shape), row("en", "off"));

      const missing = await prefsOf(c, "no-such-session");
      c.eq("(6) the read route refuses an unknown session with a 404 and an error body (TS L326)", [missing.status, typeof missing.json?.error], [404, "string"]);
    } finally { await o.close(); await k.close(); }
  }),
];
