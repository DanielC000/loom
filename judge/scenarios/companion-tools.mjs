// The companion's capability tools (the chat bridge's fleet levers on the orchestration mount). A tool exists only while its
// capability is granted; reads work from any turn, acts need the owner's own authenticated chat turn, and the sensitive ones
// propose a confirm code the owner must type back. The owner is the in-app chat socket: a chat line starting `FAKE:MCP` makes
// the fake engine call that tool inside that very turn, so the turn text the daemon attests is exactly what the judge typed.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const git = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const gitTry = (dir, ...args) => { try { return git(dir, ...args).trim(); } catch { return ""; } };
const err = (d) => (typeof d === "string" ? d : d?.error ?? "");

const tools = async (m) => (await m.listTools()).map((t) => t.name);
const BASE = ["chat_reply", "memory_list", "memory_read", "memory_remove", "memory_write", "my_context", "notify_lead", "reminder_cancel", "reminder_create", "reminder_list", "skill_author", "skill_list", "skill_read", "skill_remove"];
const LEVERS = {
  "session-status": { mode: "read", tools: ["sessions_status"] },
  "decisions-relay": { mode: "act", tools: ["decision_get", "decision_resolve", "decisions_list"] },
  "board-reach": { mode: "act", tools: ["authored_content_grant", "board_create", "board_get", "board_list", "board_relocate", "board_update"] },
  "vault-read": { mode: "read", tools: ["vault_lookup"] },
  "media-out": { mode: "act", tools: ["send_media"] },
  "session-steer": { mode: "act", tools: ["session_message", "session_resume", "session_steer", "session_stop"] },
  "transcript-read": { mode: "read", tools: ["transcript_read"] },
  "session-spawn": { mode: "act", tools: ["session_spawn"] },
  "git-push": { mode: "act", tools: ["git_commit", "git_push"] },
  "attention-push": { mode: "read", tools: [] },
};

export default [
  S("companion-tools-appear-with-their-grant", "a companion's MCP surface is its base tools until a capability is granted, each capability adds exactly its own tools, read mode withholds the act tools, and revoking a grant removes them again", ["MCP tools/list (loom-orchestration, companion)", "POST /api/companion/:sessionId/grants", "DELETE /api/companion/:sessionId/grants"], async (c) => {
    const R = await rig(c);
    c.eq("with no grant the companion has only its base tools", (await tools(R.mcp)).sort(), BASE);
    c.check("the base tools carry no fleet lever", !(await tools(R.mcp)).some((t) => /^(session_|board_|decision|git_|vault_|send_media|transcript_)/.test(t)));
    let expected = [...BASE];
    for (const [capability, { mode, tools: added }] of Object.entries(LEVERS)) {
      await R.grant({ capability, mode });
      expected = [...expected, ...added];
      c.eq(`granting ${capability} (${mode}) adds ${added.length ? added.join(", ") : "no tool"} and nothing else`, (await tools(R.mcp)).sort(), [...expected].sort());
    }
    const p = await c.project();
    await R.grant({ capability: "decisions-relay", mode: "read", projectId: p.id });
    c.check("a read-only grant on one project does not narrow the tool set another project's act grant opened", (await tools(R.mcp)).includes("decision_resolve"));
    const R2 = await rig(c, [{ capability: "board-reach", mode: "read" }, { capability: "decisions-relay", mode: "read" }]);
    c.eq("with read mode only, the read tools appear and the act tools do not", (await tools(R2.mcp)).filter((t) => !BASE.includes(t)).sort(), ["board_get", "board_list", "decision_get", "decisions_list"]);
    await c.api.del(`/api/companion/${R2.sid}/grants?capability=board-reach`);
    c.eq("revoking a grant removes its tools on the next call", (await tools(R2.mcp)).filter((t) => !BASE.includes(t)).sort(), ["decision_get", "decisions_list"]);
    await c.api.del(`/api/companion/${R2.sid}/grants?capability=decisions-relay`);
    c.eq("and revoking the last returns the base set", (await tools(R2.mcp)).sort(), BASE);
    const plain = await c.session((await c.agent(p.id)).id);
    const pm = c.mcp(plain, "loom-tasks");
    await pm.init();
    c.check("a granted lever never appears on a non-companion session's surface", !(await tools(pm)).some((t) => /^(sessions_status|decision_|board_list)/.test(t)));
    await R.close();
    await R2.close();
  }),

  S("companion-read-levers-are-scoped-to-granted-projects", "sessions_status, decisions_list, decision_get, board_list, board_get and vault_lookup read only the granted projects, track what the owner was already told, and refuse an ungranted project, a notice and secret-shaped notes", ["sessions_status", "decisions_list", "decision_get", "board_list", "board_get", "vault_lookup"], async (c) => {
    const P = await c.project(undefined, { vaultPath: c.makeRepo() });
    const Q = await c.project(undefined, { vaultPath: c.makeRepo() });
    const mgr = await c.manager(P);
    const other = await c.manager(Q);
    const ask = async (m, args) => (await m.orch.call("question_ask", { title: "pick", body: "b", ...args })).data.questionId;
    const q1 = await ask(mgr, { type: "decision", options: ["alpha", "beta"] });
    const qOther = await ask(other, { type: "decision", options: ["x", "y"] });
    const R = await rig(c, [{ capability: "session-status", mode: "read", projectId: P.id }, { capability: "decisions-relay", mode: "read", projectId: P.id }, { capability: "board-reach", mode: "read", projectId: P.id }, { capability: "vault-read", mode: "read", projectId: P.id }]);
    const refusal = (id) => `project "${id}" is not in your granted scope`;

    const gone = await c.session((await c.agent(P.id)).id);
    const live = (await R.direct("sessions_status", {})).sessions;
    c.check("only the granted project's sessions are listed, with their lifecycle", live.some((s) => s.sessionId === mgr.sess.id && s.role === "manager" && s.processState === "live" && s.projectId === P.id) && live.some((s) => s.sessionId === gone.id) && live.every((s) => s.projectId === P.id), JSON.stringify(live.map((s) => [s.sessionId, s.projectId])));
    c.eq("a row has exactly the documented fields", Object.keys(live[0]).sort(), ["archived", "busy", "processState", "projectId", "projectName", "resumability", "role", "sessionId", "taskId", "title"]);
    c.eq("the other project's session is invisible", live.some((s) => s.sessionId === other.sess.id), false);
    c.eq("a project that is not granted is refused", await R.direct("sessions_status", { project: Q.id }), { error: refusal(Q.id) });
    c.eq("a granted project narrows to itself", (await R.direct("sessions_status", { project: P.id })).sessions.length, live.length);
    c.status("a session is stopped", await c.api.post(`/api/sessions/${gone.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(gone.id))?.processState !== "live", { what: "the session stopped" });
    // Pinned to primary a8f40d50: a stopped session is archived and the exited/all views read the archive too.
    const exited = await R.direct("sessions_status", { state: "exited" });
    const goneRow = exited.sessions.find((s) => s.sessionId === gone.id);
    c.eq("a stopped session is listed under exited, flagged archived and resumable", [goneRow?.processState, goneRow?.archived, goneRow?.resumability], ["exited", true, "resumable"]);
    c.eq("exited and all carry a total and a truncated flag", [exited.total, exited.truncated], [exited.sessions.length, false]);
    const all = await R.direct("sessions_status", { state: "all" });
    c.eq("state all lists the stopped session too", [all.sessions.some((s) => s.sessionId === gone.id), all.total >= exited.total], [true, true]);
    c.eq("limit caps the exited page and truncated says more exist", await (async () => { const one = await R.direct("sessions_status", { state: "all", limit: 1 }); return [one.sessions.length, one.truncated, one.total]; })(), [1, all.total > 1, all.total]);
    c.eq("and the default state drops it", (await R.direct("sessions_status", {})).sessions.some((s) => s.sessionId === gone.id), false);

    const first = (await R.direct("decisions_list", {})).decisions;
    c.eq("only the granted project's pending decision is listed, new to the companion", first.map((d) => [d.questionId, d.state, d.alreadySurfaced, d.options]), [[q1, "pending", false, ["alpha", "beta"]]]);
    c.eq("a second identical read says it was already surfaced", (await R.direct("decisions_list", {})).decisions[0].alreadySurfaced, true);
    const one = await R.direct("decision_get", { questionId: q1 });
    c.eq("decision_get reads one in full with the same flag", [one.decision.questionId, one.decision.body, one.decision.alreadySurfaced, typeof one.asOf], [q1, "b", true, "string"]);
    c.eq("a decision of an ungranted project reads as no such decision", await R.direct("decision_get", { questionId: qOther }), { error: "no such decision" });
    c.eq("and so does one that does not exist", await R.direct("decision_get", { questionId: UNKNOWN }), { error: "no such decision" });
    const notice = await ask(mgr, { type: "notice" });
    c.eq("a notice is not readable either", await R.direct("decision_get", { questionId: notice }), { error: "no such decision" });
    c.eq("decisions_list names an ungranted project as refused", await R.direct("decisions_list", { project: Q.id }), { error: refusal(Q.id) });
    c.status("the human answers", await c.api.post(`/api/questions/${q1}/answer`, { chosenOption: "beta", note: "ok then" }), 200);
    const answered = (await R.direct("decisions_list", {})).decisions[0];
    c.eq("a changed state is new again and carries the owner's answer as stored", [answered.state, answered.chosenOption, answered.note, typeof answered.answeredAt, answered.alreadySurfaced], ["answered", "beta", "ok then", "string", false]);

    const done = (await c.api.post(`/api/projects/${P.id}/tasks`, { title: "feat(judge): shipped", columnKey: "done" })).json;
    const card = (await c.api.post(`/api/projects/${P.id}/tasks`, { title: "feat(judge): card", body: "card body", priority: "p1" })).json;
    await c.api.post(`/api/projects/${Q.id}/tasks`, { title: "feat(judge): elsewhere" });
    const board = await R.direct("board_list", {});
    c.eq("the board lists the granted project's open cards and the grant set with its mode", [board.cards.map((x) => x.id), board.projects], [[card.id], [{ id: P.id, name: P.name, mode: "read" }]]);
    c.eq("a card row is light: no body", Object.keys(board.cards[0]).sort(), ["columnKey", "id", "position", "priority", "projectId", "projectName", "title", "updatedAt"]);
    c.eq("includeDone brings the terminal card", (await R.direct("board_list", { includeDone: true })).cards.map((x) => x.id).sort(), [card.id, done.id].sort());
    c.eq("columns narrows to a lane", (await R.direct("board_list", { includeDone: true, columns: ["done"] })).cards.map((x) => x.id), [done.id]);
    c.eq("an ungranted project is refused", await R.direct("board_list", { project: Q.id }), { error: refusal(Q.id) });
    const full = await R.direct("board_get", { project: P.id, taskId: card.id });
    c.eq("board_get returns the full card with its body", [full.card.id, full.card.body, full.card.priority, full.card.held], [card.id, "card body", "p1", false]);
    c.eq("an ungranted project", await R.direct("board_get", { project: Q.id, taskId: card.id }), { error: refusal(Q.id) });
    c.eq("a task that is not on that board", await R.direct("board_get", { project: P.id, taskId: UNKNOWN }), { error: "task not found in this project" });

    fs.mkdirSync(path.join(P.vaultPath, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(P.vaultPath, "Note.md"), "# Note\nthe zebra crossing text\n");
    fs.writeFileSync(path.join(P.vaultPath, "secrets", "key.md"), "zebra secret\n");
    fs.writeFileSync(path.join(P.vaultPath, "Private.md"), "---\ncompanion-read: false\n---\nzebra hidden\n");
    fs.writeFileSync(path.join(P.vaultPath, ".env"), "ZEBRA=1\n");
    fs.writeFileSync(path.join(Q.vaultPath, "Other.md"), "zebra in another vault\n");
    const found = (await R.direct("vault_lookup", { query: "ZEBRA" })).results;
    c.eq("a case-insensitive search finds the note with a citable path and an excerpt, and nothing secret-shaped or opted out", found.map((r) => [r.path, r.projectId, r.excerpt.includes("zebra crossing")]), [["Note.md", P.id, true]]);
    c.eq("a path or title match counts too", (await R.direct("vault_lookup", { query: "note.md" })).results.map((r) => r.path), ["Note.md"]);
    c.eq("a query with no hit is an empty list", (await R.direct("vault_lookup", { query: "no-such-phrase-xyz" })).results, []);
    c.eq("an ungranted project's vault is refused", await R.direct("vault_lookup", { query: "zebra", project: Q.id }), { error: refusal(Q.id) });
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(P.vaultPath, `Bulk${i}.md`), "quokka text\n");
    c.eq("results are bounded to fifteen", (await R.direct("vault_lookup", { query: "quokka" })).results.length, 15);
    await R.close();
  }),

  S("companion-decision-resolve-confirm-flow", "decision_resolve needs the owner's own turn, proposes a confirm code the owner must type back, then resolves the request as the owner's answer, stays warm for ordinary decisions, and refuses an option, a note or a project it was not given", ["decision_resolve"], async (c) => {
    const P = await c.project();
    const Q = await c.project();
    const mgr = await c.manager(P);
    const other = await c.manager(Q);
    const ask = async (m, args) => (await m.orch.call("question_ask", { title: "pick one", body: "which?", ...args })).data.questionId;
    const R = await rig(c, [{ capability: "decisions-relay", mode: "act", projectId: P.id, config: { decisionClasses: ["general", "deploy"] } }]);
    const state = async (id) => (await c.api.get(`/api/questions/${id}`)).json;
    const q1 = await ask(mgr, { type: "decision", options: ["alpha", "beta"] });

    c.check("a call outside any owner turn is refused", /owner/i.test(err(await R.direct("decision_resolve", { questionId: q1, chosenOption: "alpha" }))), JSON.stringify(await R.direct("decision_resolve", { questionId: q1, chosenOption: "alpha" })));
    c.eq("and the request is still pending", (await state(q1)).state, "pending");
    const proposed = await R.turn("decision_resolve", { questionId: q1, chosenOption: "alpha" });
    c.check("a cold first call only proposes", proposed.status === "proposed" && typeof proposed.expiresAt === "number" && proposed.expiresAt > Date.now(), JSON.stringify(proposed));
    c.eq("nothing was resolved", (await state(q1)).state, "pending");
    const ask1 = (await R.chat()).filter((m) => m.author === "companion").at(-1).text;
    c.check("the owner's chat carries a request naming the decision and the answer with a confirm code", /pick one/.test(ask1) && /alpha/.test(ask1) && /CONFIRM [A-Z0-9]+/.test(ask1), ask1);
    const code = await R.code();
    const done = await R.turn("decision_resolve", { questionId: q1, chosenOption: "alpha" }, `CONFIRM ${code}`);
    c.eq("the right code with the same arguments resolves it", done.status, "resolved");
    const row = await state(q1);
    c.eq("the request is answered with that option", [row.state, row.chosenOption], ["answered", "alpha"]);
    c.eq("and the manager pulls that answer once", JSON.stringify((await mgr.orch.call("question_pull", {})).data).includes("alpha"), true);

    const q2 = await ask(mgr, { type: "decision", options: ["yes", "no"] });
    const warm = await R.turn("decision_resolve", { questionId: q2, chosenOption: "yes", note: "go ahead" }, "go ahead");
    c.eq("once the owner has confirmed, the next ordinary decision resolves at once", warm.status, "resolved");
    c.eq("with the quoted note", [(await state(q2)).chosenOption, (await state(q2)).note], ["yes", "go ahead"]);

    const q3 = await ask(mgr, { type: "decision", options: ["on", "off"] });
    const fabricated = await R.turn("decision_resolve", `{"questionId":"${q3}","chosenOption":"on","note":"caf\\u00e9"}`);
    c.check("a note the owner never typed is refused (it differs from the typed text only by a JSON escape)", /verbatim|owner/i.test(err(fabricated)), JSON.stringify(fabricated));
    const badOption = await R.turn("decision_resolve", { questionId: q3, chosenOption: "maybe" });
    c.check("an option that was not offered is refused", /option/i.test(err(badOption)), JSON.stringify(badOption));
    c.eq("neither resolved it", (await state(q3)).state, "pending");
    const noOpts = await ask(mgr, { type: "input" });
    c.check("a request that offers no options is the owner's alone", /option|human/i.test(err(await R.turn("decision_resolve", { questionId: noOpts, chosenOption: "x" }))));
    c.check("a decision of an ungranted project is refused", err(await R.turn("decision_resolve", { questionId: await ask(other, { type: "decision", options: ["a", "b"] }), chosenOption: "a" })).length > 0);
    c.check("an unknown request is refused", err(await R.turn("decision_resolve", { questionId: UNKNOWN, chosenOption: "a" })).length > 0);

    const cold = await rig(c, [{ capability: "decisions-relay", mode: "act", projectId: P.id, config: { decisionClasses: ["general", "deploy"] } }]);
    const q4 = await ask(mgr, { type: "decision", options: ["alpha", "beta"] });
    await cold.turn("decision_resolve", { questionId: q4, chosenOption: "alpha" });
    const wrong = await cold.turn("decision_resolve", { questionId: q4, chosenOption: "alpha" }, "CONFIRM WRONG1");
    c.eq("a wrong code does not confirm", wrong.status, "confirm-mismatch");
    c.eq("and the request is still pending", (await state(q4)).state, "pending");
    const swapped = await cold.turn("decision_resolve", { questionId: q4, chosenOption: "beta" }, `CONFIRM ${await cold.code()}`);
    c.check("a code minted for one answer does not commit a different one", swapped.status !== "resolved" && (await state(q4)).state === "pending", JSON.stringify(swapped));
    const risky = await ask(mgr, { type: "decision", title: "Deploy to production now", body: "deploy the release", options: ["go", "stop"] });
    const hold = await R.turn("decision_resolve", { questionId: risky, chosenOption: "go" });
    c.eq("a deploy decision always steps up, even with the window warm", hold.status, "proposed");
    c.eq("and is not resolved", (await state(risky)).state, "pending");
    const held = await R.turn("decision_resolve", { questionId: risky, chosenOption: "go" }, `CONFIRM ${await R.code()}`);
    c.eq("it resolves only with its own code", [held.status, (await state(risky)).chosenOption], ["resolved", "go"]);
    await cold.close();
    await R.close();
  }),

  S("companion-board-writes-confirm-and-authored-content", "board_create and board_update act only on act-granted projects from the owner's own turn with the owner's own words, confirm once then stay warm, authored_content_grant lets one write author its own text, and board_relocate always confirms", ["board_create", "board_update", "authored_content_grant", "board_relocate"], async (c) => {
    const P = await c.project();
    const Q = await c.project();
    const RO = await c.project();
    const R = await rig(c, [{ capability: "board-reach", mode: "act", projectId: P.id }, { capability: "board-reach", mode: "act", projectId: Q.id }, { capability: "board-reach", mode: "read", projectId: RO.id }]);
    const board = async (p) => (await c.api.get(`/api/projects/${p.id}/tasks`)).json;
    const typed = (o) => JSON.stringify(o);

    c.check("a create outside the owner's turn is refused", /owner/i.test(err(await R.direct("board_create", { project: P.id, title: "feat(judge): sneaky" }))));
    c.eq("and no card was made", (await board(P)).length, 0);
    const first = await R.turn("board_create", { project: P.id, title: "feat(judge): owner words" });
    c.check("a cold first create only proposes", first.status === "proposed" && typeof first.expiresAt === "number", JSON.stringify(first));
    c.eq("no card yet", (await board(P)).length, 0);
    const created = await R.turn("board_create", { project: P.id, title: "feat(judge): owner words" }, `CONFIRM ${await R.code()}`);
    c.check("the right code creates the card", created.status === "created" && typeof created.task?.id === "string", JSON.stringify(created));
    const card = (await board(P)).find((t) => t.title === "feat(judge): owner words");
    c.check("it is on the granted project's board in the landing lane", card && card.columnKey === "backlog", JSON.stringify(card));
    const second = await R.turn("board_create", { project: P.id, title: "feat(judge): second", body: "second body", priority: "p1" });
    c.eq("with the window warm the next create lands at once", second.status, "created");
    const sc = (await board(P)).find((t) => t.title === "feat(judge): second");
    c.eq("with its body and priority", [sc?.body, sc?.priority], ["second body", "p1"]);
    const invented = await R.turn("board_create", `{"project":"${P.id}","title":"feat(judge): caf\\u00e9"}`);
    c.check("a title the owner never typed is refused", /verbatim|owner/i.test(err(invented)), JSON.stringify(invented));
    c.check("a read-only project cannot be written", err(await R.turn("board_create", { project: RO.id, title: "feat(judge): nope" })).length > 0 && (await board(RO)).length === 0);
    c.check("an unknown project is refused", err(await R.turn("board_create", { project: UNKNOWN, title: "feat(judge): nope" })).length > 0);

    const ask = await R.turn("authored_content_grant", { project: P.id, scope: "once" });
    c.eq("authored_content_grant always proposes", ask.status, "proposed");
    const granted = await R.turn("authored_content_grant", { project: P.id, scope: "once" }, `CONFIRM ${await R.code()}`);
    c.check("and commits on the owner's code", /granted|ok|committed/i.test(JSON.stringify(granted)) && !granted.error, JSON.stringify(granted));
    const authored = await R.turn("board_create", `{"project":"${P.id}","title":"feat(judge): caf\\u00e9 authored"}`);
    c.check("then one create may carry text the companion wrote itself", authored.status === "created", JSON.stringify(authored));
    const again = await R.turn("board_create", `{"project":"${P.id}","title":"feat(judge): caf\\u00e9 again"}`);
    c.check("and a once-grant is spent by it", /verbatim|owner/i.test(err(again)), JSON.stringify(again));

    const upd = await R.turn("board_update", { id: card.id, priority: "p0", columnKey: "todo", held: true });
    c.eq("board_update moves, re-prioritises and holds a card", upd.status, "updated");
    const after = (await board(P)).find((t) => t.id === card.id);
    c.eq("REST agrees", [after.priority, after.columnKey, after.held], ["p0", "todo", true]);
    c.check("an update with no field is refused", err(await R.turn("board_update", { id: card.id })).length > 0);
    c.check("a card that is not on an act-granted board is refused", err(await R.turn("board_update", { id: UNKNOWN, priority: "p1" })).length > 0);
    const note = await R.turn("board_update", { id: card.id, appendBody: "triage words" });
    c.check("appendBody quotes the owner and appends rather than replaces", note.status === "updated" && (await board(P)).find((t) => t.id === card.id).body.includes("triage words"), JSON.stringify(note));
    c.check("body and appendBody together are refused", err(await R.turn("board_update", { id: card.id, body: "b", appendBody: "a" })).length > 0);

    const move = await R.turn("board_relocate", { taskId: card.id, toProject: Q.id });
    c.eq("a relocation only proposes, even with the window warm", move.status, "proposed");
    c.eq("and the card has not moved", [(await board(P)).some((t) => t.id === card.id), (await board(Q)).length], [true, 0]);
    const moved = await R.turn("board_relocate", { taskId: card.id, toProject: Q.id }, `CONFIRM ${await R.code()}`);
    c.check("it moves on the owner's code", /moved|relocated|ok/i.test(JSON.stringify(moved)) && !moved.error, JSON.stringify(moved));
    c.eq("the card is now on the destination board only", [(await board(P)).some((t) => t.id === card.id), (await board(Q)).some((t) => t.id === card.id)], [false, true]);
    c.check("relocating into the card's own project is refused", err(await R.turn("board_relocate", { taskId: card.id, toProject: Q.id })).length > 0);
    c.check("relocating into a read-only project is refused", err(await R.turn("board_relocate", { taskId: sc.id, toProject: RO.id })).length > 0);
    await R.close();
  }),

  S("companion-session-levers-and-transcripts", "session_message, session_steer, session_stop, session_resume and transcript_read act on sessions of act- or read-granted projects only, frame what they send as the owner's, and session_spawn always confirms and only mints a manager or plain session", ["session_message", "session_steer", "session_stop", "session_resume", "transcript_read", "session_spawn"], async (c) => {
    const P = await c.project();
    const Q = await c.project();
    const agentP = await c.agent(P.id);
    const target = await c.session(agentP.id);
    const outside = await c.session((await c.agent(Q.id)).id);
    const R = await rig(c, [{ capability: "session-steer", mode: "act", projectId: P.id }, { capability: "transcript-read", mode: "read", projectId: P.id }, { capability: "session-spawn", mode: "act", projectId: P.id }]);
    const prompts = (id) => c.promptsOf(id);

    c.check("a message outside the owner's turn is refused", err(await R.direct("session_message", { target: target.id, message: "sneaky" })).length > 0 && !prompts(target.id).some((p) => p.includes("sneaky")), JSON.stringify(await R.direct("session_message", { target: target.id, message: "sneaky" })));
    const sent = await R.turn("session_message", { target: target.id, message: "please check the build" });
    c.check("a message to an in-scope session is delivered and says how", ["delivered-live", "queued"].includes(sent.deliveryStatus), JSON.stringify(sent));
    const got = await waitFor(() => prompts(target.id).find((p) => p.includes("please check the build")), { what: "the message reaching the target" });
    c.check("the receiver sees it framed as the owner's, via the companion", got.includes("[loom:from-owner-via-companion]"), got);
    c.check("a session of an ungranted project is refused and receives nothing", err(await R.turn("session_message", { target: outside.id, message: "intrusion" })).length > 0 && !prompts(outside.id).some((p) => p.includes("intrusion")));
    c.check("an unknown target is refused", err(await R.turn("session_message", { target: UNKNOWN, message: "x" })).length > 0);

    const steered = await R.turn("session_steer", { target: target.id, message: "stop that and do this" });
    c.check("a steer is accepted and not dropped", steered.dropped !== true && !steered.error, JSON.stringify(steered));
    const redirected = await waitFor(() => prompts(target.id).find((p) => p.includes("stop that and do this")), { what: "the redirect reaching the target" });
    c.check("it is framed as a redirect from the owner", redirected.includes("[loom:from-owner-via-companion:redirect]"), redirected);

    const victim = await c.session(agentP.id);
    const stopped = await R.turn("session_stop", { target: victim.id });
    c.eq("session_stop stops an in-scope session", stopped, { stopped: true, sessionId: victim.id });
    await waitFor(async () => (await c.sessionRow(victim.id))?.processState !== "live" || (await c.api.get(`/api/archived-sessions/${victim.id}`)).status === 200, { what: "the session stopped", timeoutMs: 40000 });
    c.check("and it is no longer live", (await c.sessionRow(victim.id))?.processState !== "live");
    c.check("stopping an ungranted session is refused and it stays live", err(await R.turn("session_stop", { target: outside.id })).length > 0 && (await c.sessionRow(outside.id)).processState === "live");
    const back = await R.turn("session_resume", { target: victim.id });
    c.eq("session_resume brings the stopped session back live and resumable", [back.id, back.processState, back.resumability], [victim.id, "live", "resumable"]);
    c.eq("REST agrees", (await c.sessionRow(victim.id)).processState, "live");
    c.eq("a hard stop is also accepted", await R.turn("session_stop", { target: victim.id, mode: "hard" }), { stopped: true, sessionId: victim.id });
    c.check("resuming an ungranted session is refused", err(await R.turn("session_resume", { target: outside.id })).length > 0);

    await c.api.post(`/api/sessions/${target.id}/input`, { text: "words for the transcript" });
    const turns = await waitFor(async () => { const t = await R.turn("transcript_read", { sessionId: target.id }); return Array.isArray(t) && t.some((x) => x.text.includes("words for the transcript")) ? t : null; }, { what: "the typed line in the companion's transcript read", timeoutMs: 60000 });
    c.check("transcript_read returns the session's turns from the owner's turn", turns.every((x) => typeof x.role === "string" && typeof x.text === "string"));
    c.eq("an 8-char id prefix reads the same", (await R.turn("transcript_read", { sessionId: target.id.slice(0, 8) })).length >= turns.length, true);
    const page = await R.turn("transcript_read", { sessionId: target.id, limit: 1 });
    c.eq("paging asks for the envelope", [page.turns?.length, page.returned, page.nextOffset], [1, 1, 1]);
    const blocked = await R.turn("transcript_read", { sessionId: outside.id });
    const missing = await R.turn("transcript_read", { sessionId: UNKNOWN });
    c.check("an out-of-scope and an unknown session answer the same error", err(blocked).length > 0 && err(blocked) === err(missing), JSON.stringify([blocked, missing]));

    const proposed = await R.turn("session_spawn", { project: P.id, agentId: agentP.id, role: "plain" });
    c.check("session_spawn only proposes the first time", proposed.status === "proposed", JSON.stringify(proposed));
    const spawned = await R.turn("session_spawn", { project: P.id, agentId: agentP.id, role: "plain" }, `CONFIRM ${await R.code()}`);
    c.eq("the owner's code spawns it", [spawned.status, spawned.session?.projectId, spawned.session?.role], ["spawned", P.id, null]);
    const row = await c.sessionRow(spawned.session.id);
    c.eq("the new plain session is live in the granted project", [row.projectId, row.processState, row.agentId], [P.id, "live", agentP.id]);
    for (const role of ["worker", "platform", "auditor", "setup", "operator"]) {
      c.check(`role ${role} can never be spawned this way`, /only "manager" or "plain" may be spawned/.test(err(await R.turn("session_spawn", { project: P.id, agentId: agentP.id, role }))));
    }
    c.eq("a manager is allowed but still only proposed", (await R.turn("session_spawn", { project: P.id, agentId: agentP.id, role: "manager" })).status, "proposed");
    c.check("a project that is not act-granted is refused", err(await R.turn("session_spawn", { project: Q.id, agentId: agentP.id, role: "plain" })).length > 0);
    await R.close();
  }),

  S("companion-media-and-git-levers", "send_media delivers only files inside the configured roots, git_commit commits the granted repo with the owner's own message, and git_push confirms first and publishes the branch to its remote", ["send_media", "git_commit", "git_push"], async (c) => {
    const roots = c.makeRepo();
    fs.writeFileSync(path.join(roots, "shot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    fs.mkdirSync(path.join(roots, "sub"));
    const outsideDir = c.makeRepo();
    fs.writeFileSync(path.join(outsideDir, "other.png"), "x");
    const noRoots = await rig(c, [{ capability: "media-out", mode: "act" }]);
    c.check("with no root configured nothing is deliverable", /no allowlisted source roots/.test(err(await noRoots.turn("send_media", { pathOrName: "shot.png" }))));
    await noRoots.close();

    const P = await c.project();
    const remote = tempDir("ljr-");
    c._cleanup.push(remote);
    git(remote, "init", "-q", "--bare");
    const branch = git(P.repoPath, "rev-parse", "--abbrev-ref", "HEAD").trim();
    git(P.repoPath, "remote", "add", "origin", remote);
    for (const [k, v] of [["user.name", "judge"], ["user.email", "judge@loom.test"], ["commit.gpgsign", "false"]]) git(P.repoPath, "config", k, v);
    const R = await rig(c, [{ capability: "media-out", mode: "act", config: { roots: [roots] } }, { capability: "git-push", mode: "act", projectId: P.id, config: { targets: ["repo"] } }]);

    const sent = await R.turn("send_media", { pathOrName: "shot.png" });
    c.eq("a file inside a root is delivered to the owner's chat", sent, { status: "sent" });
    c.check("by absolute path too", (await R.turn("send_media", { pathOrName: path.join(roots, "shot.png") })).status === "sent");
    c.check("a traversal out of the root is refused", /allowlisted source roots/.test(err(await R.turn("send_media", { pathOrName: "../" + path.basename(outsideDir) + "/other.png" }))));
    c.check("an absolute path outside every root is refused", /allowlisted source roots/.test(err(await R.turn("send_media", { pathOrName: path.join(outsideDir, "other.png") }))));
    c.check("a directory is not a file", err(await R.turn("send_media", { pathOrName: "sub" })).length > 0);
    c.check("a file that is not there is refused", err(await R.turn("send_media", { pathOrName: "nope.png" })).length > 0);
    c.eq("media-out needs no owner turn: a direct call delivers too", await R.direct("send_media", { pathOrName: "shot.png" }), { status: "sent" });

    c.check("git_commit outside the owner's turn is refused", err(await R.direct("git_commit", { project: P.id, target: "repo", message: "chore(judge): sneaky" })).length > 0);
    fs.writeFileSync(path.join(P.repoPath, "change.txt"), "a change\n");
    const head = () => git(P.repoPath, "rev-parse", "HEAD").trim();
    const before = head();
    const proposed = await R.turn("git_commit", { project: P.id, target: "repo", message: "chore(judge): owner message" });
    c.check("a cold commit only proposes", proposed.status === "proposed", JSON.stringify(proposed));
    c.eq("and committed nothing", head(), before);
    const committed = await R.turn("git_commit", { project: P.id, target: "repo", message: "chore(judge): owner message" }, `CONFIRM ${await R.code()}`);
    c.check("the owner's code commits", committed.status === "committed", JSON.stringify(committed));
    c.eq("the repo has the new commit with the owner's message", [head() !== before, git(P.repoPath, "log", "-1", "--format=%s").trim()], [true, "chore(judge): owner message"]);
    c.eq("and the tree is clean again", git(P.repoPath, "status", "--porcelain").trim(), "");
    const clean = await R.turn("git_commit", { project: P.id, target: "repo", message: "chore(judge): nothing" });
    c.check("a clean tree is an error, not a silent no-op", /clean|nothing/i.test(err(clean)), JSON.stringify(clean));
    fs.writeFileSync(path.join(P.repoPath, "change2.txt"), "second\n");
    c.check("a message the owner never typed is refused", /verbatim|owner|authored/i.test(err(await R.turn("git_commit", `{"project":"${P.id}","target":"repo","message":"chore(judge): caf\\u00e9"}`))));
    c.check("the vault target is not allowed by this grant", err(await R.turn("git_commit", { project: P.id, target: "vault", message: "chore(judge): vault" })).length > 0);
    c.eq("neither committed anything", git(P.repoPath, "status", "--porcelain").trim(), "?? change2.txt");
    const warm = await R.turn("git_commit", { project: P.id, target: "repo", message: "chore(judge): second commit" });
    c.eq("with the window warm the next commit lands at once", warm.status, "committed");

    const push = await R.turn("git_push", { project: P.id, target: "repo" });
    c.check("a push always proposes, naming what will leave the box", push.status === "proposed", JSON.stringify(push));
    const text = (await R.chat()).filter((m) => m.author === "companion").at(-1).text;
    c.check("the confirm text names the commit about to publish", /second commit/.test(text) && /CONFIRM [A-Z0-9]+/.test(text), text);
    c.eq("nothing reached the remote yet", gitTry(remote, "log", "--oneline", branch), "");
    const pushed = await R.turn("git_push", { project: P.id, target: "repo" }, `CONFIRM ${await R.code()}`);
    c.check("the owner's code pushes", pushed.status === "pushed", JSON.stringify(pushed));
    const subjects = (dir) => git(dir, "log", "--format=%s", branch).trim().split("\n");
    c.eq("the remote now has the same history as the repo", [subjects(remote), subjects(remote).slice(0, 2)], [subjects(P.repoPath), ["chore(judge): second commit", "chore(judge): owner message"]]);
    await R.close();
  }),
];
