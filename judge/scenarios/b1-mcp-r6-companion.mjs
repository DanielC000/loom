// B1 MCP round 6: companion rows (TS tests companion-scope-denial-coherence, companion-tasks-create-omitted, companion-reset-clears-grant, companion-grant-revoke-live, companion-close-clears-proposals).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S, own } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const err = (d) => (typeof d === "string" ? d : d?.error ?? "");
const toolNames = async (m) => (await m.listTools()).map((t) => t.name).sort();
const tokens = (s) => new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? []);
const jaccardPercent = (a, b) => { const x = tokens(a); const y = tokens(b); let inter = 0; for (const t of x) if (y.has(t)) inter++; return Math.round((inter / (x.size + y.size - inter)) * 100); };
const skillText = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;

const unverified = (what) => `unverified: no gateCommand is configured for ${what} — the merge was NOT checked by any build/DoD gate`;
/** Lands one fresh card (optionally on a registry repo) through the manager's real review and confirm; reports the merged flag, the gate sentence of the warning (undefined when absent) and `other`: "none" when nothing else is in the warning, else the leftover text. */
const landWith = (c) => async (mgr, title, repoKey) => {
  const made = await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title, body: "judge body", ...(repoKey ? { repoKey } : {}) });
  if (made.status !== 201) throw new Error(`task create ${made.status}: ${made.text}`);
  const agent = await c.agent(mgr.p.id, c.uniq("w"));
  const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: made.json.id, kickoffPrompt: "judge kickoff" });
  const id = spawn.data?.workerSessionId;
  if (!id) throw new Error(`worker_spawn: ${JSON.stringify(spawn.data)}`);
  await waitFor(() => c.bootOf(id), { what: "worker engine boot" });
  await c.idle(id);
  c.commitIn(spawn.data.worktreePath, `${c.uniq("f")}.txt`, "work\n", title);
  const wm = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration");
  await wm.init();
  await wm.call("worker_report", { status: "done", summary: "s" });
  await mgr.orch.call("worker_merge", { workerSessionId: id });
  const d = (await soloVerdictOfOp(c.api, id));
  const w = String(d.warning ?? "");
  const END = "any build/DoD gate";
  const gate = w.startsWith("unverified:") ? w.slice(0, w.indexOf(END) + END.length) : undefined;
  const rest = w.slice(gate?.length ?? 0).trim();
  return { merged: d.merged, gate, other: rest === "" ? "none" : rest };
};

export default [
  S("mcp-companion-scope-denial-names-the-other-capability-granted-on-the-project", "a companion's board_list on a project it holds only a different capability on is refused with a message naming the granted capability with its mode and the missing one, a project it holds nothing on gets the plain out-of-scope message, a grant with no project id counts for the companion's own project, and a granted project still reads", ["board_list", "sessions_status"], async (c) => {
    const P = await c.project();
    const Q = await c.project();
    const N = await c.project();
    const R = await rig(c, [{ capability: "board-reach", mode: "read", projectId: P.id }, { capability: "session-status", mode: "read", projectId: Q.id }]);
    const plain = (id) => `project "${id}" is not in your granted scope`;
    const partial = (id, have, mode, lack) => `project "${id}" is granted for "${have}" (${mode}) but NOT for "${lack}" — this is a PARTIAL grant, not full access. The owner would need to also grant "${lack}" on this project for you to use it here.`;

    const ok = await R.direct("board_list", { project: P.id });
    c.check("(a) a project holding the board-reach grant reads, with no error", err(ok) === "" && Array.isArray(ok.cards) && ok.projects.some((p) => p.id === P.id && p.mode === "read"), JSON.stringify(ok).slice(0, 300));
    c.eq("(b) a project granted only session-status (read) is refused naming both capabilities and the mode", await R.direct("board_list", { project: Q.id }), { error: partial(Q.id, "session-status", "read", "board-reach") });
    c.eq("(c) a project with no grant at all gets the plain out-of-scope message", await R.direct("board_list", { project: N.id }), { error: plain(N.id) });
    c.check("(c) and that message differs from the partial-grant one", err(await R.direct("board_list", { project: N.id })) !== err(await R.direct("board_list", { project: Q.id })));

    const home = (await c.sessionRow(R.sid))?.projectId;
    c.check("(setup) the companion's own project is known and is none of the three", typeof home === "string" && ![P.id, Q.id, N.id].includes(home), String(home));
    await R.grant({ capability: "session-status", mode: "read" });
    c.eq("(d) a session-status grant with no project id counts for the companion's own project", await R.direct("board_list", { project: home }), { error: partial(home, "session-status", "read", "board-reach") });
    await R.close();
  }),

  S("mcp-companion-task-surface-omits-tasks-create-and-tasks-update-and-keeps-every-other-tool", "a companion's loom-tasks tool list lacks exactly tasks_create and tasks_update while a worker's and a manager's keep both and carry the companion's full list besides, and a worker's tasks_create still files a card on the board", ["tasks_create", "tasks_update", "tasks_list", "tasks_get"], async (c) => {
    const R = await rig(c);
    const tasks = c.mcp({ id: R.sid, boot: () => c.bootOf(R.sid) }, "loom-tasks");
    await tasks.init();
    const companion = await toolNames(tasks);
    c.check("(a) the companion's list carries the board reads", companion.includes("tasks_list") && companion.includes("tasks_get"), companion.join());
    c.eq("(a) and neither tasks_create nor tasks_update", companion.filter((n) => n === "tasks_create" || n === "tasks_update"), []);

    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): task surface worker" });
    const mgrTasks = c.mcp(mgr.sess, "loom-tasks");
    await mgrTasks.init();
    const workerTasks = await w.mcp("loom-tasks");
    for (const [role, client] of [["manager", mgrTasks], ["worker", workerTasks]]) {
      const names = await toolNames(client);
      c.check(`(b) the ${role} list includes tasks_create and tasks_update`, names.includes("tasks_create") && names.includes("tasks_update"), names.join());
      c.check(`(c) the ${role} list adds both tools on top of the companion's list`, ["tasks_create", "tasks_update"].every((n) => names.includes(n) && !companion.includes(n)), names.join());
      c.eq(`(c) and the ${role} list drops none of the companion's tools`, companion.filter((n) => !names.includes(n)), []);
    }
    const made = await workerTasks.call("tasks_create", { title: "feat(judge): filed by the worker" });
    c.check("(d) a worker's tasks_create returns the new card", made.data?.title === "feat(judge): filed by the worker" && typeof made.data?.id === "string", JSON.stringify(made.data).slice(0, 300));
    const board = (await c.api.get(`/api/projects/${mgr.p.id}/tasks`)).json;
    c.check("(d) the card is on the worker's project board", board.some((t) => t.id === made.data?.id && t.title === "feat(judge): filed by the worker"), JSON.stringify(board.map((t) => t.title)));
    await R.close();
  }),

  S("mcp-companion-new-conversation-clears-a-session-scoped-authored-content-grant", "a session-scoped authored-content grant lets the companion author a card title before /new, and after /new the same authored title is refused again, no card is made, and a fresh grant followed by a cold propose and confirm still files one", ["authored_content_grant", "board_create"], async (c) => {
    const P = await c.project();
    const R = await rig(c, [{ capability: "board-reach", mode: "act", projectId: P.id }]);
    const board = async () => (await c.api.get(`/api/projects/${P.id}/tasks`)).json;
    const authored = (t) => `{"project":"${P.id}","title":"${t}"}`;
    const NOT_VERBATIM = "title/body must be a verbatim quote of what the owner said (this turn or a recent one) — you may not author it";
    const marker = async () => (await R.chat()).filter((m) => m.author === "companion" && m.text === "🆕 Started a fresh conversation.").length;

    c.eq("(setup) the grant is only proposed on the first ask", (await R.turn("authored_content_grant", { project: P.id, scope: "session" })).status, "proposed");
    c.eq("(setup) the owner's code commits the session-scoped grant", (await R.turn("authored_content_grant", { project: P.id, scope: "session" }, `CONFIRM ${await R.code()}`)).status, "granted");
    c.eq("(1) before /new the authored title on a cold window is proposed, not refused", (await R.turn("board_create", authored("feat(judge): caf\\u00e9 before reset"))).status, "proposed");
    const created = await R.turn("board_create", authored("feat(judge): caf\\u00e9 before reset"), `CONFIRM ${await R.code()}`);
    c.eq("(1) and the owner's code creates the card the grant allowed", created.status, "created");
    c.eq("(1) with the authored title on the board", (await board()).map((t) => t.title), ["feat(judge): café before reset"]);

    const before = await marker();
    R.say("/new");
    await waitFor(async () => ((await marker()) > before ? true : null), { what: "the new-conversation marker in the history" });
    const refused = await R.turn("board_create", authored("feat(judge): caf\\u00e9 after reset"));
    c.eq("(2) after /new the same kind of authored title is refused with the verbatim-quote error", refused, { error: NOT_VERBATIM });
    c.eq("(2) and no card was made for it", (await board()).map((t) => t.title), ["feat(judge): café before reset"]);

    c.eq("(3) a fresh grant is proposed after /new", (await R.turn("authored_content_grant", { project: P.id, scope: "once" })).status, "proposed");
    c.eq("(3) and committed on the owner's code", (await R.turn("authored_content_grant", { project: P.id, scope: "once" }, `CONFIRM ${await R.code()}`)).status, "granted");
    c.eq("(3) the window went cold with the reset, so the authored title is proposed again", (await R.turn("board_create", authored("feat(judge): caf\\u00e9 fresh grant"))).status, "proposed");
    c.eq("(3) and the code files it", (await R.turn("board_create", authored("feat(judge): caf\\u00e9 fresh grant"), `CONFIRM ${await R.code()}`)).status, "created");
    c.eq("(3) the board holds exactly the two granted cards", (await board()).map((t) => t.title).sort(), ["feat(judge): café before reset", "feat(judge): café fresh grant"]);
    await R.close();
  }),

  S("mcp-companion-grant-changes-bind-the-live-companion-and-a-downgrade-cools-its-trust-window", "revoking the session-steer grant stops the very next steer from landing without a respawn (the tool is gone and nothing reaches the target), and downgrading then re-upgrading a decisions-relay grant makes the next decision propose again where the warm window had resolved it directly", ["session_steer", "decision_resolve", "PUT /api/companion/:sessionId/grants", "DELETE /api/companion/:sessionId/grants"], async (c) => {
    const P = await c.project();
    const target = await c.session((await c.agent(P.id)).id);
    const mgr = await c.manager(P);
    const R = await rig(c, [{ capability: "session-steer", mode: "act", projectId: P.id }, { capability: "decisions-relay", mode: "act", projectId: P.id, config: { decisionClasses: ["general"] } }]);
    const ask = async (title) => (await mgr.orch.call("question_ask", { title, body: "which?", type: "decision", options: ["approve", "reject"] })).data.questionId;
    const state = async (id) => (await c.api.get(`/api/questions/${id}`)).json.state;
    const prompts = () => c.promptsOf(target.id);

    const first = await R.turn("session_steer", { target: target.id, message: "stop and wait" });
    c.check("(A) before the revoke the steer is accepted", first.dropped !== true && !first.error, JSON.stringify(first));
    await waitFor(() => prompts().find((p) => p.includes("stop and wait")), { what: "the first steer reaching the target" });
    c.status("(A) the grant is revoked over REST", await c.api.del(`/api/companion/${R.sid}/grants?capability=session-steer&projectId=${P.id}`), 200);
    c.check("(A) the companion's own tool list no longer holds session_steer, with no respawn", !(await toolNames(R.mcp)).includes("session_steer"));
    const direct = await R.mcp.call("session_steer", { target: target.id, message: "try again" });
    c.check("(A) calling it directly now fails", direct.isError === true || err(direct.data) !== "" || direct.status !== 200, JSON.stringify(direct.data).slice(0, 300));
    const viaTurn = await R.turn("session_steer", { target: target.id, message: "try again" });
    c.check("(A) and so does calling it from the owner's turn", typeof viaTurn === "string" || !!viaTurn?.error || viaTurn?.isError === true, JSON.stringify(viaTurn).slice(0, 300));
    c.status("(A) a marker typed into the target afterwards over the human composer is accepted", await c.api.post(`/api/sessions/${target.id}/input`, { text: "marker after the revoke" }), 200);
    await waitFor(() => prompts().find((p) => p.includes("marker after the revoke")), { what: "the later marker reaching the target, behind any steer the revoked calls could have queued" });
    c.eq("(A) no steer after the revoke reached the target", prompts().filter((p) => p.includes("try again")), []);
    c.eq("(A) the one before it did, exactly once", prompts().filter((p) => p.includes("stop and wait")).length, 1);

    const q0 = await ask("warm proof");
    const q1 = await ask("arms the window");
    const q2 = await ask("after the re-upgrade");
    c.eq("(B) a cold decision is proposed", (await R.turn("decision_resolve", { questionId: q1, chosenOption: "approve" })).status, "proposed");
    c.eq("(B) the owner's code resolves it", (await R.turn("decision_resolve", { questionId: q1, chosenOption: "approve" }, `CONFIRM ${await R.code()}`)).status, "resolved");
    c.eq("(B) the window is now warm: the next decision resolves directly", (await R.turn("decision_resolve", { questionId: q0, chosenOption: "approve" })).status, "resolved");
    const grantsUrl = `/api/companion/${R.sid}/grants`;
    c.status("(B) the grant is downgraded to read", await c.api.put(grantsUrl, { capability: "decisions-relay", mode: "read", projectId: P.id }), 200);
    c.status("(B) and re-upgraded to act", await c.api.put(grantsUrl, { capability: "decisions-relay", mode: "act", projectId: P.id, config: { decisionClasses: ["general"] } }), 200);
    c.eq("(B) the next decision proposes again instead of resolving on the stale window", (await R.turn("decision_resolve", { questionId: q2, chosenOption: "approve" })).status, "proposed");
    c.eq("(B) and it is still pending", await state(q2), "pending");
    await R.close();
  }),

  S("mcp-companion-new-conversation-drops-every-outstanding-proposal", "a board_create, a decision_resolve and a session_spawn proposal left unconfirmed are all dead once /new has run (each stale code commits nothing), and a fresh propose and confirm still works afterwards", ["board_create", "decision_resolve", "session_spawn"], async (c) => {
    const P = await c.project();
    const agent = await c.agent(P.id);
    const mgr = await c.manager(P);
    const q = (await mgr.orch.call("question_ask", { title: "pick", body: "which?", type: "decision", options: ["approve", "reject"] })).data.questionId;
    const R = await rig(c, [{ capability: "board-reach", mode: "act", projectId: P.id }, { capability: "decisions-relay", mode: "act", projectId: P.id, config: { decisionClasses: ["general"] } }, { capability: "session-spawn", mode: "act", projectId: P.id }]);
    const board = async () => (await c.api.get(`/api/projects/${P.id}/tasks`)).json;
    const sessionsOf = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.projectId === P.id).length;
    const marker = async () => (await R.chat()).filter((m) => m.author === "companion" && m.text === "🆕 Started a fresh conversation.").length;
    const boardArgs = { project: P.id, title: "feat(judge): a stale proposal" };
    const spawnArgs = { project: P.id, agentId: agent.id, role: "plain" };
    const decideArgs = { questionId: q, chosenOption: "approve" };

    const codes = [];
    c.eq("(setup) board_create proposes", (await R.turn("board_create", boardArgs)).status, "proposed");
    codes.push(await R.code());
    c.eq("(setup) decision_resolve proposes", (await R.turn("decision_resolve", decideArgs)).status, "proposed");
    codes.push(await R.code());
    c.eq("(setup) session_spawn proposes", (await R.turn("session_spawn", spawnArgs)).status, "proposed");
    codes.push(await R.code());
    c.eq("(setup) the three codes are three distinct ones", new Set(codes).size, 3);
    const sessionsBefore = await sessionsOf();

    const before = await marker();
    R.say("/new");
    await waitFor(async () => ((await marker()) > before ? true : null), { what: "the new-conversation marker in the history" });
    const stale = [
      ["board_create", boardArgs, codes[0]],
      ["decision_resolve", decideArgs, codes[1]],
      ["session_spawn", spawnArgs, codes[2]],
    ];
    const fresh = [];
    for (const [tool, args, code] of stale) {
      const out = await R.turn(tool, args, `CONFIRM ${code}`);
      c.check(`(1) the stale ${tool} code is not honoured: it only proposes anew`, out?.status === "proposed" && typeof out.expiresAt === "number", JSON.stringify(out).slice(0, 300));
      fresh.push(await R.code());
    }
    c.eq("(1) and each new proposal carries a code none of the old three had", fresh.filter((f) => codes.includes(f)), []);
    c.eq("(1) so no card was made", (await board()).map((t) => t.title), []);
    c.eq("(1) the decision is still pending", (await c.api.get(`/api/questions/${q}`)).json.state, "pending");
    c.eq("(1) and no session was spawned", await sessionsOf(), sessionsBefore);

    const filed = await R.turn("board_create", boardArgs, `CONFIRM ${fresh[0]}`);
    c.eq("(2) the board_create code issued after /new files the card", filed.status, "created");
    c.eq("(2) exactly that one card exists", (await board()).map((t) => t.title), ["feat(judge): a stale proposal"]);
    await R.close();
  }),

  S("mcp-companion-skill-store-rejects-a-near-duplicate-new-name-and-bad-names-and-spills-an-oversized-read", "a companion's skill_author refuses a reworded near-duplicate under a new name with the exact similarity message and writes nothing, accepts a distinct skill, a same-name refine and two short skills that only share boilerplate, refuses every traversal or non-slug name on author, read and remove, spills an oversized skill_read to a file holding the whole text, and never touches the shared skill list", ["skill_author", "skill_read", "skill_remove", "skill_list"], async (c) => {
    const R = await rig(c);
    const call = async (tool, args = {}) => (await R.mcp.call(tool, args)).data;
    const GIT = skillText("git-flow", "how to make a clean conventional git commit", "When you finish a change, stage the files, run the build, then write a conventional commit message and commit it.");
    const GIT_DUP = skillText("git-workflow", "how to make a clean conventional git commit", "When you finish a change, stage the files, run the build, then write a conventional commit message and commit it now.");
    const WEATHER = skillText("weather-report", "summarize the local forecast for the user", "Fetch today's temperature, humidity, and precipitation outlook, then reply with a short friendly summary.");
    const COFFEE = "---\nname: coffee-order\ndescription: how to note a coffee order\n---\nnote the coffee order\n";
    const TEA = "---\nname: tea-order\ndescription: how to note a tea order\n---\nnote the tea order\n";
    const names = async () => (await call("skill_list")).skills?.map((s) => s.name);
    const shared = async () => (await c.api.get("/api/skills")).json;

    c.eq("(setup) the first skill is authored", (await call("skill_author", { name: "git-flow", content: GIT })).authored, "git-flow");
    const pct = jaccardPercent(GIT, GIT_DUP);
    c.check("(setup) the reworded copy is a genuine near-duplicate by an independent token count", pct >= 70 && pct < 100, String(pct));
    c.eq("(1) the near-duplicate under a new name is refused with the similarity message", await call("skill_author", { name: "git-workflow", content: GIT_DUP }), { error: `"git-workflow" is ${pct}% similar to your existing skill "git-flow" — refine "git-flow" in place (author under that exact name) instead of creating a near-duplicate.` });
    c.eq("(1) and nothing was written for it", await names(), ["git-flow"]);
    c.eq("(1) the existing skill is untouched", (await call("skill_read", { name: "git-flow" })).content, GIT);
    c.eq("(2) a distinct skill under a new name is accepted", (await call("skill_author", { name: "weather-report", content: WEATHER })).skills?.map((s) => s.name), ["git-flow", "weather-report"]);
    const refined = GIT_DUP.replace("git-workflow", "git-flow");
    c.eq("(3) the same near-duplicate text under the existing name refines in place", (await call("skill_author", { name: "git-flow", content: refined })).authored, "git-flow");
    c.eq("(3) and the new text is what reads back", (await call("skill_read", { name: "git-flow" })).content, refined);
    c.eq("(3) with still exactly the two skills, no duplicate entry", await names(), ["git-flow", "weather-report"]);
    for (const n of ["git-flow", "weather-report"]) await call("skill_remove", { name: n });
    c.eq("(setup) the store is empty again", await names(), []);


    c.eq("(4) a short skill is accepted", (await call("skill_author", { name: "coffee-order", content: COFFEE })).authored, "coffee-order");
    c.check("(setup) the two short skills overlap past the near-duplicate ratio on their own", jaccardPercent(COFFEE, TEA) >= 70, String(jaccardPercent(COFFEE, TEA)));
    c.eq("(4) a second short skill that only shares the boilerplate is accepted too", (await call("skill_author", { name: "tea-order", content: TEA })).skills?.map((s) => s.name), ["coffee-order", "tea-order"]);
    await call("skill_author", { name: "git-flow", content: GIT });
    const again = await call("skill_author", { name: "git-workflow", content: GIT_DUP });
    c.check("(4) a substantial near-duplicate is still refused once the store holds short skills", again.error?.startsWith(`"git-workflow" is ${pct}% similar to your existing skill "git-flow"`), JSON.stringify(again));
    for (const n of ["coffee-order", "tea-order", "git-flow"]) await call("skill_remove", { name: n });

    const bad = ["../evil", "..", "a/b", "/etc/passwd", "C:\\x", "UPPER", "", "with space", ".hidden", "-lead", "a/../b"];
    const kept = await call("skill_author", { name: "keeper", content: skillText("keeper", "stays put", "unrelated words about gardening and soil") });
    c.eq("(setup) a skill to prove nothing else moves", kept.authored, "keeper");
    for (const n of bad) {
      c.eq(`(5) author refuses the name ${JSON.stringify(n)}`, await call("skill_author", { name: n, content: "x" }), { error: `invalid skill name "${n}" — use a kebab slug (a–z, 0–9, hyphen; no path segments)` });
      c.eq(`(5) read finds nothing for ${JSON.stringify(n)}`, await call("skill_read", { name: n }), { error: `no skill "${n}"` });
      c.eq(`(5) remove refuses ${JSON.stringify(n)}`, await call("skill_remove", { name: n }), { error: `invalid skill name "${n}"` });
    }
    c.eq("(5) after every refusal the store holds exactly the one skill", await names(), ["keeper"]);
    c.eq("(5) a skill that does not exist cannot be removed", await call("skill_remove", { name: "ghost" }), { error: `no skill "ghost"` });

    const big = `---\nname: huge-skill\ndescription: a huge skill\n---\n\n${"x".repeat(53000)}`;
    c.eq("(6) an oversized skill authors without a write cap", (await call("skill_author", { name: "huge-skill", content: big })).authored, "huge-skill");
    const spilled = await call("skill_read", { name: "huge-skill" });
    c.check("(6) its read is not inlined and names a file with the character count", spilled.name === "huge-skill" && spilled.content === undefined && typeof spilled.contentFile === "string" && spilled.contentChars === big.length && typeof spilled.note === "string", JSON.stringify(spilled).slice(0, 300));
    const file = typeof spilled.contentFile === "string" && fs.existsSync(spilled.contentFile) ? fs.readFileSync(spilled.contentFile, "utf8") : null;
    c.check("(6) the file holds exactly the authored text", file === big, `file ${file === null ? "missing" : file.length} chars`);
    c.check("(6) it lives under the companion's own scratch, not the engine transcript tree", spilled.contentFile?.includes(R.sid) && !spilled.contentFile?.includes(".claude"), String(spilled.contentFile));

    const sharedAfter = await shared();
    c.check("(7) the shared list is a real list (bundled skills present), so the next probes can tell", Array.isArray(sharedAfter) && sharedAfter.length > 0 && sharedAfter.every((s) => typeof s.name === "string"), JSON.stringify(sharedAfter).slice(0, 200));
    for (const n of ["git-flow", "git-workflow", "weather-report", "coffee-order", "tea-order", "keeper", "huge-skill"]) c.status(`(7) the shared skill store has no ${n}`, await c.api.get(`/api/skills/${n}`), 404);
    await R.close();
  }),

  S("mcp-companion-board-create-accepts-a-title-quoted-from-the-last-five-owner-turns-and-no-older", "a card title that is a verbatim piece of one of the owner's last five turns (the current one counting) is proposed even when the current turn does not hold it, the turn sixth from the end is out of the window and refused with the verbatim error, text the owner never said is refused, and a title typed in the current turn still proposes", ["board_create"], async (c) => {
    const P = await c.project();
    const grants = [{ capability: "board-reach", mode: "act", projectId: P.id }];
    const R = await rig(c, grants);
    const NOT_VERBATIM = "title/body must be a verbatim quote of what the owner said (this turn or a recent one) — you may not author it";
    const phrase = (k) => `Café plan ${k} for the new client`;
    const asked = (k) => `{"project":"${P.id}","title":"Caf\\u00e9 plan ${k} for the new client"}`;
    const board = async () => (await c.api.get(`/api/projects/${P.id}/tasks`)).json;

    const first = [];
    for (let k = 1; k <= 5; k++) first.push(await R.turn("memory_list", {}, phrase(k)));
    c.eq("(setup) five benign owner turns were taken, each saying one phrase", first, Array(5).fill({ memories: [] }));
    c.eq("(1) turn 6 asking for turn 1's phrase is refused: that turn has left the window", await R.turn("board_create", asked(1)), { error: NOT_VERBATIM });
    c.eq("(1) turn 7 asking for turn 2's phrase is refused", await R.turn("board_create", asked(2)), { error: NOT_VERBATIM });
    c.eq("(1) turn 8 asking for turn 3's phrase is refused", await R.turn("board_create", asked(3)), { error: NOT_VERBATIM });
    c.eq("(2) no card was made by any refusal", (await board()).length, 0);
    const kept = await R.turn("board_create", asked(5));
    c.check("(3) turn 9 asking for turn 5's phrase (still in the window, fifth from the end) is proposed with a code", kept.status === "proposed" && typeof kept.expiresAt === "number", JSON.stringify(kept));
    const made = await R.turn("board_create", asked(5), `CONFIRM ${await R.code()}`);
    c.eq("(3) and the owner's code files the card with the exact quoted title", [made.status, (await board()).map((t) => t.title)], ["created", [phrase(5)]]);
    await R.close();

    const R2 = await rig(c, grants);
    c.eq("(4) a title the owner never typed in the current turn nor before is refused", await R2.turn("board_create", `{"project":"${P.id}","title":"Caf\\u00e9 never said"}`), { error: NOT_VERBATIM });
    const typed = await R2.turn("board_create", { project: P.id, title: "feat(judge): typed in this very turn" });
    c.check("(4) a title typed in the current turn is proposed", typed.status === "proposed", JSON.stringify(typed));
    await R2.close();
  }),

  S("mcp-companion-my-context-reports-its-bindings-voice-mode-and-last-delivery", "a companion's my_context carries a companion block naming each bound channel with its effective voice-reply mode (off until the owner turns it on) and its last delivered reply with the stored send time, the last of two replies wins over the earlier one and over an owner line after them, and a manager's my_context has no companion block", ["my_context", "chat_reply"], async (c) => {
    const R = await rig(c);
    const mine = async () => (await R.mcp.call("my_context", {})).data;
    const history = async () => (await c.api.get(`/api/companion/messages/${R.sid}`)).json.messages;

    const fresh = (await mine()).companion;
    c.eq("(1) a fresh companion is bound on the in-app channel with voice replies off and has delivered nothing", fresh, { bindings: [{ channel: "in-app", voiceReplies: "off" }], lastDelivery: null });

    await R.turn("chat_reply", { text: "first reply" });
    const second = await R.turn("chat_reply", { text: "second reply" });
    c.check("(setup) both replies were delivered", second?.delivered === true || second?.ok === true || !second?.error, JSON.stringify(second));
    R.say("a later owner line");
    await waitFor(async () => ((await history()).some((m) => m.text === "a later owner line") ? true : null), { what: "the owner's later line in the history" });
    const rows = (await history()).filter((m) => m.author === "companion" && m.text === "second reply");
    c.eq("(setup) the history holds the second reply exactly once", rows.length, 1);
    const after = (await mine()).companion;
    c.eq("(2) the last delivery is the second reply, not the first and not the owner's later line", after.lastDelivery, { channel: "in-app", text: "second reply", viaVoice: false, sentAt: rows[0].createdAt });
    c.eq("(2) and the voice mode is still off", after.bindings, [{ channel: "in-app", voiceReplies: "off" }]);

    R.say("/voice on");
    const voiced = await waitFor(async () => { const b = (await mine()).companion.bindings; return b[0]?.voiceReplies === "on" ? b : null; }, { what: "the in-app voice mode turned on" });
    c.eq("(3) after the owner's /voice on the in-app binding reads on", voiced, [{ channel: "in-app", voiceReplies: "on" }]);

    const mgr = await c.manager();
    const ctx = (await mgr.orch.call("my_context", {})).data;
    c.check("(4) a manager's my_context carries no companion block", typeof ctx.loomSessionId === "string" && !("companion" in ctx), Object.keys(ctx).join());
    await R.close();
  }),

  S("mcp-companion-board-reach-authored-content-opt-in-lets-the-companion-write-its-own-card-text-on-that-project-only", "without the per-project authoredContent flag a companion's non-verbatim card text is refused cold and warm, with it the text is proposed cold and filed on the owner's code, created directly once warm, a board_update carrying authored title and body applies warm and proposes cold, a closed-vocabulary update is unaffected, and one project's flag never opens another's", ["board_create", "board_update", "board-reach grant config"], async (c) => {
    const NOT_VERBATIM = "title/body must be a verbatim quote of what the owner said (this turn or a recent one) — you may not author it";
    const UPDATE_NOT_VERBATIM = "title/body/appendBody must be a verbatim quote of what the owner said (this turn or a recent one) — you may not author it";
    const board = async (p) => (await c.api.get(`/api/projects/${p.id}/tasks`)).json;
    const card = (p, title, body) => JSON.stringify({ project: p.id, title, ...(body ? { body } : {}) }).replace(/é/g, "\\u00e9");

    const Y = await c.project();
    const RY = await rig(c, [{ capability: "board-reach", mode: "act", projectId: Y.id }]);
    c.eq("(1) off, cold: an authored title is refused at propose", await RY.turn("board_create", card(Y, "Fix the café login")), { error: NOT_VERBATIM });
    c.eq("(1) and nothing was made", (await board(Y)).length, 0);
    c.eq("(1) a verbatim title still proposes", (await RY.turn("board_create", { project: Y.id, title: "feat(judge): warmer" })).status, "proposed");
    c.eq("(1) and files on the code, warming the window", (await RY.turn("board_create", { project: Y.id, title: "feat(judge): warmer" }, `CONFIRM ${await RY.code()}`)).status, "created");
    c.eq("(1) off, warm: an authored title is still refused", await RY.turn("board_create", card(Y, "Fix the café login")), { error: NOT_VERBATIM });
    c.eq("(1) so only the warming card is on the board", (await board(Y)).map((t) => t.title), ["feat(judge): warmer"]);
    const warmer = (await board(Y))[0];
    c.eq("(1) off, warm: an authored body update is refused", await RY.turn("board_update", `{"id":"${warmer.id}","body":"A caf\\u00e9 body the owner never said"}`), { error: UPDATE_NOT_VERBATIM });
    c.eq("(1) and the card body is unchanged", (await board(Y)).find((t) => t.id === warmer.id).body, warmer.body);
    await RY.close();

    const X = await c.project();
    const RX = await rig(c, [{ capability: "board-reach", mode: "act", projectId: X.id, config: { authoredContent: true } }]);
    const proposed = await RX.turn("board_create", card(X, "Fix the café login", "Users report random logouts."));
    c.check("(2) on, cold: the authored text is proposed, not filed", proposed.status === "proposed" && (await board(X)).length === 0, JSON.stringify(proposed));
    const made = await RX.turn("board_create", card(X, "Fix the café login", "Users report random logouts."), `CONFIRM ${await RX.code()}`);
    c.eq("(2) the owner's code files it", made.status, "created");
    c.eq("(2) with the authored title and body persisted", (await board(X)).map((t) => [t.title, t.body]), [["Fix the café login", "Users report random logouts."]]);
    const confirmRequests = async () => (await RX.chat()).filter((m) => m.author === "companion" && /CONFIRM [A-Z0-9]+/.test(m.text)).length;
    const requestsBefore = await confirmRequests();
    const direct = await RX.turn("board_create", card(X, "Another café card", "Written by the companion."));
    c.eq("(3) on, warm: the next authored card is created with no confirm", direct.status, "created");
    c.eq("(3) and it is on the board with its text", (await board(X)).filter((t) => t.title === "Another café card").map((t) => t.body), ["Written by the companion."]);
    const target = (await board(X)).find((t) => t.title === "Another café card");
    const upd = await RX.turn("board_update", `{"id":"${target.id}","title":"A much clearer caf\\u00e9 title","body":"A well-formed caf\\u00e9 body.","priority":"p1"}`);
    c.eq("(4) on, warm: an authored update applies directly", upd.status, "updated");
    const after = (await board(X)).find((t) => t.id === target.id);
    c.eq("(4) title, body and the closed-vocabulary priority all persisted", [after.title, after.body, after.priority], ["A much clearer café title", "A well-formed café body.", "p1"]);
    const vocab = await RX.turn("board_update", { id: target.id, priority: "p0" });
    c.eq("(5) a closed-vocabulary-only update applies", vocab.status, "updated");
    const kept = (await board(X)).find((t) => t.id === target.id);
    c.eq("(5) priority moved and the authored text is untouched", [kept.priority, kept.title, kept.body], ["p0", "A much clearer café title", "A well-formed café body."]);
    await RX.turn("chat_reply", { text: "warm path done" });
    await waitFor(async () => ((await RX.chat()).some((m) => m.author === "companion" && m.text === "warm path done") ? true : null), { what: "the later marker reply in the chat history" });
    c.eq("(3) the warm create, the warm authored update and the vocabulary update asked the owner for no confirm code", await confirmRequests(), requestsBefore);
    await RX.close();

    const RC = await rig(c, [{ capability: "board-reach", mode: "act", projectId: X.id, config: { authoredContent: true } }]);
    const seeded = (await c.api.post(`/api/projects/${X.id}/tasks`, { title: "Old title", body: "Old body" })).json;
    c.eq("(6) on, cold: an authored title update is proposed", (await RC.turn("board_update", `{"id":"${seeded.id}","title":"A much clearer caf\\u00e9 title two"}`)).status, "proposed");
    c.eq("(6) and the card is unchanged before the code", (await board(X)).find((t) => t.id === seeded.id).title, "Old title");
    c.eq("(6) the owner's code applies it", (await RC.turn("board_update", `{"id":"${seeded.id}","title":"A much clearer caf\\u00e9 title two"}`, `CONFIRM ${await RC.code()}`)).status, "updated");
    c.eq("(6) with the authored title persisted", (await board(X)).find((t) => t.id === seeded.id).title, "A much clearer café title two");
    await RC.close();

    const On = await c.project();
    const Off = await c.project();
    const RI = await rig(c, [{ capability: "board-reach", mode: "act", projectId: On.id, config: { authoredContent: true } }, { capability: "board-reach", mode: "act", projectId: Off.id }]);
    await RI.turn("board_create", { project: On.id, title: "feat(judge): warm both" });
    await RI.turn("board_create", { project: On.id, title: "feat(judge): warm both" }, `CONFIRM ${await RI.code()}`);
    c.eq("(7) the on project admits authored text in the shared warm window", (await RI.turn("board_create", card(On, "Authored café on"))).status, "created");
    c.eq("(7) the off project refuses it in the same window", await RI.turn("board_create", card(Off, "Authored café off")), { error: NOT_VERBATIM });
    c.eq("(7) and nothing was made on the off project", (await board(Off)).length, 0);
    await RI.close();
  }),

  S("mcp-worker-list-dangling-placeholder-names-a-stopped-workers-unmerged-branch-for-its-own-managers-lineage-only", "a stopped worker holding a commit on its task is listed as a dangling placeholder carrying its branch, task and worktree, a taskless stopped worker is listed only when it committed something, a live worker is never a placeholder, removing the worktree from disk drops the row on the next read, and a second manager of the same project on another agent sees none of them", ["worker_list", "worker_stop", "worker_spawn"], async (c) => {
    const p = await c.project(c.uniq("dangle"), { config: { orchestration: { maxConcurrentWorkers: 8 } } });
    const mgr = await c.manager(p);
    const call = async (m, tool, args = {}) => (await m.orch.call(tool, args)).data;
    const list = () => call(mgr, "worker_list");
    const placeholder = (id) => list().then((rows) => rows.find((x) => x.workerSessionId === id && x.processState === "dangling") ?? null);
    const archived = (id) => waitFor(async () => ((await c.sessionRow(id)) === undefined ? true : null), { what: `worker ${id} archived`, timeoutMs: 30000 });
    const taskless = async () => {
      const r = await mgr.orch.call("worker_spawn", { agentId: (await c.agent(p.id, c.uniq("tl"))).id, kickoffPrompt: "judge taskless kickoff" });
      if (r.isError || !r.data?.workerSessionId) throw new Error(`taskless worker_spawn failed: ${JSON.stringify(r.data)}`);
      await waitFor(() => c.bootOf(r.data.workerSessionId), { what: "taskless worker engine boot" });
      return r.data;
    };

    const A = await c.worker(mgr, { title: "feat(judge): dangling tasked" });
    const E = await c.worker(mgr, { title: "feat(judge): dangling removed" });
    const L = await c.worker(mgr, { title: "feat(judge): still live" });
    const T0 = await taskless();
    const T1 = await taskless();
    for (const id of [A.id, E.id, L.id, T0.workerSessionId, T1.workerSessionId]) await c.idle(id);
    c.commitIn(A.worktreePath, "a.txt", "a\n", "feat(judge): a");
    c.commitIn(E.worktreePath, "e.txt", "e\n", "feat(judge): e");
    c.commitIn(L.worktreePath, "l.txt", "l\n", "feat(judge): l");
    c.commitIn(T1.worktreePath, "t1.txt", "t1\n", "feat(judge): t1");
    for (const id of [A.id, E.id, T0.workerSessionId, T1.workerSessionId]) c.check(`(setup) the manager stops ${id}`, !(await call(mgr, "worker_stop", { workerSessionId: id })).error);
    for (const id of [A.id, E.id, T0.workerSessionId, T1.workerSessionId]) await archived(id);

    const rowA = await waitFor(() => placeholder(A.id), { what: "the tasked worker's dangling placeholder", timeoutMs: 20000 });
    c.eq("(A) the placeholder carries the worker's own branch, task and worktree", [rowA.branch, rowA.taskId, rowA.worktreePath], [A.branch, A.task.id, A.worktreePath]);
    c.check("(D) a taskless stopped worker that committed is listed with no task", (await placeholder(T1.workerSessionId))?.taskId === null, JSON.stringify(await placeholder(T1.workerSessionId)));
    c.eq("(C) a taskless stopped worker with no commit of its own is not listed at all", (await list()).filter((x) => x.workerSessionId === T0.workerSessionId), []);
    const liveRow = (await list()).find((x) => x.workerSessionId === L.id);
    c.eq("(F) a live worker with a commit stays a live row and never a placeholder", [liveRow?.processState, (await list()).filter((x) => x.workerSessionId === L.id && x.processState === "dangling").length], ["live", 0]);

    const m2agent = await c.agent(p.id, c.uniq("mgr-two"));
    const m2sess = await c.session(m2agent.id, "manager");
    const m2 = { orch: c.mcp(m2sess, "loom-orchestration") };
    await m2.orch.init();
    const others = await call(m2, "worker_list");
    c.eq("(H) a second manager of the project sees none of the first manager's placeholders", others.filter((x) => x.processState === "dangling" && [A.id, E.id, T1.workerSessionId].includes(x.workerSessionId)), []);
    c.check("(H) while the first still lists the tasked one", (await placeholder(A.id)) !== null);

    c.check("(E) before the removal the tasked-with-a-commit worker is listed as a placeholder", (await placeholder(E.id)) !== null);
    fs.rmSync(E.worktreePath, { recursive: true, force: true });
    c.check("(E) the placeholder of a worktree removed by hand is gone on the next read", (await placeholder(E.id)) === null, JSON.stringify(await placeholder(E.id)));
    c.check("(E) and the others are untouched", (await placeholder(A.id)) !== null && (await placeholder(T1.workerSessionId)) !== null);
  }),

  own("mcp-merge-confirm-warns-about-a-missing-gate-unless-the-project-is-gateless-by-design", "a landing on a gateless project reads the unverified warning naming the project, a project flagged noGateByDesign lands with no warning, and a configured gate lands with no warning whether or not the flag is set", ["worker_merge_confirm"], async (c) => {
    const land = landWith(c);

    const gateless = await c.manager(await c.project(c.uniq("ng-a")));
    const a = await land(gateless, "feat(judge): gateless project", undefined);
    c.eq("(1) a gateless project lands and warns, naming the project, with nothing else in the warning", [a.merged, a.gate, a.other], [true, unverified("this project"), "none"]);

    const flagged = await c.manager(await c.project(c.uniq("ng-b"), { noGateByDesign: true }));
    const b = await land(flagged, "feat(judge): flagged project", undefined);
    c.eq("(2) a project flagged gateless by design lands with no gate sentence and no other warning", [b.merged, b.gate, b.other], [true, undefined, "none"]);

    for (const [label, flag] of [["not flagged", false], ["flagged", true]]) {
      const marker = path.join(os.tmpdir(), `${c.uniq("ng-ran")}.txt`).replace(/\\/g, "/");
      const gated = await c.manager(await c.project(c.uniq("ng-c"), { noGateByDesign: flag, config: { orchestration: { gateCommand: `node -e "require('fs').writeFileSync(process.argv[1],'ran')" ${marker}` } } }));
      const g = await land(gated, `feat(judge): gated ${label}`, undefined);
      c.eq(`(3) a project with a passing gate, ${label}, lands with no gate sentence and no other warning`, [g.merged, g.gate, g.other], [true, undefined, "none"]);
      c.check(`(3) and the gate command ran on that landing, ${label}`, fs.existsSync(marker), marker);
      fs.rmSync(marker, { force: true });
    }

  }),

  own("mcp-merge-confirm-warns-about-a-missing-gate-per-registry-entry-and-the-project-flag-silences-every-repo", "a gateless registry entry warns naming its repo key, a flagged entry lands clean without silencing its sibling entry or the primary repo, and the project flag silences the primary repo and an unflagged entry alike", ["worker_merge_confirm"], async (c) => {
    const land = landWith(c);
    const primary = c.makeRepo(), flaggedRepo = c.makeRepo(), siblingRepo = c.makeRepo();
    const reg = await c.manager(await c.project(c.uniq("ng-d"), { repoPath: primary, repos: [{ key: "flagged", path: flaggedRepo, noGateByDesign: true }, { key: "sibling", path: siblingRepo, noGateByDesign: false }] }));
    const f = await land(reg, "feat(judge): flagged entry", "flagged");
    c.eq("(4) a flagged registry entry lands with no gate sentence and no other warning", [f.merged, f.gate, f.other], [true, undefined, "none"]);
    const s = await land(reg, "feat(judge): sibling entry", "sibling");
    c.eq("(5) its unflagged sibling still warns, naming its own repo key, with nothing else", [s.merged, s.gate, s.other], [true, unverified('repo "sibling"'), "none"]);
    const pr = await land(reg, "feat(judge): primary repo", undefined);
    c.eq("(6) the primary repo still warns, whatever an entry's flag says, with nothing else", [pr.merged, pr.gate, pr.other], [true, unverified("this project"), "none"]);

    const projFlag = await c.manager(await c.project(c.uniq("ng-e"), { repoPath: c.makeRepo(), noGateByDesign: true, repos: [{ key: "entry", path: c.makeRepo(), noGateByDesign: false }] }));
    const pf1 = await land(projFlag, "feat(judge): flagged project primary", undefined);
    const pf2 = await land(projFlag, "feat(judge): flagged project entry", "entry");
    c.eq("(7) the project flag silences the primary repo and an unflagged entry alike, leaving nothing in either warning", [[pf1.merged, pf1.gate, pf1.other], [pf2.merged, pf2.gate, pf2.other]], [[true, undefined, "none"], [true, undefined, "none"]]);
  }),
];
