// The pinned official MCP conformance suite (server mode), run against each Loom router mount through an auth-adding proxy.
import fs from "node:fs";
import path from "node:path";
import { authProxy, conformanceInstalled, conformanceVersion, runConformance } from "../lib/conformance.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { S, own } from "../lib/runner.mjs";
import { scrubHome } from "../lib/scrub.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const mounts = {
  "loom-tasks": async (c) => c.mcp(await c.session((await c.agent((await c.project()).id)).id)),
  "loom-orchestration": async (c) => (await c.manager()).orch,
  "loom-platform": async (c) => (await lead(c)).mcp,
  "loom-setup": async (c) => (await setup(c)).mcp,
};

export default [
  own("mcp-conformance-suite", "the pinned MCP conformance suite's per-check results against each router mount match the recorded baseline", ["MCP conformance (server mode)"], async (c) => {
    if (!conformanceInstalled()) { c.skip("conformance suite", "@modelcontextprotocol/conformance is not installed (pnpm install)"); return; }
    const outRoot = process.env.JUDGE_CONFORMANCE_OUT ?? tempDir("ljc-");
    for (const [router, make] of Object.entries(mounts)) {
      const mcp = await make(c);
      const proxy = await authProxy(mcp.url, mcp.token);
      const outDir = path.join(outRoot, router);
      fs.mkdirSync(outDir, { recursive: true });
      try {
        const run = await runConformance(proxy.url, outDir);
        fs.writeFileSync(path.join(outRoot, `${router}.log`), scrubHome(run.log));
        c.check(`${router}: the suite produced results`, Object.keys(run.results).length > 0, run.log.slice(-300));
        c.golden(router, run.results);
      } finally { await proxy.close(); }
    }
    c.check("version is pinned", conformanceVersion() === "0.1.16", conformanceVersion());
  }),

  S("mcp-protocol-edges", "an MCP mount negotiates the protocol version, answers unknown methods, malformed bodies, missing params, a missing Accept, batches, notifications, GET and DELETE as recorded (deviations from the spec, findings F2 to F5, are pinned here)", ["MCP protocol edges (loom-tasks)"], async (c) => {
    const sess = await c.session((await c.agent((await c.project()).id)).id);
    const m = c.mcp(sess);
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${m.token}` };
    const post = async (body, h = headers, raw) => {
      const r = await fetch(m.url, { method: "POST", headers: h, body: raw ?? JSON.stringify(body) });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: r.status, type: r.headers.get("content-type"), json, text };
    };
    const init = (v) => post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "judge", version: "0" } } });
    for (const v of ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]) c.eq(`initialize echoes the supported version ${v}`, (await init(v)).json?.result?.protocolVersion, v);
    c.eq("an unknown version is answered with the latest supported one", (await init("1999-01-01")).json?.result?.protocolVersion, "2025-11-25");
    c.eq("only tools are advertised, with listChanged", (await init("2025-06-18")).json.result.capabilities, { tools: { listChanged: true } });
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    c.eq("a notification is accepted with 202 and no body", [note.status, note.text], [202, ""]);
    c.eq("an unknown method is a JSON-RPC -32601 inside HTTP 200", [(await post({ jsonrpc: "2.0", id: 2, method: "nope/x" })).json.error], [{ code: -32601, message: "Method not found" }]);
    const badJson = await post(null, headers, "{not json");
    c.check("F2 (Fastify): invalid JSON is answered by the HTTP framework's own 400 body, not a JSON-RPC -32700", badJson.status === 400 && badJson.json?.code === "FST_ERR_CTP_INVALID_JSON_BODY" && badJson.json.jsonrpc === undefined, badJson.text.slice(0, 200));
    const notRpc = await post({ id: 3, method: "ping" });
    c.eq("valid JSON that is not a JSON-RPC message is -32700 (the spec's code is -32600) with HTTP 400", [notRpc.status, notRpc.json?.error?.code, notRpc.json?.id], [400, -32700, null]);
    const noParams = await post({ jsonrpc: "2.0", id: 9, method: "tools/call" });
    c.check("F3 (SDK): tools/call without params is -32603 carrying the validator's dump (the spec's code is -32602)", noParams.json?.error?.code === -32603 && /expected object, received undefined/.test(noParams.json.error.message), noParams.text.slice(0, 200));
    const unknownArg = (await post({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "tasks_list", arguments: { nope: 1 } } })).json.result;
    c.check("an unknown argument is a tool result with isError and the -32602 text", unknownArg.isError === true && /^MCP error -32602: Input validation error: Invalid arguments for tool tasks_list/.test(unknownArg.content[0].text), JSON.stringify(unknownArg).slice(0, 200));
    const noAccept = await post({ jsonrpc: "2.0", id: 7, method: "ping" }, { "content-type": "application/json", authorization: headers.authorization });
    c.eq("a client that does not accept both types is refused with 406 and -32000", [noAccept.status, noAccept.json?.error?.code], [406, -32000]);
    const batch = await post([{ jsonrpc: "2.0", id: 4, method: "ping" }, { jsonrpc: "2.0", id: 5, method: "nope/y" }]);
    c.eq("a batch is answered as an array in request order", [batch.status, batch.json.map((x) => x.id), batch.json[0].result, batch.json[1].error.code], [200, [4, 5], {}, -32601]);
    c.check("the session id is never issued (stateless mount)", (await fetch(m.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) })).headers.get("mcp-session-id") === null);
    const ac = new AbortController();
    const get = await fetch(m.url, { method: "GET", signal: ac.signal, headers: { accept: "text/event-stream", authorization: headers.authorization } });
    c.eq("GET opens an event stream", [get.status, get.headers.get("content-type")], [200, "text/event-stream"]);
    ac.abort();
    const del = await fetch(m.url, { method: "DELETE", headers: { authorization: headers.authorization } });
    c.eq("DELETE is accepted", del.status, 200);
    c.eq("PUT is 405", (await fetch(m.url, { method: "PUT", headers, body: "{}" })).status, 405);
  }),
];
