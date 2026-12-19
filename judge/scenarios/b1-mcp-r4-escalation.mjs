// B1 MCP round 4: platform_escalate follow-ups and the manager's inbox_pull (TS tests platform-escalate-followup, platform-escalate-followup-prefix-dedup, inbox-pull).
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  own("mcp-platform-escalate-follow-up-on-appends-to-a-named-card-even-a-closed-one-and-refuses-an-unknown-or-foreign-one", "platform_escalate with followUpOn appends to exactly the named escalation card, reopening the thread's heading and leaving a closed card in its terminal column and reporting targetWasTerminal, while the same title with no followUpOn still forks from a closed card; an unknown or another project's card is refused and its body is untouched", ["platform_escalate", "events_search"], async (c) => {
    const mgr = await c.manager();
    const other = await c.manager();
    const esc = async (m, args) => (await m.orch.call("platform_escalate", args)).data;
    const body = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.body;
    const column = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.columnKey;
    const evOf = async (taskId) => ((await mgr.orch.call("events_search", { kind: ["platform_escalate"], taskId, limit: 50 })).data.events ?? []);
    const TITLE = "gate lane starves under a slow build";

    const escA = await esc(mgr, { title: TITLE, detail: "A: first sighting, 3 stuck workers.", severity: "medium" });
    c.check("(setup) the first escalation files a fresh card", !!escA.taskId && escA.created === true && escA.outcome === "created", JSON.stringify(escA));
    c.status("(setup) the Lead closes the thread by moving the card to the done column", await c.api.post(`/api/tasks/${escA.taskId}`, { columnKey: "done" }), 200);
    const escB = await esc(mgr, { title: TITLE, detail: "B: same title, no followUpOn.", severity: "medium" });
    c.check("(1) the same title against a closed card still forks", escB.taskId !== escA.taskId && escB.created === true && escB.outcome === "created", JSON.stringify(escB));
    c.check("(1) and the fork carries no link back to the closed original", escB.linkedTaskId === undefined, JSON.stringify(escB));

    const escC = await esc(mgr, { title: "unrelated title entirely", detail: "C: explicit follow-up on the closed thread.", severity: "medium", followUpOn: escA.taskId });
    c.eq("(2) followUpOn reuses the closed original's card, not the title-matched fork", escC.taskId, escA.taskId);
    c.check("(2) it reports outcome appended, followedUp and targetWasTerminal", escC.outcome === "appended" && escC.followedUp === true && escC.targetWasTerminal === true, JSON.stringify(escC));
    const bodyA = await body(escA.taskId);
    c.check("(2) the original detail is still on the card", bodyA.includes("A: first sighting, 3 stuck workers."), bodyA.slice(0, 300));
    c.check("(2) the follow-up detail is appended", bodyA.includes("C: explicit follow-up on the closed thread."), bodyA.slice(0, 600));
    const eventsA = await evOf(escA.taskId);
    c.check("(2) a fresh escalation event is filed for the follow-up", eventsA.length >= 2, String(eventsA.length));
    const fuA = eventsA.find((e) => e.detail?.followedUp === true);
    c.check("(5) the follow-up event on the closed card records followedUp and targetWasTerminal", fuA?.detail?.followedUp === true && fuA?.detail?.targetWasTerminal === true, JSON.stringify(fuA?.detail));
    c.check("(5) the closed card's body marks the section as a reopened thread", bodyA.includes("## Re-escalation (thread was closed) —"), bodyA);
    c.eq("(5) the follow-up never moves the closed card out of its terminal column", await column(escA.taskId), "done");

    const escD = await esc(mgr, { title: "a fresh still-open finding", detail: "D: original.", severity: "low" });
    c.check("(setup) a second finding files fresh", !!escD.taskId && escD.created === true, JSON.stringify(escD));
    const escE = await esc(mgr, { title: "irrelevant title", detail: "E: explicit follow-up on an OPEN thread.", severity: "low", followUpOn: escD.taskId });
    c.check("(3) followUpOn against an open card appends", escE.taskId === escD.taskId && escE.outcome === "appended" && escE.followedUp === true, JSON.stringify(escE));
    c.check("(3) targetWasTerminal is not set for an open card", !escE.targetWasTerminal, JSON.stringify(escE));
    const bodyD = await body(escD.taskId);
    c.check("(3) both the original and the follow-up detail are present", bodyD.includes("D: original.") && bodyD.includes("E: explicit follow-up on an OPEN thread."), bodyD);
    const fuD = (await evOf(escD.taskId)).find((e) => e.detail?.followedUp === true);
    c.check("(5) the follow-up event on the open card records followedUp and no targetWasTerminal key", fuD?.detail?.followedUp === true && fuD?.detail?.targetWasTerminal === undefined, JSON.stringify(fuD?.detail));
    c.check("(5) the open card's body uses the ordinary heading", bodyD.includes("## Re-escalation —") && !bodyD.includes("## Re-escalation (thread was closed) —"), bodyD);
    c.check("(5) the two headings are distinguishable", bodyA.includes("## Re-escalation (thread was closed) —") && !bodyD.includes("(thread was closed)"), "");

    const unknown = await esc(mgr, { title: "x", detail: "y", followUpOn: "00000000-0000-0000-0000-000000000000" });
    c.check("(4) an unknown followUpOn id is refused as not found", /not found/i.test(errOf(unknown)), JSON.stringify(unknown));
    const foreign = await esc(other, { title: "a different project's own escalation", detail: "foreign detail", severity: "low" });
    const foreignBefore = await body(foreign.taskId);
    const crossed = await esc(mgr, { title: "x", detail: "an attempted cross-project append", followUpOn: foreign.taskId });
    c.check("(4) another project's escalation card is refused as not found", /not found/i.test(errOf(crossed)), JSON.stringify(crossed));
    c.eq("(4) and that card's body is byte-identical afterwards", await body(foreign.taskId), foreignBefore);
  }),

  own("mcp-platform-escalate-follow-up-resolves-an-id-prefix-of-a-thread-with-many-rows-and-still-refuses-two-cards-sharing-one", "platform_escalate followUpOn takes the 8-character prefix of a card that already has several escalation rows without calling it ambiguous, appends onto that card, and still refuses a prefix shared by two different escalation cards naming both", ["platform_escalate"], async (c) => {
    const mgr = await c.manager();
    const esc = async (args) => (await mgr.orch.call("platform_escalate", args)).data;
    const body = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.body;
    const a = await esc({ title: "gate lane starves under a slow build", detail: "first sighting", severity: "low" });
    c.check("(setup) the first escalation files a fresh card", !!a.taskId && a.created === true, JSON.stringify(a));
    for (const n of [2, 3]) c.eq(`(setup) follow-up ${n} appends to the same card`, (await esc({ title: `follow-up ${n}`, detail: `row ${n} on the same thread`, followUpOn: a.taskId })).taskId, a.taskId);
    const rows = ((await mgr.orch.call("events_search", { kind: ["platform_escalate"], taskId: a.taskId })).data.events ?? []).length;
    c.eq("(setup) the card carries three escalation rows", rows, 3);
    const prefix = a.taskId.slice(0, 8);
    const viaPrefix = await esc({ title: "follow-up via prefix", detail: "prefix-addressed follow-up", followUpOn: prefix });
    c.check("(1) the card's own prefix is not reported ambiguous", !/ambiguous/i.test(errOf(viaPrefix)), JSON.stringify(viaPrefix));
    c.check("(1) the prefix-addressed follow-up reuses the card with outcome appended", viaPrefix.taskId === a.taskId && viaPrefix.outcome === "appended", JSON.stringify(viaPrefix));
    c.check("(1) its detail landed on the card", (await body(a.taskId)).includes("prefix-addressed follow-up"), "");
    const g = await esc({ title: "a lone, never-followed-up finding", detail: "g", severity: "low" });
    const viaG = await esc({ title: "follow-up on G via prefix", detail: "h", followUpOn: g.taskId.slice(0, 8) });
    c.check("(2) a single-row card's own prefix resolves too", viaG.taskId === g.taskId && !errOf(viaG), JSON.stringify(viaG));

    const x = await esc({ title: "guard task x", detail: "x", severity: "low" });
    const y = await esc({ title: "guard task y", detail: "y", severity: "low" });
    const IDX = "deadbeef-1111-4111-8111-111111111111";
    const IDY = "deadbeef-2222-4222-8222-222222222222";
    await downgradeAndBoot(c, (db) => {
      db.exec("PRAGMA foreign_keys = OFF");
      for (const [from, to] of [[x.taskId, IDX], [y.taskId, IDY]]) {
        db.prepare("UPDATE tasks SET id = ? WHERE id = ?").run(to, from);
        db.prepare("UPDATE orchestration_events SET task_id = ? WHERE task_id = ?").run(to, from);
      }
    });
    const mgrAfter = { ...mgr };
    await waitFor(() => { const b = c.bootOf(mgr.sess.id); return b && Object.values(b.mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)) ? b : null; }, { what: "manager engine boot on the new port", timeoutMs: 40000 });
    mgrAfter.orch = c.mcp(mgr.sess, "loom-orchestration");
    await mgrAfter.orch.init();
    const amb = (await mgrAfter.orch.call("platform_escalate", { title: "attempted prefix follow-up", detail: "should be refused as genuinely ambiguous", followUpOn: "deadbeef" })).data;
    c.check("(3) two different cards sharing a prefix are still reported ambiguous", /ambiguous/i.test(errOf(amb)), JSON.stringify(amb));
    c.check("(3) and the error names both real ids", errOf(amb).includes(IDX) && errOf(amb).includes(IDY), errOf(amb));
  }),

  S("mcp-inbox-pull-returns-and-clears-the-queued-messages-in-order-and-pulled-ones-never-reach-the-engine", "inbox_pull on a manager that is mid-turn returns every queued message in arrival order and empties the queue, none of the pulled messages is ever delivered to the engine afterwards, a message that was not pulled still arrives, and a worker has no inbox_pull on its surface", ["inbox_pull"], async (c) => {
    const mgr = await c.manager();
    const send = (text) => c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text });
    const delivered = () => c.promptsOf(mgr.sess.id);
    c.check("(H) an empty inbox answers no messages", errOf((await mgr.orch.call("inbox_pull", {})).data) === "" && (await mgr.orch.call("inbox_pull", {})).data.messages?.length === 0, "");
    await c.idle(mgr.sess.id);

    c.status("(setup) the manager takes a long turn", await send("FAKE:SLEEP 25000"), 200);
    await waitFor(() => delivered().some((p) => p.includes("FAKE:SLEEP 25000")), { what: "the sleep turn reaches the engine", timeoutMs: 20000 });
    for (const m of ["PULLED-ONE", "PULLED-TWO", "PULLED-THREE"]) c.status(`(setup) ${m} arrives while the manager is busy`, await send(m), 200);
    const pulled = (await mgr.orch.call("inbox_pull", {})).data;
    const text = JSON.stringify(pulled.messages ?? []);
    c.check("(H) the pull returns every queued message", ["PULLED-ONE", "PULLED-TWO", "PULLED-THREE"].every((m) => text.includes(m)), JSON.stringify(pulled).slice(0, 400));
    c.check("(H) in arrival order", text.indexOf("PULLED-ONE") < text.indexOf("PULLED-TWO") && text.indexOf("PULLED-TWO") < text.indexOf("PULLED-THREE"), text);
    c.eq("(H) a second pull finds the inbox empty", (await mgr.orch.call("inbox_pull", {})).data, { messages: [] });

    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.busy === false, { what: "the long turn ends", timeoutMs: 40000 });
    c.status("(control) a message sent after the pull is delivered normally", await send("AFTER-PULL-MARKER"), 200);
    await waitFor(() => delivered().some((p) => p.includes("AFTER-PULL-MARKER")), { what: "the post-pull message reaches the engine", timeoutMs: 20000 });
    const all = delivered().join("\n");
    c.check("(H) none of the pulled messages ever reached the engine", !["PULLED-ONE", "PULLED-TWO", "PULLED-THREE"].some((m) => all.includes(m)), all.slice(-600));

    c.status("(setup) the manager takes a second long turn", await send("FAKE:SLEEP 6000"), 200);
    await waitFor(() => delivered().some((p) => p.includes("FAKE:SLEEP 6000")), { what: "the second sleep reaches the engine", timeoutMs: 20000 });
    c.status("(setup) a message queues behind it and is not pulled", await send("QUEUED-NO-PULL"), 200);
    await waitFor(() => delivered().some((p) => p.includes("QUEUED-NO-PULL")), { what: "the un-pulled message drains after the turn", timeoutMs: 40000 });
    c.check("(H) a queued message that was not pulled still drains on the next turn boundary", delivered().some((p) => p.includes("QUEUED-NO-PULL")), "");

    const w = await c.worker(mgr, { title: "feat(judge): inbox worker" });
    const names = (await (await w.mcp("loom-orchestration")).listTools()).map((t) => t.name);
    c.check("(T) inbox_pull is not on the worker surface", !names.includes("inbox_pull"), names.join());
    c.eq("(T) the worker surface is exactly the twelve worker tools", names.slice().sort(), ["directive_status", "gate_cancel", "gate_queue", "gate_status", "job_cancel", "job_list", "job_result", "job_run", "my_context", "park_me", "run_gate", "worker_report"]);
    c.check("(T) inbox_pull is on the manager surface", (await mgr.orch.listTools()).some((t) => t.name === "inbox_pull"), "");
    const wr = await (await w.mcp("loom-orchestration")).call("inbox_pull", {});
    c.check("(S) a worker dialling inbox_pull anyway is refused", wr.isError || errOf(wr.data) !== "" || wr.status !== 200, JSON.stringify(wr.data).slice(0, 200));
  }),
];
