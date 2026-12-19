import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Compute-host TRUST BOUNDARY (card 0e742b2a). Hermetic: temp DB, in-process routers, no daemon, no ssh.
//   (1) Host management exists on the Platform Lead surface ONLY — no tool with a host name on the manager, worker, assistant,
//       setup or core-tasks routers (a positive control proves the sweep catches a host-shaped name).
//   (2) The Lead's host tools accept NO key material: strict input schemas reject privateKey/passphrase/password, and no
//       tool result contains a private-key marker.
//   (3) No config key can carry a host: the agent project-config validator, the full validator and the Lead's elevated
//       project_configure all reject (or strip) every host-shaped key — nothing is stored.
//   (4) The REST routes are Tier 0 (loopback only): absent from every trust-tier allowlist.
//   (5) hosts/** never imports the agent-text ssh_exec machinery (sshExec / sshPolicy / sshApproval).
//   (6) createHost refuses to adopt an existing Connection (it always makes its own dedicated one).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-htb-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const here = path.dirname(fileURLToPath(import.meta.url));

const { Db } = await import("../dist/db.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { SetupMcpRouter } = await import("../dist/mcp/setup.js");
const { PlatformMcpRouter, validateProjectConfigOverride, validateAgentProjectConfigOverride } = await import("../dist/mcp/platform.js");
const { TaskMcpRouter } = await import("../dist/mcp/server.js");
const { AuditMcpRouter } = await import("../dist/mcp/audit.js");
const { WorkspaceAuditMcpRouter } = await import("../dist/mcp/user-audit.js");
const { RunMcpRouter } = await import("../dist/mcp/run.js");
const { routeTier } = await import("../dist/gateway/trust-tier.js");
const { createHost } = await import("../dist/hosts/store.js");
const { createSshConnection } = await import("../dist/connections/store.js");
const { generateHostKey } = await import("../dist/hosts/keygen.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

const root = mkdtempManaged("loom-htb-root-");
const db = new Db(path.join(root, "t.db"));
const HOSTISH = /(^|_)host(s)?(_|$)|compute|project_host|offload|extra_?leg/i;

const listOf = async (server) => {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "htb", version: "0" });
  await client.connect(c);
  const tools = (await client.listTools()).tools;
  return { tools, client };
};

// ---- (1) surface sweep -------------------------------------------------------------------------------------------------
const svc = { gateQueueForManager: () => ({}) };
const orch = new OrchestrationMcpRouter(db, svc);
const setup = new SetupMcpRouter(db, svc);
const platform = new PlatformMcpRouter(db, svc);
const sweep = (names) => names.filter((n) => HOSTISH.test(n));
for (const role of ["manager", "worker", "assistant"]) {
  const { tools, client } = await listOf(orch.buildServer(`s-${role}`, role));
  check(`(1) orchestration/${role}: no host-shaped tool name (${tools.length} tools swept)`, sweep(tools.map((t) => t.name)).length === 0);
  await client.close();
}
{
  const { tools, client } = await listOf(setup.buildServer());
  check(`(1) setup: no host-shaped tool name (${tools.length} tools swept)`, sweep(tools.map((t) => t.name)).length === 0);
  await client.close();
}
{
  const taskRouter = new TaskMcpRouter(db, {}, async () => { throw new Error("no fetch"); });
  const now = new Date().toISOString();
  db.insertProject({ id: "pT", name: "T", repoPath: root, vaultPath: root, config: {}, createdAt: now, archivedAt: null });
  const { tools, client } = await listOf(taskRouter.buildServer("pT", "sT"));
  check(`(1) core-tasks: no host-shaped tool name (${tools.length} tools swept)`, sweep(tools.map((t) => t.name)).length === 0);
  await client.close();
}
// The auditor, workspace-auditor and run surfaces are separate routers with their own tool lists; sweep them too.
for (const [label, build] of [
  ["audit", () => new AuditMcpRouter(db, {}).buildServer("s-auditor")],
  ["workspace-audit", () => new WorkspaceAuditMcpRouter(db, {}).buildServer("s-workspace-auditor")],
  ["run", () => new RunMcpRouter(db, {}).buildServer("s-run")],
]) {
  const { tools, client } = await listOf(build());
  check(`(1) ${label}: no host-shaped tool name (${tools.length} tools swept)`, tools.length > 0 && sweep(tools.map((t) => t.name)).length === 0);
  await client.close();
}
check("(1) POSITIVE CONTROL: the sweep catches host_create / project_host_configure / host_doctor", sweep(["my_context", "host_create", "project_host_configure", "host_doctor"]).length === 3);
check("(1) POSITIVE CONTROL: the widened pattern catches offload / extra_leg / compute shaped names", sweep(["worker_offload_gate", "gate_extra_leg_run", "run_on_compute"]).length === 3 && sweep(["gate_status", "worker_report"]).length === 0);
const { tools: leadTools, client: leadClient } = await listOf(platform.buildServer("plat-1"));
const leadHost = leadTools.map((t) => t.name).filter((n) => HOSTISH.test(n)).sort();
check(`(1) the Lead surface carries exactly the host tools: ${leadHost.join(",")}`, leadHost.join(",") === "host_create,host_doctor,host_job_define,host_job_list,host_job_remove,host_list,host_probe_key,host_remove,host_update,project_host_configure");

// ---- (1b) NAMED JOBS (cluster card 2): the job TABLE is writable by the Lead only; a worker can only list/run/cancel by name -----------
// A job-shaped name that is NOT one of the worker's four read/run tools is a job-table writer or a free-form runner and must not exist on any non-Lead router.
const JOBISH = /job/i;
const WORKER_JOB_TOOLS = ["job_cancel", "job_list", "job_result", "job_run"];
const jobStray = (names) => names.filter((n) => JOBISH.test(n));
for (const role of ["manager", "assistant"]) {
  const { tools, client } = await listOf(orch.buildServer(`sj-${role}`, role));
  check(`(1b) orchestration/${role}: no job-shaped tool at all (${tools.length} tools swept)`, jobStray(tools.map((t) => t.name)).length === 0);
  await client.close();
}
{
  const calls = [];
  const jobSvc = { gateQueueForManager: () => ({}), workerJobRun: async (...a) => { calls.push(a); return { opId: "x" }; }, workerJobList: () => ({ jobs: [] }) };
  const jobOrch = new OrchestrationMcpRouter(db, jobSvc);
  const { tools, client } = await listOf(jobOrch.buildServer("sj-worker", "worker"));
  const wj = jobStray(tools.map((t) => t.name)).sort();
  check(`(1b) orchestration/worker: its job tools are EXACTLY ${WORKER_JOB_TOOLS.join(",")} (got ${wj.join(",")})`, wj.join(",") === WORKER_JOB_TOOLS.join(","));
  check("(1b) orchestration/worker: no job-table writer name (define/create/update/set/write/edit/register/configure/add/remove/delete)", !wj.some((n) => /define|create|update|set|write|edit|regist|config|add|remov|delet|command|exec|shell/i.test(n)));
  const run = tools.find((t) => t.name === "job_run");
  check("(1b) job_run is strict (additionalProperties:false) with only name/host/args", run.inputSchema.additionalProperties === false && Object.keys(run.inputSchema.properties).sort().join() === "args,host,name");
  const argsSchema = run.inputSchema.properties.args;
  check("(1b) job_run `args` accepts INTEGER values only (no string/array/object value type)", argsSchema.type === "object" && argsSchema.additionalProperties?.type === "integer");
  for (const [label, argv] of [["a string value", { name: "j", args: { n: "1; touch /tmp/x" } }], ["an array value", { name: "j", args: { n: [1] } }], ["a float value", { name: "j", args: { n: 1.5 } }], ["a command field", { name: "j", command: "id" }], ["a shell field", { name: "j", shell: "id" }], ["a path field", { name: "j", path: "/etc" }]]) {
    let rejected = false;
    try { const r = await client.callTool({ name: "job_run", arguments: argv }); rejected = r.isError === true || /invalid|unrecognized|expected/i.test(JSON.stringify(r.content)); } catch { rejected = true; }
    check(`(1b) job_run rejects ${label} at the schema, before the service is called`, rejected);
  }
  check("(1b) none of those hostile calls reached the service", calls.length === 0);
  const okCall = await client.callTool({ name: "job_run", arguments: { name: "j", args: { n: 3 } } });
  check("(1b) POSITIVE CONTROL: a well-formed call DOES reach the service (so the rejections above are the schema's doing)", calls.length === 1 && calls[0][1].args.n === 3 && !okCall.isError);
  await client.close();
}
{
  const { tools, client } = await listOf(setup.buildServer());
  check("(1b) setup: no job-shaped tool", jobStray(tools.map((t) => t.name)).length === 0);
  await client.close();
}
{
  const taskRouter = new TaskMcpRouter(db, {}, async () => { throw new Error("no fetch"); });
  const { tools, client } = await listOf(taskRouter.buildServer("pT", "sT2"));
  check("(1b) core-tasks: no job-shaped tool", jobStray(tools.map((t) => t.name)).length === 0);
  await client.close();
}
for (const [label, build] of [
  ["audit", () => new AuditMcpRouter(db, {}).buildServer("sj-auditor")],
  ["workspace-audit", () => new WorkspaceAuditMcpRouter(db, {}).buildServer("sj-workspace-auditor")],
  ["run", () => new RunMcpRouter(db, {}).buildServer("sj-run")],
]) {
  const { tools, client } = await listOf(build());
  check(`(1b) ${label}: no job-shaped tool (${tools.length} tools swept)`, tools.length > 0 && jobStray(tools.map((t) => t.name)).length === 0);
  await client.close();
}
check("(1b) POSITIVE CONTROL: the job sweep catches define/create-style names and the worker names", jobStray(["job_define", "host_job_define", "run_job_command", "gate_status"]).length === 3 && jobStray(WORKER_JOB_TOOLS).length === 4);
{
  const lj = leadTools.filter((t) => /^host_job_/.test(t.name));
  const def = lj.find((t) => t.name === "host_job_define");
  check("(1b) the Lead's host_job_define is strict and carries no key/secret/password parameter", def.inputSchema.additionalProperties === false && !Object.keys(def.inputSchema.properties).some((p) => /key|secret|pass|token/i.test(p)));
  check("(1b) host_job_define says the user approves the command first", /approval|approve|question_ask/i.test(def.description));
}

// ---- (2) no key material in, none out -------------------------------------------------------------------------------------
const create = leadTools.find((t) => t.name === "host_create");
const props = Object.keys(create.inputSchema.properties ?? {});
check("(2) host_create's schema has no key/secret/password/passphrase parameter", !props.some((p) => /key$|secret|pass/i.test(p) && p !== "hostKeyFingerprint"));
check("(2) host_create is strict: additionalProperties is false", create.inputSchema.additionalProperties === false);
for (const bad of ["privateKey", "passphrase", "password", "secret"]) {
  let rejected = false;
  try {
    const r = await leadClient.callTool({ name: "host_create", arguments: { name: "x", address: "10.0.0.5", user: "u", hostKeyFingerprint: "SHA256:" + "A".repeat(43), [bad]: "k" } });
    rejected = r.isError === true || /unrecognized|invalid/i.test(JSON.stringify(r.content));
  } catch { rejected = true; }
  check(`(2) host_create rejects an extra "${bad}" argument`, rejected);
}
{
  const r = await leadClient.callTool({ name: "host_create", arguments: { name: "labbox", address: "10.0.0.5", user: "loomrun", hostKeyFingerprint: "SHA256:" + "B".repeat(43) } });
  const text = JSON.stringify(r.content);
  check("(2) host_create result carries a public ssh-ed25519 line", /ssh-ed25519 [A-Za-z0-9+\/=]+ /.test(text));
  check("(2) host_create result carries NO private-key marker", !/PRIVATE KEY|openssh-key-v1|BEGIN /.test(text));
  const l = await leadClient.callTool({ name: "host_list", arguments: {} });
  check("(2) host_list result carries NO private-key marker and names the host", !/PRIVATE KEY|openssh-key-v1/.test(JSON.stringify(l.content)) && /labbox/.test(JSON.stringify(l.content)));
}
await leadClient.close();

// ---- (3) config validators ----------------------------------------------------------------------------------------------------
const HOST_KEYS = [{ hosts: [{ id: "h" }] }, { computeHosts: ["h"] }, { hostLegs: [] }, { orchestration: { hosts: ["h"] } }, { orchestration: { extraLegHosts: ["h"] } }, { orchestration: { offloadHost: "h" } }, { hostJobs: [{ name: "j", command: "id" }] }, { orchestration: { jobs: [{ name: "j", command: "id" }] } }, { jobs: [{ name: "j", command: "id" }] }];
for (const k of HOST_KEYS) {
  const label = JSON.stringify(k);
  const a = validateAgentProjectConfigOverride(k);
  const f = validateProjectConfigOverride(k);
  const stored = (r) => r.ok && /host|job/i.test(JSON.stringify(r.value));
  check(`(3) agent validator rejects or strips ${label}, never keeps it`, !stored(a));
  check(`(3) full (human/Lead) validator rejects or strips ${label}, never keeps it`, !stored(f));
}

// ---- (4) REST trust tier ---------------------------------------------------------------------------------------------------------
for (const [m, p] of [["GET", "/api/hosts"], ["POST", "/api/hosts"], ["PATCH", "/api/hosts/:id"], ["DELETE", "/api/hosts/:id"], ["POST", "/api/hosts/:id/doctor"], ["POST", "/api/hosts/probe-key"], ["GET", "/api/projects/:id/hosts"], ["PUT", "/api/projects/:id/hosts"], ["GET", "/api/hosts/:id/jobs"], ["PUT", "/api/hosts/:id/jobs"], ["DELETE", "/api/hosts/:id/jobs/:name"]]) {
  check(`(4) ${m} ${p} is Tier 0 (loopback only)`, routeTier(m, p) === 0);
}
check("(4) POSITIVE CONTROL: routeTier does return a non-zero tier for a known Tier-1 read", routeTier("GET", "/api/projects") !== 0 || routeTier("GET", "/api/sessions") !== 0);

// ---- (5) hosts/** is disjoint from the ssh_exec approval machinery ------------------------------------------------------------------
const hostsDir = path.resolve(here, "..", "src", "hosts");
const FORBIDDEN = /from\s+["'][^"']*(sshExec|sshPolicy|sshApproval|sshShellParse)(\.js)?["']/;
const srcFiles = fs.readdirSync(hostsDir).filter((f) => f.endsWith(".ts"));
check(`(5) hosts/** (${srcFiles.length} files) imports none of sshExec/sshPolicy/sshApproval/sshShellParse`, srcFiles.every((f) => !FORBIDDEN.test(fs.readFileSync(path.join(hostsDir, f), "utf8"))));
check("(5) POSITIVE CONTROL: the matcher catches such an import", FORBIDDEN.test('import { x } from "../connections/sshExec.js";'));

// ---- (6) never adopts an existing Connection --------------------------------------------------------------------------------------
{
  const gen = generateHostKey("pre");
  const pre = createSshConnection(db, { name: "preexisting", host: "10.0.0.9", user: "loom", privateKey: gen.privateKeyPem, hostKeyFingerprint: "SHA256:" + "C".repeat(43) });
  let adopted = false;
  try { const r = createHost(db, { name: "adopt", address: "10.0.0.9", user: "loom", hostKeyFingerprint: "SHA256:" + "C".repeat(43), connectionId: pre.id }); adopted = r.host.connectionId === pre.id; } catch { adopted = false; }
  check("(6) a `connectionId` input never makes createHost adopt an existing connection", !adopted);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
