import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The manager surface's agent-ref tools (agent_get / agent_update / agent_assign_profile) resolve through the
// SAME function worker_spawn uses (id -> name -> slug -> id-prefix, own project only), with the same
// ambiguity and did-you-mean errors. agent_delete stays FULL-id only (destructive).
//
// Proves: name resolves; slug resolves; an ambiguous prefix errors naming the candidates; an unknown ref
// gives a did-you-mean hint; a foreign project's agent is never resolved or named; agent_delete refuses a name.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-mar-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

import { requireHermeticEnv } from "./_guard.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const now = new Date().toISOString();
const db = new Db(path.join(tmpHome, "loom.db"));
db.insertProject({ id: "pMine", name: "Mine", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pOther", name: "Other", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProfile({ id: "profX", name: "Rig X", role: null, description: "x", allowDelta: [], skills: null, model: null, icon: null });

const ID_DEV = "12ab34cd-0000-4000-8000-000000000001";
const ID_QA = "abcd0001-0000-4000-8000-000000000002";
const ID_DUP_A = "feedface-0000-4000-8000-00000000000a";
const ID_DUP_B = "feedface-0000-4000-8000-00000000000b";
const ID_FOREIGN = "deadbeef-0000-4000-8000-000000000009";
db.insertAgent({ id: ID_DEV, projectId: "pMine", name: "Dev", startupPrompt: "DEV PROMPT", position: 0, profileId: null });
db.insertAgent({ id: ID_QA, projectId: "pMine", name: "QA Tester", startupPrompt: "QA PROMPT", position: 1, profileId: null });
db.insertAgent({ id: ID_DUP_A, projectId: "pMine", name: "Alpha", startupPrompt: "A", position: 2, profileId: null });
db.insertAgent({ id: ID_DUP_B, projectId: "pMine", name: "Bravo", startupPrompt: "B", position: 3, profileId: null });
db.insertAgent({ id: ID_FOREIGN, projectId: "pOther", name: "Zebra Foreign", startupPrompt: "OTHER", position: 0, profileId: null });
db.insertSession({
  id: "M", projectId: "pMine", agentId: ID_DEV, engineSessionId: null, title: null, cwd: tmpHome,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role: "manager", parentSessionId: null,
});

const svc = new SessionService(db, { enqueueStdin: () => ({ delivered: false }) }, new OrchestrationControl());
const router = new OrchestrationMcpRouter(db, svc);
const server = router.buildServer("M", "manager");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "manager-agent-ref-test", version: "0" });
await client.connect(clientT);
const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);

try {
  // ---- name + slug resolve on agent_get (the reported bug) ----
  const byName = await call("agent_get", { agentId: "dev" });
  check("agent_get resolves a NAME (case-insensitive)", byName.id === ID_DEV && !byName.error);
  const bySlug = await call("agent_get", { agentId: "qa-tester" });
  check("agent_get resolves a SLUG", bySlug.id === ID_QA && !bySlug.error);
  check("agent_get still resolves a full id and an 8-char prefix",
    (await call("agent_get", { agentId: ID_DEV })).id === ID_DEV && (await call("agent_get", { agentId: "12ab34cd" })).id === ID_DEV);

  // ---- ambiguous prefix names the candidates ----
  const amb = await call("agent_get", { agentId: "feedface" });
  check("agent_get: ambiguous prefix errors naming BOTH candidate ids",
    typeof amb.error === "string" && amb.error.includes("ambiguous") && amb.error.includes(ID_DUP_A) && amb.error.includes(ID_DUP_B));

  // ---- unknown ref gives the did-you-mean hint ----
  const miss = await call("agent_get", { agentId: "Deev" });
  check("agent_get: unknown ref -> does-not-resolve + did-you-mean 'Dev'",
    typeof miss.error === "string" && miss.error.includes("does not resolve to an existing agent") && miss.error.includes("did you mean 'Dev'"));

  // ---- foreign project: not resolved, not named ----
  const foreign = await call("agent_get", { agentId: ID_FOREIGN });
  check("agent_get: another project's agent does not resolve and is never named",
    String(foreign.error).includes("does not resolve") && !String(foreign.error).includes("Zebra") && !String(foreign.error).replace(ID_FOREIGN, "").includes("deadbeef"));
  check("agent_get: a foreign NAME does not resolve", String((await call("agent_get", { agentId: "Zebra Foreign" })).error).includes("does not resolve"));

  // ---- siblings use the same resolver (same errors) ----
  const uName = await call("agent_update", { agentId: "qa-tester", name: "QA Renamed" });
  check("agent_update resolves a SLUG", uName.id === ID_QA && uName.name === "QA Renamed" && !uName.error);
  const uByName = await call("agent_update", { agentId: "Dev", appendToStartupPrompt: "MORE" });
  check("agent_update resolves a NAME", uByName.id === ID_DEV && !uByName.error);
  const uAmb = await call("agent_update", { agentId: "feedface", name: "no" });
  check("agent_update: ambiguous prefix errors naming BOTH candidates, nothing written",
    String(uAmb.error).includes(ID_DUP_A) && String(uAmb.error).includes(ID_DUP_B) && db.getAgent(ID_DUP_A).name === "Alpha");
  const uMiss = await call("agent_update", { agentId: "Deev", name: "x" });
  check("agent_update: unknown ref gets the same did-you-mean hint", String(uMiss.error).includes("did you mean 'Dev'"));
  const apName = await call("agent_assign_profile", { agentId: "Dev", profileId: "profX" });
  check("agent_assign_profile resolves a NAME", apName.id === ID_DEV && apName.profileId === "profX" && !apName.error);
  const apAmb = await call("agent_assign_profile", { agentId: "feedface", profileId: "profX" });
  check("agent_assign_profile: ambiguous prefix errors naming BOTH candidates",
    String(apAmb.error).includes(ID_DUP_A) && String(apAmb.error).includes(ID_DUP_B));
  const apMiss = await call("agent_assign_profile", { agentId: "Deev", profileId: "profX" });
  check("agent_assign_profile: unknown ref gets the same did-you-mean hint", String(apMiss.error).includes("did you mean 'Dev'"));

  // ---- agent_delete stays full-id only ----
  const del = await call("agent_delete", { agentId: "Alpha" });
  check("agent_delete refuses a NAME (full id only) and deletes nothing", del.error != null && db.getAgent(ID_DUP_A) != null);
} finally {
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
