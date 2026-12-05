// A provisioned companion for the judge: its grants, a direct MCP client (no owner turn) and the owner as the in-app chat socket.
// A chat line starting `FAKE:MCP` makes the fake engine call that tool inside that very turn, so the turn text the daemon
// attests as the owner's is exactly what the judge typed.
import { waitFor, wsCollect, wsProtocols } from "./client.mjs";

/** `waitFor` on what the companion's engine was typed. A timeout names the stdin chunks it did receive (length, head and tail of each) and whether the session was busy with a queue, so a red on a loaded host shows
 *  what arrived instead of only that something did not. */
export async function waitTyped(c, sid, test, what) {
  try {
    return await waitFor(test, { what });
  } catch (e) {
    const chunks = c.eventsOfBoot(c.bootOf(sid)).filter((x) => x.ev === "stdin-raw").map((x) => JSON.stringify(x.chunk.length > 48 ? `${x.chunk.slice(0, 24)}...${x.chunk.slice(-24)}` : x.chunk) + `(${x.chunk.length})`);
    const row = await c.sessionRow(sid).catch(() => undefined);
    const queued = (await c.api.get(`/api/sessions/${sid}/queue`).catch(() => undefined))?.json?.pending?.length;
    throw new Error(`${e.message}; the engine got ${chunks.length} stdin chunks, the last 12: ${chunks.slice(-12).join(" ")}; session busy=${row?.busy}, queued=${queued}`);
  }
}

/** A provisioned companion with the given grants, a direct MCP client (no owner turn) and an owner chat socket. */
export async function rig(c, grants = []) {
  const made = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
  if (made.status !== 201) throw new Error(`provision failed ${made.status}: ${made.text}`);
  const sid = made.json.sessionId;
  const grant = async (g) => {
    const r = await c.api.post(`/api/companion/${sid}/grants`, g);
    if (r.status !== 201) throw new Error(`grant ${g.capability} failed ${r.status}: ${r.text}`);
    return r.json;
  };
  for (const g of grants) await grant(g);
  await waitFor(() => c.bootOf(sid), { what: "companion engine boot" });
  const mcp = c.mcp({ id: sid, boot: () => c.bootOf(sid) }, "loom-orchestration");
  await mcp.init();
  const direct = async (tool, args = {}) => (await mcp.call(tool, args)).data;
  let socket;
  const open = wsCollect(`${c.daemon.wsBase}/ws/companion/${sid}`, { protocols: wsProtocols(c.daemon.token), timeoutMs: 170000, onOpen: (ws) => { socket = ws; } });
  await waitFor(() => socket, { what: "owner chat socket" });
  const say = (text) => socket.send(JSON.stringify({ type: "chat", text }));
  const results = (tool) => c.eventsOfBoot(c.bootOf(sid)).filter((e) => e.ev === "mcp-result" && e.tool === tool);
  /** The owner types a line that makes the engine call `tool`; `args` is an object, or a JSON string typed verbatim; `words` rides after it as extra owner text. */
  const turn = async (tool, args, words = "") => {
    const before = results(tool).length;
    say(`FAKE:MCP loom-orchestration ${tool} ${typeof args === "string" ? args : JSON.stringify(args)}${words ? ` ${words}` : ""}`);
    const out = await waitFor(() => (results(tool).length > before ? results(tool).at(-1).out : null), { what: `${tool} result`, timeoutMs: 45000 });
    const text = out?.result?.content?.find((x) => x.type === "text")?.text;
    if (text === undefined) return out?.error ?? out;
    try { return JSON.parse(text); } catch { return text; }
  };
  const chat = async () => (await c.api.get(`/api/companion/messages/${sid}`)).json.messages;
  /** The confirm code of the newest request the companion put to the owner. */
  const code = async () => {
    const m = await waitFor(async () => (await chat()).filter((x) => x.author === "companion" && /CONFIRM [A-Z0-9]+/.test(x.text)).at(-1), { what: "a confirm request in the chat" });
    return /CONFIRM ([A-Z0-9]+)/.exec(m.text)[1];
  };
  return { sid, grant, mcp, direct, say, turn, chat, code, close: async () => { socket.close(); await open; } };
}
