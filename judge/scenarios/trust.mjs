// Trust-tier and credential-scoping scenarios: who may call what, and that a credential binds to one session.
import { McpClient, postHook, waitFor } from "../lib/client.mjs";
import { BOGUS_ID as BOGUS, concretePath } from "../lib/inventory.mjs";
import { own, S, sweep as sweepScenario } from "../lib/runner.mjs";
import { sweepRoutesChecked } from "../lib/sweeps.mjs";

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "j", version: "0" } } };


const mcpPost = (url, token) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(INIT),
});
const mountPath = (url) => new URL(url).pathname.replace(/\/[^/]+$/, "");

/** Names of tools on a surface that match a pattern. */
const sweep = (names, re) => names.filter((n) => re.test(n));

export default [
  S("hook-token-bound-to-session", "a hook credential drives only its own session, is not an MCP credential, and is never logged", ["POST /internal/hook", "hook token binding", "A.6 #3 engine id via hook"], async (c) => {
    const a = await c.startSession((await c.agent((await c.project()).id)).id);
    const b = await c.startSession((await c.agent((await c.project()).id)).id);
    const tokA = c.hookToken(a);
    const tokB = c.hookToken(b);
    c.check("two sessions have distinct hook tokens", tokA !== tokB && tokA.length >= 16);
    const prompt = (t) => ({ hook_event_name: "UserPromptSubmit", prompt: t });

    const forged = await postHook(c.daemon, b.id, prompt("forged"), tokA);
    c.eq("A's token against B -> 403", forged.status, 403);
    c.eq("the forged hook did not mark B busy", (await c.sessionRow(b.id)).busy, false);
    c.eq("a session's MCP token is not its hook token", (await postHook(c.daemon, b.id, prompt("mcp-token"), c.mcp(b).token)).status, 403);
    c.eq("the loopback REST secret is not a hook token", (await postHook(c.daemon, b.id, prompt("loopback"), c.daemon.token)).status, 403);

    const genuine = await postHook(c.daemon, b.id, prompt("genuine"), tokB);
    c.eq("B's own token -> 200", genuine.status, 200);
    await waitFor(async () => (await c.sessionRow(b.id)).busy === true, { what: "genuine UserPromptSubmit marks B busy" });
    c.eq("the genuine hook did mark B busy (the forged one could have, so the check above can fail)", (await c.sessionRow(b.id)).busy, true);
    c.eq("Stop with the right token returns B to idle", (await postHook(c.daemon, b.id, { hook_event_name: "Stop" }, tokB)).status, 200);
    await waitFor(async () => (await c.sessionRow(b.id)).busy === false, { what: "Stop clears busy" });

    const secret = "judge-forged-credential-4f9a1c";
    await postHook(c.daemon, a.id, { hook_event_name: "Stop" }, secret);
    const logs = c.daemon.stdoutTail + c.daemon.stderrTail;
    c.check("the rejection is logged against the session id", logs.split("\n").some((l) => l.includes(a.id) && /hook/i.test(l)), "no hook rejection line naming the session");
    c.check("the presented token is never logged", !logs.includes(secret));

    const empty = await fetch(`${c.daemon.base}/internal/hook`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    c.eq("a body with no sessionId/hook is acknowledged without delivering", [empty.status, await empty.json()], [200, { ok: true }]);
  }),

  S("internal-routes-need-loopback-secret", "every /internal route except the hook relay refuses a caller without the loopback secret, reads included, and the secret opens the read-only quarantine list", ["POST /internal/shutdown", "POST /internal/update", "GET/POST /internal/merge-quarantine/*", "internal tier"], async (c) => {
    const internal = sweepRoutesChecked(c, "internal-routes-need-loopback-secret");
    c.check("the inventory lists the guarded /internal routes", internal.length >= 5, `${internal.length}`);
    for (const [method, p] of internal) {
      const r = await fetch(c.daemon.base + concretePath(p), { method, headers: method === "GET" ? {} : { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
      c.eq(`${method} ${p} without the secret -> 401`, r.status, 401);
    }
    c.eq("the secret opens the quarantine list", (await c.api.get("/internal/merge-quarantine/list", { headers: { authorization: `Bearer ${c.daemon.token}` } })).status, 200);
    const viaMcp = (await fetch(`${c.daemon.base}/internal/shutdown`, { method: "POST", headers: { authorization: "Bearer not-the-secret" } })).status;
    c.eq("shutdown with a wrong secret -> 401", viaMcp, 401);
    c.eq("the daemon is still serving after the refused shutdowns", (await c.api.get("/api/version")).status, 200);
    const hook = await fetch(`${c.daemon.base}/internal/hook`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    c.eq("the hook relay route is the one /internal route that works without the secret", hook.status, 200);
    for (const p of ["/internal/test/seed", "/internal/test/sweep-dead-sessions"]) {
      const r = await c.api.post(p, {});
      c.check(`${p} test seam is not mounted outside test mode`, r.status === 404, `${r.status}`);
    }
  }),

  sweepScenario("rest-write-tier-sweep", "every REST write route in the reference inventory is default-denied without the loopback secret", ["default-deny route tier", "REST write routes (auth sweep)"], async (c) => {
    const writes = sweepRoutesChecked(c, "rest-write-tier-sweep");
    c.check("the sweep covers a realistic number of write routes", writes.length > 100, `${writes.length}`);
    const open = [];
    for (const [method, p] of writes) {
      const r = await fetch(c.daemon.base + concretePath(p), { method, headers: { "content-type": "application/json" }, body: method === "DELETE" ? undefined : "{}" });
      if (r.status !== 401) open.push(`${method} ${p} -> ${r.status}`);
    }
    c.eq(`all ${writes.length} write routes answer 401 unauthenticated`, open, []);

    const wrongTier = await c.session((await c.agent((await c.project()).id)).id);
    const probe = (token) => c.api.post(`/api/projects/${BOGUS}/tasks`, { title: "x" }, { auth: false, headers: { authorization: `Bearer ${token}` } });
    c.eq("a session's MCP bearer is not a REST credential", (await probe(c.mcp(wrongTier).token)).status, 401);
    c.eq("a session's hook token is not a REST credential", (await probe(c.hookToken(wrongTier))).status, 401);
    c.check("the real loopback secret passes the guard (the failure is then the missing project)", (await probe(c.daemon.token)).status !== 401);
    const hookless = await fetch(`${c.daemon.base}/hooks/judge-no-such-endpoint`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    c.check("the webhook ingress is the public tier: it answers without the secret (and does not 401)", hookless.status !== 401, `${hookless.status}`);
  }),

  own("mcp-mounts-follow-session-role", "each session can reach exactly the MCP mounts its role was given, and no other router", ["MCP scoping by session id", "role-scoped router mounts", "A.6 #4 MCP scoping"], async (c) => {
    const mgr = await c.manager();
    const wrk = await c.worker(mgr);
    const plain = await c.session((await c.agent(mgr.p.id)).id);
    const home = (await c.api.get("/api/setup/home")).json;
    const platform = await c.session(home.agents[0].id, "platform");
    const mounts = sweepRoutesChecked(c, "mcp-mounts-follow-session-role").map(([, p]) => p.replace("/:sessionId", ""));
    c.check("the inventory lists the seven MCP mounts", mounts.length === 7, mounts.join(","));
    const surfaces = [["plain", plain], ["manager", mgr.sess], ["worker", { id: wrk.id, boot: () => c.bootOf(wrk.id) }], ["platform", platform]];
    for (const [label, sess] of surfaces) {
      const boot = sess.boot();
      const own = Object.values(boot.mcpServers).map(mountPath);
      c.check(`${label}: has at least the loom-tasks mount`, own.includes("/mcp"), own.join(","));
      for (const mount of mounts) {
        const r = await mcpPost(`${c.daemon.base}${mount}/${sess.id}`, boot.mcpToken);
        const allowed = own.includes(mount);
        c.check(`${label} on ${mount}: ${allowed ? "mounted -> 200" : "not its router -> refused"}`, allowed ? r.status === 200 : r.status === 404 || r.status === 403, `${r.status} ${(await r.text()).slice(0, 120)}`);
      }
    }
    c.golden("mounts-by-role", Object.fromEntries(surfaces.map(([l, s]) => [l, Object.values(s.boot().mcpServers).map(mountPath).sort()])));
  }),

  S("mcp-credentials-do-not-cross-sessions", "a session credential opens only its own mount: not another project's manager, not its own manager's, not a worker's", ["MCP bearer auth", "cross-project orchestration scoping"], async (c) => {
    const A = await c.manager();
    const B = await c.manager();
    const wa = await c.worker(A);
    const wb = await c.worker(B);
    const orchUrl = (id) => c.bootOf(id).mcpServers["loom-orchestration"];
    const tok = (id) => c.bootOf(id).mcpToken;
    const open = async (url, token) => (await mcpPost(url, token)).status;
    c.eq("own token on own mount -> 200", await open(orchUrl(A.sess.id), tok(A.sess.id)), 200);
    for (const [label, url, token] of [
      ["manager B on manager A's orchestration mount", orchUrl(A.sess.id), tok(B.sess.id)],
      ["manager A on manager B's orchestration mount", orchUrl(B.sess.id), tok(A.sess.id)],
      ["worker on its own manager's mount", orchUrl(A.sess.id), tok(wa.id)],
      ["manager on its worker's mount", orchUrl(wa.id), tok(A.sess.id)],
      ["B's worker on A's worker's mount", orchUrl(wa.id), tok(wb.id)],
    ]) {
      const s = await open(url, token);
      c.eq(`${label} is refused with 401`, s, 401);
    }
    const aList = (await A.orch.call("worker_list", {})).data;
    c.eq("manager A's fleet lists only its own worker", aList.map((w) => w.workerSessionId), [wa.id]);
    const cross = await A.orch.call("worker_stop", { workerSessionId: wb.id });
    c.eq("manager A cannot stop manager B's worker", [cross.isError, cross.data], [false, { error: "not your worker" }]);
    c.check("B's worker is still live", (await c.sessionRow(wb.id))?.processState === "live");
    const peek = await A.orch.call("worker_status", { workerSessionId: wb.id });
    c.eq("manager A cannot read manager B's worker status", [peek.isError, peek.data], [false, { error: "not your worker" }]);
  }),

  own("mcp-agent-surfaces-omit-human-only-tools", "no agent-tier surface registers trigger/grant/lead-mode/link/configure tools, and workers get no delete tools", ["human-only boundaries absent from agent MCP surfaces", "A.6 #10 trust boundaries"], async (c) => {
    const mgr = await c.manager();
    const wrk = await c.worker(mgr);
    const plain = await c.session((await c.agent(mgr.p.id)).id);
    const home = (await c.api.get("/api/setup/home")).json;
    const platform = await c.session(home.agents[0].id, "platform");
    const names = async (sess, server) => { const m = c.mcp(sess, server); await m.init(); return (await m.listTools()).map((t) => t.name).sort(); };
    const wsess = { id: wrk.id, boot: () => c.bootOf(wrk.id) };
    const surfaces = {
      plain: await names(plain, "loom-tasks"),
      manager: [...await names(mgr.sess, "loom-tasks"), ...await names(mgr.sess, "loom-orchestration")],
      worker: [...await names(wsess, "loom-tasks"), ...await names(wsess, "loom-orchestration")],
    };
    const platformNames = await names(platform, "loom-platform");
    const HUMAN_ONLY = /trigger|grant|lead.?mode|project.?link|configure|git_push|git_commit|vault_write/i;
    c.check("negative control: the sweep flags the platform surface, which legitimately has configure/git tools", sweep(platformNames, HUMAN_ONLY).length >= 3, sweep(platformNames, HUMAN_ONLY).join(","));
    c.check("negative control: the delete sweep flags a synthetic tasks_delete", sweep(["tasks_delete"], /delete|remove|destroy/i).length === 1);
    for (const [label, tools] of Object.entries(surfaces)) c.eq(`${label}: no human-only tool names`, sweep(tools, HUMAN_ONLY), []);
    c.eq("worker: no delete/remove/destroy tools", sweep(surfaces.worker, /delete|remove|destroy/i), []);
    c.golden("worker-tool-names", { tasks: await names(wsess, "loom-tasks"), orchestration: await names(wsess, "loom-orchestration") });
    c.check("a manager-only tool is not on the worker's surface", !surfaces.worker.includes("worker_spawn") && !surfaces.worker.includes("worker_merge_confirm"));
    const refused = await (await wrk.mcp()).call("worker_spawn", { agentId: wrk.agent.id });
    c.check("calling a manager tool from the worker is refused", refused.isError, JSON.stringify(refused.data)?.slice(0, 200));
  }),

  own("config-tiers-human-elevated-agent", "human-only config keys are accepted over REST, refused to the elevated platform agent, and unreachable to managers", ["PATCH /api/projects/:id/config", "project_configure (platform)", "trust tiers"], async (c) => {
    const p = await c.project();
    const human = await c.api.patch(`/api/projects/${p.id}/config`, { config: { harness: { default: "claude", scope: "workers" } } });
    c.status("human REST may set the human-only harness key", human, 200);
    const home = (await c.api.get("/api/setup/home")).json;
    const platform = c.mcp(await c.session(home.agents[0].id, "platform"), "loom-platform");
    await platform.init();
    const refused = await platform.call("project_configure", { projectId: p.id, config: { harness: { default: "codex", scope: "workers" } } });
    c.check("the elevated agent is refused the harness key, naming it human-only", /human/i.test(JSON.stringify(refused.data)) && /harness/.test(JSON.stringify(refused.data)), JSON.stringify(refused.data)?.slice(0, 300));
    const row = (await c.api.get("/api/projects")).json.find((x) => x.id === p.id);
    c.eq("the refused write left the human's value", row.config.harness, { default: "claude", scope: "workers" });
    const ok = await platform.call("project_configure", { projectId: p.id, config: { orchestration: { maxConcurrentWorkers: 2 } } });
    c.check("the elevated agent may set an agent-safe key", !ok.isError && !ok.data?.error, JSON.stringify(ok.data)?.slice(0, 300));
    c.eq("and it landed on the project", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config.orchestration?.maxConcurrentWorkers, 2);
    const mgr = await c.manager(p);
    const tools = (await mgr.orch.listTools()).map((t) => t.name);
    c.check("a manager has no project_configure tool at all", !tools.includes("project_configure"), tools.join(","));
  }),
];
