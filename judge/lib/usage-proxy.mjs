import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { mintSelfSignedCa } from "./ephemeral-ca.mjs";

export const USAGE_HOST = "api.anthropic.com:443";
export const USAGE_PATH = "/api/oauth/usage";
export const PROBE_HOST = "judge-proxy-probe.invalid:443";
export const REDIRECT_TARGET = "https://redirect-target.invalid/steal";
export const FAKE_TOKEN = "judge-fake-usage-token-not-a-credential";
export const OVERSIZE_BYTES = 70_000;

/**
 * A judge-owned HTTP proxy that tunnels nothing: it answers CONNECT for exactly one `allow` target, terminates TLS itself with a certificate minted for this proxy alone (valid one day, never written outside `dir`) and
 * answers from `mode`; every other CONNECT and every plain request is refused 403 and recorded in `refused`. No socket is ever opened to anything else, so a
 * client that reaches it can never reach a real host through it. `mode`: "redirect" (302 to REDIRECT_TARGET), "hang" (never answers), "oversize" (a 200 body
 * past the 65536-byte cap), "ok" (a small marker body).
 */
export async function startUsageProxy(allow, dir) {
  const { cert, key } = mintSelfSignedCa("judge-usage-proxy.invalid", ["api.anthropic.com", "judge-proxy-probe.invalid"]);
  const certFile = path.join(dir, "usage-proxy-ca.pem");
  fs.writeFileSync(certFile, cert);
  const state = { mode: "ok", connects: [], requests: [], refused: [] };
  const tlsServer = https.createServer({ cert, key }, (req, res) => {
    const entry = { at: Date.now(), closedAt: null, method: req.method, url: req.url, authorization: req.headers.authorization ?? null };
    state.requests.push(entry);
    res.on("close", () => { entry.closedAt = Date.now(); });
    if (state.mode === "hang") return;
    if (state.mode === "redirect") { res.writeHead(302, { location: REDIRECT_TARGET }); res.end(); return; }
    const body = state.mode === "oversize" ? JSON.stringify({ padding: "X".repeat(OVERSIZE_BYTES) }) : "judge-proxy-probe-ok";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  tlsServer.on("tlsClientError", () => {});
  const server = http.createServer((req, res) => {
    state.refused.push(`${req.method} ${req.url}`);
    res.writeHead(403); res.end();
  });
  server.on("connect", (req, socket, head) => {
    state.connects.push({ at: Date.now(), target: req.url });
    socket.on("error", () => {});
    if (req.url !== allow) {
      state.refused.push(`CONNECT ${req.url}`);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) socket.unshift(head);
    tlsServer.emit("connection", socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    certFile,
    state,
    reset(mode) { state.mode = mode; state.connects.length = 0; state.requests.length = 0; state.refused.length = 0; },
    async close() {
      server.closeAllConnections?.(); tlsServer.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => tlsServer.close(resolve));
    },
  };
}

/** The env that routes a Node runtime's global fetch through `proxy`: no NO_PROXY of either case, no other proxy variable, and the proxy's certificate as a trusted root. */
export function proxyEnv(proxy) {
  const url = `http://127.0.0.1:${proxy.port}`;
  return {
    NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: url, https_proxy: url, NODE_EXTRA_CA_CERTS: proxy.certFile,
    NO_PROXY: undefined, no_proxy: undefined, HTTP_PROXY: undefined, http_proxy: undefined, ALL_PROXY: undefined, all_proxy: undefined,
  };
}

/** The runtime binary when the daemon under judgement is a Node process, else null: only a Node runtime can be proven to honour the proxy variables by `proxyHonoured`. */
export function nodeRuntime(cmd) {
  return /^node(\.exe)?$/i.test(path.basename(cmd[0] ?? "")) ? cmd[0] : null;
}

/**
 * Whether `runtime` tunnels its global fetch through the proxy in `proxyEnv`: it fetches a `.invalid` hostname (it resolves nowhere) that only the
 * probe proxy answers, so a runtime that ignores the variables fails to resolve it and never touches a real host.
 */
export async function proxyHonoured(runtime, dir) {
  const probe = await startUsageProxy(PROBE_HOST, dir);
  try {
    const env = { ...process.env, ...proxyEnv(probe) };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const out = await new Promise((resolve) => {
      let text = "";
      const child = spawn(runtime, ["-e", "fetch('https://judge-proxy-probe.invalid/').then((r) => r.text()).then((t) => process.stdout.write(t), () => process.stdout.write('FETCH-FAILED'))"], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      const timer = setTimeout(() => child.kill(), 20000);
      child.stdout.on("data", (d) => { text += d; });
      child.on("exit", () => { clearTimeout(timer); resolve(text); });
      child.on("error", () => { clearTimeout(timer); resolve("SPAWN-FAILED"); });
    });
    return out === "judge-proxy-probe-ok" && probe.state.connects.length === 1 && probe.state.connects[0].target === PROBE_HOST && probe.state.refused.length === 0;
  } finally { await probe.close(); }
}
