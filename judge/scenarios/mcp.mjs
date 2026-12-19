// MCP scenarios, using the per-session bearer token the daemon hands the fake engine.
import { McpClient, waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

async function boot(c, role = "plain") {
  const p = await c.project();
  const a = await c.agent(p.id);
  const s = await c.session(a.id, role);
  return { p, a, s };
}

export default [
  S("mcp-initialize-and-tools", "loom-tasks answers initialize and lists exactly its documented tool set", ["MCP initialize", "MCP tools/list (loom-tasks)"], async (c) => {
    const { s } = await boot(c);
    const m = c.mcp(s);
    const init = await m.init(); // a non-2xx or nameless answer throws here, so this check only pins the 200 shape
    c.check("initialize succeeds", init.status === 200 && !!init.json?.result, init.text.slice(0, 200));
    c.eq("protocolVersion echoed as a string", typeof init.json?.result?.protocolVersion, "string");
    c.check("server advertises tools capability", !!init.json?.result?.capabilities?.tools);
    const tools = await m.listTools();
    c.golden("tool-names", tools.map((t) => t.name).sort());
    c.check("every tool has an input schema object", tools.every((t) => t.inputSchema?.type === "object"));
  }),

  S("mcp-auth-required", "an MCP mount refuses missing, wrong and cross-session tokens", ["MCP bearer auth"], async (c) => {
    const { s } = await boot(c);
    const other = await boot(c);
    const url = c.mcp(s).url;
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "j", version: "0" } } };
    const post = (token) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(init) });
    c.eq("no token -> 401", (await post(null)).status, 401);
    c.eq("wrong token -> 401", (await post("nope")).status, 401);
    const foreign = c.mcp(other.s).token;
    c.check("another session's token cannot drive this session's mount", [401, 403].includes((await post(foreign)).status));
    c.eq("the right token works", (await post(c.mcp(s).token)).status, 200);
    const loopbackSecret = await post(c.daemon.token);
    c.check("the REST loopback secret is not an MCP credential", loopbackSecret.status === 401 || loopbackSecret.status === 403, `${loopbackSecret.status}`);
  }),

  S("mcp-rest-board-parity", "REST and MCP read and write the same task store, including a column move", ["tasks_create", "tasks_list", "tasks_update", "board parity"], async (c) => {
    const { p, s } = await boot(c);
    const m = c.mcp(s);
    await m.init();
    const viaRest = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "from-rest" })).json;
    await c.api.post(`/api/tasks/${viaRest.id}`, { columnKey: "review" });
    const listed = await m.call("tasks_list", {});
    const d = listed.data;
    const rows = Array.isArray(d) ? d : d?.tasks ?? (d?.id ? [d] : []); // a list tool emits one text block per row
    const seen = rows.find((t) => t.id === viaRest.id);
    c.check("MCP tasks_list sees the REST task", !!seen, JSON.stringify(listed.data)?.slice(0, 300));
    c.eq("and its moved column", seen?.columnKey, "review");
    const made = await m.call("tasks_create", { title: "from-mcp", body: "mcp body" });
    c.check("tasks_create succeeded", !made.isError, JSON.stringify(made.raw)?.slice(0, 300));
    const restRows = (await c.api.get(`/api/projects/${p.id}/tasks`)).json;
    c.check("REST sees the MCP-created task", restRows.some((t) => t.title === "from-mcp" && t.body === "mcp body"));
  }),

  S("mcp-project-scoping", "a session's MCP tools only ever see its own project's board", ["server-side project derivation"], async (c) => {
    const a = await boot(c);
    const b = await boot(c);
    await c.api.post(`/api/projects/${b.p.id}/tasks`, { title: "only-in-B" });
    const ma = c.mcp(a.s);
    await ma.init();
    const listed = await ma.call("tasks_list", {});
    c.check("session A cannot see B's task", !JSON.stringify(listed.data).includes("only-in-B"));
    const made = await ma.call("tasks_create", { title: "made-by-A" });
    c.check("create works", !made.isError);
    c.check("A's task is not in B's REST board", !(await c.api.get(`/api/projects/${b.p.id}/tasks`)).json.some((t) => t.title === "made-by-A"));
    c.check("A's task is in A's REST board", (await c.api.get(`/api/projects/${a.p.id}/tasks`)).json.some((t) => t.title === "made-by-A"));
  }),

  S("mcp-tool-errors", "unknown tools and invalid arguments are reported as errors, not crashes", ["MCP error shapes"], async (c) => {
    const { s } = await boot(c);
    const m = c.mcp(s);
    await m.init();
    const unknown = await m.rpc("tools/call", { name: "no_such_tool_xyz", arguments: {} });
    c.check("unknown tool yields a JSON-RPC error or isError result", !!unknown.json?.error || unknown.json?.result?.isError === true, unknown.text.slice(0, 200));
    const invalid = await m.call("tasks_create", { title: 12345 });
    c.check("invalid arguments are refused", invalid.isError || !!invalid.raw?.error, JSON.stringify(invalid.raw)?.slice(0, 200));
    const nomethod = await m.rpc("no/such/method", {});
    c.check("unknown JSON-RPC method gives an error object", !!nomethod.json?.error, nomethod.text.slice(0, 200));
    c.eq("daemon still serves afterwards", (await m.call("tasks_list", {})).isError, false);
  }),

  S("mcp-memory-roundtrip", "project memory write/read is visible over REST and updates are version-gated", ["memory_write", "memory_read", "GET /api/projects/:id/memory"], async (c) => {
    const { p, s } = await boot(c);
    const m = c.mcp(s);
    await m.init();
    const key = c.uniq("note");
    const w = await m.call("memory_write", { key, title: "judge note", text: "first body" });
    c.check("create succeeded", !w.isError, JSON.stringify(w.raw)?.slice(0, 300));
    const r = await m.call("memory_read", { key });
    c.check("read returns the body", JSON.stringify(r.data).includes("first body"), JSON.stringify(r.data)?.slice(0, 300));
    const rest = (await c.api.get(`/api/projects/${p.id}/memory`)).json;
    c.check("REST memory list shows the note", JSON.stringify(rest).includes(key));
    const blind = await m.call("memory_write", { key, title: "judge note", text: "overwrite without baseVersion" });
    c.check("update without baseVersion is refused", blind.isError || /baseVersion|version/i.test(JSON.stringify(blind.data ?? blind.raw)), JSON.stringify(blind.raw)?.slice(0, 300));
    const still = await m.call("memory_read", { key });
    c.check("the refused write did not change the note", JSON.stringify(still.data).includes("first body") && !JSON.stringify(still.data).includes("overwrite without"));
  }),

  S("mcp-engine-driven-tool-call", "a prompt typed into the engine PTY drives a real MCP tool call that lands on the REST board", ["PTY input -> engine -> MCP -> REST"], async (c) => {
    const { p, s } = await boot(c);
    const title = c.uniq("engine-made");
    const r = await c.api.post(`/api/sessions/${s.id}/input`, { text: `FAKE:MCP loom-tasks tasks_create ${JSON.stringify({ title })}` });
    c.status("input", r, 200);
    const task = await waitFor(async () => (await c.api.get(`/api/projects/${p.id}/tasks`)).json.find((t) => t.title === title), { what: "engine-created task on the board" });
    c.eq("task landed in the session's own project", task.projectId, p.id);
    c.check("the fake reports the MCP call succeeded", c.fakeEvents().some((e) => e.ev === "mcp-result" && e.tool === "tasks_create"));
  }),

  S("mcp-manager-surface", "a manager session mounts the orchestration router with its documented tool set", ["MCP tools/list (loom-orchestration, manager)"], async (c) => {
    const { s } = await boot(c, "manager");
    const boots = s.boot();
    c.check("loom-orchestration mount present for a manager", !!boots.mcpServers["loom-orchestration"], Object.keys(boots.mcpServers).join(","));
    const m = c.mcp(s, "loom-orchestration");
    await m.init();
    const tools = (await m.listTools()).map((t) => t.name).sort();
    c.golden("manager-tool-names", tools);
    c.check("worker lifecycle tools exist", ["worker_spawn", "worker_list"].every((n) => tools.includes(n)), tools.join(","));
    const listed = await m.call("worker_list", {});
    c.check("a representative call (worker_list) succeeds on an empty fleet", !listed.isError, JSON.stringify(listed.raw)?.slice(0, 200));
    const plain = await boot(c, "plain");
    c.check("a plain session has no orchestration mount", !plain.s.boot().mcpServers["loom-orchestration"]);
  }),
  ...[["platform", "loom-platform", "list_all_projects"], ["setup", "loom-setup", "list_all_projects"]].map(([role, server, tool]) =>
    S(`mcp-${role}-surface`, `a ${role} session mounts ${server} with its documented tool set`, [`MCP tools/list (${server})`], async (c) => {
      const home = (await c.api.get("/api/setup/home")).json;
      const s = await c.session(home.agents[0].id, role);
      c.check(`${server} mount present`, !!s.boot().mcpServers[server], Object.keys(s.boot().mcpServers).join(","));
      const m = c.mcp(s, server);
      await m.init();
      const tools = (await m.listTools()).map((x) => x.name).sort();
      c.golden("tool-names", tools);
      c.check(`${tool} is registered`, tools.includes(tool), tools.join(","));
      const r = await m.call(tool, {});
      c.check(`a representative call (${tool}) succeeds`, !r.isError, JSON.stringify(r.raw)?.slice(0, 200));
    })),
];
