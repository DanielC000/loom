// B1 pty round 14 (TS tests companion-refresh-persona and companion-persona-reinject): the owner's /refresh and /new in the in-app chat re-type the companion's persona, and only /new clears the conversation first.
// The owner is a chat socket of its own that keeps every frame it is sent. The persona is a multi-line paste, which the fake engine logs one line at a time, so the daemon's typing is read from the engine's stdin bytes: with the paste markers and carriage returns taken out (a Windows ConPTY may add or drop them), the bytes typed after the command are exactly what the daemon wrote for it.
// The reinject is the persona's first 200 characters behind the daemon's persona-reinject tag. The conversation's history is read from the history route and the frames from the socket, so a persona that was stored or shown would be found in either.
import { waitFor, wsCollect, wsProtocols } from "../lib/client.mjs";
import { rig, waitTyped } from "../lib/companion.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:persona-reinject] ";
const MARK = "# Loom Companion";
const HEAD_LEN = 200;
const escaped = (s) => JSON.stringify(s).slice(1, -1);
const typedOf = (c, sid) => rawInputOf(c.eventsOfBoot(c.bootOf(sid))).replaceAll(/\x1b\[20[01]~/g, "").replaceAll("\r", "");

async function owner(c, k) {
  const frames = [];
  let socket;
  const open = wsCollect(`${c.daemon.wsBase}/ws/companion/${k.sid}`, { protocols: wsProtocols(c.daemon.token), timeoutMs: 170000, onOpen: (ws) => { socket = ws; ws.addEventListener("message", (ev) => { try { frames.push(JSON.parse(ev.data)); } catch { /* binary */ } }); } });
  await waitFor(() => socket, { what: "the owner's chat socket" });
  return { frames, say: (text) => socket.send(JSON.stringify({ type: "chat", text })), close: async () => { socket.close(); await open; } };
}

/** A companion with one owner exchange behind it: the head of the persona it was typed first, what was typed so far and the history. */
async function settled(c, k, o) {
  await waitFor(() => { const t = typedOf(c, k.sid); const at = t.indexOf(MARK); return at >= 0 && t.length >= at + HEAD_LEN; }, { what: "the head of the companion's persona typed into the engine" });
  const typed = typedOf(c, k.sid);
  const head = typed.slice(typed.indexOf(MARK), typed.indexOf(MARK) + HEAD_LEN);
  c.check("(setup) the persona's head is a real brief naming the companion", head.length === HEAD_LEN && head.includes("Your name is"), head);
  o.say("hello before the command");
  await waitTyped(c, k.sid, () => typedOf(c, k.sid).includes("hello before the command"), "the owner's line typed into the engine");
  await waitFor(async () => (await c.sessionRow(k.sid)).busy === false, { what: "the companion's turn ended" });
  const history = (await k.chat()).map((m) => [m.author, m.text]);
  c.check("(setup) the owner's line is in the history", history.some(([a, t]) => a === "user" && t === "hello before the command"), JSON.stringify(history));
  return { head, history, seen: typedOf(c, k.sid).length };
}
const afterCommand = async (c, k, seen, head) => {
  await waitFor(() => typedOf(c, k.sid).slice(seen).includes(`${TAG}${head}`), { what: "the persona typed again behind the reinject tag", timeoutMs: 30000 }).catch(() => null);
  return typedOf(c, k.sid).slice(seen);
};
/** A second reinject is typed only after the first turn's Stop, so the count is read again once a later owner line has been typed and its turn has ended. */
const reinjectsAfterLaterLine = async (c, k, o, seen) => {
  o.say("hello after the command");
  await waitTyped(c, k.sid, () => typedOf(c, k.sid).includes("hello after the command"), "the owner's later line typed into the engine");
  await waitFor(async () => (await c.sessionRow(k.sid)).busy === false, { what: "the turn of the later line ended" });
  return typedOf(c, k.sid).slice(seen).split(TAG).length - 1;
};
const leaked = (head, rows, frames) => [rows.filter(([, t]) => t.includes(head)).length, frames.filter((f) => JSON.stringify(f).includes(escaped(head))).length];

export default [
  S("pty-companion-refresh-types-the-persona-again-with-no-clear-and-leaves-history-and-viewer-untouched", "the owner's /refresh in the in-app chat types the companion's persona once more behind the reinject tag and nothing else, acknowledges it, and neither stores nor shows the persona while the earlier history stays as it was", ["WS /ws/companion/:sessionId", "GET /api/companion/messages/:sessionId", "POST /api/companion/provision"], async (c) => {
    const k = await rig(c, []);
    const o = await owner(c, k);
    try {
      const { head, history, seen } = await settled(c, k, o);
      const framesBefore = o.frames.length;
      o.say("/refresh");
      await waitFor(() => o.frames.some((f) => JSON.stringify(f).includes("Reloaded my instructions and memory")), { what: "the /refresh acknowledgement on the owner's socket", timeoutMs: 30000 });
      const tail = await afterCommand(c, k, seen, head);
      c.eq("what was typed for the command starts with the persona behind the reinject tag, so no clear came first", tail.startsWith(`${TAG}${head}`), true);
      c.eq("and the reinject tag occurs once in it", tail.split(TAG).length - 1, 1);
      const rows = (await k.chat()).map((m) => [m.author, m.text]);
      c.eq("the history is exactly what it was before the command", rows, history);
      c.eq("the owner's socket was sent exactly one frame for the command, the acknowledgement", o.frames.slice(framesBefore).filter((f) => JSON.stringify(f).includes("Reloaded my instructions and memory")).length === 1 && o.frames.length - framesBefore, 1);
      c.eq("no history row and no frame holds the persona", leaked(head, rows, o.frames), [0, 0]);
      c.eq("and still once after a later owner line has been typed and its turn ended", await reinjectsAfterLaterLine(c, k, o, seen), 1);
    } finally { await o.close(); await k.close(); }
  }),

  S("pty-companion-new-clears-then-types-the-persona-again-and-starts-an-empty-history", "the owner's /new in the in-app chat types the engine /clear and then the persona behind the reinject tag, in that order, leaves only the new-conversation marker in the history and neither stores nor shows the persona", ["WS /ws/companion/:sessionId", "GET /api/companion/messages/:sessionId", "POST /api/companion/provision"], async (c) => {
    const k = await rig(c, []);
    const o = await owner(c, k);
    try {
      const { head, history, seen } = await settled(c, k, o);
      const framesBefore = o.frames.length;
      o.say("/new");
      const tail = await afterCommand(c, k, seen, head);
      c.eq("what was typed for the command is the clear and then the persona behind the reinject tag", tail.startsWith(`/clear${TAG}${head}`), true);
      c.eq("and the reinject tag occurs once in it", tail.split(TAG).length - 1, 1);
      const rows = await waitFor(async () => { const r = (await k.chat()).map((m) => [m.author, m.text]); return r.some(([, t]) => t === "🆕 Started a fresh conversation.") ? r : null; }, { what: "the new-conversation marker in the history" });
      c.eq("the new conversation's history holds only the marker", rows, [["companion", "🆕 Started a fresh conversation."]]);
      c.eq("the owner's socket was sent exactly two frames for the command, the cleared notice and the acknowledgement", [o.frames.length - framesBefore, o.frames.slice(framesBefore).filter((f) => JSON.stringify(f).includes("Started a fresh conversation")).length], [2, 1]);
      c.eq("no history row and no frame holds the persona", leaked(head, rows, o.frames), [0, 0]);
      const archived = await c.api.get(`/api/companion/conversations/${k.sid}/1`);
      const archivedRows = (archived.json?.messages ?? []).map((m) => [m.author, m.text]);
      c.eq("the archived conversation answers 200 and holds exactly the rows it held before the command, with no persona row", [archived.status, archivedRows], [200, history]);
      c.eq("and still once after a later owner line has been typed and its turn ended", await reinjectsAfterLaterLine(c, k, o, seen), 1);
    } finally { await o.close(); await k.close(); }
  }),
];
