// B1 pty round 2: what a profile bound to an agent confers on the session it starts and on the respawns of that session (TS tests profile-spawn, respawn-profile-attrs), read from the fake engine's
// boot record (argv, settings file) and its first turn.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const flagValue = (argv, flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const allowOf = (boot) => boot.settings.permissions.allow;
const PROFILE_ALLOW = "Bash(echo PROFILE_DELTA_OK:*)";
const PINNED_MODEL = "claude-judge-pinned-model";
const BASELINE = "mcp__loom-tasks";

const profile = async (c, body) => { const r = await c.api.post("/api/profiles", { name: c.uniq("prof"), ...body }); c.status(`(setup) the ${body.role} profile is created`, r, 201); return r.json; };
const bind = async (c, agent, prof, startupPrompt) => {
  c.status("(setup) the profile is bound to the agent", await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.id, ...(startupPrompt === undefined ? {} : { startupPrompt }) }), 200);
};
const stop = async (c, id) => { await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }); await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: `${id} stopped` }); };

export default [
  S("pty-agent-profile-confers-its-role-allowlist-and-model-on-a-default-start-and-a-profile-less-agent-stays-plain", "an agent bound to a manager profile that adds an allow entry and pins a model starts, with no role asked for, as a manager whose turn is the paths block and then the agent's own prompt (the paths block alone when that prompt is blank), whose settings file carries the baseline and the profile's entry and whose argv pins the model; an agent with no profile starts plain with its own prompt as the turn, the default allow list and no model flag; and a default start on an agent bound to a platform or setup profile is a plain session, never elevated", ["POST /api/profiles", "POST /api/agents/:id", "POST /api/agents/:id/sessions"], async (c) => {
    const p = await c.project();
    const mgrProfile = await profile(c, { role: "manager", allowDelta: [PROFILE_ALLOW], model: PINNED_MODEL });
    const mgrAgent = await c.agent(p.id);
    await bind(c, mgrAgent, mgrProfile, "AGENT_MGR_PROMPT");
    const started = await c.api.post(`/api/agents/${mgrAgent.id}/sessions`, {});
    c.status("a session is started on the manager-profile agent with no role asked for", started, 200);
    const mgrBoot = await waitFor(() => c.bootOf(started.json.id), { what: "the profile manager's engine boot" });
    c.eq("the session is a manager, in the response and in the stored row", [started.json.role, (await c.sessionRow(started.json.id))?.role], ["manager", "manager"]);
    c.check("the settings file layers the profile's allow entry onto the baseline", allowOf(mgrBoot).includes(PROFILE_ALLOW) && allowOf(mgrBoot).includes(BASELINE), JSON.stringify(allowOf(mgrBoot)));
    c.eq("the argv pins the profile's model", flagValue(mgrBoot.argv, "--model"), PINNED_MODEL);
    c.check("the orchestration surface is mounted for it", !!mgrBoot.mcpServers["loom-orchestration"], JSON.stringify(Object.keys(mgrBoot.mcpServers)));
    const mgrTurn = await waitFor(() => c.promptsOf(started.json.id)[0], { what: "the profile manager's first turn", timeoutMs: 40000 });
    c.check("its turn is the paths block and then the agent's own prompt", mgrTurn.includes("## Where things live") && mgrTurn.includes("AGENT_MGR_PROMPT") && mgrTurn.indexOf("## Where things live") < mgrTurn.indexOf("AGENT_MGR_PROMPT"), mgrTurn);
    await stop(c, started.json.id);

    const blankAgent = await c.agent(p.id);
    await bind(c, blankAgent, mgrProfile, "");
    const blank = await c.api.post(`/api/agents/${blankAgent.id}/sessions`, {});
    const blankTurn = await waitFor(() => c.promptsOf(blank.json.id)[0], { what: "the blank-prompt manager's first turn", timeoutMs: 40000 });
    c.check("an agent with a blank own prompt on that profile still starts as a manager and gets the paths block alone, with the profile's allow entry", blank.json.role === "manager" && blankTurn.includes("## Where things live") && !blankTurn.includes("AGENT_MGR_PROMPT") && allowOf(c.bootOf(blank.json.id)).includes(PROFILE_ALLOW), blankTurn);
    await stop(c, blank.json.id);

    const plainAgent = await c.agent(p.id);
    await c.api.post(`/api/agents/${plainAgent.id}`, { startupPrompt: "AGENT_PLAIN_PROMPT" });
    const plain = await c.api.post(`/api/agents/${plainAgent.id}/sessions`, {});
    const plainBoot = await waitFor(() => c.bootOf(plain.json.id), { what: "the plain session's engine boot" });
    const plainTurn = await waitFor(() => c.promptsOf(plain.json.id)[0], { what: "the plain session's first turn", timeoutMs: 40000 });
    c.eq("an agent with no profile starts a plain session: no role in the response or the row, its own prompt as the whole turn", [plain.json.role ?? null, (await c.sessionRow(plain.json.id))?.role ?? null, plainTurn], [null, null, "AGENT_PLAIN_PROMPT"]);
    c.check("it has neither the profile's allow entry nor a model flag, and no orchestration surface", !allowOf(plainBoot).includes(PROFILE_ALLOW) && flagValue(plainBoot.argv, "--model") === undefined && !plainBoot.mcpServers["loom-orchestration"], JSON.stringify(plainBoot.argv));
    await stop(c, plain.json.id);

    const auditor = await c.api.post("/api/profiles", { name: c.uniq("prof"), role: "auditor" });
    c.check("an auditor profile cannot be created at all: that role is set only by the dedicated start path", auditor.status === 400 && /caller-set only/.test(auditor.text), auditor.text);
    for (const role of ["platform", "setup"]) {
      const prof = await profile(c, { role });
      const agent = await c.agent(p.id);
      await bind(c, agent, prof);
      const s = await c.api.post(`/api/agents/${agent.id}/sessions`, {});
      const row = await c.sessionRow(s.json.id);
      const boot = await waitFor(() => c.bootOf(s.json.id), { what: `the ${role}-profile session's engine boot` });
      c.check(`a default start on a ${role}-profile agent is a plain session: no role, no elevated surface`, (s.json.role ?? null) === null && (row?.role ?? null) === null && !boot.mcpServers["loom-platform"] && !boot.mcpServers["loom-orchestration"], JSON.stringify([s.json.role, row?.role, Object.keys(boot.mcpServers)]));
      await stop(c, s.json.id);
    }
  }, { own: true }),

  S("pty-resume-and-recycle-keep-the-profile-allowlist-and-model-of-a-worker-and-a-manager", "a worker spawned on a profile that adds an allow entry and pins a model, its resume and its recycle successor, and a manager on such a profile and its recycle successor, all carry the profile's allow entry beside the base allow list in their settings file and the pinned model in their argv, except that a resume names no model flag and inherits the transcript's", ["worker_spawn", "POST /api/sessions/:id/resume", "recycle_me", "worker_recycle"], async (c) => {
    const p = await c.project();
    const wProfile = await profile(c, { role: "worker", allowDelta: [PROFILE_ALLOW], model: PINNED_MODEL });
    const mgrProfile = await profile(c, { role: "manager", allowDelta: [PROFILE_ALLOW], model: PINNED_MODEL });
    const mgrAgent = await c.agent(p.id);
    await bind(c, mgrAgent, mgrProfile, "AGENT_MGR_PROMPT");
    const mgrSession = await c.session(mgrAgent.id, "manager");
    await c.idle(mgrSession.id);
    const orch = c.mcp(mgrSession, "loom-orchestration");
    await orch.init();
    const wAgent = await c.agent(p.id);
    await bind(c, wAgent, wProfile, "AGENT_WORKER_PROMPT");
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): profile respawn card", body: "judge body" })).json;
    const spawn = (await orch.call("worker_spawn", { agentId: wAgent.id, taskId: task.id, kickoffPrompt: "KICK" })).data;
    const wId = spawn.workerSessionId;
    const wBoot = await waitFor(() => c.bootOf(wId), { what: "the worker's engine boot" });
    const carries = (boot) => [allowOf(boot).includes(PROFILE_ALLOW) && allowOf(boot).includes(BASELINE), flagValue(boot.argv, "--model")];
    c.eq("the worker's first engine carries the profile's allow entry beside the baseline and pins the model", carries(wBoot), [true, PINNED_MODEL]);
    await waitFor(async () => (await c.sessionRow(wId))?.engineSessionId, { what: "the worker's engine session id" });
    await stop(c, wId);
    const boots = c.bootCount(wId);
    c.status("the stopped worker is resumed", await c.api.post(`/api/sessions/${wId}/resume`, {}), 200);
    const resumed = await c.bootAfter(wId, boots);
    c.eq("the resumed worker still carries the profile's allow entry and the baseline, and names no model flag", [allowOf(resumed).includes(PROFILE_ALLOW) && allowOf(resumed).includes(BASELINE), flagValue(resumed.argv, "--model")], [true, undefined]);
    const recycled = (await orch.call("worker_recycle", { workerSessionId: wId, handoffSummary: "carry on from the handoff" })).data;
    const successorId = recycled.workerSessionId ?? recycled.newWorkerSessionId ?? recycled.successorSessionId ?? recycled.id;
    c.check("the worker was recycled into a successor", !!successorId, JSON.stringify(recycled).slice(0, 300));
    const succ = successorId ? await waitFor(() => c.bootOf(successorId), { what: "the recycled worker's engine boot", timeoutMs: 40000 }) : null;
    c.eq("the recycled worker's engine carries the profile's allow entry and pins the model again", succ ? carries(succ) : null, [true, PINNED_MODEL]);

    await c.idle(mgrSession.id);
    const mgrRecycle = (await orch.call("recycle_me", { continuationPrompt: "successor: carry on" })).data;
    const mgrNext = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgrSession.id), { what: "the manager's successor", timeoutMs: 60000 }).catch(() => null);
    c.check("the manager recycled itself into a successor", !!mgrNext, JSON.stringify(mgrRecycle).slice(0, 300));
    const mgrBoot = mgrNext ? await waitFor(() => c.bootOf(mgrNext.id), { what: "the manager successor's engine boot", timeoutMs: 40000 }) : null;
    c.eq("the manager's successor carries the profile's allow entry and pins the model", mgrBoot ? carries(mgrBoot) : null, [true, PINNED_MODEL]);
  }, { own: true }),
];
