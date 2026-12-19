import { recordWs } from "./coverage.mjs";
import { awaitSettled } from "./await-settled.mjs";
import { batchNoteForOp, batchValueOfNote, withPendingFields, soloNoteForOp, soloValueOfNote } from "./settle-note.mjs";

export class Api {
  constructor(daemon) { this.d = daemon; }
  async req(method, url, body, { auth = true, headers = {} } = {}) {
    const h = { ...headers };
    if (body !== undefined) h["content-type"] = "application/json";
    if (auth && method !== "GET") h.authorization = `Bearer ${this.d.token}`;
    const r = await fetch(this.d.base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json;
    try { json = text ? JSON.parse(text) : null; } catch { json = undefined; }
    return { status: r.status, json, text, headers: r.headers };
  }
  get(url, o) { return this.req("GET", url, undefined, o); }
  post(url, body, o) { return this.req("POST", url, body ?? {}, o); }
  patch(url, body, o) { return this.req("PATCH", url, body ?? {}, o); }
  put(url, body, o) { return this.req("PUT", url, body ?? {}, o); }
  del(url, o) { return this.req("DELETE", url, undefined, o); }
}

/** Poll `fn` until it returns a truthy value (or throw). Always anchored to an observable condition. */
export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 100, what = "condition" } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ""}`);
}

/** Minimal MCP client over streamable HTTP (JSON-RPC 2.0). `url` e.g. http://127.0.0.1:P/mcp/<sessionId>. */
export class McpClient {
  constructor(url, token) { this.url = url; this.token = token; this.sid = null; this.nextId = 1; }
  async rpc(method, params, { notification = false, bodyText } = {}) {
    const body = notification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: this.nextId++, method, params };
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (this.sid) headers["mcp-session-id"] = this.sid;
    const r = await fetch(this.url, { method: "POST", headers, body: bodyText ?? JSON.stringify(body) });
    const sid = r.headers.get("mcp-session-id");
    if (sid) this.sid = sid;
    const text = await r.text();
    let json = null;
    const m = /^data: (.*)$/m.exec(text);
    try { json = m ? JSON.parse(m[1]) : text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
    return { status: r.status, json, text };
  }
  /** Throws unless the mount answers a 2xx JSON-RPC result naming the server, so a successful init proves the mount exists. */
  async init() {
    const r = await this.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "loom-judge", version: "0" } });
    const name = r.json?.result?.serverInfo?.name;
    if (r.status < 200 || r.status > 299 || typeof name !== "string" || !name) {
      throw new Error(`MCP initialize on ${new URL(this.url).pathname} failed: status ${r.status}, ${r.json?.error ? `JSON-RPC error ${JSON.stringify(r.json.error).slice(0, 200)}` : r.json ? "no result.serverInfo.name" : "a body that is not JSON-RPC"}`);
    }
    await this.rpc("notifications/initialized", {}, { notification: true });
    return r;
  }
  async listTools() { const r = await this.rpc("tools/list", {}); return r.json?.result?.tools ?? []; }
  /** `rawArgs`: the arguments as JSON text sent verbatim, for a value JSON.stringify cannot produce (a number past the double range, which a server parses to Infinity). */
  async call(name, args = {}, { rawArgs } = {}) {
    const r = await this.rpc("tools/call", { name, arguments: args }, rawArgs === undefined ? {} : { bodyText: `{"jsonrpc":"2.0","id":${this.nextId},"method":"tools/call","params":{"name":${JSON.stringify(name)},"arguments":${rawArgs}}}` });
    const res = r.json?.result;
    let data = null;
    const texts = (res?.content ?? []).filter((c) => c.type === "text").map((c) => c.text);
    const parse = (t) => { try { return JSON.parse(t); } catch { return t; } };
    if (texts.length === 1) data = parse(texts[0]);
    else if (texts.length > 1) data = texts.map(parse);
    return { status: r.status, isError: !!res?.isError, data, raw: r.json };
  }
  /**
   * ONE call of a merge tool. A bounded tool that outlasts its sync wait answers `{opId, status:"pending"}`; this never calls again (for an outcome the daemon never
   * replays a second call mints a new op). It polls the read-only gate_status of THAT op to settled, then rebuilds the value from the manager's settle note for that
   * op id (settle-note.mjs); a field the note does not carry throws when read, naming the helper. `notes` is set by the runner (the manager's delivered prompts).
   * Every call logs, per call site, whether it answered or went pending, and how long the answer took.
   */
  async callSettled(name, args = {}) {
    const site = siteOf();
    const t0 = Date.now();
    const r = await this.call(name, args);
    logSite(name, r.data, site, Date.now() - t0);
    if (r.data?.status !== "pending") return r;
    const opId = r.data.opId;
    if (typeof opId !== "string" || !opId) throw new Error(`${name} is pending without an op id: ${JSON.stringify(r.data).slice(0, 300)}`);
    const kind = { worker_merge_confirm: [soloNoteForOp, soloValueOfNote], merge_batch: [batchNoteForOp, batchValueOfNote] }[name];
    if (!kind || typeof this.notes !== "function") throw new Error(`${name} went pending (op ${opId}) and ${kind ? "this client has no manager note source" : "has no settle-note reader"}`);
    const settled = await awaitSettled(this, opId);
    const note = await waitFor(() => kind[0](this.notes(), opId), { what: `the manager's settle note for ${name} op ${opId}`, timeoutMs: 30000 });
    return { ...r, data: withPendingFields(kind[1](note, opId, site, args.workerSessionIds), r.data), settled, note };
  }
}

/** The call site(s) outside this file that made the current call, as `file:line<-caller:line`. */
export function siteOf() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  return stack.split("\n").map((l) => /([\w.-]+\.mjs:\d+):\d+\)?$/.exec(l)?.[1]).filter((s) => s && !s.startsWith("client.mjs") && !s.startsWith("verdict-of-op.mjs")).slice(0, 2).join("<-") || "?";
}

/** One log line per call: where it was made, which tool, whether it answered or went pending, and the elapsed ms to that answer. */
export function logSite(name, data, site = siteOf(), elapsedMs) {
  if (process.env.JUDGE_QUIET_CALL_LOG) return;
  const ms = elapsedMs === undefined ? "" : ` ${elapsedMs}ms`;
  console.log(`        > callSettled ${site} ${name}: ${data?.status === "pending" ? `went pending (op ${data.opId})` : "answered"}${ms}`);
}

/** POST the hook endpoint exactly as hook-relay.mjs does. */
export async function postHook(daemon, sessionId, hook, token) {
  const r = await fetch(`${daemon.base}/internal/hook`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, hook, token }),
  });
  return { status: r.status, text: await r.text() };
}

/** Collect frames from a WS until `until(frames)` is true or timeout. Uses Node's built-in WebSocket. */
export function wsCollect(url, { until, timeoutMs = 10000, onOpen, protocols } = {}) {
  recordWs(url);
  return new Promise((resolve, reject) => {
    const frames = [];
    const ws = new WebSocket(url, protocols);
    ws.binaryType = "arraybuffer";
    const timer = setTimeout(() => { try { ws.close(); } catch { /* */ } resolve({ frames, timedOut: true, ws }); }, timeoutMs);
    ws.onopen = () => { onOpen?.(ws); };
    ws.onmessage = (ev) => {
      let v;
      if (typeof ev.data === "string") { try { v = JSON.parse(ev.data); } catch { v = ev.data; } }
      else v = { binary: Buffer.from(ev.data).toString("utf8") };
      frames.push(v);
      if (until?.(frames)) { clearTimeout(timer); try { ws.close(); } catch { /* */ } resolve({ frames, timedOut: false, ws }); }
    };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error(`ws error: ${e.message ?? e}`)); };
    ws.onclose = () => { clearTimeout(timer); resolve({ frames, timedOut: false, closed: true, ws }); };
  });
}

/** The two-entry subprotocol offer the daemon's loopback WS auth expects: generic marker + bearer secret. */
export const wsProtocols = (token) => ["loom.v1", `loom.bearer.${token}`];
