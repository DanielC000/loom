// Full tools/list (name, description, inputSchema, annotations) of every router mount, per role surface, pinned as goldens.
// Run with `--filter contract-tools-list`; goldens are the reference copy's text, re-pinned only by a deliberate reference sync.
// Every scenario first asserts that the booted session really has the role its golden is named for, so a REST fallthrough to a plain session cannot pass.
import { isDeepStrictEqual } from "node:util";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { makeNormalizer } from "../lib/normalize.mjs";
import { S } from "../lib/runner.mjs";
import { operator } from "../lib/surfaces.mjs";

const WORDING = { volatileKeys: false, epochs: false, keepBackslashes: true };
const byName = (tools) => [...tools].sort((a, b) => a.name.localeCompare(b.name));
const TASKS_OWNER = "contract-tools-list-plain.tasks";

/** The session row's role as the daemon reports it (a plain session has none). */
const roleOf = async (c, id) => (await c.sessionRow(id))?.role ?? "plain";

/** Pin each `[server, label]` mount of `sess`. The loom-tasks mount is recorded once (on the plain session) and every other role must serve the identical list, unless `ownTasks`. */
async function pinMounts(c, sess, role, mounts, { ownTasks = false } = {}) {
  c.eq(`the booted session's role is ${role}`, await roleOf(c, sess.id), role);
  for (const [server, label] of mounts) {
    const mcp = c.mcp(sess, server);
    await mcp.init();
    const tools = byName(await mcp.listTools());
    c.check(`${server} lists tools`, tools.length > 0, `${tools.length}`);
    c.check(`${server}: the normaliser rewrites nothing in the tool list (it is compared as served)`, isDeepStrictEqual(makeNormalizer(WORDING).normalize(tools), tools), "a rule rewrote tool text");
    const shared = server === "loom-tasks" && !ownTasks && `${c.scenario.id}.${label}` !== TASKS_OWNER;
    c.golden(label, tools, { ...WORDING, ...(shared ? { as: TASKS_OWNER } : {}) });
  }
}

const agentSession = async (c, role) => {
  const p = await c.project();
  return c.session((await c.agent(p.id)).id, role);
};
const mountsOf = (sess) => Object.keys(sess.boot().mcpServers).sort().map((s) => [s, s.replace(/^loom-/, "")]);

export default [
  S("contract-tools-list-plain", "a plain session's loom-tasks tools/list is pinned in full", ["MCP tools/list (loom-tasks, plain)"], async (c) => {
    await pinMounts(c, await agentSession(c), "plain", [["loom-tasks", "tasks"]]);
  }),
  S("contract-tools-list-manager", "a manager session's loom-tasks and loom-orchestration tools/list are pinned in full", ["MCP tools/list (loom-orchestration, manager)"], async (c) => {
    const mgr = await c.manager();
    await pinMounts(c, mgr.sess, "manager", [["loom-tasks", "tasks"], ["loom-orchestration", "orchestration"]]);
  }),
  S("contract-tools-list-worker", "a worker session's loom-tasks and loom-orchestration tools/list are pinned in full", ["MCP tools/list (loom-orchestration, worker)"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await pinMounts(c, { id: w.id, boot: () => c.bootOf(w.id) }, "worker", [["loom-tasks", "tasks"], ["loom-orchestration", "orchestration"]]);
  }),
  S("contract-tools-list-platform", "a platform lead's loom-tasks and loom-platform tools/list are pinned in full", ["MCP tools/list (loom-platform)"], async (c) => {
    const L = await operator(c, "platform");
    await pinMounts(c, L.sess, "platform", [["loom-tasks", "tasks"], ["loom-platform", "platform"]]);
  }),
  S("contract-tools-list-platform-dev", "a platform lead's loom-platform tools/list on a dev daemon (LOOM_DEV=1), with its dev-gated tools, is pinned in full", ["MCP tools/list (loom-platform, LOOM_DEV)"], async (c) => {
    const L = await operator(c, "platform");
    await pinMounts(c, L.sess, "platform", [["loom-tasks", "tasks"], ["loom-platform", "platform"]]);
  }, { own: true, env: { LOOM_DEV: "1" } }),
  S("contract-tools-list-manager-supervised", "a manager's loom-orchestration tools/list on a supervised daemon (LOOM_SUPERVISED=1), with daemon_restart, is pinned in full", ["MCP tools/list (loom-orchestration, LOOM_SUPERVISED)"], async (c) => {
    const mgr = await c.manager();
    await pinMounts(c, mgr.sess, "manager", [["loom-tasks", "tasks"], ["loom-orchestration", "orchestration"]]);
  }, { own: true, env: { LOOM_SUPERVISED: "1" } }),
  S("contract-tools-list-manager-linked", "a manager of a project linked to another project also gets the peer tools; its loom-orchestration tools/list is pinned in full", ["MCP tools/list (loom-orchestration, linked project)", "POST /api/project-links"], async (c) => {
    const a = await c.project();
    const b = await c.project();
    c.status("link the two projects", await c.api.post("/api/project-links", { projectA: a.id, projectB: b.id }), 201);
    const mgr = await c.manager(a);
    await pinMounts(c, mgr.sess, "manager", [["loom-tasks", "tasks"], ["loom-orchestration", "orchestration"]]);
    const mcp = c.mcp(mgr.sess, "loom-orchestration");
    await mcp.init();
    const names = (await mcp.listTools()).map((t) => t.name);
    c.check("the peer tools are listed", ["peer_message", "peer_list", "peer_message_status"].every((n) => names.includes(n)), names.join());
  }),
  S("contract-tools-list-setup", "a setup operator's loom-tasks and loom-setup tools/list are pinned in full", ["MCP tools/list (loom-setup)"], async (c) => {
    const L = await operator(c, "setup");
    await pinMounts(c, L.sess, "setup", [["loom-tasks", "tasks"], ["loom-setup", "setup"]]);
  }),
  S("contract-tools-list-auditor", "an auditor's loom-tasks and loom-audit tools/list are pinned in full", ["MCP tools/list (loom-audit)"], async (c) => {
    await pinMounts(c, await agentSession(c, "auditor"), "auditor", [["loom-tasks", "tasks"], ["loom-audit", "audit"]]);
  }),
  S("contract-tools-list-workspace-auditor", "a workspace auditor's mounts are pinned in full", ["MCP tools/list (loom-user-audit)"], async (c) => {
    const sess = await agentSession(c, "workspace-auditor");
    await pinMounts(c, sess, "workspace-auditor", mountsOf(sess));
  }),
  S("contract-tools-list-assistant", "a Companion (assistant role) session's mounts, its own loom-tasks list included, are pinned in full", ["MCP tools/list (assistant)", "POST /api/companion/provision"], async (c) => {
    const comp = await rig(c);
    const sess = { id: comp.sid, boot: () => c.bootOf(comp.sid) };
    await pinMounts(c, sess, "assistant", mountsOf(sess), { ownTasks: true });
    await comp.close();
  }),
  S("contract-tools-list-run", "a run session's loom-run mount is pinned in full", ["MCP tools/list (loom-run)", "POST /api/runs"], async (c) => {
    const p = await c.project();
    const ep = await c.api.post(`/api/projects/${p.id}/agents`, { name: "Contract Endpoint" });
    c.status("an agent is created", ep, 201);
    c.status("it is flagged as an endpoint", await c.api.post(`/api/agents/${ep.json.id}`, { endpoint: true }), 200);
    const key = await c.api.post(`/api/projects/${p.id}/keys`, { name: "judge", endpointAgentIds: [ep.json.id] });
    c.status("a key allowlisting it is created", key, 201);
    const seen = c.fakeEvents().filter((e) => e.ev === "boot").length;
    const run = await c.api.req("POST", "/api/runs", { agent: ep.json.id, input: "judge run" }, { auth: false, headers: { authorization: `Bearer ${key.json.plaintext}` } });
    c.status("the run is accepted", run, 202);
    const boot = await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot").slice(seen).find((e) => e.mcpServers?.["loom-run"]), { what: "the run's engine booted", timeoutMs: 40000 });
    const id = boot.mcpServers["loom-run"].split("/").pop();
    const sess = { id, boot: () => boot };
    c.eq("the run session mounts loom-run only", Object.keys(boot.mcpServers).sort(), ["loom-run"]);
    await pinMounts(c, sess, "run", [["loom-run", "run"]]);
  }),
];
