// B1 MCP round 3: the Platform Lead's agent_update PATCH wrapper (TS test platform-agent-update) and project_update's repoPath rebind (TS test project-rebind).
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { lead, setup } from "../lib/surfaces.mjs";
import { S, GOLDEN_DIR } from "../lib/runner.mjs";
import { McpClient, waitFor } from "../lib/client.mjs";

const goldenNames = (file) => JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, file), "utf8")).map((t) => t.name).sort();

const settableClause = (description) => {
  const anchor = "Settable top-level keys:";
  const idx = description.indexOf(anchor);
  if (idx === -1) return "";
  let depth = 0;
  for (let i = idx + anchor.length; i < description.length; i++) {
    const ch = description[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "." && depth <= 0) return description.slice(idx + anchor.length, i);
  }
  return description.slice(idx + anchor.length);
};
const clauseKeys = (clause) => {
  const keys = [];
  let depth = 0;
  let item = "";
  for (const ch of `${clause},`) {
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    if (ch === ")" || ch === "}" || ch === "]") depth--;
    if (ch === "," && depth === 0) { const m = /^\s*([A-Za-z][A-Za-z0-9]*)/.exec(item); if (m) keys.push(m[1]); item = ""; } else item += ch;
  }
  return keys;
};

export default [
  S("mcp-project-configure-description-lists-only-keys-the-tool-accepts", "the settable-keys sentence of project_configure on the Lead and on the Setup Assistant names keys the tool accepts as top-level keys (an unknown key is the one refused with the valid-key list) and does not advertise keys it refuses: sessionEnv on the Setup Assistant and harness on the Lead", ["project_configure", "tools/list"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const p = await c.project(c.uniq("drift"));
    const probe = async (op, key) => {
      const res = await op.call("project_configure", { projectId: p.id, config: { [key]: {} } });
      const text = JSON.stringify(res);
      const keyWasRead = typeof res?.error !== "string" || res.error.startsWith(`invalid config: ${key}:`);
      return { key, unknownKey: !keyWasRead, valid: res?.validTopLevelKeys, text: text.slice(0, 300) };
    };
    const tool = async (op) => (await op.mcp.listTools()).find((t) => t.name === "project_configure");
    const rows = {};
    for (const [label, op] of [["Lead", L], ["Setup Assistant", S1]]) {
      const t = await tool(op);
      c.check(`${label}: project_configure is registered with the settable-keys sentence`, !!t && t.description.includes("Settable top-level keys:"), String(t?.description).slice(0, 200));
      const clause = settableClause(t?.description ?? "");
      const keys = clauseKeys(clause);
      const advertised = new Set(keys);
      rows[label] = { advertised, op };
      c.check(`${label}: the clause names kanbanColumns (positive control) and not a made-up key (negative control)`, advertised.has("kanbanColumns") && !advertised.has("notARealConfigKey"), JSON.stringify(keys));
      const results = [];
      for (const k of keys) results.push(await probe(op, k));
      const refused = results.filter((r) => r.unknownKey);
      c.check(`${label}: no advertised key is refused as an unknown key (${keys.join(",")})`, refused.length === 0, JSON.stringify(refused));
      const control = await probe(op, "notARealConfigKey");
      c.check(`${label}: negative control - a made-up key IS refused as unknown`, control.unknownKey, control.text);
      const accepted = (control.valid ?? []).filter((k) => k !== "harness");
      c.check(`${label}: the refusal lists the accepted keys (positive control for the reverse check)`, accepted.length > 5 && accepted.includes("kanbanColumns"), JSON.stringify(control.valid));
      c.eq(`${label}: every key the tool accepts (its refusal's own list, without the human-only harness) is named in the clause`, accepted.filter((k) => !advertised.has(k)), []);
    }
    c.check("(reverse) the Setup Assistant's clause does not advertise sessionEnv, which its validator refuses", !rows["Setup Assistant"].advertised.has("sessionEnv"), JSON.stringify([...rows["Setup Assistant"].advertised]));
    const setupSession = await probe(rows["Setup Assistant"].op, "sessionEnv");
    c.check("(reverse) sessionEnv is indeed refused on the Setup Assistant", setupSession.unknownKey, setupSession.text);
    c.check("(reverse) the Lead's clause does not advertise harness, which it refuses", !rows.Lead.advertised.has("harness"), JSON.stringify([...rows.Lead.advertised]));
    const leadHarness = await L.call("project_configure", { projectId: p.id, config: { harness: {} } });
    c.check("(reverse) harness is indeed refused on the Lead as a human-only key", typeof leadHarness.error === "string" && leadHarness.error.startsWith("invalid config: harness may not be set via an agent MCP tool"), JSON.stringify(leadHarness).slice(0, 300));
  }),
  S("mcp-end-user-lead-surface-is-the-dev-surface-minus-daemon-restart", "the Platform Lead of a daemon without dev mode lists exactly the tools the pinned dev-mode Lead surface lists, minus daemon_restart, which is omitted from the list entirely", ["tools/list"], async (c) => {
    const devNames = goldenNames("contract-tools-list-platform-dev.platform.json");
    c.check("(sanity) the pinned dev surface is non-trivial and lists daemon_restart", devNames.length > 10 && devNames.includes("daemon_restart"), String(devNames.length));
    const L = await lead(c);
    const live = (await L.mcp.listTools()).map((t) => t.name).sort();
    c.check("(sanity) the live non-dev surface is non-trivial", live.length > 10, String(live.length));
    c.check("(2) daemon_restart is absent from the non-dev surface", !live.includes("daemon_restart"), JSON.stringify(live));
    const expected = devNames.filter((n) => n !== "daemon_restart");
    c.eq("(1) the missing tools against the dev surface minus daemon_restart", expected.filter((n) => !live.includes(n)), []);
    c.eq("(1) the extra tools beyond the dev surface minus daemon_restart", live.filter((n) => !expected.includes(n)), []);
  }),
  S("mcp-project-update-warns-about-startup-prompts-naming-a-changed-project-name-or-repo-path", "the Lead's project_update answers staleStartupPrompts flagging an agent whose prompt holds a /pickup line or a Projects/<name>/ path segment of the old name or the old repo path (naming the stale field and the agent) but not a prose mention or a clean prompt, warns nothing for a same-value or a superset rename, never edits a prompt, and the human PATCH route flags the same way", ["project_update", "PATCH /api/projects/:id"], async (c) => {
    const L = await lead(c);
    const oldName = c.uniq("old").replace(/-/g, "");
    const p = await c.project(oldName);
    const oldRepo = p.repoPath;
    const newRepo = c.makeRepo();
    const setPrompt = async (a, text) => c.status("the human sets a prompt", await c.api.post(`/api/agents/${a.id}`, { startupPrompt: text }), 200);
    const promptA = `# Lead - ${oldName}\nRepo: ${oldRepo}\nkeep Projects/${oldName}/Orchestrator Log.md always-current\n/pickup ${oldName}\n`;
    const promptB = `This project used to be called ${oldName} before the rename; keep working as usual.`;
    const promptC = "You are a plain worker. Implement the assigned task and report.";
    const [A, B, C] = [await c.agent(p.id, "Orchestrator"), await c.agent(p.id, "Prose-mention"), await c.agent(p.id, "Clean")];
    await setPrompt(A, promptA);
    await setPrompt(B, promptB);
    await setPrompt(C, promptC);
    const promptOf = async (id) => (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((a) => a.id === id)?.startupPrompt;

    const noop = await L.call("project_update", { projectId: p.id, name: oldName });
    c.check("(5) a same-value name patch warns nothing", Array.isArray(noop.staleStartupPrompts) && noop.staleStartupPrompts.length === 0, JSON.stringify(noop).slice(0, 300));
    const newName = `${oldName}x2`;
    const renamed = await L.call("project_update", { projectId: p.id, name: newName });
    c.check("(1) the rename is applied and answers a staleStartupPrompts list", renamed.name === newName && Array.isArray(renamed.staleStartupPrompts), JSON.stringify(renamed).slice(0, 300));
    const ids = (renamed.staleStartupPrompts ?? []).map((w) => w.agentId);
    c.check("(1) the agent with a pickup line and a vault path segment is flagged", ids.includes(A.id), JSON.stringify(renamed.staleStartupPrompts));
    c.check("(2) the agent with only a prose mention is not flagged", !ids.includes(B.id), JSON.stringify(ids));
    c.check("(2) the clean agent is not flagged", !ids.includes(C.id), JSON.stringify(ids));
    const warnA = (renamed.staleStartupPrompts ?? []).find((w) => w.agentId === A.id);
    c.check("(1) the warning names the name field as stale and carries the agent's display name", warnA?.staleFields?.includes("name") === true && warnA?.agentName === "Orchestrator", JSON.stringify(warnA));
    c.check("(6) no prompt was edited by the lint", (await promptOf(A.id)) === promptA && (await promptOf(B.id)) === promptB, "prompts changed");

    const D = await c.agent(p.id, "Superset-check");
    await setPrompt(D, `Repo path: /home/x/${newName}raph/app\n`);
    const superset = await L.call("project_update", { projectId: p.id, name: `${newName}raph` });
    c.check("(3) a superset rename does not flag a prompt that already holds the new longer name", Array.isArray(superset.staleStartupPrompts) && !superset.staleStartupPrompts.some((w) => w.agentId === D.id), JSON.stringify(superset.staleStartupPrompts));

    const rebound = await L.call("project_update", { projectId: p.id, repoPath: newRepo });
    c.check("(4) the repoPath rebind is applied", rebound.repoPath === newRepo && !rebound.error, JSON.stringify(rebound).slice(0, 300));
    const warnRepo = (rebound.staleStartupPrompts ?? []).find((w) => w.agentId === A.id);
    c.check("(4) the agent whose prompt still holds the old repo path is flagged and the warning names repoPath", warnRepo?.staleFields?.includes("repoPath") === true, JSON.stringify(rebound.staleStartupPrompts));

    const E = await c.agent(p.id, "Rest-check");
    const current = `${newName}raph`;
    await setPrompt(E, `/pickup ${current}\n`);
    const patched = await c.api.patch(`/api/projects/${p.id}`, { name: `${current}z` });
    c.status("(7) the human PATCH renames the project", patched, 200);
    const restWarn = (patched.json?.staleStartupPrompts ?? []).find((w) => w.agentId === E.id);
    c.check("(7) the human route flags the same kind of prompt and names the name field", restWarn?.staleFields?.includes("name") === true, JSON.stringify(patched.json?.staleStartupPrompts));
  }),
  S("mcp-lead-project-update-rebinds-the-repo-path-only-for-an-ordinary-project-without-live-worktrees", "the Lead's project_update takes repoPath, refuses a non-repository and the reserved home project and an unknown project, is blocked by a live worktree session (naming it) until that worker exits, updates name and vaultPath beside repoPath, and the Setup Assistant's project_update has no repoPath so a smuggled one rejects the whole call", ["project_update", "tools/list"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const repoA = c.makeRepo();
    const repoB = c.makeRepo();
    const nonRepo = tempDir("ljr-nr-");
    c.onDone(() => { try { fs.rmSync(nonRepo, { recursive: true, force: true }); } catch { /* best-effort */ } });
    const vaultDir = tempDir("ljr-vault-");
    c._cleanup.push(vaultDir);
    const p = await c.project(c.uniq("rebind"), { repoPath: repoA });
    const projectRow = async (id) => (await c.api.get("/api/projects")).json.find((x) => x.id === id);
    const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

    const puProps = Object.keys(((await L.mcp.listTools()).find((t) => t.name === "project_update")?.inputSchema?.properties) ?? {});
    c.check("(0) the Lead's project_update schema lists repoPath", puProps.includes("repoPath"), JSON.stringify(puProps));
    const ok1 = await L.call("project_update", { projectId: p.id, repoPath: repoB });
    c.check("(1) a rebind to another git repository answers the new path and no error", ok1.repoPath === repoB && !errOf(ok1), JSON.stringify(ok1).slice(0, 300));
    c.eq("(1) the stored project agrees", (await projectRow(p.id))?.repoPath, repoB);
    const bad = await L.call("project_update", { projectId: p.id, repoPath: nonRepo });
    c.check("(2) a directory that is not a git repository is refused", /not an existing git repository/.test(errOf(bad)), JSON.stringify(bad));
    c.eq("(2) the refused rebind left the path unchanged", (await projectRow(p.id))?.repoPath, repoB);
    const struct = await L.call("project_update", { projectId: p.id, name: "Renamed", vaultPath: vaultDir, repoPath: repoA });
    c.check("(1b) name, vaultPath and repoPath update together", struct.name === "Renamed" && struct.vaultPath === vaultDir && struct.repoPath === repoA && !errOf(struct), JSON.stringify(struct).slice(0, 300));
    c.eq("(1b) an unknown project is not found", (await L.call("project_update", { projectId: "ghost", repoPath: repoB })).error, "project not found");

    const mgr = await c.manager(p);
    const w = await c.worker(mgr, { title: "feat(judge): live worktree" });
    const blocked = await L.call("project_update", { projectId: p.id, repoPath: repoB });
    c.check("(3) a rebind is blocked while a worker with a live worktree exists", /live worktree session/.test(errOf(blocked)), JSON.stringify(blocked).slice(0, 300));
    c.check("(3) the block names that worker", errOf(blocked).includes(w.id) && Array.isArray(blocked.liveSessions) && blocked.liveSessions.some((s) => s.sessionId === w.id), JSON.stringify(blocked).slice(0, 400));
    c.eq("(3) the blocked rebind left the path unchanged", (await projectRow(p.id))?.repoPath, repoA);
    await mgr.orch.call("worker_stop", { workerSessionId: w.id });
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "the worker exited", timeoutMs: 30000 });
    const ok3 = await L.call("project_update", { projectId: p.id, repoPath: repoB });
    c.check("(3c) the rebind succeeds again once the worker exited", ok3.repoPath === repoB && !errOf(ok3), JSON.stringify(ok3).slice(0, 300));

    const home = (await c.api.get("/api/projects")).json.find((x) => x.id === L.homeProjectId);
    const reserved = await L.call("project_update", { projectId: L.homeProjectId, repoPath: repoB });
    c.check("(5) the reserved home project's rebind is refused as reserved", /reserved/.test(errOf(reserved)), JSON.stringify(reserved).slice(0, 300));
    c.eq("(5) and its path is unchanged", (await projectRow(L.homeProjectId))?.repoPath, home?.repoPath);
    const ordinary = await L.call("project_update", { projectId: p.id, repoPath: repoA });
    c.check("(5d) control: an ordinary project still rebinds", ordinary.repoPath === repoA && !errOf(ordinary), JSON.stringify(ordinary).slice(0, 300));

    const suProps = Object.keys(((await S1.mcp.listTools()).find((t) => t.name === "project_update")?.inputSchema?.properties) ?? {});
    c.check("(4) the Setup Assistant's project_update schema has no repoPath", suProps.length > 0 && !suProps.includes("repoPath"), JSON.stringify(suProps));
    const beforeName = (await projectRow(p.id))?.name;
    const smuggled = await S1.raw("project_update", { projectId: p.id, name: "Setup-rename", repoPath: repoB });
    const text = JSON.stringify(smuggled.raw?.result?.content ?? smuggled.data);
    c.check("(4) a repoPath passed to it is a hard rejection naming repoPath", smuggled.isError === true && text.includes("repoPath"), text.slice(0, 300));
    const after = await projectRow(p.id);
    c.check("(4) neither the path nor the rename was applied", after?.repoPath === repoA && after?.name === beforeName, JSON.stringify(after).slice(0, 300));
  }),

  S("mcp-lead-agent-update-is-a-patch-that-keeps-the-human-only-endpoint-flags-off-the-surface", "the Lead's agent_update applies only the keys it is given, clears the profile on null, refuses an unknown agent, a blank rename and an unknown profile (as the human route does too) without writing, and its input schema lacks endpoint and ioSchema so smuggling them rejects the whole call", ["agent_update", "tools/list"], async (c) => {
    const L = await lead(c);
    const mgr = await c.manager();
    const agent = await c.agent(mgr.p.id, c.uniq("orig"));
    const profile = (await c.api.post("/api/profiles", { name: c.uniq("rig"), description: "", role: "worker" })).json;
    c.check("the profile exists", !!profile?.id, JSON.stringify(profile));
    c.status("the human sets a startup prompt", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: "ORIGINAL PROMPT" }), 200);
    const stored = async () => (await c.api.get(`/api/projects/${mgr.p.id}/agents`)).json.find((a) => a.id === agent.id);

    const au = (await L.mcp.listTools()).find((t) => t.name === "agent_update");
    c.check("agent_update is on the Lead's surface", !!au);
    const props = Object.keys(au?.inputSchema?.properties ?? {}).sort();
    const expected = ["agentId", "appendToStartupPrompt", "name", "profileId", "replaceInStartupPrompt", "startupPrompt"];
    c.check("its input schema is exactly the six prompt/name/profile keys, so no endpoint and no ioSchema", JSON.stringify(props) === JSON.stringify(expected), JSON.stringify(props));

    const gate = [];
    for (const role of ["plain", "worker", "manager", "setup"]) {
      const other = await c.session((await c.agent(mgr.p.id)).id, role);
      c.check(`(role gate) a ${role} session has no loom-platform mount`, !other.boot().mcpServers["loom-platform"], Object.keys(other.boot().mcpServers).join());
      const forced = new McpClient(`${c.daemon.base}/mcp-platform/${other.id}`, other.boot().mcpToken);
      const r = await forced.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "judge", version: "0" } });
      gate.push({ role, status: r.status, body: r.json });
    }
    c.eq("(role gate) every non-platform role is refused when it dials the platform route anyway", gate, ["plain", "worker", "manager", "setup"].map((role) => ({ role, status: 404, body: { error: "no platform surface for this session" } })));
    const r1 = await L.call("agent_update", { agentId: agent.id, name: "Renamed" });
    c.check("(1) a name-only patch sets the name", r1.name === "Renamed", JSON.stringify(r1));
    c.check("(1) and leaves the startup prompt unchanged", r1.startupPrompt === "ORIGINAL PROMPT", JSON.stringify(r1));
    const r2 = await L.call("agent_update", { agentId: agent.id, startupPrompt: "NEW BRIEF" });
    c.check("(1) a startupPrompt-only patch sets the prompt", r2.startupPrompt === "NEW BRIEF", JSON.stringify(r2));
    c.check("(1) and leaves the name unchanged", r2.name === "Renamed", JSON.stringify(r2));
    const r3 = await L.call("agent_update", { agentId: agent.id, profileId: profile.id });
    c.check("(1) a profileId patch sets the assignment", r3.profileId === profile.id, JSON.stringify(r3));
    const r4 = await L.call("agent_update", { agentId: agent.id, name: "Renamed2" });
    c.check("(1) a later name-only patch keeps the assignment", r4.profileId === profile.id && r4.name === "Renamed2", JSON.stringify(r4));
    const r5 = await L.call("agent_update", { agentId: agent.id, profileId: null });
    c.check("(1) profileId null clears the assignment", r5.profileId === null, JSON.stringify(r5));
    const s1 = await stored();
    c.check("(1) the stored agent agrees (REST read)", s1?.name === "Renamed2" && s1.startupPrompt === "NEW BRIEF" && s1.profileId === null, JSON.stringify(s1));

    const ghost = await L.call("agent_update", { agentId: "no-such-agent", name: "x" });
    c.eq("(2) an unknown agent id is the structured not-found error", ghost.error, "agent not found");
    const blank = await L.call("agent_update", { agentId: agent.id, name: "   " });
    c.check("(2) a whitespace-only rename is refused with the not-empty wording", typeof blank.error === "string" && blank.error.includes("must not be empty"), JSON.stringify(blank));
    c.eq("(2) and nothing was written", (await stored())?.name, "Renamed2");

    const bad = await L.call("agent_update", { agentId: agent.id, profileId: "no-such-profile" });
    c.eq("(3) the MCP tool refuses an unknown profile id", bad.error, "profile not found");
    const afterBad = await stored();
    c.check("(3) and the agent keeps its cleared profile and name", afterBad?.profileId === null && afterBad.name === "Renamed2", JSON.stringify(afterBad));
    const rest = await c.api.post(`/api/agents/${agent.id}`, { profileId: "no-such-profile" });
    c.eq("(3) the human route refuses the same id with 404", rest.status, 404);
    c.eq("(3) and the same error text", rest.json?.error, "profile not found");

    const before = await stored();
    const smuggled = await L.raw("agent_update", { agentId: agent.id, name: "Renamed3", endpoint: true, ioSchema: { hacked: true } });
    const text = JSON.stringify(smuggled.raw?.result?.content ?? smuggled.data);
    c.check("(4) smuggling endpoint and ioSchema is a hard rejection naming both keys", smuggled.isError === true && text.includes("endpoint") && text.includes("ioSchema"), text.slice(0, 300));
    const after = await stored();
    c.eq("(4) the rename in the same call was not applied either", after?.name, before?.name);
    c.check("(4) and the human-only flags are untouched", after?.endpoint === before?.endpoint && JSON.stringify(after?.ioSchema ?? null) === JSON.stringify(before?.ioSchema ?? null), JSON.stringify(after));
    c.check("(4) the flags have their default values", after?.endpoint === false && (after.ioSchema ?? null) === null, JSON.stringify(after));
  }),
];
