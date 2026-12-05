// B1 DB round 2, state that older releases or other writers left in the judge-owned DB and that the daemon must read back unchanged
// (TS tests card-policy-waiver-project-scope, schedule-name, scheduler-disabled, scheduler-drain, profile-update-non-clobber, project-update-config-merge, ...).
import { downgradeAndBoot, openRead, rebootManager } from "../lib/legacy-db.mjs";
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";


const KIND = "approved-request";
const rule = { id: "p1", name: "p1", match: { types: ["feat"] }, require: [{ kind: KIND }] };

export default [
  own("db-card-policy-waivers-are-scoped-to-the-project-they-were-given-in", "a card-policy waiver clears only the project it was granted in: a card that moves to another project with a same-named policy is unmet there, moving back finds the waiver again, a waiver granted or revoked in the second project leaves the first project's row alone, a legacy waiver is carried once under the card's project at that boot and a later boot does not re-derive it for the card's new project", ["POST /api/tasks/:id/policy-waivers", "DELETE /api/tasks/:id/policy-waivers", "GET /api/tasks/:id/policy"], async (c) => {
    const a = await c.project();
    const b = await c.project();
    for (const p of [a, b]) c.status("(setup) the policy is stored", await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { cardPolicies: [rule] } } }), 200);
    const mk = async (title) => (await c.api.post(`/api/projects/${a.id}/tasks`, { title })).json;
    const policyOf = async (id) => (await c.api.get(`/api/tasks/${id}/policy`)).json.policy.map((r) => [r.policyId, r.requirement, r.status]);
    const waive = (id, reason) => c.api.post(`/api/tasks/${id}/policy-waivers`, { policyId: "p1", requirement: KIND, reason });
    const held = (id, project) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT reason FROM card_policy_waivers_v2 WHERE task_id = ? AND project_id = ?").all(id, project).map((r) => r.reason); } finally { db.close(); } };
    const moveTo = (...moves) => downgradeAndBoot(c, (db) => { for (const [id, project] of moves) db.prepare("UPDATE tasks SET project_id = ? WHERE id = ?").run(project, id); });
    const t = await mk("feat(x): card one");
    c.status("the owner waives the requirement in project A", await waive(t.id, "owner ok"), 200);
    c.eq("it reads waived in A", await policyOf(t.id), [["p1", KIND, "waived"]]);
    await moveTo([t.id, b.id]);
    c.eq("after the card moves to B, A's waiver does not clear B's same-named requirement", await policyOf(t.id), [["p1", KIND, "unmet"]]);
    c.eq("A's row is still stored under A and B holds none", [held(t.id, a.id), held(t.id, b.id)], [["owner ok"], []]);
    await moveTo([t.id, a.id]);
    c.eq("moving back to A finds the waiver again", await policyOf(t.id), [["p1", KIND, "waived"]]);
    await moveTo([t.id, b.id]);
    c.status("a waiver granted while the card is in B", await waive(t.id, "b only"), 200);
    c.eq("it is stored under B, A's row untouched, and clears B", [held(t.id, b.id), held(t.id, a.id), await policyOf(t.id)], [["b only"], ["owner ok"], [["p1", KIND, "waived"]]]);
    const revoke = await c.api.req("DELETE", `/api/tasks/${t.id}/policy-waivers`, { policyId: "p1", requirement: KIND });
    c.eq("revoking while the card is in B removes B's row only", [revoke.json, held(t.id, b.id), held(t.id, a.id), await policyOf(t.id)], [{ ok: true, removed: true }, [], ["owner ok"], [["p1", KIND, "unmet"]]]);

    const l = await mk("feat(x): legacy card");
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE card_policy_waivers_v2; DELETE FROM card_policy_waivers; DELETE FROM app_meta WHERE key = 'card_policy_waivers_v2_backfill_done'");
      const ins = db.prepare("INSERT INTO card_policy_waivers (task_id, policy_id, requirement_kind, reason, waived_by, created_at) VALUES (?, 'p1', ?, 'legacy', 'human', '2026-03-01T00:00:00.000Z')");
      ins.run(l.id, KIND);
      ins.run("task-that-no-longer-exists", KIND);
    });
    c.eq("a legacy waiver is carried under the card's project at that boot and a row with no card is not", [held(l.id, a.id), held("task-that-no-longer-exists", a.id), await policyOf(l.id)], [["legacy"], [], [["p1", KIND, "waived"]]]);
    c.eq("it is not visible under another project, and the legacy table is left as it was", [held(l.id, b.id), (() => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT COUNT(*) AS n FROM card_policy_waivers").get().n; } finally { db.close(); } })()], [[], 2]);
    await moveTo([l.id, b.id]);
    c.eq("a later boot does not re-derive the legacy waiver for the card's new project", [held(l.id, b.id), await policyOf(l.id)], [[], [["p1", KIND, "unmet"]]]);
    c.eq("and the row under A is still there", held(l.id, a.id), ["legacy"]);
  }),

  S("db-schedule-name-migrates-as-a-derived-default-and-managers-rename-without-blanking", "a schedules table that predates the name column opens in place: the old schedule reads a name derived from its cron without one being stored, its index stays and a further boot keeps it; a manager's schedule_create threads a name or derives one, and schedule_update renames, ignores a blank name and leaves the name alone when it is omitted", ["GET /api/schedules", "schedule_create", "schedule_update"], async (c) => {
    const mgr = await c.manager();
    const id = c.uniq("sched");
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE schedules");
      db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), cron TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, next_fire_at TEXT NOT NULL, last_fired_at TEXT, created_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'manager', prompt TEXT); CREATE INDEX idx_schedules_due ON schedules(enabled, next_fire_at)");
      db.prepare("INSERT INTO schedules (id, agent_id, cron, enabled, next_fire_at, last_fired_at, created_at, kind, prompt) VALUES (?, ?, '0 9 * * *', 1, '2099-01-01T00:00:00.000Z', NULL, '2026-03-01T00:00:00.000Z', 'manager', NULL)").run(id, mgr.agent.id);
    });
    const stored = () => { const db = openRead(c.daemon.loomHome); try { return { cols: db.prepare("PRAGMA table_info(schedules)").all().map((x) => x.name), name: db.prepare("SELECT name FROM schedules WHERE id = ?").get(id)?.name, idx: db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_schedules_due'").get()?.sql ?? "" }; } finally { db.close(); } };
    const listed = async () => (await c.api.get("/api/schedules")).json.find((s) => s.id === id);
    c.eq("the schedules table gained the name column and its stored cell is null", [stored().cols.includes("name"), stored().name], [true, null]);
    c.eq("the old index still exists and does not name the new column", [stored().idx.length > 0, /name/i.test(stored().idx)], [true, false]);
    const old = await listed();
    c.eq("the old schedule reads a name derived from its cron", old?.name, "Every day at 9:00 AM");
    c.eq("its other fields are untouched", [old?.cron, old?.kind, old?.agentId, old?.prompt], ["0 9 * * *", "manager", mgr.agent.id, null]);
    await rebootManager(c, mgr, () => {});
    c.eq("a second boot is idempotent and the derived name is stable", [(await listed())?.name, stored().cols.filter((x) => x === "name").length], ["Every day at 9:00 AM", 1]);
    const create = async (args) => (await mgr.orch.call("schedule_create", { agentId: mgr.agent.id, ...args })).data;
    const named = await create({ cron: "0 6 * * *", name: "Morning brief" });
    c.eq("schedule_create threads a name through to the stored schedule", [named.name, (await c.api.get("/api/schedules")).json.find((s) => s.id === named.id)?.name], ["Morning brief", "Morning brief"]);
    const bare = await create({ cron: "0 12 * * *" });
    c.eq("schedule_create without a name derives one from the cron", (await c.api.get("/api/schedules")).json.find((s) => s.id === bare.id)?.name, "Every day at 12:00 PM");
    const upd = async (scheduleId, args) => (await mgr.orch.call("schedule_update", { scheduleId, ...args })).data;
    c.eq("schedule_update renames", (await upd(bare.id, { name: "Lunch check" })).name, "Lunch check");
    c.eq("a blank rename is ignored", (await upd(bare.id, { name: "   " })).name, "Lunch check");
    const toggled = await upd(named.id, { enabled: false });
    c.eq("an update that omits the name leaves it and applies its own field", [toggled.name, toggled.enabled], ["Morning brief", false]);
  }, { own: true }),

  S("db-scheduler-fires-a-due-schedule-only-when-enabled", "with the scheduler enabled a schedule that falls due while the daemon is up is fired: a schedule_fired event names it and a manager of its agent is started, flagged as scheduled and linked to that event, and when that manager recycles itself the successor keeps the scheduled flag", ["GET /api/orchestration/status", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id, "scheduled");
    const made = await c.api.post("/api/schedules", { agentId: agent.id, cron: "0 0 1 1 *", name: "due soon" });
    c.status("(setup) the schedule is stored", made, 201);
    const dueAt = new Date(Date.now() + 25000).toISOString();
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE schedules SET next_fire_at = ? WHERE id = ?").run(dueAt, made.json.id); });
    const fired = async () => (await c.api.get("/api/orchestration/events?kinds=schedule_fired")).json.filter((e) => e.detail?.scheduleId === made.json.id);
    const managers = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.role === "manager" && s.agentId === agent.id);
    c.eq("the scheduler reports itself enabled", (await c.api.get("/api/orchestration/status")).json.schedulerEnabled, true);
    const until = async (probe, ms) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) { const v = await probe(); if (v) return v; } return undefined; };
    const ev = await until(async () => (await fired())[0], 60000);
    c.check("the due schedule fired: a schedule_fired event names it", !!ev, JSON.stringify((await c.api.get("/api/orchestration/events?kinds=schedule_fire_deferred,schedule_fire_failed,schedule_fire_missed")).json.filter((e) => e.detail?.scheduleId === made.json.id).map((e) => [e.kind, e.detail?.reason])));
    const mgr = await until(async () => (await managers())[0], 30000);
    c.check("a manager of the schedule's agent was started", !!mgr, "none within 30 s");
    c.eq("one schedule_fired event names the schedule and the manager it started", [(await fired()).length, ev?.managerSessionId === mgr?.id], [1, true]);
    const sc = (await c.api.get("/api/schedules")).json.find((x) => x.id === made.json.id);
    c.eq("the schedule's last fire is stamped and its next fire moved on", [typeof sc.lastFiredAt, sc.nextFireAt > "2026-03-02"], ["string", true]);
    c.eq("(setup) the scheduler-spawned manager is flagged as scheduled", mgr?.scheduledSpawn, true);
    if (mgr) {
      await waitFor(() => c.bootOf(mgr.id), { what: "the scheduled manager's engine boot", timeoutMs: 40000 });
      const sched = c.mcp({ id: mgr.id, boot: () => c.bootOf(mgr.id) }, "loom-orchestration");
      await sched.init();
      const recycled = (await sched.call("recycle_me", { continuationPrompt: "successor: carry on with the scheduled run" })).data;
      const next = await until(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgr.id), 40000);
      c.check("the manager recycled itself into a successor", !!next, JSON.stringify(recycled).slice(0, 300));
      c.eq("the successor carries the scheduled flag forward", next?.scheduledSpawn, true);
    }
  }, { own: true, env: { LOOM_SCHEDULER_ENABLED: "1", LOOM_SCHEDULER_INTERVAL_MS: "5000" } }),

  S("db-scheduler-off-leaves-a-due-schedule-alone", "with the scheduler off (the judge's default) the status reports it, and a schedule that falls due while the daemon is up is neither fired nor given a manager nor rescheduled over two tick intervals after it fell due (the enabled sibling scenario, same cadence, fires it)", ["GET /api/orchestration/status", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id, "scheduled");
    const made = await c.api.post("/api/schedules", { agentId: agent.id, cron: "0 0 1 1 *", name: "due soon" });
    const due = new Date(Date.now() + 25000).toISOString();
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE schedules SET next_fire_at = ? WHERE id = ?").run(due, made.json.id); });
    c.eq("the scheduler reports itself off", (await c.api.get("/api/orchestration/status")).json.schedulerEnabled, false);
    await new Promise((r) => setTimeout(r, Math.max(0, Date.parse(due) - Date.now()) + 12000));
    const sc = (await c.api.get("/api/schedules")).json.find((x) => x.id === made.json.id);
    c.eq("the due schedule was neither fired nor rescheduled", [sc.nextFireAt, sc.lastFiredAt], [due, null]);
    c.eq("no schedule_fired event names it and no manager was started in its agent", [(await c.api.get("/api/orchestration/events?kinds=schedule_fired")).json.filter((e) => e.detail?.scheduleId === made.json.id).length, (await c.api.get("/api/sessions")).json.filter((s) => s.role === "manager" && s.agentId === agent.id).length], [0, 0]);
  }, { own: true, env: { LOOM_SCHEDULER_INTERVAL_MS: "5000" } }),

  S("db-project-update-merges-config-instead-of-replacing-it", "a manager's project_update patch is a deep merge onto the stored config: an unrelated patch keeps sessionEnv, the human-only gate command and its timeout, the sibling orchestration keys and the memory budget while its own key lands; a columns-only patch keeps the rest; an agent-submitted gateCommand is refused and leaves the stored one alone", ["project_update", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    const seeded = { sessionEnv: { JUDGE_MERGE_FLAG: "1" }, orchestration: { gateCommand: "npm run typecheck && npm test", gateCommandTimeoutMs: 700000, maxConcurrentWorkers: 3 }, memory: { budgetTokens: 5000 } };
    c.status("(setup) a human stores the config", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { config: seeded }), 200);
    const cfg = async () => (await c.api.get("/api/projects")).json.find((x) => x.id === mgr.p.id).config;
    const keep = (x) => [Object.keys(x.sessionEnv ?? {}), x.orchestration?.gateCommand, x.orchestration?.gateCommandTimeoutMs, x.orchestration?.maxConcurrentWorkers, x.memory?.budgetTokens];
    const seededKeep = [["JUDGE_MERGE_FLAG"], "npm run typecheck && npm test", 700000, 3, 5000];
    c.eq("(setup) the stored config is as given", keep(await cfg()), seededKeep);
    const upd = async (config) => (await mgr.orch.call("project_update", { projectId: mgr.p.id, config })).data;
    const r1 = await upd({ orchestration: { recycleAtContextRatio: 0.8 } });
    c.check("the patch call succeeds", r1?.id === mgr.p.id, JSON.stringify(r1).slice(0, 200));
    const after = await cfg();
    c.eq("the patched key landed", after.orchestration?.recycleAtContextRatio, 0.8);
    c.eq("every other stored key survived the unrelated patch", keep(after), seededKeep);
    await upd({ kanbanColumns: [{ key: "todo", label: "Todo", role: "defaultLanding" }, { key: "wip", label: "WIP", role: "terminal" }] });
    const after2 = await cfg();
    c.eq("a columns-only patch lands and keeps the session env, the gate command and the other orchestration keys", [(after2.kanbanColumns ?? []).map((x) => x.key), keep(after2)], [["todo", "wip"], seededKeep]);
    const refused = await upd({ orchestration: { gateCommand: "calc.exe" } });
    c.check("an agent-submitted gateCommand is refused", /invalid config/.test(refused?.error ?? ""), JSON.stringify(refused).slice(0, 200));
    c.eq("and the stored gate command is unchanged", (await cfg()).orchestration?.gateCommand, "npm run typecheck && npm test");
  }),

  S("db-event-triggers-keep-their-scope-and-target-and-list-edit-and-delete-them", "an event trigger's accepted event kinds are listed by the refusal of an unknown one (non-empty, no duplicates, no card-lifecycle kind, the abandoned-recovery failure in and its sibling mechanics out); a wake trigger keeps its project scope and target session, a spawn trigger with no project keeps a null scope and its agent, a disabled one is still listed, an edit flips enabled, switches to a spawn shape and clears the project scope, and a delete removes it from the list", ["POST /api/event-triggers", "POST /api/event-triggers/:id", "GET /api/event-triggers", "DELETE /api/event-triggers/:id"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const s = await c.session(a.id);
    const refused = await c.api.post("/api/event-triggers", { eventKind: "no_such_event", mode: "wake" });
    const kinds = (/one of: (.*)$/.exec(refused.json?.error ?? "")?.[1] ?? "").split(", ").filter(Boolean);
    c.check("the refusal of an unknown kind lists the accepted kinds", refused.status === 400 && kinds.length > 0, refused.text.slice(0, 200));
    c.eq("the list has no duplicates and no task or card lifecycle kind", [new Set(kinds).size === kinds.length, kinds.some((k) => k.startsWith("task_") || k.startsWith("card_"))], [true, false]);
    c.eq("the abandoned-recovery failure is accepted and its usage-limit sibling mechanics are not", [kinds.includes("rate_limit_bailed"), ["rate_limit_resumed", "rate_limit_recovered", "usage_latch_armed", "usage_latch_cleared", "worker_spawn_usage_blocked"].some((k) => kinds.includes(k))], [true, false]);

    const listed = async (id) => (await c.api.get("/api/event-triggers")).json.find((t) => t.id === id);
    const wake = await c.api.post("/api/event-triggers", { eventKind: "worker_stuck", mode: "wake", targetSessionId: s.id, projectId: p.id });
    c.status("a wake trigger scoped to the project", wake, 201);
    const w = await listed(wake.json.id);
    c.eq("it keeps its kind, mode, project scope and target session and has no agent", [w?.eventKind, w?.mode, w?.projectId, w?.targetSessionId, w?.agentId], ["worker_stuck", "wake", p.id, s.id, null]);
    c.eq("it starts enabled and never fired", [w?.enabled, w?.lastFiredAt], [true, null]);
    const spawn = await c.api.post("/api/event-triggers", { eventKind: "platform_escalate", mode: "spawn", agentId: a.id });
    c.status("a spawn trigger with no project", spawn, 201);
    const g = await listed(spawn.json.id);
    c.eq("it keeps a null scope and its agent and has no target session", [g?.projectId, g?.agentId, g?.targetSessionId], [null, a.id, null]);
    const off = await c.api.post("/api/event-triggers", { eventKind: "worker_stuck", mode: "wake", targetSessionId: s.id, enabled: false });
    c.status("a trigger created disabled", off, 201);
    const ids = (await c.api.get("/api/event-triggers")).json.map((t) => t.id);
    c.eq("the list holds the enabled and the disabled triggers alike", [ids.includes(wake.json.id), ids.includes(spawn.json.id), ids.includes(off.json.id)], [true, true, true]);

    c.status("an edit that only disables the wake trigger", await c.api.post(`/api/event-triggers/${wake.json.id}`, { enabled: false }), 200);
    c.eq("it flips enabled and leaves the mode alone", [(await listed(wake.json.id))?.enabled, (await listed(wake.json.id))?.mode], [false, "wake"]);
    c.status("an edit to the spawn shape", await c.api.post(`/api/event-triggers/${wake.json.id}`, { mode: "spawn", targetSessionId: null, agentId: a.id }), 200);
    const sw = await listed(wake.json.id);
    c.eq("the mode, target and agent follow", [sw?.mode, sw?.targetSessionId, sw?.agentId], ["spawn", null, a.id]);
    c.status("an edit that clears the project scope", await c.api.post(`/api/event-triggers/${wake.json.id}`, { projectId: null }), 200);
    c.eq("the scope is null", (await listed(wake.json.id))?.projectId, null);
    c.status("deleting it", await c.api.del(`/api/event-triggers/${wake.json.id}`), 200);
    c.eq("the list no longer holds it and keeps the others", [(await listed(wake.json.id)) === undefined, (await listed(spawn.json.id)) !== undefined], [true, true]);
  }),
];
