// B1 strengthening: orchestration worker levers (TS tests worker-set-mode, messaging).
import fs from "node:fs";
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";
import { queueOf } from "../lib/drain.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const err = (d) => (typeof d === "string" ? d : d?.error ?? "");

const setGate = (c, p, gateCommand) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { gateCommand } });
const gatedWorker = async (c, mgr, title, gate) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.status("the gate command is set", await setGate(c, mgr.p, gate), 200);
  c.commitIn(w.worktreePath, "g.txt", "g\n", title);
  const wm = await w.mcp();
  const run = (await wm.call("run_gate", {})).data;
  return { w, wm, run };
};
const PASS_CMD = 'node -e "process.exit(0)"';
const FAIL_CMD = 'node -e "process.exit(3)"';

export default [
  S("session-kickoff-once-never-on-resume-and-handoff-on-recycle", "a worker's kickoff reaches its engine exactly once, a resume delivers nothing new, and a recycled manager's successor receives its continuation exactly once", ["worker_spawn", "POST /api/sessions/:id/resume", "recycle_me"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { kickoffPrompt: "KICKOFF-MARKER-ONCE" });
    await waitFor(() => c.promptsOf(w.id).some((t) => t.includes("KICKOFF-MARKER-ONCE")), { what: "kickoff delivered after ready", timeoutMs: 30000 });
    const count = () => c.promptsOf(w.id).filter((t) => t.includes("KICKOFF-MARKER-ONCE")).length;
    c.eq("the kickoff was delivered exactly once on the fresh spawn", count(), 1);
    await c.idle(w.id);
    const boots = c.fakeEvents().filter((e) => e.ev === "boot").length;
    await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" });
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "worker stopped" });
    c.status("the worker is resumed", await c.api.post(`/api/sessions/${w.id}/resume`, {}), 200);
    await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot").length > boots, { what: "worker relaunched", timeoutMs: 40000 });
    await c.idle(w.id);
    c.status("a probe line is typed after the resume", await c.api.post(`/api/sessions/${w.id}/input`, { text: "PROBE-AFTER-RESUME" }), 200);
    await waitFor(() => c.promptsOf(w.id).some((t) => t.includes("PROBE-AFTER-RESUME")), { what: "the probe reached the engine", timeoutMs: 30000 });
    c.eq("a resume delivers the kickoff no second time, even once a later turn has run", count(), 1);

    const old = mgr.sess.id;
    const recycled = (await mgr.orch.call("recycle_me", { continuationPrompt: "CONTINUATION-MARKER-ONCE carry on" })).data;
    c.check("recycle_me hands over to a successor", typeof recycled.newManagerSessionId === "string" || typeof recycled.newSessionId === "string", JSON.stringify(recycled).slice(0, 300));
    const succ = recycled.newManagerSessionId ?? recycled.newSessionId;
    const arrived = await waitFor(() => c.promptsOf(succ).some((t) => t.includes("CONTINUATION-MARKER-ONCE")), { what: "continuation reaches the successor", timeoutMs: 40000 }).then(() => true, () => false);
    c.check("the continuation reaches the successor", arrived);
    const drained = await c.idle(succ).then(() => waitFor(async () => (await queueOf(c, succ)).length === 0, { what: "nothing left queued for the successor", timeoutMs: 30000 })).then(() => c.idle(succ)).then(() => true, () => false);
    c.check("the successor took its continuation turn and is idle with an empty queue, so a second copy would already have arrived", drained);
    c.eq("the successor got the continuation exactly once", c.promptsOf(succ).filter((t) => t.includes("CONTINUATION-MARKER-ONCE")).length, 1);
    c.check("and the predecessor is gone", old !== succ && (await c.sessionRow(old))?.processState !== "live");
  }),

  S("orch-gate-history-fields-opid-scope-and-surface", "gate_history rows carry duration, cap, concurrency, the op id that gate_status resolves and gateRan, are scoped to the caller's own project, and the tool is absent from a worker's surface", ["gate_history", "gate_status (worker)", "run_gate"], async (c) => {
    const mgr = await c.manager();
    const green = await gatedWorker(c, mgr, "feat(judge): hist green", PASS_CMD);
    const red = await gatedWorker(c, mgr, "feat(judge): hist red", FAIL_CMD);
    const foreign = await c.manager();
    const other = await gatedWorker(c, foreign, "feat(judge): foreign gate", PASS_CMD);

    const hist = (await mgr.orch.call("gate_history", {})).data;
    c.eq("the manager sees exactly its own two runs, newest first", hist.items.map((i) => [i.outcome, i.passed, i.sessionId]), [["reject", false, red.w.id], ["pass", true, green.w.id]]);
    c.check("no foreign run, op id or session leaks into the page", !JSON.stringify(hist).includes(other.run.opId) && !JSON.stringify(hist).includes(other.w.id) && hist.total === 2, JSON.stringify(hist).slice(0, 300));
    for (const row of hist.items) {
      c.check(`row ${row.outcome}: duration, cap and concurrency are numbers and the gate ran`, typeof row.durationMs === "number" && row.durationMs >= 0 && typeof row.gateCap === "number" && typeof row.concurrentGates === "number" && typeof row.concurrentGatesMax === "number" && row.gateRan === true, JSON.stringify(row));
    }
    const redRow = hist.items[0];
    c.eq("the rejected row carries the op id that gate_status resolves", [redRow.opId, (await red.wm.call("gate_status", { opId: redRow.opId })).data.state], [red.run.opId, "settled"]);
    c.eq("the passed row carries its own op id", hist.items[1].opId, green.run.opId);
    const counts = (await mgr.orch.call("gate_history", { countsOnly: true })).data;
    c.eq("counts agree with the page and exclude the foreign run", [counts.total, counts.byOutcome], [2, { reject: 1, pass: 1 }]);
    const names = (await green.wm.listTools()).map((t) => t.name);
    c.check("a worker's surface lists real tools and not gate_history", names.length > 3 && !names.includes("gate_history"), names.join());
    const foreignHist = (await foreign.orch.call("gate_history", {})).data;
    c.eq("the other manager sees only its own run", foreignHist.items.map((i) => i.sessionId), [other.w.id]);
  }),

  own("orch-concurrent-spawns-get-distinct-worktrees-and-kill-latches-the-pause", "two worker_spawn calls fired together get distinct sessions, worktrees and branches, and the kill switch latches the global pause until resume", ["worker_spawn", "POST /api/orchestration/kill", "GET /api/orchestration/status"], async (c) => {
    const mgr = await c.manager();
    const shared = await c.agent(mgr.p.id, c.uniq("wshared"));
    const spawnOne = async (label) => {
      const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: `feat(judge): race ${label}`, body: "b" })).json;
      const r = (await mgr.orch.call("worker_spawn", { agentId: shared.id, taskId: task.id, kickoffPrompt: `go ${label}` })).data;
      return { ...r, taskId: task.id };
    };
    const [a, b] = await Promise.all([spawnOne("a"), spawnOne("b")]);
    c.check("both spawns succeeded", !!a.workerSessionId && !!b.workerSessionId, JSON.stringify([a, b]).slice(0, 300));
    c.check("each got its own session, worktree and branch", new Set([a.workerSessionId, b.workerSessionId]).size === 2 && new Set([a.worktreePath, b.worktreePath]).size === 2 && new Set([a.branch, b.branch]).size === 2, JSON.stringify([a.worktreePath, b.worktreePath, a.branch, b.branch]));
    await waitFor(() => c.bootOf(a.workerSessionId) && c.bootOf(b.workerSessionId), { what: "both workers boot" });
    c.eq("both worktrees exist on disk and both cards are in progress", [fs.existsSync(a.worktreePath), fs.existsSync(b.worktreePath), (await c.api.get(`/api/tasks/${a.taskId}`)).json.columnKey, (await c.api.get(`/api/tasks/${b.taskId}`)).json.columnKey], [true, true, "in_progress", "in_progress"]);

    c.eq("kill stops both live workers", (await c.api.post("/api/orchestration/kill", {})).json, { stopped: 2 });
    c.eq("the kill latched the global pause", (await c.api.get("/api/orchestration/status")).json.pausedScopes, ["global"]);
    const spare = await c.agent(mgr.p.id, "spare");
    c.eq("a spawn after the kill is refused", (await mgr.orch.call("worker_spawn", { agentId: spare.id, kickoffPrompt: "x" })).data, { error: "orchestration paused" });
    c.eq("resume reopens it", (await c.api.post("/api/orchestration/resume", {})).json, { ok: true, pausedScopes: [] });
  }),

  S("orch-worker-set-mode-validation-and-audit", "worker_set_mode refuses bypassPermissions, unknown modes, plan for a worker and a worker that is not the caller's, and every accepted call files a set_worker_mode event under the manager", ["worker_set_mode"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    const other = await c.manager();
    const setMode = async (m, args) => (await m.orch.call("worker_set_mode", args)).data;
    const events = async () => (await c.api.get("/api/orchestration/events?kinds=set_worker_mode")).json.filter((e) => e.detail?.workerSessionId === w.id || e.workerSessionId === w.id);

    for (const mode of ["bypassPermissions", "default", "garbage"]) {
      const r = await setMode(mgr, { workerSessionId: w.id, mode });
      c.check(`${mode} is refused naming the allowed modes`, !!err(r) && /acceptEdits|auto|plan/.test(err(r)) && !r.landed, JSON.stringify(r).slice(0, 200));
    }
    c.check("plan is refused for a worker", /plan mode is not permitted/.test(err(await setMode(mgr, { workerSessionId: w.id, mode: "plan" }))));
    c.eq("a manager that does not own the worker is told so", err(await setMode(other, { workerSessionId: w.id, mode: "auto" })), "not your worker");
    c.eq("an unknown worker id is refused as no such session", err(await setMode(mgr, { workerSessionId: UNKNOWN, mode: "auto" })), `no such worker session '${UNKNOWN}'`);
    c.eq("no refused call filed an event", (await events()).length, 0);

    const landed = [];
    for (const mode of ["auto", "acceptEdits"]) {
      const r = await setMode(mgr, { workerSessionId: w.id, mode });
      c.check(`${mode} is accepted and reports what landed`, !err(r) && typeof r.landed === "string", JSON.stringify(r));
      landed.push([mode, r.landed]);
    }
    const ev = await events();
    c.eq("one set_worker_mode event per accepted call, under the calling manager", [ev.length, ev.every((e) => e.managerSessionId === mgr.sess.id)], [2, true]);
    c.eq("each event carries the requested target and what landed", ev.map((e) => [e.detail.target, e.detail.landed]).sort(), [...landed].sort());
  }),

  S("orch-escalation-appends-links-and-never-clobbers", "a re-escalation appends dated detail beside the original and a Lead's triage note, a retitled follow-up links both ways when exactly one card is open and lists candidates when several are, and a severity bump appends its payload", ["platform_escalate"], async (c) => {
    const mgr = await c.manager();
    const esc = async (title, detail, severity = "medium") => (await mgr.orch.call("platform_escalate", { title, detail, severity })).data;
    const body = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.body;
    const T1 = "worker_merge gate hangs on a slow build";
    const e1 = await esc(T1, "D1: three workers stalled 4+ min.");
    c.eq("the first escalation files a card carrying the detail", [e1.created, (await body(e1.taskId)).includes("D1: three workers stalled")], [true, true]);
    const e2 = await esc(T1, "D2: now reproduces on every 3rd run.");
    c.eq("a same-title re-escalation reuses the card and reports deduped and appended", [e2.taskId, e2.deduped, e2.appended], [e1.taskId, true, true]);
    const b2 = await body(e1.taskId);
    c.check("the original detail stays and the new detail is appended under a re-escalation heading", b2.includes("D1: three workers stalled") && b2.includes("D2: now reproduces on every 3rd run.") && b2.includes("## Re-escalation"), b2);
    c.status("a Lead replaces the body with a triage note", await c.api.post(`/api/tasks/${e1.taskId}`, { body: "LEAD TRIAGE: investigating, looks host-related." }), 200);
    const e3 = await esc(T1, "D3: repro'd on a clean host too.");
    c.eq("a later re-escalation still dedupes and appends", [e3.taskId, e3.deduped, e3.appended], [e1.taskId, true, true]);
    const b3 = await body(e1.taskId);
    c.check("the triage note survives and the newest evidence sits beside it", b3.includes("LEAD TRIAGE: investigating") && b3.includes("D3: repro'd on a clean host too."), b3);
    c.status("the first thread is resolved", await c.api.post(`/api/tasks/${e1.taskId}`, { columnKey: "done" }), 200);

    const e4 = await esc("gate queue depth spikes under load", "queue depth hit 40");
    c.eq("a new title files fresh and unlinked", [e4.created, e4.linkedTaskId], [true, undefined]);
    const e5 = await esc("gate queue depth spikes under load - now confirmed host-wide", "confirmed across 3 hosts");
    c.eq("a retitled follow-up with exactly one open candidate mints a card linked to it", [e5.created, e5.taskId !== e4.taskId, e5.linkedTaskId], [true, true, e4.taskId]);
    c.eq("the older card is back-noted and the new card forward-noted", [(await body(e4.taskId)).includes(`Related to: ${e5.taskId}`), (await body(e5.taskId)).includes(`Related to: ${e4.taskId}`)], [true, true]);
    const e6 = await esc("a completely unrelated third finding, same manager session", "unrelated to the gate queue issue", "low");
    c.eq("a third open finding files fresh", e6.created, true);
    const e7 = await esc("yet another retitle with three open candidates to choose from", "which of the open findings is this?", "low");
    c.eq("with several candidates it guesses no link and lists them all", [e7.created, e7.linkedTaskId, [...(e7.possiblyRelatedTaskIds ?? [])].sort()], [true, undefined, [e4.taskId, e5.taskId, e6.taskId].sort()]);
    c.eq("an ambiguous candidate's body gets no false link", [(await body(e4.taskId)).includes(`Related to: ${e7.taskId}`), (await body(e6.taskId)).includes(`Related to: ${e7.taskId}`)], [false, false]);

    const T5 = "orchestration poll loop backs up under a slow gate";
    const low = await esc(T5, "poll lag ~2s, tolerable", "low");
    const bump = await esc(T5, "poll lag now 45s, workers timing out", "critical");
    c.eq("a severity bump reuses the card, is not a plain dedup, and appends", [bump.taskId, !!bump.deduped, bump.appended], [low.taskId, false, true]);
    const bb = await body(low.taskId);
    c.check("the original and the bumped detail are both on the card", bb.includes("poll lag ~2s, tolerable") && bb.includes("poll lag now 45s, workers timing out"), bb);
  }),

  own("orch-manager-writes-stay-inside-its-own-project", "a manager's agent, schedule and profile writes refuse a foreign project's agent or schedule, name the blocking foreign or archived reference on profile_delete, and leave the foreign state untouched", ["agent_update", "agent_assign_profile", "agent_delete", "schedule_create", "schedule_update", "profile_delete", "project_archive"], async (c) => {
    const mgr = await c.manager();
    const other = await c.project();
    const foreign = await c.agent(other.id, "foreign-agent");
    const mine = await c.agent(mgr.p.id, "mine");
    const call = async (tool, args) => (await mgr.orch.call(tool, args)).data;
    const outside = /outside your project/;
    const agentRow = async (id) => [...(await c.api.get(`/api/projects/${mgr.p.id}/agents`)).json, ...(await c.api.get(`/api/projects/${other.id}/agents`)).json].find((a) => a.id === id);
    const sched = async (agentId, name) => (await c.api.post("/api/schedules", { agentId, cron: "0 * * * *", name })).json;
    const schedules = async () => (await c.api.get("/api/schedules")).json;

    const profile = (await c.api.post("/api/profiles", { name: c.uniq("rig"), role: "worker", description: "rig" })).json;
    c.check("assigning a profile to a foreign agent is refused", outside.test((await call("agent_assign_profile", { agentId: foreign.id, profileId: profile.id })).error ?? ""));
    c.eq("and the foreign agent got no profile", (await agentRow(foreign.id)).profileId ?? null, null);
    c.check("updating a foreign agent is refused", outside.test((await call("agent_update", { agentId: foreign.id, name: "PWNED", startupPrompt: "INJECTED" })).error ?? ""));
    const f = await agentRow(foreign.id);
    c.eq("and the foreign agent is unchanged", [f.name, f.startupPrompt], ["foreign-agent", ""]);
    c.eq("a missing agent is not found", [(await call("agent_assign_profile", { agentId: "ghost", profileId: profile.id })).error, (await call("agent_update", { agentId: "ghost", name: "x" })).error, (await call("agent_delete", { agentId: "ghost" })).error], ["agent not found", "agent not found", "agent not found"]);
    c.check("deleting a foreign agent is refused", outside.test((await call("agent_delete", { agentId: foreign.id })).error ?? ""));
    c.eq("and it still exists", (await agentRow(foreign.id)).id, foreign.id);

    const before = (await schedules()).length;
    c.check("a schedule for a foreign agent is refused", outside.test((await call("schedule_create", { agentId: foreign.id, cron: "0 * * * *" })).error ?? ""));
    c.eq("and no schedule row was added", (await schedules()).length, before);
    const own = await call("schedule_create", { agentId: mine.id, cron: "*/5 * * * *" });
    c.eq("a schedule for the manager's own agent is created", [!!own.id, own.agentId], [true, mine.id]);
    const foreignSched = await sched(foreign.id, "foreign-sched");
    c.check("updating a foreign schedule is refused", outside.test((await call("schedule_update", { scheduleId: foreignSched.id, enabled: false })).error ?? ""));
    c.check("a foreign schedule addressed by its id prefix is refused too", !!(await call("schedule_update", { scheduleId: foreignSched.id.slice(0, 8), enabled: false })).error);
    c.eq("and the foreign schedule is still enabled", (await schedules()).find((s) => s.id === foreignSched.id)?.enabled, true);
    c.check("a too-short schedule id is refused", /too short/.test((await call("schedule_update", { scheduleId: "short1", enabled: false })).error ?? ""));
    c.eq("a missing schedule is not found", (await call("schedule_update", { scheduleId: "ghostghost", enabled: false })).error, "schedule not found");
    c.eq("the manager's own schedule updates", (await call("schedule_update", { scheduleId: own.id, enabled: false })).enabled, false);

    c.status("a foreign agent uses the profile", await c.api.post(`/api/agents/${foreign.id}`, { profileId: profile.id }), 200);
    const blocked = (await call("profile_delete", { profileId: profile.id })).error ?? "";
    c.check("deleting a profile used by a foreign agent is refused naming the agent and project", outside.test(blocked) && blocked.includes(foreign.id) && blocked.includes(other.id), blocked);
    c.eq("and the profile survives", (await c.api.get("/api/profiles")).json.some((p) => p.id === profile.id), true);

    const archived = await c.project();
    const archivedAgent = await c.agent(archived.id, "arch-agent");
    const rig2 = (await c.api.post("/api/profiles", { name: c.uniq("rig2"), role: "worker", description: "rig" })).json;
    await c.api.post(`/api/agents/${archivedAgent.id}`, { profileId: rig2.id });
    c.status("that project is archived", await c.api.del(`/api/projects/${archived.id}`), 200);
    const blockedArchived = (await call("profile_delete", { profileId: rig2.id })).error ?? "";
    c.check("a profile used only by an archived project's agent is still refused, naming both", outside.test(blockedArchived) && blockedArchived.includes(archivedAgent.id) && blockedArchived.includes(archived.id), blockedArchived);

    const used = (await c.api.post("/api/profiles", { name: c.uniq("rig3"), role: "worker", description: "rig" })).json;
    c.eq("a profile used only inside the manager's own project is assignable", (await call("agent_assign_profile", { agentId: mine.id, profileId: used.id })).profileId, used.id);
    c.eq("and deletable", (await call("profile_delete", { profileId: used.id })).deleted, true);
    c.eq("deleting the manager's own agent succeeds", (await call("agent_delete", { agentId: mine.id })).deleted, true);
    c.eq("a foreign project is still not archived by the manager", [(await call("project_archive", { projectId: other.id })).archived ?? null, (await c.api.get("/api/projects/archived")).json.some((p) => p.id === other.id)], [null, false]);
  }),

  own("event-triggers-watermark-seed-allowlist-and-atomic-edits", "an event trigger's watermark is seeded to the bus max on create and re-enable and not on a no-op enable, rate_limit_bailed is allowed while its siblings are not, rejected edits change nothing, and target normalisation follows the mode", ["POST /api/event-triggers", "POST /api/event-triggers/:id"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const a2 = await c.agent(p.id);
    const s = await c.session(a.id);
    const post = (body) => c.api.post("/api/event-triggers", body);
    const edit = (id, body) => c.api.post(`/api/event-triggers/${id}`, body);
    const listed = async (id) => (await c.api.get("/api/event-triggers")).json.find((t) => t.id === id);
    const churn = async () => { const m = await c.manager(); await c.worker(m); };

    await churn();
    const t1 = (await post({ eventKind: "worker_report", mode: "spawn", agentId: a.id })).json;
    c.check("a fresh trigger's watermark is seeded to the existing bus, not zero", t1.lastSeq > 0, JSON.stringify(t1));
    c.eq("spawn normalises the target: the agent is kept and no session is stored", [t1.agentId, t1.targetSessionId, t1.enabled, t1.lastFiredAt], [a.id, null, true, null]);
    await churn();
    const t2 = (await post({ eventKind: "worker_report", mode: "spawn", agentId: a.id, enabled: false })).json;
    c.check("a later trigger seeds above the earlier one", t2.lastSeq > t1.lastSeq, `${t1.lastSeq} vs ${t2.lastSeq}`);
    await churn();
    const reenabled = (await edit(t2.id, { enabled: true })).json;
    c.check("re-enabling re-seeds the watermark past everything that happened while it was off", reenabled.lastSeq > t2.lastSeq, `${t2.lastSeq} vs ${reenabled.lastSeq}`);
    await churn();
    const noop = (await edit(t2.id, { enabled: true })).json;
    c.eq("a no-op enable on an already-enabled trigger does not re-seed", noop.lastSeq, reenabled.lastSeq);

    const bailed = await post({ eventKind: "rate_limit_bailed", mode: "wake", targetSessionId: s.id });
    c.status("rate_limit_bailed is an allowed event kind", bailed, 201);
    c.status("its sibling rate_limit_resumed stays refused", await post({ eventKind: "rate_limit_resumed", mode: "wake", targetSessionId: s.id }), 400);
    c.status("a case-mismatched kind is refused", await post({ eventKind: "Worker_Report", mode: "wake", targetSessionId: s.id }), 400);

    const before = JSON.stringify(await listed(t1.id));
    for (const [label, body, code] of [["a nonexistent agent", { agentId: UNKNOWN }, 404], ["a bad kind", { eventKind: "nope" }, 400], ["a nonexistent project", { projectId: UNKNOWN }, 404], ["wake without a target session", { mode: "wake" }, 404], ["wake with a nonexistent session", { mode: "wake", targetSessionId: UNKNOWN }, 404]]) {
      c.status(`an edit with ${label}`, await edit(t1.id, body), code);
    }
    c.eq("no rejected edit changed the row", JSON.stringify(await listed(t1.id)), before);

    const toWake = (await edit(t1.id, { mode: "wake", targetSessionId: s.id })).json;
    c.eq("switching to wake stores the session and clears the agent", [toWake.mode, toWake.targetSessionId, toWake.agentId], ["wake", s.id, null]);
    c.eq("a toggle-only edit keeps the pairing", [(await edit(t1.id, { enabled: false })).json.mode, (await listed(t1.id)).targetSessionId], ["wake", s.id]);
    await edit(t1.id, { enabled: true });
    const toSpawn = (await edit(t1.id, { mode: "spawn", agentId: a2.id })).json;
    c.eq("switching back to spawn stores the new agent and clears the session", [toSpawn.mode, toSpawn.agentId, toSpawn.targetSessionId], ["spawn", a2.id, null]);

    c.eq("a project scope is set by an edit", (await edit(t1.id, { projectId: p.id })).json.projectId, p.id);
    c.eq("an edit that omits projectId leaves the scope alone", (await edit(t1.id, { enabled: true })).json.projectId, p.id);
    c.eq("an explicit null clears the scope to all projects", (await edit(t1.id, { projectId: null })).json.projectId, null);
    c.status("an unknown trigger id", await edit(UNKNOWN, { enabled: false }), 404);
  }),

  S("orch-worker-advisories-short-hold-redirect-count-and-idle", "worker_message carries no advisory on an idle delivery or a short hold, and worker_redirect's advisory names the exact discarded count and the re-send remedy only when something was discarded", ["worker_message", "worker_redirect"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);

    const idleRedirect = (await mgr.orch.call("worker_redirect", { workerSessionId: w.id, text: "idle redirect" })).data;
    c.eq("an idle redirect is delivered and discards nothing", [idleRedirect.delivered, idleRedirect.discarded], [true, 0]);
    c.eq("and carries no advisory", idleRedirect.advisory, undefined);
    await waitFor(() => c.promptsOf(w.id).some((t) => t.includes("idle redirect")), { what: "idle redirect delivered" });
    await c.idle(w.id);
    const idleMsg = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "fyi no rush" })).data;
    c.eq("an immediate message delivery carries no advisory and no busyForMs", [idleMsg.delivered, idleMsg.advisory, idleMsg.busyForMs], [true, undefined, undefined]);
    await waitFor(() => c.promptsOf(w.id).some((t) => t.includes("fyi no rush")), { what: "message delivered" });
    await c.idle(w.id);

    await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 6000" });
    await waitFor(() => c.fakeEvents().some((e) => e.ev === "sleep-start"), { what: "worker turn held busy" });
    const short = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "first queued note" })).data;
    c.eq("a short hold is queued with its position and no advisory", [short.delivered, short.queued, short.position, short.advisory], [false, true, 1, undefined]);
    c.check("busyForMs is reported as a number", typeof short.busyForMs === "number", JSON.stringify(short));
    await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "second queued note" });
    const red = (await mgr.orch.call("worker_redirect", { workerSessionId: w.id, text: "STOP change of plan" })).data;
    c.eq("the redirect reports exactly two discarded", [red.interrupting, red.discarded], [true, 2]);
    c.check("its advisory names the exact count", typeof red.advisory === "string" && red.advisory.includes("2 queued message"), JSON.stringify(red.advisory));
    c.check("and carries the re-send remedy", /re-send/i.test(red.advisory ?? ""), JSON.stringify(red.advisory));
  }),

  S("orch-worker-message-idle-delivers-and-busy-queues-at-position-one", "a message to an idle worker is delivered at once, a message to a busy worker is queued at position 1", ["worker_message"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    const first = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "first note" })).data;
    c.eq("an idle worker gets it immediately", [first.delivered, first.queued ?? false], [true, false]);
    await waitFor(() => c.promptsOf(w.id).some((p) => p.includes("first note")), { what: "the engine received the text" });
    await c.idle(w.id);
    await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 6000" });
    await waitFor(() => c.fakeEvents().some((e) => e.ev === "sleep-start"), { what: "worker turn held busy" });
    const second = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "second note" })).data;
    c.eq("a busy worker queues it at position 1", [second.delivered, second.queued, second.position], [false, true, 1]);
  }),
];

export { gatedWorker, PASS_CMD, FAIL_CMD };
