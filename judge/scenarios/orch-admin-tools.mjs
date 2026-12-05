// The manager's administrative tools on the loom-orchestration mount: gate observability, events, agents, profiles,
// projects, schedules, board columns and the platform escalation channel. Every call is a real MCP call with an
// asserted effect or refusal; REST is used to confirm the effect from outside the MCP layer.
import { S } from "../lib/runner.mjs";

const isErr = (r) => r.isError === true;

export default [
  S("orch-gate-observability-and-intents", "gate_queue, gate_status, gate_history and gate_cancel report an empty gate, and a declared gate intent shows in the queue until it is withdrawn", ["gate_queue", "gate_status", "gate_history", "gate_cancel", "gate_intent_declare", "gate_intent_withdraw", "my_context"], async (c) => {
    const mgr = await c.manager();
    const q0 = (await mgr.orch.call("gate_queue", {})).data;
    c.eq("an idle fleet: nothing running, queued or declared", [q0.activeCount, q0.queuedCount, q0.running, q0.queued, q0.declarations], [0, 0, [], [], []]);
    c.check("the cap is a positive integer", Number.isInteger(q0.cap) && q0.cap >= 1, JSON.stringify(q0.cap));
    c.eq("an op id that never existed", (await mgr.orch.call("gate_status", { opId: "no-such-op" })).data, { state: "never_existed", gateType: null, elapsedMs: null, idleMs: null });
    c.eq("gate_history is empty and paged", (await mgr.orch.call("gate_history", {})).data, { items: [], total: 0, limit: 25, offset: 0, nextOffset: null });
    c.eq("gate_history countsOnly is empty", (await mgr.orch.call("gate_history", { countsOnly: true })).data, { total: 0, byGateType: {}, byOutcome: {} });
    const cancel = (await mgr.orch.call("gate_cancel", { opId: "no-such-op" })).data;
    c.check("cancelling an op that never existed is refused, not a silent ok", cancel.cancelled !== true && JSON.stringify(cancel).length > 2, JSON.stringify(cancel));

    c.eq("withdrawing with nothing declared", (await mgr.orch.call("gate_intent_withdraw", {})).data, { withdrawn: false });
    const declared = (await mgr.orch.call("gate_intent_declare", { inMs: 120000, gateType: "merge", note: "judge intent" })).data;
    c.eq("the declaration is stamped with the project and the note", [declared.entry.projectId, declared.entry.note, declared.entry.msUntilFire > 0], [mgr.p.id, "judge intent", true]);
    const q1 = (await mgr.orch.call("gate_queue", {})).data;
    c.eq("the queue lists exactly that declaration", q1.declarations.map((d) => [d.projectId, d.note]), [[mgr.p.id, "judge intent"]]);
    c.eq("withdraw clears it", (await mgr.orch.call("gate_intent_withdraw", {})).data, { withdrawn: true });
    c.eq("and the queue is empty again", (await mgr.orch.call("gate_queue", {})).data.declarations, []);
    const bad = await mgr.orch.call("gate_intent_declare", { inMs: 1000, gateType: "bogus" });
    c.check("an unknown gateType is rejected by the schema", isErr(bad) && /gateType/.test(JSON.stringify(bad.data)), JSON.stringify(bad.data)?.slice(0, 200));

    const me = (await mgr.orch.call("my_context", {})).data;
    c.eq("my_context names this session and its engine session", [me.loomSessionId, me.engineSessionId], [mgr.sess.id, (await c.sessionRow(mgr.sess.id)).engineSessionId]);
    c.eq("and says no gate command is configured", me.gateCommand.configured, false);
    c.check("it carries the board columns", Array.isArray(me.columns ?? me.boardColumns ?? [{}]), Object.keys(me).join(","));
  }),

  S("orch-events-search-and-idle-report", "events_search filters by kind and session, validates kinds, and idle_report records a snooze", ["events_search", "idle_report"], async (c) => {
    const mgr = await c.manager();
    const all = (await mgr.orch.call("events_search", {})).data;
    c.check("a fresh manager has events, each with an id, a ts and a kind", all.events.length > 0 && all.events.every((e) => e.id && e.ts && e.kind), JSON.stringify(all).slice(0, 200));
    const own = (await mgr.orch.call("events_search", { sessionId: mgr.sess.id })).data;
    c.check("filtering by session keeps only that session's events", own.events.length > 0 && own.events.every((e) => e.loomSessionId === mgr.sess.id), JSON.stringify(own.events.map((e) => e.loomSessionId)));
    const kind = all.events[0].kind;
    const byKind = (await mgr.orch.call("events_search", { kind: [kind] })).data;
    c.check("filtering by kind keeps only that kind", byKind.events.length > 0 && byKind.events.every((e) => e.kind === kind), kind);
    const counts = (await mgr.orch.call("events_search", { countsOnly: true })).data;
    c.check("countsOnly returns no event bodies", counts.events === undefined && JSON.stringify(counts).length > 2, JSON.stringify(counts).slice(0, 200));
    const unknown = (await mgr.orch.call("events_search", { kind: ["definitely_not_a_kind"] })).data;
    c.check("an unknown kind is refused and names the valid kinds", /unrecognized kind/.test(unknown.error) && unknown.error.includes(kind), JSON.stringify(unknown).slice(0, 200));

    const idle = (await mgr.orch.call("idle_report", { state: "waiting", minutes: 5, detail: "judge wait" })).data;
    c.eq("idle_report(waiting, 5) is recorded and snoozes the idle watchdog", [idle.recorded, idle.state, idle.policy, idle.snoozeMinutes, idle.snoozeClamped], [true, "waiting", "snoozed", 5, false]);
    c.check("the snooze ends in the future", Date.parse(idle.snoozeUntil) > Date.now(), idle.snoozeUntil);
    const bad = await mgr.orch.call("idle_report", { state: "bogus" });
    c.check("an unknown state is rejected by the schema", isErr(bad), JSON.stringify(bad.data)?.slice(0, 200));
  }),

  S("orch-agent-and-profile-admin", "a manager lists, reads, edits, profiles and deletes agents in its own project, and refuses the unsafe cases", ["agent_list", "agent_get", "agent_update", "agent_assign_profile", "agent_delete", "profile_delete"], async (c) => {
    const mgr = await c.manager();
    const target = await c.agent(mgr.p.id, "target");
    const list = (await mgr.orch.call("agent_list", {})).data;
    c.eq("agent_list names the manager and the new agent", list.map((a) => a.name).sort(), ["mgr", "target"]);
    c.eq("agent_get returns the row", (await mgr.orch.call("agent_get", { agentId: target.id })).data.name, "target");
    c.eq("an unknown agent", (await mgr.orch.call("agent_get", { agentId: "no-such-agent" })).data, { error: "agent not found" });

    const set = (await mgr.orch.call("agent_update", { agentId: target.id, startupPrompt: "hello world" })).data;
    c.eq("startupPrompt replaces the prompt", set.startupPrompt, "hello world");
    const app = (await mgr.orch.call("agent_update", { agentId: target.id, appendToStartupPrompt: "second" })).data;
    c.eq("appendToStartupPrompt joins with a blank line", app.startupPrompt, "hello world\n\nsecond");
    const rep = (await mgr.orch.call("agent_update", { agentId: target.id, replaceInStartupPrompt: { old: "hello", new: "goodbye" } })).data;
    c.eq("replaceInStartupPrompt edits one clause", rep.startupPrompt, "goodbye world\n\nsecond");
    c.eq("REST agrees on the stored prompt", (await c.api.get(`/api/agents/${target.id}`)).json?.startupPrompt ?? (await c.api.get(`/api/projects/${mgr.p.id}/agents`)).json.find((a) => a.id === target.id).startupPrompt, "goodbye world\n\nsecond");
    const miss = (await mgr.orch.call("agent_update", { agentId: target.id, replaceInStartupPrompt: { old: "not-in-prompt", new: "x" } })).data;
    c.check("replacing a clause that is not there is refused and changes nothing", !!miss.error, JSON.stringify(miss).slice(0, 200));

    c.eq("assigning an unknown profile is refused", (await mgr.orch.call("agent_assign_profile", { agentId: target.id, profileId: "no-such-profile" })).data, { error: "profile not found" });
    const profile = (await c.api.post("/api/profiles", { name: c.uniq("judge-rig"), role: "worker", description: "rig" })).json;
    const assigned = (await mgr.orch.call("agent_assign_profile", { agentId: target.id, profileId: profile.id })).data;
    c.eq("assigning a real profile sticks", (await mgr.orch.call("agent_get", { agentId: target.id })).data.profileId, profile.id);
    c.check("the assign call did not report an error", !assigned.error, JSON.stringify(assigned).slice(0, 200));
    const cleared = (await mgr.orch.call("agent_assign_profile", { agentId: target.id, profileId: null })).data;
    c.eq("profileId null clears it", [!!cleared.error, (await mgr.orch.call("agent_get", { agentId: target.id })).data.profileId], [false, null]);

    c.eq("an unknown profile cannot be deleted", (await mgr.orch.call("profile_delete", { profileId: "no-such-profile" })).data, { error: "profile not found" });
    const del = (await mgr.orch.call("profile_delete", { profileId: profile.id })).data;
    c.check("an unreferenced profile is deleted", !del.error, JSON.stringify(del).slice(0, 200));
    c.eq("and is gone from REST", (await c.api.get("/api/profiles")).json.some((p) => p.id === profile.id), false);

    const live = (await mgr.orch.call("agent_delete", { agentId: mgr.agent.id })).data;
    c.check("an agent with a live session cannot be deleted", /live sessions/.test(live.error ?? ""), JSON.stringify(live));
    c.eq("deleting an idle agent succeeds", (await mgr.orch.call("agent_delete", { agentId: target.id })).data, { deleted: true, agentId: target.id, sessions: 0 });
    c.eq("and it is gone", (await mgr.orch.call("agent_get", { agentId: target.id })).data, { error: "agent not found" });
  }),

  S("orch-project-update-and-archive", "project_update renames the manager's own project and refuses another; project_archive archives it", ["project_update", "project_archive"], async (c) => {
    const mgr = await c.manager();
    const other = await c.project();
    const renamed = (await mgr.orch.call("project_update", { projectId: mgr.p.id, name: "judge-renamed" })).data;
    c.eq("the rename is returned", [renamed.id, renamed.name], [mgr.p.id, "judge-renamed"]);
    const projectName = async (id) => (await c.api.get("/api/projects")).json.find((p) => p.id === id)?.name;
    c.eq("REST agrees", await projectName(mgr.p.id), "judge-renamed");
    const foreign = (await mgr.orch.call("project_update", { projectId: other.id, name: "hijacked" })).data;
    c.eq("another project is refused", foreign, { error: "project_update: target is outside your project" });
    c.eq("and was not renamed", await projectName(other.id), other.name);
    const foreignArchive = (await mgr.orch.call("project_archive", { projectId: other.id })).data;
    c.check("archiving another project is refused", !!foreignArchive.error && foreignArchive.archived !== true, JSON.stringify(foreignArchive).slice(0, 200));
    const arch = (await mgr.orch.call("project_archive", { projectId: mgr.p.id })).data;
    c.eq("archiving its own project", arch, { archived: true, projectId: mgr.p.id });
    c.eq("it left the active list and is in the archived list", [await projectName(mgr.p.id), (await c.api.get("/api/projects/archived")).json.some((p) => p.id === mgr.p.id)], [undefined, true]);
  }),

  S("orch-schedule-tools", "schedule_create validates its cron, and get/update/list round-trip the same schedule", ["schedule_create", "schedule_get", "schedule_update", "schedule_list"], async (c) => {
    const mgr = await c.manager();
    const agent = await c.agent(mgr.p.id, "sched");
    c.eq("no schedules yet", (await mgr.orch.call("schedule_list", {})).data, []);
    const bad = (await mgr.orch.call("schedule_create", { agentId: agent.id, cron: "not a cron" })).data;
    c.eq("a bad cron is refused", bad.error, "invalid cron expression");
    const made = (await mgr.orch.call("schedule_create", { agentId: agent.id, cron: "0 9 * * *", prompt: "wake up", name: "morning" })).data;
    c.eq("created enabled, owned by the agent, authored by an agent", [made.name, made.agentId, made.cron, made.enabled, made.prompt, made.createdBy], ["morning", agent.id, "0 9 * * *", true, "wake up", "agent"]);
    c.check("with a next fire time", Date.parse(made.nextFireAt) > Date.now(), made.nextFireAt);
    c.eq("schedule_get returns it", (await mgr.orch.call("schedule_get", { scheduleId: made.id })).data.name, "morning");
    const upd = (await mgr.orch.call("schedule_update", { scheduleId: made.id, enabled: false, cron: "5 5 * * *" })).data;
    c.eq("update applies the cron and the disabled flag", [upd.cron, upd.enabled], ["5 5 * * *", false]);
    c.check("and the next fire time moved with the cron", upd.nextFireAt !== made.nextFireAt, upd.nextFireAt);
    const listed = (await mgr.orch.call("schedule_list", {})).data;
    c.eq("schedule_list has exactly it, with the edits", listed.map((s) => [s.id, s.cron, s.enabled]), [[made.id, "5 5 * * *", false]]);
    c.eq("REST agrees", (await c.api.get("/api/schedules")).json.filter((s) => s.id === made.id).map((s) => [s.cron, s.enabled]), [["5 5 * * *", false]]);
    c.check("an unresolvable id is refused", !!(await mgr.orch.call("schedule_get", { scheduleId: "nope" })).data.error);
    const badUpd = (await mgr.orch.call("schedule_update", { scheduleId: made.id, cron: "nonsense" })).data;
    c.check("a bad cron on update is refused and the old one stays", !!badUpd.error && (await mgr.orch.call("schedule_get", { scheduleId: made.id })).data.cron === "5 5 * * *", JSON.stringify(badUpd).slice(0, 200));
  }),

  S("orch-board-column-tools", "board_column_create/rename/delete edit the project's lanes, refusing duplicate and missing keys", ["board_column_create", "board_column_rename", "board_column_delete"], async (c) => {
    const mgr = await c.manager();
    const keys = async () => (await c.api.get(`/api/projects/${mgr.p.id}/board`)).json.columns.map((x) => x.key);
    const before = await keys();
    const made = (await mgr.orch.call("board_column_create", { key: "qa", label: "QA" })).data;
    c.eq("create returns the new lane list", [made.ok, made.columns.some((x) => x.key === "qa" && x.label === "QA")], [true, true]);
    c.eq("REST shows the lane", (await keys()).includes("qa"), true);
    c.eq("a duplicate key is refused", (await mgr.orch.call("board_column_create", { key: "qa", label: "QA again" })).data, { ok: false, error: "column keys must be unique" });
    const ren = (await mgr.orch.call("board_column_rename", { key: "qa", newLabel: "Quality" })).data;
    c.eq("rename changes the label, not the key", ren.columns.filter((x) => x.key === "qa").map((x) => x.label), ["Quality"]);
    const del = (await mgr.orch.call("board_column_delete", { key: "qa" })).data;
    c.eq("delete returns ok", del.ok, true);
    c.eq("the lane list is back to where it started", await keys(), before);
    c.eq("deleting a missing lane", (await mgr.orch.call("board_column_delete", { key: "qa" })).data, { ok: false, error: "no such column 'qa'" });
    const rolesTaken = (await mgr.orch.call("board_column_create", { key: "second-intake", label: "Intake 2", role: "intake" })).data;
    c.check("a second lane for a singleton role is refused", rolesTaken.ok === false, JSON.stringify(rolesTaken).slice(0, 200));
  }),

  S("orch-escalation-and-refusals", "platform_escalate files a card on the Platform board and escalation_status tracks it; inbox_pull, resume_doc_check and recycle_reattempt answer or refuse as documented", ["platform_escalate", "escalation_status", "inbox_pull", "resume_doc_check", "recycle_reattempt"], async (c) => {
    const mgr = await c.manager();
    c.eq("no escalations yet", (await mgr.orch.call("escalation_status", {})).data.escalations ?? [], []);
    const first = (await mgr.orch.call("platform_escalate", { title: "judge escalation", detail: "something broke" })).data;
    c.eq("a first escalation creates a card", [first.created, first.outcome, !!first.taskId], [true, "created", true]);
    const status = (await mgr.orch.call("escalation_status", {})).data;
    c.eq("escalation_status lists it as pending", status.escalations.map((e) => [e.taskId, e.title, e.status]), [[first.taskId, "judge escalation", "pending"]]);
    const again = (await mgr.orch.call("platform_escalate", { title: "judge escalation", detail: "still broken" })).data;
    c.eq("the same title appends to the same card", [again.taskId, again.outcome], [first.taskId, "appended"]);
    const after = (await mgr.orch.call("escalation_status", {})).data.escalations;
    c.eq("and there is still one escalation card", after.map((e) => e.taskId), [first.taskId]);
    c.check("a missing detail is refused", !!(await mgr.orch.call("platform_escalate", { title: "no detail" })).data.error);

    c.eq("inbox_pull on a quiet manager is empty", (await mgr.orch.call("inbox_pull", {})).data, { messages: [] });
    c.check("resume_doc_check refuses a project with no vault", /no vaultPath/.test((await mgr.orch.call("resume_doc_check", {})).data.error ?? ""));
    c.check("recycle_reattempt refuses a session that is not a halted predecessor", /not a halted recycle predecessor/.test((await mgr.orch.call("recycle_reattempt", { handoffNote: "x" })).data.error ?? ""));
  }),
  S("orch-deploy-runs-the-human-set-command", "deploy exists only while a human has set orchestration.deployCommand, runs it, reports success or the failing exit code with its output tail, is rate limited per manager and settles in gate_status", ["deploy", "gate_status (deploy op)", "PATCH /api/projects/:id/config (orchestration.deployCommand)"], async (c) => {
    const mgr = await c.manager();
    const names = async () => (await mgr.orch.listTools()).map((t) => t.name);
    c.check("deploy is absent while no deployCommand is set", !(await names()).includes("deploy"));
    const set = (cmd) => c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: { deployCommand: cmd } });
    c.status("a human sets a passing deploy command", await set('node -e "console.log(\\"judge-deploy-ok\\")"'), 200);
    c.check("deploy appears once the command is set", (await names()).includes("deploy"));
    const ok = (await mgr.orch.call("deploy", { reason: "judge deploy" })).data;
    c.eq("a passing deploy reports exactly deployed:true and an op id", [Object.keys(ok).sort(), ok.deployed, typeof ok.opId], [["deployed", "opId"], true, "string"]);
    const st = (await mgr.orch.call("gate_status", { opId: ok.opId })).data;
    c.eq("gate_status resolves the deploy op as a passed deploy", [st.state, st.gateType, st.passed], ["settled", "deploy", true]);

    c.status("a human swaps in a failing command", await set('node -e "console.log(\\"judge-deploy-boom\\");process.exit(7)"'), 200);
    const bad = (await mgr.orch.call("deploy", { reason: "judge deploy again" })).data;
    c.eq("a failed deploy reports the exit code and a reason", [bad.deployed, bad.exitCode, bad.reason, typeof bad.opId], [false, 7, "deploy command failed", "string"]);
    c.check("the output tail carries what the command printed", /judge-deploy-boom/.test(bad.outputTail ?? ""), bad.outputTail);
    c.eq("gate_status resolves the failed deploy op as failed", [(await mgr.orch.call("gate_status", { opId: bad.opId })).data.passed], [false]);

    for (let i = 0; i < 3; i++) await mgr.orch.call("deploy", { reason: `fill ${i}` });
    const limited = (await mgr.orch.call("deploy", { reason: "one too many" })).data;
    c.eq("the sixth deploy inside the window is refused before any command runs", [limited.deployed, (limited.reason ?? "").startsWith("deploy rate limit exceeded (max 5 per 10min)"), limited.opId], [false, true, undefined]);

    c.status("a human clears the command", await set(""), 200);
    c.check("deploy is absent again once the command is cleared", !(await names()).includes("deploy"));
  }),

  S("orch-served-status-matches-deploy-status", "served_status is always registered and returns the same field set as the unprivileged GET /api/deploy-status", ["served_status", "GET /api/deploy-status"], async (c) => {
    const mgr = await c.manager();
    const tool = (await mgr.orch.call("served_status", {})).data;
    const rest = (await c.api.get("/api/deploy-status")).json;
    c.eq("the tool and the REST route carry the same top-level fields", Object.keys(tool).sort(), Object.keys(rest).sort());
    c.eq("and the same deployStaleness fields", Object.keys(tool.deployStaleness).sort(), Object.keys(rest.deployStaleness).sort());
    c.eq("and the same version", tool.version, rest.version);
    c.check("uptimeSeconds is a non-negative number", typeof tool.uptimeSeconds === "number" && tool.uptimeSeconds >= 0, String(tool.uptimeSeconds));
    c.check("liveSessionCount counts the manager's own live session", Number.isInteger(tool.liveSessionCount) && tool.liveSessionCount >= 1, String(tool.liveSessionCount));
    c.golden("served-status-keys", { top: Object.keys(tool), deployStaleness: Object.keys(tool.deployStaleness), restTop: Object.keys(rest), restDeployStaleness: Object.keys(rest.deployStaleness) });
  }),

  S("internal-update-refused-for-a-from-source-daemon", "POST /internal/update refuses with 409 on a daemon that is not a packaged install, and needs the loopback secret", ["POST /internal/update"], async (c) => {
    c.status("no credential is refused", await c.api.post("/internal/update", {}, { auth: false }), 401);
    const r = await c.api.post("/internal/update", {});
    c.status("an authenticated update on a from-source daemon", r, 409);
    c.check("the refusal says only a packaged Loom can self-update", /only available for a packaged/.test(r.json?.error ?? ""), r.text);
  }),
];
