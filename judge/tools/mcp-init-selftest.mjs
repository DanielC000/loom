#!/usr/bin/env node
// Negative controls for McpClient.init: an initialize answered 404 (no such mount), a non-2xx answer whose body names the server, a 2xx answer without result.serverInfo.name, a 2xx
// body that is not JSON-RPC, and a 2xx JSON-RPC error all throw,
// naming the mount path and the status; a 2xx answer naming the server passes.
import assert from "node:assert/strict";
import http from "node:http";
import { McpClient } from "../lib/client.mjs";

const answers = {
  "/mcp-missing": [404, "not found"],
  "/mcp-nameless": [200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { capabilities: {}, serverInfo: {} } })],
  "/mcp-rpc-error": [200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no" } })],
  "/mcp-503-named": [503, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "loom" } } })],
  "/mcp-html": [200, "<html>not an mcp server</html>"],
  "/mcp-ok": [200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "loom" } } })],
};
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const [status, body] = answers[req.url] ?? [404, ""];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
try {
  const missing = await new McpClient(`${base}/mcp-missing`).init().then(() => null, (e) => e);
  assert.ok(missing, "init against a 404 mount must throw");
  assert.match(missing.message, /\/mcp-missing/);
  assert.match(missing.message, /status 404/);
  assert.ok(!missing.message.includes(base) && !missing.message.includes(new URL(base).host), "the error must name neither the host nor host:port");

  const named503 = await new McpClient(`${base}/mcp-503-named`).init().then(() => null, (e) => e);
  assert.ok(named503, "init against a non-2xx answer must throw even when its body names the server");
  assert.match(named503.message, /\/mcp-503-named/);
  assert.match(named503.message, /status 503/);

  const html = await new McpClient(`${base}/mcp-html`).init().then(() => null, (e) => e);
  assert.ok(html, "init against a 2xx answer that is not JSON-RPC must throw");
  assert.match(html.message, /a body that is not JSON-RPC/);

  const nameless = await new McpClient(`${base}/mcp-nameless`).init().then(() => null, (e) => e);
  assert.ok(nameless, "init against a 2xx answer with no serverInfo.name must throw");
  assert.match(nameless.message, /\/mcp-nameless/);
  assert.match(nameless.message, /status 200/);

  const rpcError = await new McpClient(`${base}/mcp-rpc-error`).init().then(() => null, (e) => e);
  assert.ok(rpcError, "init against a 2xx JSON-RPC error must throw");
  assert.match(rpcError.message, /JSON-RPC error/);

  const ok = await new McpClient(`${base}/mcp-ok`).init();
  assert.equal(ok.status, 200);
  assert.equal(ok.json.result.serverInfo.name, "loom");
  console.log("mcp-init-selftest OK");
} finally {
  server.close();
}
