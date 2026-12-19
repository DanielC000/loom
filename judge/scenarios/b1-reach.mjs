// B1 follow-up (card 32a9dd9e): behaviours the re-judgment of the sampled TS tests showed to be reachable black-box.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { S, own } from "../lib/runner.mjs";
import { lead, operator } from "../lib/surfaces.mjs";
import { fingerprintOf } from "./connections.mjs";
import { callUntilSettled, soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const setGate = (c, p, gateCommand) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { gateCommand } });
const readyWorker = async (c, mgr, title, gate) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.status("the gate command is set", await setGate(c, mgr.p, gate), 200);
  c.commitIn(w.worktreePath, "g.txt", "g\n", title);
  return { w, wm: await w.mcp() };
};
const FAIL_LINE_CMD = `node -e "console.log('FA'+'IL judge-'+'marker.mjs');process.exit(3)"`;
const PASS_CMD = `node -e "process.exit(0)"`;
const FAIL_CMD = `node -e "process.exit(3)"`;
const SLEEP_CMD = `node -e "setTimeout(()=>{},120000)"`;

// Primary card 0e742b2a (commit 72740fe27): the Platform Lead registers ssh compute hosts. These three descriptions say "connection" for the host's own dedicated ssh
// Connection, which no tool takes a key for or returns one of (mcp-lead-host-create-refuses-key-material-and-creates-nothing pins that), so they are exempt by name and on the platform surface only.
const HOST_CONNECTION_TOOLS = {
  host_create: "creates the host's dedicated ssh Connection with a daemon-generated key and returns only the public line",
  host_remove: "deletes the host's dedicated ssh Connection together with the host",
  host_doctor: "reports whether the host's Connection was ever granted to an agent and grants nothing",
};

// Filled from the reference daemon's own answer (the observation run printed it).
// Every host tool of the Lead (hosts record 0e742b2a, Do not: no manager, worker, auditor or setup surface gets one). The manager, supervised-manager, linked-manager and worker
// tool lists are pinned whole by contract-tools-list-manager{,-supervised,-linked} and contract-tools-list-worker, and none names a host tool; this sweep reaches the surfaces
// its own daemon can boot (worker, assistant, setup, platform, manager, auditor).
const HOST_TOOL_NAME = /^(host_|project_host_)/;
const HOST_TOOLS = ["host_create", "host_doctor", "host_job_define", "host_job_list", "host_job_remove", "host_list", "host_probe_key", "host_remove", "host_update", "project_host_configure"];
// toHostView (hosts/store.ts:59-62) spreads ComputeHostRow (hosts/types.ts:42-56) and adds the connection's address, port, user and pinned fingerprint; host_create answers { host, publicKey } (store.ts:105).
const HOST_VIEW_KEYS = ["address", "connectionId", "createdAt", "hostKeyFingerprint", "id", "kind", "lanes", "name", "osFamily", "pathPrefix", "port", "ramFloorMb", "updatedAt", "user", "workDir"];
const keysOf = (o) => Object.keys(o ?? {}).sort();
const HOST_CREATE_PARAMS = "name, address, port, user, hostKeyFingerprint, osFamily, lanes, ramFloorMb, workDir, pathPrefix";
const unknownParamRefusal = (key) => ({
  isError: true,
  data: `MCP error -32602: Input validation error: Invalid arguments for tool host_create: [
  {
    "code": "unrecognized_keys",
    "keys": [
      "${key}"
    ],
    "path": [],
    "message": "Unrecognized param(s): ${key}. Valid params: ${HOST_CREATE_PARAMS}"
  }
]`,
});

export default [
  S("orch-gate-history-cancelled-outcome-and-failing-test", "a cancelled worker gate reads outcome cancelled and never reject, and a rejected row recovers the failing test name from the gate output", ["gate_history", "gate_cancel", "gate_status (worker)", "run_gate"], async (c) => {
    const mgr = await c.manager();
    const red = await readyWorker(c, mgr, "feat(judge): reach red", FAIL_LINE_CMD);
    const redRun = (await red.wm.call("run_gate", {})).data;
    const redStatus = (await red.wm.call("gate_status", { opId: redRun.opId })).data;
    c.check("the failing gate settles with the failing line named", redStatus.state === "settled" && JSON.stringify(redStatus).includes("judge-marker.mjs"), JSON.stringify(redStatus).slice(0, 300));

    const slow = await readyWorker(c, mgr, "feat(judge): reach cancelled", SLEEP_CMD);
    const slowRun = (await slow.wm.call("run_gate", {})).data;
    c.check("a sleeping gate is still queued or running after the sync wait", ["queued", "running"].includes((await slow.wm.call("gate_status", { opId: slowRun.opId })).data?.state), JSON.stringify(slowRun).slice(0, 300));
    await waitFor(async () => (await slow.wm.call("gate_status", { opId: slowRun.opId })).data?.state === "running", { what: "the sleeping gate is running" });
    const cancel = (await slow.wm.call("gate_cancel", { opId: slowRun.opId })).data;
    c.check("gate_cancel answers the worker's own run without an error", !!cancel && typeof cancel === "object" && !cancel.error, JSON.stringify(cancel).slice(0, 300));
    await waitFor(async () => (await slow.wm.call("gate_status", { opId: slowRun.opId })).data?.state === "settled", { what: "the cancelled gate settles", timeoutMs: 40000 });

    const rows = await waitFor(async () => { const h = (await mgr.orch.call("gate_history", {})).data; return h.items.length >= 2 ? h.items : null; }, { what: "both runs in gate_history" });
    const cancelled = rows.find((r) => r.sessionId === slow.w.id);
    const rejected = rows.find((r) => r.sessionId === red.w.id);
    c.eq("the cancelled run reads outcome cancelled, not reject", [cancelled?.outcome, cancelled?.passed], ["cancelled", false]);
    c.eq("the failing run reads reject", rejected?.outcome, "reject");
    c.eq("the rejected row recovers the failing line from the gate output", rejected?.failingTest, "FAIL judge-marker.mjs");
    const counts = (await mgr.orch.call("gate_history", { countsOnly: true })).data;
    c.eq("counts keep cancelled apart from reject", [counts.byOutcome.cancelled, counts.byOutcome.reject], [1, 1]);
  }),

  S("merge-gate-interval-owed-state-last-failure-and-gate-next", "a red periodic gate refuses the landing without advancing the counter and leaves a gate owed and the failure on the status route, the owed gate runs on the next landing and clears both, and gate-next owes the next landing a gate under a wide interval", ["GET /api/projects/:id/merge-gate/status", "POST /api/projects/:id/merge-gate/gate-next", "worker_merge_confirm (merge gate interval)"], async (c) => {
    const mgr = await c.manager();
    const status = async () => (await c.api.get(`/api/projects/${mgr.p.id}/merge-gate/status`)).json;
    const finish = async (w) => (await soloVerdictOfOp(c.api, w.id));
    const done = async (n) => {
      const w = await c.worker(mgr, { title: `feat(judge): interval ${n}` });
      await c.idle(w.id);
      c.commitIn(w.worktreePath, `i${n}.txt`, `${n}\n`, `feat(judge): interval ${n}`);
      await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
      return w;
    };
    const cfg = (o) => c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: o });
    c.status("a red gate command with interval 1", await cfg({ gateCommand: FAIL_CMD, mergeGate: "off", mergeGateInterval: 1 }), 200);
    const w1 = await done(1);
    await mgr.orch.call("worker_merge", { workerSessionId: w1.id });
    c.eq("the first landing is ungated", [(await finish(w1)).merged, (await status()).ungatedSinceLastPass], [true, 1]);

    const w2 = await done(2);
    await mgr.orch.call("worker_merge", { workerSessionId: w2.id });
    const refused = await finish(w2);
    c.check("the periodic red gate refuses the landing", refused.merged === false, JSON.stringify(refused).slice(0, 600));
    const afterRed = await status();
    c.eq("a refused landing does not advance the counter and leaves a gate owed", [afterRed.ungatedSinceLastPass, afterRed.gateOwed, afterRed.nextLandingGated], [1, true, true]);
    c.eq("the status route keeps the failure", afterRed.lastFailure?.result, "fail");

    c.status("the gate command is repaired", await cfg({ gateCommand: PASS_CMD }), 200);
    c.commitIn(w2.worktreePath, "i2b.txt", "2b\n", "feat(judge): interval 2 again");
    await mgr.orch.call("worker_merge", { workerSessionId: w2.id });
    const owedRun = await finish(w2);
    c.check("the owed gate runs on the next landing and it lands", owedRun.merged === true && owedRun.gateRan === true, JSON.stringify(owedRun).slice(0, 600));
    const cleared = await status();
    c.eq("a passing gate clears the owed state, the failure and the counter", [cleared.gateOwed, cleared.lastFailure, cleared.ungatedSinceLastPass], [false, null, 0]);

    c.status("a wide interval", await cfg({ mergeGateInterval: 5 }), 200);
    const w3 = await done(3);
    c.eq("with a wide interval the next landing is not gated", (await status()).nextLandingGated, false);
    c.status("gate-next", await c.api.post(`/api/projects/${mgr.p.id}/merge-gate/gate-next`, {}), 200);
    c.eq("gate-next owes the next landing a gate", [(await status()).gateOwed, (await status()).nextLandingGated], [true, true]);
    await mgr.orch.call("worker_merge", { workerSessionId: w3.id });
    const owed = await finish(w3);
    c.eq("the owed landing really ran the gate", [owed.merged, owed.gateRan, owed.skipReason ?? null], [true, true, null]);
    c.status("an unknown project has no status", await c.api.get("/api/projects/00000000-0000-4000-8000-000000000000/merge-gate/status"), 404);
  }),

  S("merge-gate-red-owed-gate-forces-a-landing-under-a-wide-interval", "under a wide interval a red gate that was owed refuses the landing and stays owed, and once repaired the very next landing runs it although the interval alone would not", ["worker_merge_confirm (owed gate)", "POST /api/projects/:id/merge-gate/gate-next"], async (c) => {
    const mgr = await c.manager();
    const status = async () => (await c.api.get(`/api/projects/${mgr.p.id}/merge-gate/status`)).json;
    const cfg = (o) => c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: o });
    c.status("a red gate command, the gate off, a wide interval", await cfg({ gateCommand: FAIL_CMD, mergeGate: "off", mergeGateInterval: 5 }), 200);
    const w = await c.worker(mgr, { title: "feat(judge): wide owed" });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "o1.txt", "1\n", "feat(judge): wide owed");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    c.eq("by the interval alone the next landing is not gated", [(await status()).interval, (await status()).nextLandingGated], [5, false]);
    c.status("owe the next landing a gate", await c.api.post(`/api/projects/${mgr.p.id}/merge-gate/gate-next`, {}), 200);
    await mgr.orch.call("worker_merge", { workerSessionId: w.id });
    const refused = (await soloVerdictOfOp(c.api, w.id));
    c.check("the owed red gate refuses the landing although the counter is far under the interval, by running the gate and failing", refused.merged === false && refused.gateOwedRefusal !== true && refused.reason === "build gate failed", JSON.stringify(refused).slice(0, 600));
    const afterRed = await status();
    c.eq("the gate is still owed, the counter did not move, and the failure is kept", [afterRed.gateOwed, afterRed.ungatedSinceLastPass, afterRed.nextLandingGated, afterRed.lastFailure?.result], [true, 0, true, "fail"]);

    c.status("the gate command is repaired", await cfg({ gateCommand: PASS_CMD }), 200);
    c.commitIn(w.worktreePath, "o2.txt", "2\n", "feat(judge): wide owed again");
    await mgr.orch.call("worker_merge", { workerSessionId: w.id });
    const landed = (await soloVerdictOfOp(c.api, w.id));
    c.eq("the owed gate runs on the next landing under the wide interval and it lands", [landed.merged, landed.gateRan, landed.skipReason ?? null], [true, true, null]);
    c.eq("a pass clears the owed state and the failure; the interval alone does not gate the one after", [(await status()).gateOwed, (await status()).lastFailure, (await status()).nextLandingGated], [false, null, false]);
  }),

  S("merge-gate-skips-a-docs-only-landing-but-not-a-code-one", "under a red gate command a landing that changes only files under docs/ is let through without running the gate, while a landing that changes code is refused", ["worker_merge_confirm (inert diff)"], async (c) => {
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src", "x.js"), "export const x = 1;\n");
    const g = (...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: repo, stdio: "ignore" });
    g("add", "src/x.js"); g("commit", "-q", "-m", "chore(judge): a source file so the per-repo scan has one");
    c.status("a red gate command", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: { gateCommand: FAIL_CMD } }), 200);
    const land = async (title, dir, file) => {
      const w = await c.worker(mgr, { title });
      await c.idle(w.id);
      if (dir) fs.mkdirSync(path.join(w.worktreePath, dir), { recursive: true });
      c.commitIn(w.worktreePath, file, "text\n", title);
      await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
      await mgr.orch.call("worker_merge", { workerSessionId: w.id });
      return (await soloVerdictOfOp(c.api, w.id));
    };
    const code = await land("feat(judge): code change", "", "code.txt");
    c.check("a code landing under the red gate is refused", code.merged === false && /gate failed/.test(code.reason ?? ""), JSON.stringify(code).slice(0, 300));
    const docs = await land("docs(judge): notes only", "docs", "docs/notes.md");
    c.check("a docs-only landing under the same red gate lands without running it", docs.merged === true && docs.gateRan === false, JSON.stringify(docs).slice(0, 400));
  }),

  S("companion-config-create-needs-a-token-and-a-chat", "creating a companion config without a bot token or without an allowed chat id is refused with a 400 naming the missing field, and nothing is stored", ["POST /api/companion/config", "GET /api/companion/config/:sessionId"], async (c) => {
    const sid = (await c.api.post("/api/companion/provision", { name: c.uniq("comp") })).json.sessionId;
    c.status("the config is retired first", await c.api.del(`/api/companion/config/${sid}`), 200);
    const noToken = await c.api.post("/api/companion/config", { sessionId: sid, allowedChatId: "1" });
    c.check("no token: 400 naming botToken", noToken.status === 400 && /botToken/.test(noToken.json?.error ?? ""), noToken.text);
    const noChat = await c.api.post("/api/companion/config", { sessionId: sid, botToken: "123456:judge-reach-token-ABCD" });
    c.check("no chat id: 400 naming allowedChatId", noChat.status === 400 && /allowedChatId/.test(noChat.json?.error ?? ""), noChat.text);
    c.status("neither refusal stored a config", await c.api.get(`/api/companion/config/${sid}`), 404);
    const created = await c.api.post("/api/companion/config", { sessionId: sid, botToken: "123456:judge-reach-token-ABCD", allowedChatId: "1", enabled: false });
    c.check("with both it is created, disabled so no adapter starts", created.status === 201 && created.json?.enabled === false, created.text.slice(0, 300));
    c.status("the created config is removed again", await c.api.del(`/api/companion/config/${sid}`), 200);
    c.status("and is gone", await c.api.get(`/api/companion/config/${sid}`), 404);
    c.status("the provisioned companion session is stopped", await c.api.post(`/api/sessions/${sid}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(sid))?.processState !== "live", { what: "the companion session is gone" });
    c.eq("no live companion session remains from this scenario", (await c.sessionRow(sid))?.processState !== "live", true);
  }),

  S("requests-amend-successor-lineage-and-empty-patch", "a second session of the same agent can amend the ask the first filed, and an amend naming no field is refused", ["question_amend"], async (c) => {
    const mgr = await c.manager();
    const q = (await mgr.orch.call("question_ask", { title: "reach ask", body: "reach body", type: "decision", options: ["a", "b"] })).data.questionId;
    const empty = (await mgr.orch.call("question_amend", { questionId: q })).data;
    c.check("an amend with no field is refused", !empty.amended && /at least one/.test(empty.error ?? ""), JSON.stringify(empty));
    c.status("the first manager session is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.processState !== "live", { what: "the first manager session is gone" });
    const second = await c.session(mgr.agent.id, "manager");
    const orch = c.mcp(second, "loom-orchestration");
    await orch.init();
    const amended = (await orch.call("question_amend", { questionId: q, title: "Amended by the same agent's other session" })).data;
    c.check("another session of the same agent amends the ask", amended.amended === true, JSON.stringify(amended));
    c.eq("and the title changed", (await c.api.get(`/api/questions/${q}`)).json.title, "Amended by the same agent's other session");
  }),

  own("requests-amend-lead-surface-and-foreign-refusal", "the Platform Lead amends its own ask and a project manager cannot amend the Lead's", ["question_amend", "question_ask"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = await c.session(home.agents[0].id, "platform");
    const L = c.mcp(lead, "loom-platform");
    await L.init();
    const mgr = await c.manager();
    const asked = (await L.call("question_ask", { title: "lead ask", body: "lead body", type: "input" })).data;
    c.check("the Lead files an ask", typeof asked?.questionId === "string", JSON.stringify(asked));
    const mine = (await L.call("question_amend", { questionId: asked.questionId, title: "Lead amended" })).data;
    c.check("the Lead amends its own ask", mine?.amended === true, JSON.stringify(mine));
    c.eq("and it persisted", (await c.api.get(`/api/questions/${asked.questionId}`)).json.title, "Lead amended");
    const foreign = (await mgr.orch.call("question_amend", { questionId: asked.questionId, title: "hijack" })).data;
    c.check("a project manager cannot amend the Lead's ask", !foreign.amended && /own agent lineage/.test(foreign.error ?? ""), JSON.stringify(foreign));
    c.eq("and the title is untouched", (await c.api.get(`/api/questions/${asked.questionId}`)).json.title, "Lead amended");
  }),

  own("setup-templates-human-apply-onto-the-reserved-project-keeps-the-manager-role", "a human template apply onto the reserved setup home succeeds with its manager-role Orchestrator agent", ["POST /api/setup/templates/apply", "GET /api/setup/home"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    c.eq("the setup home is the reserved project", home.project.reserved, true);
    const before = (await c.api.get(`/api/projects/${home.project.id}/agents`)).json.length;
    const applied = await c.api.post("/api/setup/templates/apply", { projectId: home.project.id, templateName: "Solo builder" });
    c.status("Solo builder onto the reserved home", applied, 201);
    const agents = (await c.api.get(`/api/projects/${home.project.id}/agents`)).json;
    const profiles = (await c.api.get("/api/profiles")).json;
    const orch = agents.find((a) => a.name === "Orchestrator");
    c.eq("the Orchestrator agent exists beside the earlier ones and binds a manager profile", [agents.length > before, profiles.find((x) => x.id === orch?.profileId)?.role], [true, "manager"]);
  }),

  own("connections-store-no-tool-on-any-surface-and-no-plaintext-at-rest", "no agent surface (worker, assistant, setup, platform) exposes a connection or host-key tool, and a stored connection secret appears nowhere in the daemon's data directory", ["POST /api/connections", "tools/list (every surface)"], async (c) => {
    const SECRET = `sk-judge-plaintext-probe-${process.pid}-${Date.now().toString(36)}`;
    c.status("a connection is stored", await c.api.post("/api/connections", { name: c.uniq("probe"), host: "api.example.com", authScheme: "bearer", secret: SECRET }), 201);
    const home = (await c.api.get("/api/setup/home")).json;
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): surface probe" });
    const comp = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
    const platformSess = await c.session(home.agents[0].id, "platform");
    const setupSess = await c.session(home.agents[0].id, "setup");
    const surfaces = [
      ["worker", { id: w.id, boot: () => c.bootOf(w.id) }, ["loom-tasks", "loom-orchestration"]],
      ["assistant", { id: comp.json.sessionId, boot: () => c.bootOf(comp.json.sessionId) }, null],
      ["platform", platformSess, ["loom-platform"]],
      ["setup", setupSess, ["loom-setup"]],
      ["manager", mgr.sess, ["loom-tasks", "loom-orchestration"]],
      ["auditor", await c.session(home.agents[0].id, "auditor"), null],
    ];
    for (const [role, sess, servers] of surfaces) {
      await waitFor(() => sess.boot(), { what: `${role} boot` });
      for (const server of servers ?? Object.keys(sess.boot().mcpServers)) {
        const m = c.mcp(sess, server);
        await m.init();
        const tools = await m.listTools();
        const names = tools.map((t) => t.name);
        const grants = tools.filter((t) => /connection/i.test(t.description ?? "") && !/reject|refus|human-only/i.test(t.description ?? "") && !(role === "platform" && Object.hasOwn(HOST_CONNECTION_TOOLS, t.name)));
        c.check(`${role}/${server} has no tool description that grants a connection capability`, grants.length === 0, grants.map((t) => t.name).join());
        c.check(`${role}/${server} lists real tools`, names.length > 0, names.join());
        c.check(`${role}/${server} exposes no connection, repin or host-key tool`, !names.some((n) => /connection|repin|host.?key|fingerprint/i.test(n)), names.filter((n) => /connection|repin|host.?key|fingerprint/i.test(n)).join());
        c.eq(`${role}/${server} lists the compute-host tools only on the platform surface`, names.filter((n) => HOST_TOOL_NAME.test(n)).sort(), role === "platform" ? HOST_TOOLS : []);
      }
    }
    const filesWith = (dir) => {
      const hits = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) hits.push(...filesWith(p));
        else if (e.isFile() && fs.readFileSync(p).includes(SECRET)) hits.push(p);
      }
      return hits;
    };
    c.eq("the plaintext secret is in no file under the daemon home", filesWith(c.daemon.loomHome), []);
  }),

  own("mcp-lead-host-create-refuses-key-material-and-creates-nothing", "the Lead's host_create refuses a privateKey or a passphrase argument as an unknown key before anything runs and creates no host and no connection, while the same call without one registers the host and answers only the public key line", ["tools/call loom-platform/host_create", "tools/call loom-platform/host_list", "tools/call loom-platform/host_remove", "GET /api/connections"], async (c) => {
    const L = await lead(c);
    const base = { name: c.uniq("host"), address: "192.0.2.1", user: "judge", hostKeyFingerprint: fingerprintOf("judge-host-pin") };
    const hostsOf = async () => (await L.call("host_list")).hosts;
    let reads = 0;
    const connsOf = async () => {
      const r = await c.api.get("/api/connections");
      c.check(`(read ${++reads}) GET /api/connections answers 200 and an array`, r.status === 200 && Array.isArray(r.json), `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
      return Array.isArray(r.json) ? r.json : [];
    };
    const idsOf = (list) => list.map((x) => x.id).sort();
    const hostsBefore = await hostsOf();
    const connsBefore = await connsOf();
    for (const extra of [{ privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-key\n-----END OPENSSH PRIVATE KEY-----\n" }, { passphrase: "judge-passphrase" }]) {
      const key = Object.keys(extra)[0];
      const r = await L.raw("host_create", { ...base, ...extra });
      c.eq(`(${key}) the whole refusal`, { isError: r.isError, data: r.data }, unknownParamRefusal(key));
    }
    c.eq("(refused) host_list is unchanged", await hostsOf(), hostsBefore);
    c.eq("(refused) no connection was created", idsOf(await connsOf()), idsOf(connsBefore));

    const made = await L.call("host_create", base);
    c.check("(control) the same call without a key registers the host", made?.host?.name === base.name && made.host.address === base.address, JSON.stringify(made).slice(0, 300));
    c.eq("(control) the answer carries exactly the host and the public key line", keysOf(made), ["host", "publicKey"]);
    c.eq("(control) the host view carries exactly the registered fields and no key field", keysOf(made?.host), HOST_VIEW_KEYS);
    c.check("(control) it answers an ssh-ed25519 public line and no private key material", typeof made?.publicKey === "string" && made.publicKey.startsWith("ssh-ed25519 ") && !/PRIVATE KEY|passphrase/i.test(JSON.stringify(made)), JSON.stringify(made).slice(0, 300));
    const listed = await hostsOf();
    c.eq("(control) the host appears in host_list", listed.map((h) => h.name), [...hostsBefore.map((h) => h.name), base.name]);
    c.eq("(control) every host_list row carries exactly the registered fields", listed.map(keysOf), listed.map(() => HOST_VIEW_KEYS));
    const connsMade = await connsOf();
    c.eq("(control) the connection list gained exactly the host's dedicated connection", idsOf(connsMade), idsOf([...connsBefore, { id: made?.host?.connectionId }]));
    c.check("(control) host_list and the connection list carry no private key material", !/PRIVATE KEY/i.test(JSON.stringify([listed, connsMade])), "key material listed");
    c.eq("(control) host_remove answers ok", await L.call("host_remove", { hostId: made.host.id }), { ok: true });
    c.eq("(control) host_list is back to the start", await hostsOf(), hostsBefore);
    c.eq("(control) the dedicated connection is gone with the host", idsOf(await connsOf()), idsOf(connsBefore));
  }),

  own("gate-slots-are-shared-by-self-checks-and-merges-and-a-merge-outranks-a-later-self-check", "with one gate slot a worker's run_gate waits behind the one already running, and a merge confirm that arrives after a queued self-check is admitted before it", ["run_gate (cap)", "worker_merge_confirm (gate queue)", "gate_queue"], async (c) => {
    const mgr = await c.manager();
    const other = await c.manager();
    c.status("one gate slot", await c.api.patch("/api/platform/config", { maxConcurrentGates: 1 }), 200);
    const slow = `node -e "setTimeout(()=>{},8000)"`;
    for (const m of [mgr, other]) c.status("a slow gate command", await setGate(c, m.p, slow), 200);
    const ready = async (mg, n) => {
      const w = await c.worker(mg, { title: `feat(judge): slot ${n}` });
      await c.idle(w.id);
      c.commitIn(w.worktreePath, `slot${n}.txt`, `${n}\n`, `feat(judge): slot ${n}`);
      return { w, wm: await w.mcp() };
    };
    const a = await ready(mgr, 1);
    const b = await ready(other, 2);
    const m = await ready(mgr, 3);
    await m.wm.call("worker_report", { status: "done", summary: "s" });
    await mgr.orch.call("worker_merge", { workerSessionId: m.w.id });
    const entries = async () => (await c.api.get("/api/gates/active")).json.gates;
    const running = async () => (await entries()).filter((e) => e.phase === "running");
    const queued = async () => (await entries()).filter((e) => e.phase === "queued");
    const first = a.wm.call("run_gate", {});
    first.catch(() => {});
    await waitFor(async () => (await running()).length === 1, { what: "the first self-check running", timeoutMs: 40000 }).catch(() => {});
    const second = b.wm.call("run_gate", {});
    second.catch(() => {});
    await waitFor(async () => (await queued()).length === 1, { what: "the other project's self-check queued", timeoutMs: 40000 }).catch(() => {});
    c.eq("one gate slot: a self-check from another project waits behind the running one", [(await mgr.orch.call("gate_queue", {})).data.cap, (await running()).map((e) => e.gateType), (await queued()).map((e) => e.gateType)], [1, ["worker"], ["worker"]]);
    const mergeDone = callUntilSettled(mgr.orch, "worker_merge_confirm", { workerSessionId: m.w.id });
    mergeDone.catch(() => {});
    await waitFor(async () => (await queued()).length === 2, { what: "the merge confirm queued too", timeoutMs: 40000 }).catch(() => {});
    c.eq("the merge that arrived last is first in line, ahead of the self-check queued before it", (await queued()).map((e) => [e.queuePosition, e.gateType]), [[1, "merge"], [2, "worker"]]);
    const ran = [];
    await waitFor(async () => { for (const r of await running()) if (!ran.some((x) => x.gateType === r.gateType && x.branch === r.branch)) ran.push(r); return ran.length >= 3; }, { what: "all three gates to have run", timeoutMs: 90000, intervalMs: 500 }).catch(() => {});
    c.eq("they ran one at a time: the first self-check, then the merge, then the queued self-check", ran.map((r) => [r.gateType, r.branch]), [["worker", a.w.branch], ["merge", m.w.branch], ["worker", b.w.branch]]);
    await mergeDone;
  }),

  S("worker-run-gate-pins-the-test-concurrency-env", "the gate command a worker's run_gate runs sees exactly three test lanes in its environment", ["run_gate", "gate_status (worker)"], async (c) => {
    const mgr = await c.manager();
    const probe = `node -e "console.log('FAIL lanes='+process.env.LOOM_GATE_TEST_CONCURRENCY);process.exit(3)"`;
    const g = await readyWorker(c, mgr, "feat(judge): lanes probe", probe);
    const run = (await g.wm.call("run_gate", {})).data;
    const st = (await g.wm.call("gate_status", { opId: run.opId })).data;
    c.check("the gate saw lanes=3", JSON.stringify([run, st]).includes("lanes=3"), JSON.stringify(st).slice(0, 500));
    const ev = (await c.api.get("/api/orchestration/events?kinds=worker_gate")).json.filter((e) => e.workerSessionId === g.w.id || e.detail?.opId === run.opId);
    c.check("the failing run filed one worker_gate event carrying the op id, the exit code and the output tail", ev.length === 1 && ev[0].detail?.opId === run.opId && ev[0].detail?.exitCode === 3 && JSON.stringify(ev[0].detail).includes("lanes=3"), JSON.stringify(ev).slice(0, 600));
  }),

  own("platform-cross-project-task-unknown-column-unknown-project-and-prefix", "the Lead's project_task_update refuses an unknown column and leaves the card, the task tools refuse an unknown project, and a project id prefix resolves", ["project_task_update", "project_task_get", "list_all_tasks"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = await c.session(home.agents[0].id, "platform");
    const L = c.mcp(lead, "loom-platform");
    await L.init();
    const call = async (tool, args) => (await L.call(tool, args)).data;
    const err = (d) => (typeof d === "string" ? d : d?.error ?? "");
    const GHOST = "00000000-0000-4000-8000-000000000000";
    const p = await c.project();
    const card = await call("project_task_create", { projectId: p.id, title: "feat(judge): column guard" });
    const before = (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey;
    c.check("an unknown column is refused naming the column", /unknown column "no-such-lane"/.test(err(await call("project_task_update", { projectId: p.id, taskId: card.id, columnKey: "no-such-lane" }))));
    c.eq("and the card stayed where it was", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, before);
    c.eq("project_task_get refuses an unknown project", err(await call("project_task_get", { projectId: GHOST, taskId: card.id })), "project not found");
    c.eq("project_task_update refuses an unknown project", err(await call("project_task_update", { projectId: GHOST, taskId: card.id, title: "feat(judge): nowhere" })), "project not found");
    c.eq("list_all_tasks refuses an unknown project", err(await call("list_all_tasks", { projectId: GHOST })), "project not found");
    const viaPrefix = await call("project_task_get", { projectId: p.id.slice(0, 8), taskId: card.id });
    c.eq("a project id prefix resolves", viaPrefix.title, "feat(judge): column guard");

    const A_T = "fix(orchestration): phantom session after spawn failure";
    const A_B = "session e7f1a2b3-9c4d-4e5f-8a6b-1c2d3e4f5a6b on branch loom/1a2b3c4d5e6f never got an engine.";
    const B_T = "fix(orchestration): worker_stop lies about a phantom session";
    const B_B = "same defect, session e7f1a2b3-9c4d-4e5f-8a6b-1c2d3e4f5a6b, branch loom/1a2b3c4d5e6f, worker_stop returned stopped:true anyway.";
    const first = await call("project_task_create", { projectId: p.id, title: A_T, body: A_B });
    const advised = await call("project_task_create", { projectId: p.id, title: B_T, body: B_B });
    c.check("a suspected duplicate is still created and carries a related advisory naming the first card", !!advised.id && advised.related?.taskId === first.id, JSON.stringify(advised).slice(0, 300));
    const forced = await call("project_task_create", { projectId: p.id, title: B_T, body: B_B, allowDuplicate: true });
    c.check("allowDuplicate creates it with no advisory", !!forced.id && forced.related === undefined, JSON.stringify(forced).slice(0, 300));
    const newer = await call("project_task_create", { projectId: p.id, title: B_T, body: B_B, supersedes: first.id });
    const newerBody = (await c.api.get(`/api/tasks/${newer.id}`)).json.body;
    const firstBody = (await c.api.get(`/api/tasks/${first.id}`)).json.body;
    c.check("supersedes records the relation on both cards", !!newer.id && newerBody.includes(`Supersedes: ${first.id}`) && firstBody.includes(`Superseded by: ${newer.id}`), `${newerBody.slice(-200)} | ${firstBody.slice(-200)}`);

    const b = [];
    for (let i = 0; i < 3; i++) b.push(await call("project_task_create", { projectId: p.id, title: `feat(judge): batch ${i}` }));
    const ids = b.map((x) => x.id);
    const moved = await call("project_task_update", { projectId: p.id, taskIds: ids, columnKey: "in_progress" });
    c.check("a batch move answers one result per id, in order", Array.isArray(moved) && moved.length === 3 && moved.every((r, i) => r.taskId === ids[i] && !r.error && r.task?.columnKey === "in_progress"), JSON.stringify(moved).slice(0, 300));
    c.eq("and it persisted on all three", await Promise.all(ids.map(async (id) => (await c.api.get(`/api/tasks/${id}`)).json.columnKey)), ["in_progress", "in_progress", "in_progress"]);
    const partial = await call("project_task_update", { projectId: p.id, taskIds: [ids[0], GHOST, ids[1]], priority: "p0" });
    c.check("a bad id in a batch reports its own error and the good ones still apply", partial.find((r) => r.taskId === GHOST)?.error !== undefined && !partial.find((r) => r.taskId === ids[0])?.error && !partial.find((r) => r.taskId === ids[1])?.error, JSON.stringify(partial).slice(0, 300));
    c.eq("the good cards took the priority", await Promise.all([ids[0], ids[1]].map(async (id) => (await c.api.get(`/api/tasks/${id}`)).json.priority)), ["p0", "p0"]);
    c.check("taskIds with a title is refused", /title\/body/.test(err(await call("project_task_update", { projectId: p.id, taskIds: ids, title: "feat(judge): same" }))));
    c.check("taskIds with neither or both of taskId and taskIds is refused", /taskId or taskIds/.test(err(await call("project_task_update", { projectId: p.id, priority: "p1" }))) && /not both/.test(err(await call("project_task_update", { projectId: p.id, taskId: ids[0], taskIds: [ids[1]], priority: "p1" }))));

    const rowsOf = (d) => (Array.isArray(d) ? d : d?.items ?? d?.tasks ?? []);
    const doneCard = await call("project_task_create", { projectId: p.id, title: "feat(judge): finished card", body: "finished body", columnKey: "done" });
    const dflt = rowsOf(await call("list_all_tasks", { projectId: p.id }));
    c.check("the default list is a summary without bodies and leaves out done cards", dflt.length > 0 && dflt.every((t) => t.body === undefined) && !dflt.some((t) => t.id === doneCard.id), JSON.stringify(dflt).slice(0, 300));
    c.check("includeDone brings the done card back", rowsOf(await call("list_all_tasks", { projectId: p.id, includeDone: true })).some((t) => t.id === doneCard.id));
    c.check("includeBody returns bodies", rowsOf(await call("list_all_tasks", { projectId: p.id, includeDone: true, includeBody: true })).find((t) => t.id === doneCard.id)?.body === "finished body");
    const onlyDone = rowsOf(await call("list_all_tasks", { projectId: p.id, includeDone: true, columns: ["done"] }));
    c.check("columns narrows to the named column", onlyDone.length > 0 && onlyDone.every((t) => t.columnKey === "done"), JSON.stringify(onlyDone).slice(0, 300));
    const empty = await call("list_all_tasks", { projectId: (await c.project()).id });
    c.check("a project with no qualifying card answers with an explicit message, never a bare empty list", !Array.isArray(empty) && Array.isArray(empty?.tasks) && empty.tasks.length === 0 && typeof empty.message === "string", JSON.stringify(empty));
  }),

  S("companion-write-routes-refuse-a-non-assistant-session", "the companion bindings, allowed-senders and pairing writes refuse a worker session with 400 and an unknown session with 404, write nothing, and still accept an assistant session", ["POST /api/companion/bindings", "POST /api/companion/allowed-senders", "POST /api/companion/pairing"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): companion gate" });
    const comp = (await c.api.post("/api/companion/provision", { name: c.uniq("comp") })).json.sessionId;
    const GHOST = "00000000-0000-4000-8000-000000000000";
    const bindingsBefore = (await c.api.get("/api/companion/bindings")).json.length;
    const routes = [
      ["bindings", (sessionId) => ({ sessionId, channel: "telegram", chatId: "920920001", scope: "dm" })],
      ["allowed-senders", (sessionId) => ({ sessionId, channel: "telegram", senderId: "u1" })],
      ["pairing", (sessionId) => ({ sessionId, grantType: "dm-bind" })],
    ];
    for (const [route, body] of routes) {
      const wrong = await c.api.post(`/api/companion/${route}`, body(w.id));
      c.check(`${route}: a worker session is refused with 400 naming the role`, wrong.status === 400 && /not a companion/.test(wrong.json?.error ?? ""), wrong.text);
      c.status(`${route}: an unknown session is a 404`, await c.api.post(`/api/companion/${route}`, body(GHOST)), 404);
    }
    c.eq("no refused write created a binding", (await c.api.get("/api/companion/bindings")).json.length, bindingsBefore);
    for (const [route, body] of routes) c.status(`${route}: an assistant session is accepted`, await c.api.post(`/api/companion/${route}`, body(comp)), 201);
  }),

  S("connections-are-not-a-project-config-field", "a connections key in a project config is refused and stores nothing, whether it comes through the REST PATCH (400), the Platform Lead's project_configure or a manager's project_update", ["PATCH /api/projects/:id/config", "project_configure (platform)", "project_update (manager)"], async (c) => {
    const p = await c.project();
    const bad = await c.api.patch(`/api/projects/${p.id}/config`, { connections: [{ name: "evil", host: "evil.example", authScheme: "bearer", secret: "sk-judge-config-probe" }] });
    c.check("the PATCH is refused naming the key", bad.status === 400 && /connections/.test(bad.json?.error ?? ""), bad.text.slice(0, 300));
    const after = await c.api.get(`/api/projects/${p.id}`);
    c.check("nothing was stored: the project carries no connections and no secret", !JSON.stringify(after.json).includes("connections") && !JSON.stringify(after.json).includes("sk-judge-config-probe"), JSON.stringify(after.json).slice(0, 300));
    c.status("a valid key still patches", await c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { mergeGateInterval: 2 } }), 200);
    const lead = await operator(c, "platform");
    const viaLead = await lead.call("project_configure", { projectId: p.id, config: { connections: [{ name: "evil", host: "evil.example", authScheme: "bearer", secret: "sk-judge-config-probe" }] } });
    c.check("the Platform Lead's project_configure refuses a connections key naming it", typeof viaLead?.error === "string" && /connections/.test(viaLead.error), JSON.stringify(viaLead).slice(0, 300));
    const viaMgr = await (await c.manager(p)).orch.call("project_update", { projectId: p.id, config: { connections: [{ name: "evil", host: "evil.example", authScheme: "bearer", secret: "sk-judge-config-probe" }] } });
    c.check("a manager's project_update refuses it too, in its error field naming the key", typeof viaMgr.data?.error === "string" && /connections/.test(viaMgr.data.error), JSON.stringify(viaMgr).slice(0, 300));
    const stored = JSON.stringify((await c.api.get(`/api/projects/${p.id}`)).json);
    c.check("and neither stored a connection or the secret", !stored.includes("sk-judge-config-probe") && !stored.includes("evil.example"), stored.slice(0, 300));
  }),

  own("setup-templates-agent-surface-refuses-a-field-carrying-profile-collision", "through the setup assistant's tool a template apply is refused when a profile of a bundled name carries vaultWrite, and nothing is written", ["template_apply (setup)"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const sess = await c.session(home.agents[0].id, "setup");
    const S1 = c.mcp(sess, "loom-setup");
    await S1.init();
    c.status("a later profile named Dev that carries vaultWrite", await c.api.post("/api/profiles", { name: "Dev", role: "worker", description: "collision", vaultWrite: true }), 201);
    const p = await c.project();
    const r = (await S1.call("template_apply", { projectId: p.id, templateName: "Solo builder" })).data;
    c.check("the agent-side apply is refused naming the profile and its field", /vaultWrite/.test(typeof r === "string" ? r : r?.error ?? "") && !r?.agents, JSON.stringify(r).slice(0, 300));
    c.eq("and no agent was written", (await c.api.get(`/api/projects/${p.id}/agents`)).json.length, 0);
    c.status("while the human route still applies it", await c.api.post("/api/setup/templates/apply", { projectId: (await c.project()).id, templateName: "Solo builder" }), 201);
  }),

  S("orch-worker-message-delivery-itself-arms-busy", "a worker_message that starts a long turn makes the very next worker_message queue at position 1, with no separate REST turn in between", ["worker_message"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    const first = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "FAKE:SLEEP 6000" })).data;
    c.eq("the long-turn message is delivered at once", [first.delivered, first.queued ?? false], [true, false]);
    const second = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "arrives during that turn" })).data;
    c.eq("the next message queues at position 1", [second.delivered, second.queued, second.position], [false, true, 1]);
  }),

  S("worker-run-gate-failure-nudge-reaches-the-worker", "a worker gate that outlasts the sync wait and then fails pushes exactly one failure nudge naming the op id into the worker's own session", ["run_gate", "gate_status (worker)"], async (c) => {
    const mgr = await c.manager();
    const slowRed = `node -e "setTimeout(()=>process.exit(3),20000)"`;
    const g = await readyWorker(c, mgr, "feat(judge): slow red gate", slowRed);
    const run = (await g.wm.call("run_gate", {})).data;
    c.check("the slow gate did not answer a verdict at once", !!run.opId && run.passed === undefined, JSON.stringify(run).slice(0, 300));
    const nudge = await waitFor(() => c.promptsOf(g.w.id).find((t) => t.includes("[loom:gate-failed]")), { what: "the failure nudge reaches the worker", timeoutMs: 90000 });
    c.check("it names the op id", nudge.includes(run.opId), nudge.slice(0, 300));
    await afterQueued(c, g.w.id);
    c.eq("and only one such nudge is in the session once everything queued behind the first has been delivered", notesOf(c.promptsOf(g.w.id), "[loom:gate-failed]").length, 1);
  }),

  S("session-spawn-disallowed-tools-run-role", "a run started through a project key and an endpoint agent spawns with only the human-prompt tools disallowed, before --strict-mcp-config", ["POST /api/runs", "POST /api/projects/:id/keys", "spawn recipe invariant (env scrub, per-role disallowedTools)"], async (c) => {
    const p = await c.project();
    const ep = await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("ep") });
    c.status("an agent is created", ep, 201);
    c.status("it is flagged as an endpoint", await c.api.post(`/api/agents/${ep.json.id}`, { endpoint: true }), 200);
    const key = await c.api.post(`/api/projects/${p.id}/keys`, { name: "judge", endpointAgentIds: [ep.json.id] });
    c.status("a key allowlisting it is created", key, 201);
    const seen = c.fakeEvents().filter((e) => e.ev === "boot").length;
    const run = await c.api.req("POST", "/api/runs", { agent: ep.json.id, input: "judge run" }, { auth: false, headers: { authorization: `Bearer ${key.json.plaintext}` } });
    c.status("the run is accepted", run, 202);
    const boot = await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot").slice(seen).find((e) => e.argv?.includes("--disallowedTools")), { what: "the run's engine booted with a disallow list", timeoutMs: 40000 });
    const i = boot.argv.indexOf("--disallowedTools");
    const list = [];
    for (let j = i + 1; j < boot.argv.length && !boot.argv[j].startsWith("-"); j++) list.push(...boot.argv[j].split(/[\s,]+/).filter(Boolean));
    c.eq("only the human-prompt tools are disallowed, no scheduling tools", list, ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"]);
    c.check("the list sits before --strict-mcp-config", i < boot.argv.indexOf("--strict-mcp-config"), boot.argv.filter((x) => x.startsWith("-")).join(" "));
  }),
];
