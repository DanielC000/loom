// Runs the pinned official MCP conformance CLI (server mode) against one mount of the daemon under test.
// The CLI cannot send an Authorization header, so a tiny loopback proxy adds the per-session bearer token.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JUDGE_ROOT } from "./daemon.mjs";

export const CLI = path.join(JUDGE_ROOT, "..", "node_modules", "@modelcontextprotocol", "conformance", "dist", "index.js");
export const conformanceInstalled = () => fs.existsSync(CLI);
export const conformanceVersion = () => JSON.parse(fs.readFileSync(path.join(path.dirname(CLI), "..", "package.json"), "utf8")).version;

export async function authProxy(targetUrl, token) {
  const t = new URL(targetUrl);
  const server = http.createServer((req, res) => {
    const headers = { ...req.headers, authorization: `Bearer ${token}` };
    const own = (h) => h === `127.0.0.1:${server.address().port}` || h === `localhost:${server.address().port}`;
    if (own(headers.host)) headers.host = t.host;
    try { if (headers.origin && own(new URL(headers.origin).host)) headers.origin = `${new URL(headers.origin).protocol}//${t.host}`; } catch { /* a malformed Origin is forwarded as sent */ }
    const up = http.request({ host: t.hostname, port: t.port, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", () => { res.destroy(); });
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}${t.pathname}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/**
 * Every conformance check, flattened to `scenario/checkId -> [status, note]`, from the CLI's own per-scenario checks.json files.
 * The note is the CLI's error message, or the text of a tool-call result (what a SUCCESS rests on); INFO rows carry none.
 */
export function readResults(outDir) {
  const out = {};
  for (const d of fs.existsSync(outDir) ? fs.readdirSync(outDir).sort() : []) {
    const f = path.join(outDir, d, "checks.json");
    if (!fs.existsSync(f)) continue;
    const name = d.replace(/^server-/, "").replace(/-\d{4}-\d{2}-\d{2}T[\d-]+Z?$/, "");
    for (const ch of JSON.parse(fs.readFileSync(f, "utf8"))) {
      const raw = ch.status === "INFO" ? null : ch.errorMessage ?? ch.details?.result?.content?.[0]?.text ?? ch.details?.message ?? null;
      const note = raw?.replace(/Available tools: .*$/s, (m) => `Available tools: <${m.split(",").length} tools>`) ?? null;
      out[`${name}/${ch.id}`] = [ch.status, note];
    }
  }
  return out;
}

export function runConformance(url, outDir, { timeoutMs = 240000, extra = [] } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "server", "--url", url, "--suite", "all", "-o", outDir, ...extra], { stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", (d) => { log += d; });
    child.stderr.on("data", (d) => { log += d; });
    const timer = setTimeout(() => { child.kill(); }, timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, log, results: readResults(outDir) }); });
  });
}
