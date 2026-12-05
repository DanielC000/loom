// Records what each scenario actually sent to the daemon (REST/hook requests, WS upgrades, MCP tool calls), so the
// traceability matrix is measured from the run rather than hand-maintained. Recording is passive and changes no request.
import fs from "node:fs";
const UUID =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const state = { scenario: null, data: {} };
let installed = false;

const bucket = () => (state.data[state.scenario] ??= { requests: {}, tools: {}, ws: {} });
const bump = (map, key, sub) => { (map[key] ??= {})[sub] = true; };
const sortDeep = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v);
const MOUNT_SERVER = { mcp: "loom-tasks", "mcp-orch": "loom-orchestration", "mcp-platform": "loom-platform", "mcp-audit": "loom-audit", "mcp-user-audit": "loom-user-audit", "mcp-setup": "loom-setup", "mcp-operator": "loom-operator", "mcp-run": "loom-run" };
// The companion's lever tools are served on the orchestration mount; the inventory lists them under their own server.
const COMPANION_TOOLS = new Set(fs.readFileSync(new URL("../traceability/tools.tsv", import.meta.url), "utf8").split(/\r?\n/).map((l) => l.split("\t")).filter(([server]) => server === "loom-companion").map(([, tool]) => tool));
const serverOf = (server, tool) => (server === "loom-orchestration" && COMPANION_TOOLS.has(tool) ? "loom-companion" : server);
const normalizePath =(p) => p.split("/").map((s) => (UUID.test(s) ? ":id" : s)).join("/");

export function setScenario(id, covers = [], sweep = false) {
  state.scenario = id;
  if (id) Object.assign(bucket(), { covers, sweep });
}
export const currentScenarioId = () => state.scenario ?? null;
export function setSkipped(id, label) { (state.data[id] ??= { requests: {}, tools: {}, ws: {} }).skipped = [...(state.data[id]?.skipped ?? []), label]; }
export function recordWs(url) { if (state.scenario) bump(bucket().ws, normalizePath(new URL(url).pathname), "upgrade"); }
export function recordFakeMcp(server, tool, out) {
  if (state.scenario) bump(bucket().tools, `${serverOf(server, tool)}:${tool}`, out?.result?.isError ? "error" : "ok");
}
export function snapshot() { return sortDeep(state.data); }

export function installFetchRecorder() {
  if (installed) return;
  installed = true;
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const res = await real(input, init);
    if (!state.scenario) return res;
    try {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.hostname !== "127.0.0.1") return res;
      const path = normalizePath(url.pathname);
      const method = (init.method ?? "GET").toUpperCase();
      bump(bucket().requests, `${method} ${path}`, String(res.status));
      const mount = /^\/(mcp[a-z-]*)\//.exec(url.pathname);
      if (mount && typeof init.body === "string") {
        const body = JSON.parse(init.body);
        if (body.method === "tools/call") {
          const text = await res.clone().text();
          const notFound = /Tool \S+ not found/.test(text);
          bump(bucket().tools, `${serverOf(MOUNT_SERVER[mount[1]] ?? mount[1], body.params?.name)}:${body.params?.name}`, notFound ? "not-found" : /"isError":\s*true/.test(text) ? "error" : "ok");
        }
      }
    } catch { /* recording must never affect a scenario */ }
    return res;
  };
}
