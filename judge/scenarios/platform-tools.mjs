// The Platform Lead's loom-platform tools beyond the CRUD set (platform-lead.mjs): project/agent/profile administration,
// cross-project reads, the session levers, the Lead's own lifecycle, schedules, Requests, git and vault writes, and
// skills. Every call is a real MCP call with an asserted effect or refusal; REST/git/disk confirm it from outside.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";
import { agentNames, isRefusal, lead } from "../lib/surfaces.mjs";

const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const names = (rows) => rows.map((r) => r.name).sort();

async function makeProject(c, L, name) {
  const p = await L.call("project_create", { name, repoPath: c.makeRepo() });
  if (!p?.id) throw new Error(`project_create failed: ${JSON.stringify(p)}`);
  return p;
}

export default [
  own("platform-project-init-archive-and-templates", "project_init builds a project under the sanctioned base, project_archive soft-archives it and refuses the reserved home, template_apply stands up a template once", ["project_init", "project_archive", "template_list", "template_apply"], async (c) => {
    const L = await lead(c);
    const gitProject = await L.call("project_init", { name: c.uniq("pi-git") });
    c.eq("a git project is bound to its fresh directory with no vault", [gitProject.vaultPath, gitProject.vaultOnly, gitProject.reserved], ["", false, false]);
    c.check("and that directory is a git repository", fs.existsSync(path.join(gitProject.repoPath, ".git")), gitProject.repoPath);
    const vaultProject = await L.call("project_init", { name: c.uniq("pi-vault"), kind: "vault" });
    c.eq("a vault project binds both paths to the one directory and is vault-only", [vaultProject.vaultPath === vaultProject.repoPath, vaultProject.vaultOnly], [true, true]);
    c.check("and that directory is not a git repository", !fs.existsSync(path.join(vaultProject.repoPath, ".git")), vaultProject.repoPath);
    const listed = (await c.api.get("/api/projects")).json.map((p) => p.id);
    c.check("both new projects are in the REST list", [gitProject.id, vaultProject.id].every((id) => listed.includes(id)), JSON.stringify(listed));

    const before = (await c.api.get("/api/projects")).json.length;
    c.check("a traversing dirName is refused", isRefusal(await L.call("project_init", { name: "esc", dirName: "../escape" })));
    c.check("an agent-forbidden config key is refused", /invalid config/.test((await L.call("project_init", { name: "cfg", config: { alertWebhook: { url: "http://example.invalid" } } })).error ?? ""));
    c.eq("and neither refusal created a project", (await c.api.get("/api/projects")).json.length, before);

    const templates = await L.call("template_list", {});
    c.check("template_list names the bundled templates with their rosters", templates.length >= 2 && templates.every((t) => t.name && t.agents.length > 0), JSON.stringify(templates).slice(0, 200));
    const solo = templates.find((t) => t.name === "Solo builder");
    c.check("including Solo builder", !!solo, templates.map((t) => t.name).join(","));
    const target = await makeProject(c, L, c.uniq("tpl"));
    c.eq("an unknown project is refused", (await L.call("template_apply", { projectId: UNKNOWN, templateName: "Solo builder" })).error, "project not found");
    c.check("an unknown template is refused", /unknown workflow template/.test((await L.call("template_apply", { projectId: target.id, templateName: "nope" })).error ?? ""));
    c.eq("and nothing was stood up", await agentNames(c, target.id), []);
    const applied = await L.call("template_apply", { projectId: target.id, templateName: "Solo builder" });
    const expected = solo.agents.map((a) => a.name).sort();
    c.eq("applying Solo builder creates exactly its roster", await agentNames(c, target.id), expected);
    c.check("and seeds its starter board cards", (await c.api.get(`/api/projects/${target.id}/tasks`)).json.length > 0, JSON.stringify(applied).slice(0, 200));
    c.check("applying it again is refused: every agent already exists", /already exist/.test((await L.call("template_apply", { projectId: target.id, templateName: "Solo builder" })).error ?? ""));
    c.eq("and added nothing", await agentNames(c, target.id), expected);
    const homeBefore = await agentNames(c, L.homeProjectId);
    c.check("a manager-profile template is refused on the reserved home", isRefusal(await L.call("template_apply", { projectId: L.homeProjectId, templateName: "Solo builder" })));
    c.eq("and the home gained no agent", await agentNames(c, L.homeProjectId), homeBefore);

    c.eq("archiving an unknown project", (await L.call("project_archive", { projectId: UNKNOWN })).error, "project not found");
    c.check("archiving the reserved home is refused", /reserved/.test((await L.call("project_archive", { projectId: L.homeProjectId })).error ?? ""));
    c.check("and the home is still listed", (await c.api.get("/api/projects")).json.some((p) => p.id === L.homeProjectId) || (await c.api.get("/api/setup/home")).status === 200);
    const arch = await L.call("project_archive", { projectId: target.id });
    c.eq("archiving a user project", [arch.archived, arch.projectId, typeof arch.workDir.bytes], [true, target.id, "number"]);
    c.eq("it left the active list and is in the archived list", [(await c.api.get("/api/projects")).json.some((p) => p.id === target.id), (await c.api.get("/api/projects/archived")).json.some((p) => p.id === target.id)], [false, true]);
  }),

  own("platform-agent-clone-and-profile-assign", "agent_clone and agent_clone_batch copy an agent across projects and refuse a human-only rig; profile_assign binds a rig and refuses elevated or human-only ones", ["agent_clone", "agent_clone_batch", "profile_assign"], async (c) => {
    const L = await lead(c);
    const src = await makeProject(c, L, c.uniq("src"));
    const dst = await makeProject(c, L, c.uniq("dst"));
    const base = await L.call("agent_create", { projectId: src.id, name: "base", startupPrompt: "foo bar" });

    const one = await L.call("agent_clone", { sourceAgentId: base.id, targetProjectId: dst.id, nameOverride: "cl", promptPatch: "patched" });
    c.eq("the clone lands in the target with the override name and patched prompt", [one.projectId, one.name, one.startupPrompt], [dst.id, "cl", "patched"]);
    c.eq("REST shows exactly the clone", await agentNames(c, dst.id), ["cl"]);
    c.check("a second clone under the same name is refused", /already named/.test((await L.call("agent_clone", { sourceAgentId: base.id, targetProjectId: dst.id, nameOverride: "cl" })).error ?? ""));
    c.eq("an unknown source", (await L.call("agent_clone", { sourceAgentId: UNKNOWN, targetProjectId: dst.id })).error, "source agent not found");
    c.eq("an unknown target", (await L.call("agent_clone", { sourceAgentId: base.id, targetProjectId: UNKNOWN })).error, "project not found");
    c.eq("none of the refusals added an agent", await agentNames(c, dst.id), ["cl"]);

    const batch = await L.call("agent_clone_batch", { sourceAgentId: base.id, targets: [{ targetProjectId: dst.id, nameOverride: "cl2" }, { targetProjectId: UNKNOWN }] });
    c.eq("the batch answers per target, in order: a clone then an error", [batch[0].targetProjectId, batch[0].agent?.name, batch[1].targetProjectId, batch[1].error], [dst.id, "cl2", UNKNOWN, "project not found"]);
    c.eq("and the good target was applied despite the bad one", await agentNames(c, dst.id), ["cl", "cl2"]);

    const vw = (await c.api.post("/api/profiles", { name: c.uniq("vw"), role: "worker", vaultWrite: true })).json;
    c.check("the human REST surface can mint a vaultWrite rig", !!vw?.id, JSON.stringify(vw));
    const carrier = await L.call("agent_create", { projectId: src.id, name: "carrier" });
    c.eq("a human binds that rig to the carrier agent", (await c.api.post(`/api/agents/${carrier.id}`, { profileId: vw.id })).status, 200);
    const refused = await L.call("agent_clone", { sourceAgentId: carrier.id, targetProjectId: dst.id });
    c.check("cloning an agent that carries a human-only rig is refused", isRefusal(refused), JSON.stringify(refused));
    const batchRefused = await L.call("agent_clone_batch", { sourceAgentId: carrier.id, targets: [{ targetProjectId: dst.id }] });
    c.check("and the batch reports the same refusal per target", isRefusal(batchRefused[0]) && batchRefused[0].error === refused.error, JSON.stringify(batchRefused));
    c.eq("no carrier clone exists", await agentNames(c, dst.id), ["cl", "cl2"]);

    const worker = await L.call("profile_create", { profile: { name: c.uniq("rig"), role: "worker", description: "assignable" } });
    const assigned = await L.call("profile_assign", { agentId: base.id, profileId: worker.id });
    c.eq("assigning a worker rig sticks", [assigned.profileId, (await L.call("agent_get", { agentId: base.id })).profileId], [worker.id, worker.id]);
    c.eq("an unknown profile", (await L.call("profile_assign", { agentId: base.id, profileId: UNKNOWN })).error, "profile not found");
    c.check("an unknown agent", isRefusal(await L.call("profile_assign", { agentId: UNKNOWN, profileId: worker.id })));
    c.check("a human-only rig is refused", isRefusal(await L.call("profile_assign", { agentId: base.id, profileId: vw.id })));
    const elevated = await L.call("profile_create", { profile: { name: c.uniq("elev"), role: "platform", description: "elevated" } });
    const confined = await L.call("profile_assign", { agentId: base.id, profileId: elevated.id });
    c.check("an elevated rig is confined to the reserved home: refused for a user project's agent", /reserved/.test(confined.error ?? ""), JSON.stringify(confined));
    c.eq("and the agent kept its worker rig", (await L.call("agent_get", { agentId: base.id })).profileId, worker.id);
  }),

  own("platform-cross-project-reads", "list_all_schedules, events_search, agent_prompt_search, project_memory_search and gate_queue read across projects with their filters and refusals", ["list_all_schedules", "events_search", "agent_prompt_search", "project_memory_search", "gate_queue"], async (c) => {
    const L = await lead(c);
    const a = await makeProject(c, L, c.uniq("rd-a"));
    const b = await makeProject(c, L, c.uniq("rd-b"));
    const agentA = await L.call("agent_create", { projectId: a.id, name: "alpha", startupPrompt: "Remember the Needle in the haystack" });
    await L.call("agent_create", { projectId: b.id, name: "beta", startupPrompt: "also a needle here" });

    c.eq("no schedules yet", await L.call("list_all_schedules", {}), []);
    const sched = await L.call("schedule_create", { agentId: agentA.id, cron: "0 3 * * *", enabled: false, name: "read-me" });
    c.eq("a schedule shows in the global list", (await L.call("list_all_schedules", {})).map((s) => s.id), [sched.id]);
    c.eq("and in its own project's list", (await L.call("list_all_schedules", { projectId: a.id })).map((s) => s.id), [sched.id]);
    c.eq("but not in another project's", await L.call("list_all_schedules", { projectId: b.id }), []);
    c.eq("an unknown project is an error, never []", (await L.call("list_all_schedules", { projectId: UNKNOWN })).error, "project not found");

    const hits = await L.call("agent_prompt_search", { query: "NEEDLE" });
    c.eq("prompt search is case-insensitive and names project and agent", hits.hits.map((h) => [h.projectName, h.agentName]).sort(), [[a.name, "alpha"], [b.name, "beta"]].sort());
    c.eq("it reports the count and that nothing was cut", [hits.returned, hits.truncated], [2, false]);
    c.eq("a project filter drops the other project's hit", (await L.call("agent_prompt_search", { query: "needle", projectId: b.id })).hits.map((h) => h.agentName), ["beta"]);
    const capped = await L.call("agent_prompt_search", { query: "needle", limit: 1 });
    c.eq("limit 1 returns one hit and says it truncated", [capped.returned, capped.truncated], [1, true]);
    c.eq("a query nobody has", (await L.call("agent_prompt_search", { query: "zzz-not-there" })).hits, []);
    c.check("an empty query is rejected by the schema", (await L.raw("agent_prompt_search", { query: "" })).isError === true);
    c.eq("an unknown project", (await L.call("agent_prompt_search", { query: "x", projectId: UNKNOWN })).error, "project not found");

    const plain = await c.session(agentA.id, "plain");
    const tasks = c.mcp(plain, "loom-tasks");
    await tasks.init();
    const wrote = (await tasks.call("memory_write", { key: "judge-note", text: "the zebra crossing is on the left" })).data;
    c.check("a project note is written", !wrote?.error, JSON.stringify(wrote));
    const mem = await L.call("project_memory_search", { query: "ZEBRA" });
    c.eq("memory search finds it case-insensitively, with its project", [mem.totalMatches, mem.hits[0]?.projectId, mem.hits[0]?.key ?? mem.hits[0]?.noteKey], [1, a.id, "judge-note"]);
    c.check("and carries the retrieval-count caveat", typeof mem.retrievalCountCaveat === "string" && mem.retrievalCountCaveat.length > 0);
    c.eq("another project has no such note", (await L.call("project_memory_search", { query: "zebra", projectId: b.id })).hits, []);
    c.eq("an unknown project", (await L.call("project_memory_search", { query: "x", projectId: UNKNOWN })).error, "project not found");

    const ev = await L.call("events_search", { limit: 1 });
    c.check("events_search pages with its envelope", Array.isArray(ev.events) && ev.limit === 1 && ev.returned === ev.events.length && ev.total >= ev.returned, JSON.stringify(ev).slice(0, 200));
    const counts = await L.call("events_search", { countsOnly: true });
    c.check("countsOnly carries no event bodies", counts.events === undefined && JSON.stringify(counts).length > 2, JSON.stringify(counts).slice(0, 200));
    c.eq("an unknown project", (await L.call("events_search", { projectId: UNKNOWN })).error, "project not found");

    const q = await L.call("gate_queue", {});
    c.eq("an idle fleet: nothing running, queued or declared", [q.activeCount, q.queuedCount, q.running, q.queued, q.declarations], [0, 0, [], [], []]);
    c.check("the cap is a positive integer", Number.isInteger(q.cap) && q.cap >= 1, JSON.stringify(q.cap));
  }),

  own("platform-session-levers", "the Lead spawns plain and manager sessions, reads their transcript, messages, stops and reaps them, and refuses the roles it may never mint", ["session_spawn", "session_stop", "session_reap", "session_transcript", "session_message"], async (c) => {
    const L = await lead(c);
    const p = await makeProject(c, L, c.uniq("lv"));
    const agent = await L.call("agent_create", { projectId: p.id, name: "levered" });
    const roleOf = async (id) => (await c.sessionRow(id))?.role;

    const plain = await L.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "plain" });
    c.eq("a plain session is live in that project with no role", [plain.projectId, plain.agentId, plain.processState, await roleOf(plain.id)], [p.id, agent.id, "live", null]);
    const mgr = await L.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "manager" });
    c.eq("a manager session gets the manager role", [mgr.role, await roleOf(mgr.id)], ["manager", "manager"]);
    for (const role of ["platform", "worker", "auditor", "setup", "operator", "bogus"]) {
      c.check(`role ${role} is refused`, /refuses role/.test((await L.call("session_spawn", { projectId: p.id, agentId: agent.id, role })).error ?? ""));
    }
    c.check("an unknown project is refused", isRefusal(await L.call("session_spawn", { projectId: UNKNOWN, agentId: agent.id, role: "plain" })));
    c.check("an unknown agent is refused", isRefusal(await L.call("session_spawn", { projectId: p.id, agentId: UNKNOWN, role: "plain" })));
    c.eq("only the two refused-free spawns exist for this agent", (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === agent.id).length, 2);

    await waitFor(() => c.bootOf(plain.id), { what: "plain session engine boot" });
    await waitFor(async () => (await L.call("session_transcript", { sessionId: plain.id })).length >= 2, { what: "plain session transcript" });
    const turns = await L.call("session_transcript", { sessionId: plain.id });
    c.eq("the transcript has the kickoff and the reply", turns.map((t) => t.role), ["user", "assistant"]);
    c.eq("finalMessageOnly returns the one assistant message", (await L.call("session_transcript", { sessionId: plain.id, finalMessageOnly: true })).map((t) => t.role), ["assistant"]);
    c.eq("lastN 1 returns the last turn", (await L.call("session_transcript", { sessionId: plain.id, lastN: 1 })).map((t) => t.role), ["assistant"]);
    const paged = await L.call("session_transcript", { sessionId: plain.id, limit: 1 });
    c.eq("a limit returns a page envelope that points at the rest", [paged.turns.length, paged.totalTurns, paged.nextOffset], [1, 2, 1]);
    c.eq("a session id prefix longer than the minimum resolves", (await L.call("session_transcript", { sessionId: plain.id.slice(0, 12) })).length, 2);
    c.check("a too-short prefix is refused", /ambiguous or too-short/.test((await L.call("session_transcript", { sessionId: "ab" })).error ?? ""));
    c.eq("an unknown session", (await L.call("session_transcript", { sessionId: UNKNOWN })).error, "session not found");

    const live = await L.call("session_message", { sessionId: plain.id, text: "hello from the lead" });
    c.eq("a message to a live session is queued", live.deliveryStatus, "queued");
    c.eq("an unknown session", (await L.call("session_message", { sessionId: UNKNOWN, text: "x" })).error, "session not found");
    c.check("reaping a session without a worktree says so and kills nothing", /no isolated worktree/.test((await L.call("session_reap", { sessionId: plain.id })).error ?? ""));
    c.eq("reaping an unknown session", (await L.call("session_reap", { sessionId: UNKNOWN })).error, "session not found");

    const stopped = await L.call("session_stop", { sessionId: plain.id });
    c.eq("session_stop stops it", [stopped.stopped, stopped.sessionId], [true, plain.id]);
    await waitFor(async () => !(await c.sessionRow(plain.id)), { what: "stopped session leaves the live list" });
    c.eq("the other session is untouched", (await c.sessionRow(mgr.id)).processState, "live");
    c.eq("stopping an unknown session", (await L.call("session_stop", { sessionId: UNKNOWN })).error, "session not found");
    const late = await L.call("session_message", { sessionId: plain.id, text: "after the stop" });
    c.check("a message to a stopped session is boarded on a task, not dropped", late.deliveryStatus === "boarded" && !!late.taskId, JSON.stringify(late));
    const card = (await c.api.get(`/api/tasks/${late.taskId}`)).json;
    c.check("and that card is real and carries the text", card?.id === late.taskId && JSON.stringify(card).includes("after the stop"), JSON.stringify(card)?.slice(0, 200));
  }),

  own("platform-lead-own-lifecycle", "idle_report snoozes, resume_doc_check contains its paths, recycle_me hands the seat to a successor and end_me stops the Lead", ["idle_report", "resume_doc_check", "recycle_me", "end_me"], async (c) => {
    const L = await lead(c);
    const idle = await L.call("idle_report", { state: "waiting", minutes: 5, detail: "judge wait" });
    c.eq("idle_report(waiting, 5) is recorded and snoozes the watchdog", [idle.recorded, idle.state, idle.policy, idle.snoozeMinutes, idle.snoozeClamped], [true, "waiting", "snoozed", 5, false]);
    c.check("the snooze ends in the future", Date.parse(idle.snoozeUntil) > Date.now(), idle.snoozeUntil);
    c.eq("the status alias is accepted", (await L.call("idle_report", { status: "working" })).state, "working");
    c.check("a missing state is refused", /state/.test((await L.call("idle_report", {})).error ?? ""));
    c.check("an unknown state is rejected by the schema", (await L.raw("idle_report", { state: "bogus" })).isError === true);

    const doc = await L.call("resume_doc_check", {});
    c.eq("with no resume doc written the check reports it missing and not ok", [doc.docFound, doc.ok, doc.configured], [false, false, false]);
    c.check("it names the doc path", typeof doc.resumeDocPath === "string" && /RESUME/i.test(doc.resumeDocPath), String(doc.resumeDocPath));
    for (const arg of ["archivePath", "rulesPath"]) {
      c.check(`an ${arg} outside the vault is refused`, isRefusal(await L.call("resume_doc_check", { [arg]: "../../outside.md" })));
    }
    c.check("so is a rulesPaths entry outside the vault", isRefusal(await L.call("resume_doc_check", { rulesPaths: ["../../outside.md"] })));

    const recycled = await L.call("recycle_me", { continuationPrompt: "carry on from the judge" });
    c.check("recycle_me returns the successor", typeof recycled.newPlatformSessionId === "string" && recycled.newPlatformSessionId !== L.sess.id && recycled.gen >= 1, JSON.stringify(recycled));
    const successorId = recycled.newPlatformSessionId;
    const successor = await waitFor(async () => (await c.sessionRow(successorId)) ?? null, { what: "successor row" });
    c.eq("the successor is a live platform session", [successor.role, successor.processState], ["platform", "live"]);
    await waitFor(async () => !(await c.sessionRow(L.sess.id)), { what: "recycled Lead leaves the live list" });
    await waitFor(() => c.promptsOf(successorId).some((t) => t.includes("carry on from the judge")), { what: "continuation prompt reaches the successor" });
    c.check("and the continuation prompt reached the successor", c.promptsOf(successorId).some((t) => t.includes("carry on from the judge")));

    await waitFor(() => c.bootOf(successorId), { what: "successor engine boot" });
    const next = c.mcp({ id: successorId, boot: () => c.bootOf(successorId) }, "loom-platform");
    await next.init();
    c.eq("end_me stops the successor", (await next.call("end_me", {})).data, { stopped: true });
    await waitFor(async () => !(await c.sessionRow(successorId)), { what: "ended Lead leaves the live list" });
  }),

  own("platform-schedules-and-requests", "schedule_update validates and applies edits, and the Lead's question tools ask, amend, resolve with the owner's words, cancel and pull", ["schedule_update", "list_all_schedules", "question_ask", "question_pull", "question_amend", "question_cancel", "question_resolve"], async (c) => {
    const L = await lead(c);
    const p = await makeProject(c, L, c.uniq("sq"));
    const agent = await L.call("agent_create", { projectId: p.id, name: "sched" });
    const s = await L.call("schedule_create", { agentId: agent.id, cron: "0 3 * * *", enabled: false, name: "n" });
    const stored = async () => (await c.api.get("/api/schedules")).json.find((x) => x.id === s.id);
    c.eq("an invalid cron is refused", (await L.call("schedule_update", { scheduleId: s.id, cron: "not a cron" })).error, "invalid cron expression");
    c.eq("and changed nothing", [(await stored()).cron, (await stored()).enabled], ["0 3 * * *", false]);
    const edited = await L.call("schedule_update", { scheduleId: s.id, cron: "5 4 * * *", enabled: true, name: "n2", prompt: "wake" });
    c.eq("a valid edit returns the new row", [edited.cron, edited.enabled, edited.name, edited.prompt], ["5 4 * * *", true, "n2", "wake"]);
    c.check("with a recomputed future fire time", Date.parse(edited.nextFireAt) > Date.now(), edited.nextFireAt);
    c.eq("REST agrees", [(await stored()).cron, (await stored()).enabled, (await stored()).name], ["5 4 * * *", true, "n2"]);
    c.eq("an id prefix resolves", (await L.call("schedule_update", { scheduleId: s.id.slice(0, 8), name: "n3" })).name, "n3");
    c.check("an unknown schedule is refused", isRefusal(await L.call("schedule_update", { scheduleId: UNKNOWN, name: "x" })));
    c.eq("the list reflects the edit", (await L.call("list_all_schedules", { projectId: p.id })).map((x) => [x.id, x.name]), [[s.id, "n3"]]);

    const question = async (id) => (await c.api.get(`/api/questions/${id}`)).json;
    const q = (await L.call("question_ask", { title: "judge ask", body: "which one", options: ["a", "b"] })).questionId;
    c.check("question_ask returns a question id", typeof q === "string" && q.length > 8, String(q));
    c.eq("the Request is pending on the Lead's own session with its options", [(await question(q)).state, (await question(q)).options, (await question(q)).sessionId], ["pending", ["a", "b"], L.sess.id]);
    c.check("a missing body is refused", isRefusal(await L.call("question_ask", { title: "no body" })));
    const amended = await L.call("question_amend", { questionId: q, title: "amended", options: ["a", "b", "c"] });
    c.eq("amend answers", [amended.amended, amended.questionId], [true, q]);
    c.eq("and the same row carries it", [(await question(q)).title, (await question(q)).options], ["amended", ["a", "b", "c"]]);
    c.check("amend of an unknown id is an error", isRefusal(await L.call("question_amend", { questionId: UNKNOWN, title: "t" })));
    c.check("resolve without an owner message is refused", /no owner reply/.test((await L.call("question_resolve", { questionId: q, chosenOption: "a" })).error ?? ""));
    c.eq("and the Request is still pending", (await question(q)).state, "pending");
    await c.idle(L.sess.id).catch(() => {});
    const owner = "owner picks b";
    await c.api.post(`/api/sessions/${L.sess.id}/input`, { text: owner });
    await waitFor(() => c.promptsOf(L.sess.id).some((t) => t.includes(owner)), { what: "owner turn reached the Lead" });
    c.check("an option that was not offered is refused", isRefusal(await L.call("question_resolve", { questionId: q, chosenOption: "z" })));
    const done = await L.call("question_resolve", { questionId: q, chosenOption: "b" });
    c.eq("resolved with the owner's exact words", [done.resolved, done.chosenOption, done.note], [true, "b", owner]);
    c.eq("the row is answered", [(await question(q)).state, (await question(q)).chosenOption], ["answered", "b"]);
    c.check("cancelling an answered ask is refused", isRefusal(await L.call("question_cancel", { questionId: q })));
    const pulled = await L.call("question_pull", {});
    c.eq("question_pull returns the answer once", [pulled.questions.length, pulled.questions[0]?.chosenOption], [1, "b"]);
    c.eq("and a second pull is empty", (await L.call("question_pull", {})).questions.length, 0);

    const q2 = (await L.call("question_ask", { title: "second", body: "b", options: ["x"] })).questionId;
    const cancelled = await L.call("question_cancel", { questionId: q2, reason: "moot" });
    c.eq("cancel answers", [cancelled.cancelled, cancelled.questionId], [true, q2]);
    c.eq("the row is cancelled with the reason", [(await question(q2)).state, (await question(q2)).cancelledReason], ["cancelled", "moot"]);
    c.eq("cancelling an unknown ask", (await L.call("question_cancel", { questionId: UNKNOWN })).error, "question not found");
  }),

  own("platform-git-and-vault-writes", "git_create_branch, git_checkout, git_commit and git_push act on the project's repo and refuse unsafe input; vault_write confines itself to the vault and commits", ["git_create_branch", "git_checkout", "git_commit", "git_push", "vault_write"], async (c) => {
    const L = await lead(c);
    const repo = c.makeRepo();
    const vault = c.makeRepo();
    const p = await L.call("project_create", { name: c.uniq("gv"), repoPath: repo, vaultPath: vault });
    const noVault = await makeProject(c, L, c.uniq("gv-nv"));
    const head = () => git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    const sha = () => git(repo, "rev-parse", "HEAD");

    const made = await L.call("git_create_branch", { projectId: p.id, name: "feat/judge" });
    c.eq("a branch is created", [made.ok, made.branch], [true, "feat/judge"]);
    c.check("and exists in the repo", git(repo, "branch", "--list", "feat/judge").includes("feat/judge"));
    c.check("creating it again is refused", (await L.call("git_create_branch", { projectId: p.id, name: "feat/judge" })).ok === false);
    c.check("an option-like name is refused with a reason", /starts with "-"/.test((await L.call("git_create_branch", { projectId: p.id, name: "-bad" })).error ?? ""));
    c.eq("an unknown project", (await L.call("git_create_branch", { projectId: UNKNOWN, name: "x" })).error, "project not found");
    c.eq("an unregistered repoKey is refused", (await L.call("git_create_branch", { projectId: p.id, name: "y", repoKey: "not-a-key" })).ok ?? false, false);
    const co = await L.call("git_checkout", { projectId: p.id, branch: "feat/judge" });
    c.eq("checkout switches to the new branch", [co.ok, head()], [true, "feat/judge"]);

    fs.writeFileSync(path.join(repo, "f.txt"), "f");
    fs.writeFileSync(path.join(repo, "g.txt"), "g");
    const before = sha();
    const noIdentity = await L.call("git_commit", { projectId: p.id, message: "feat(judge): no identity", paths: ["f.txt"] });
    c.check("with no commit identity the commit is refused", noIdentity.ok === false, JSON.stringify(noIdentity));
    c.eq("and HEAD did not move", sha(), before);
    git(repo, "config", "user.email", "judge@loom.test");
    git(repo, "config", "user.name", "judge");
    const partial = await L.call("git_commit", { projectId: p.id, message: "feat(judge): add f", paths: ["f.txt"] });
    c.eq("a paths commit succeeds", partial.ok, true);
    c.eq("it commits only the named file", [git(repo, "log", "-1", "--format=%s"), git(repo, "show", "--name-only", "--format=", "HEAD")], ["feat(judge): add f", "f.txt"]);
    c.eq("and leaves the unrelated file untracked", git(repo, "status", "--porcelain"), "?? g.txt");
    c.eq("a commit with no paths stages everything", (await L.call("git_commit", { projectId: p.id, message: "feat(judge): add g" })).ok, true);
    const nothing = await L.call("git_commit", { projectId: p.id, message: "feat(judge): empty" });
    c.check("a clean tree has nothing to commit", nothing.ok === false && /nothing to commit/.test(nothing.error ?? ""), JSON.stringify(nothing));

    const noRemote = await L.call("git_push", { projectId: p.id });
    c.check("a push with no remote is refused", noRemote.ok === false, JSON.stringify(noRemote));
    const remote = c.makeRepo();
    git(remote, "config", "receive.denyCurrentBranch", "ignore");
    git(repo, "remote", "add", "origin", remote);
    const pushed = await L.call("git_push", { projectId: p.id });
    c.eq("a push to the configured remote succeeds on the current branch", [pushed.ok, pushed.branch], [true, "feat/judge"]);
    c.eq("and the remote has that commit", git(remote, "rev-parse", "feat/judge"), sha());
    c.eq("an unknown project", (await L.call("git_push", { projectId: UNKNOWN })).error, "project not found");
    c.eq("an unknown project (commit)", (await L.call("git_commit", { projectId: UNKNOWN, message: "x" })).error, "project not found");

    const wrote = await L.call("vault_write", { projectId: p.id, path: "notes/a.md", content: "# first" });
    c.eq("vault_write commits a new file", [wrote.ok, wrote.committed], [true, true]);
    c.eq("the file is in the vault", fs.readFileSync(path.join(vault, "notes", "a.md"), "utf8"), "# first");
    c.check("and the vault history names it", git(vault, "log", "--format=%s").includes("notes/a.md"), git(vault, "log", "--format=%s"));
    await L.call("vault_write", { projectId: p.id, path: "notes/a.md", content: "# second" });
    c.eq("a second write overwrites it", fs.readFileSync(path.join(vault, "notes", "a.md"), "utf8"), "# second");
    const escaped = await L.call("vault_write", { projectId: p.id, path: "../escaped.md", content: "x" });
    c.eq("a traversing path is refused", [escaped.ok, escaped.reason], [false, "traversal"]);
    c.check("and nothing was written outside the vault", !fs.existsSync(path.join(path.dirname(vault), "escaped.md")));
    c.eq("a project with no vault is refused", (await L.call("vault_write", { projectId: noVault.id, path: "a.md", content: "x" })).error, "no vault path for this project");
    c.eq("an unknown project", (await L.call("vault_write", { projectId: UNKNOWN, path: "a.md", content: "x" })).error, "project not found");
  }),

  own("platform-skill-tools", "skill_list, skill_write and skill_edit manage user skills behind the confirm gate and refuse bundled skills on a non-dev install", ["skill_list", "skill_write", "skill_edit"], async (c) => {
    const L = await lead(c);
    const list = async () => (await L.call("skill_list", {})).skills;
    const body = (text) => `---\nname: judge-skill\ndescription: a judge skill\n---\n${text}\n`;
    const initial = await list();
    c.check("the store lists bundled skills as read-only", initial.some((s) => s.bundled === true && s.editable === false && s.name === "worker"), names(initial).join(","));
    c.check("and none is a user skill yet", !initial.some((s) => s.name === "judge-skill"));

    c.check("a write without confirm is refused", /requires confirm:true/.test((await L.call("skill_write", { name: "judge-skill", content: body("one") })).error ?? ""));
    c.check("and wrote nothing", !(await list()).some((s) => s.name === "judge-skill"));
    c.check("an invalid skill name is refused", /invalid skill name/.test((await L.call("skill_write", { name: "Bad Name", content: "x", confirm: true })).error ?? ""));
    c.check("a bundled skill name is refused on a non-dev install", /bundled Loom skill/.test((await L.call("skill_write", { name: "worker", content: "x", confirm: true })).error ?? ""));
    const made = await L.call("skill_write", { name: "judge-skill", content: body("one one"), confirm: true });
    c.eq("a confirmed write creates a user skill", [made.ok, made.bundled], [true, false]);
    const entry = (await list()).find((s) => s.name === "judge-skill");
    c.eq("it lists as editable with its full content", [entry.editable, entry.bundled, entry.content], [true, false, body("one one")]);
    c.check("and the REST skills list has it", (await c.api.get("/api/skills")).json.some((s) => s.name === "judge-skill"));

    const edit = (args) => L.call("skill_edit", { name: "judge-skill", confirm: true, ...args });
    const unconfirmed = await L.call("skill_edit", { name: "judge-skill", oldString: "a judge skill", newString: "an edited skill" });
    c.check("skill_edit without confirm is refused", /confirm/.test(unconfirmed.error ?? ""), JSON.stringify(unconfirmed));
    c.eq("and changed nothing", (await list()).find((s) => s.name === "judge-skill").content, body("one one"));
    c.check("an empty oldString is refused", /non-empty/.test((await edit({ oldString: "", newString: "x" })).error ?? ""));
    c.check("identical old and new strings are refused", /must differ/.test((await edit({ oldString: "one", newString: "one" })).error ?? ""));
    c.check("a string that is not there is refused", /not found/.test((await edit({ oldString: "absent", newString: "x" })).error ?? ""));
    c.check("an ambiguous string is refused with its match count", /2 matches/.test((await edit({ oldString: "one", newString: "two" })).error ?? ""));
    c.eq("and the content is unchanged", (await list()).find((s) => s.name === "judge-skill").content, body("one one"));
    c.eq("replaceAll edits every occurrence", (await edit({ oldString: "one", newString: "two", replaceAll: true })).ok, true);
    c.eq("the stored content shows it", (await list()).find((s) => s.name === "judge-skill").content, body("two two"));
    c.eq("a unique string is replaced alone", (await edit({ oldString: "two two", newString: "three" })).ok, true);
    c.eq("and the content follows", (await list()).find((s) => s.name === "judge-skill").content, body("three"));
    c.check("an unknown skill is refused", /not found/.test((await L.call("skill_edit", { name: "no-such-skill", oldString: "a", newString: "b", confirm: true })).error ?? ""));
    c.check("a bundled skill is refused by skill_edit too", /bundled Loom skill/.test((await L.call("skill_edit", { name: "worker", oldString: "a", newString: "b", confirm: true })).error ?? ""));
  }),

  // Pinned to primary 32910108 (the adopt itself needs live workers, which this scenario does not stage).
  own("platform-adopt-orphaned-workers-refusals", "session_adopt_orphaned_workers refuses an unknown session, the same session twice, a manager that is still live and a stopped manager with no live workers", ["session_adopt_orphaned_workers"], async (c) => {
    const L = await lead(c);
    const p = await makeProject(c, L, c.uniq("ad"));
    const agent = await L.call("agent_create", { projectId: p.id, name: "adopter" });
    const oldM = await L.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "manager" });
    const agent2 = await L.call("agent_create", { projectId: p.id, name: "adopter-two" });
    const newM = await L.call("session_spawn", { projectId: p.id, agentId: agent2.id, role: "manager" });
    c.check("both managers spawned", !!oldM.id && !!newM.id, JSON.stringify(newM));
    const adopt = (oldManagerId, newManagerId) => L.call("session_adopt_orphaned_workers", { oldManagerId, newManagerId });
    c.eq("an unknown old manager is refused", await adopt(UNKNOWN, newM.id), { error: "session not found" });
    c.eq("an unknown new manager is refused", await adopt(oldM.id, UNKNOWN), { error: "session not found" });
    c.eq("the same session twice is refused", await adopt(oldM.id, oldM.id), { error: "the old and new manager are the same session" });
    c.eq("a live old manager is refused", await adopt(oldM.id, newM.id), { error: `manager ${oldM.id.slice(0, 8)} is still live — stop it first; only a stopped manager's workers can be adopted` });
    c.eq("session_stop stops the old manager", (await L.call("session_stop", { sessionId: oldM.id })).stopped, true);
    await waitFor(async () => (await c.sessionRow(oldM.id))?.processState !== "live", { what: "the old manager stopped" });
    c.eq("a stopped manager with no live workers is refused", await adopt(oldM.id, newM.id), { error: `manager ${oldM.id.slice(0, 8)} has no live workers (and no parked ones) to adopt` });
  }),
];
