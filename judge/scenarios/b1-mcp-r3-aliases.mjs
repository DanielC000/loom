// B1 MCP round 3: tool argument aliases (TS tests arg-name-aliases and recycle-param-alias).
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const namesBoth = (d, a, b) => errOf(d).includes(a) && errOf(d).includes(b);

const arrived = (c, id, text) => waitFor(() => c.promptsOf(id).find((t) => t.includes(text)), { what: `${text} reached ${id}`, timeoutMs: 40000 }).catch(() => null);

export default [
  S("mcp-recycle-tools-take-each-others-hand-over-name-as-an-alias", "worker_recycle takes continuationPrompt for handoffSummary and recycle_me takes handoffSummary for continuationPrompt, each hand-over text reaches the successor, the canonical name wins when both are given, and neither (or an empty string) is refused naming both without recycling", ["worker_recycle", "recycle_me"], async (c) => {
    const mgr = await c.manager();
    const w1 = await c.worker(mgr, { title: "feat(judge): recycle alias" });
    await c.idle(w1.id);
    const recycleWorker = async (from, args) => (await mgr.orch.call("worker_recycle", { workerSessionId: from, ...args })).data;
    const next = async (r, marker, label) => {
      const id = r.newWorkerSessionId;
      c.check(`${label} recycles into a successor`, typeof id === "string" && !errOf(r), JSON.stringify(r).slice(0, 300));
      const text = await arrived(c, id, marker);
      c.check(`${label}: the hand-over text reaches the successor`, typeof text === "string", String(text));
      await c.idle(id);
      return { id, text };
    };
    const r1 = await recycleWorker(w1.id, { handoffSummary: "HS-canonical-marker" });
    const s1 = await next(r1, "HS-canonical-marker", "(1) worker_recycle with handoffSummary");
    const r2 = await recycleWorker(s1.id, { continuationPrompt: "CP-alias-marker" });
    const s2 = await next(r2, "CP-alias-marker", "(2) worker_recycle with the continuationPrompt alias");
    const r3 = await recycleWorker(s2.id, { handoffSummary: "HS-wins-marker", continuationPrompt: "CP-loses-marker" });
    const s3 = await next(r3, "HS-wins-marker", "(3) worker_recycle with both");
    c.check("(3) the canonical text wins and the alias text never reaches the successor", !c.promptsOf(s3.id).some((t) => t.includes("CP-loses-marker")), JSON.stringify(c.promptsOf(s3.id)).slice(0, 300));
    const liveBefore = (await c.api.get("/api/sessions")).json.filter((s) => s.parentSessionId === mgr.sess.id && s.processState === "live").map((s) => s.id).sort();
    const r4 = await recycleWorker(s3.id, {});
    c.check("(4) worker_recycle with neither names both parameters", namesBoth(r4, "handoffSummary", "continuationPrompt"), JSON.stringify(r4));
    const r4b = await recycleWorker(s3.id, { handoffSummary: "" });
    c.check("(4b) an empty handoffSummary is refused the same way", namesBoth(r4b, "handoffSummary", "continuationPrompt"), JSON.stringify(r4b));
    const liveAfter = (await c.api.get("/api/sessions")).json.filter((s) => s.parentSessionId === mgr.sess.id && s.processState === "live").map((s) => s.id).sort();
    c.eq("neither refused call recycled anything", liveAfter, liveBefore);
    await mgr.orch.call("worker_stop", { workerSessionId: s3.id });

    const recycleMe = async (orch, args) => (await orch.call("recycle_me", args)).data;
    const succOrch = async (id) => { await waitFor(() => c.bootOf(id), { what: `manager successor ${id} boot`, timeoutMs: 40000 }); const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration"); await m.init(); return m; };
    const m1 = await recycleMe(mgr.orch, { continuationPrompt: "CP-mgr-canonical-marker" });
    const id1 = m1.newManagerSessionId ?? m1.newSessionId;
    c.check("(5) recycle_me with continuationPrompt hands over", typeof id1 === "string" && !errOf(m1), JSON.stringify(m1).slice(0, 300));
    c.check("(5) the text reaches the successor", typeof await arrived(c, id1, "CP-mgr-canonical-marker") === "string");
    const o1 = await succOrch(id1);
    const m2 = await recycleMe(o1, { handoffSummary: "HS-mgr-alias-marker" });
    const id2 = m2.newManagerSessionId ?? m2.newSessionId;
    c.check("(6) recycle_me with the handoffSummary alias hands over", typeof id2 === "string" && !errOf(m2), JSON.stringify(m2).slice(0, 300));
    c.check("(6) the aliased text reaches the successor", typeof await arrived(c, id2, "HS-mgr-alias-marker") === "string");
    const o2 = await succOrch(id2);
    const m3 = await recycleMe(o2, { continuationPrompt: "CP-mgr-wins-marker", handoffSummary: "HS-mgr-loses-marker" });
    const id3 = m3.newManagerSessionId ?? m3.newSessionId;
    c.check("(7) recycle_me with both hands over", typeof id3 === "string" && !errOf(m3), JSON.stringify(m3).slice(0, 300));
    c.check("(7) the canonical text reaches the successor", typeof await arrived(c, id3, "CP-mgr-wins-marker") === "string");
    c.check("(7) and the alias text never does", !c.promptsOf(id3).some((t) => t.includes("HS-mgr-loses-marker")), JSON.stringify(c.promptsOf(id3)).slice(0, 300));
    const o3 = await succOrch(id3);
    const m4 = await recycleMe(o3, {});
    c.check("(8) recycle_me with neither names both parameters", namesBoth(m4, "continuationPrompt", "handoffSummary"), JSON.stringify(m4));
    const m4b = await recycleMe(o3, { continuationPrompt: "" });
    c.check("(8b) an empty continuationPrompt is refused the same way", namesBoth(m4b, "continuationPrompt", "handoffSummary"), JSON.stringify(m4b));
    const rows = (await c.api.get("/api/sessions")).json;
    c.check("the third successor is still the live manager after the refusals", rows.find((s) => s.id === id3)?.processState === "live" && !rows.some((s) => s.parentSessionId === id3 && s.role === "manager"), JSON.stringify(rows.find((s) => s.id === id3)));
  }),

  S("mcp-tool-argument-aliases-resolve-with-the-canonical-name-winning", "worker_spawn, worker_message, worker_redirect, platform_escalate, question_ask, idle_report and tasks_update accept their documented alias name, prefer the canonical name when both are given, and refuse a call with neither (naming both) without acting", ["worker_spawn", "worker_message", "worker_redirect", "platform_escalate", "question_ask", "idle_report", "tasks_update"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): alias target" });
    await c.idle(w.id);
    const toWorker = (tool) => tool === "worker_message" || tool === "worker_redirect";
    const call = async (tool, args) => {
      if (toWorker(tool)) await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: "the worker is idle before the next message", timeoutMs: 30000 });
      return (await mgr.orch.call(tool, args)).data;
    };
    const accepted = (d) => !errOf(d) && (d.delivered === true || typeof d.msgId === "string");
    const delivered = (text) => waitFor(() => c.promptsOf(w.id).some((t) => t.includes(text)), { what: `${text} reached the worker`, timeoutMs: 30000 }).then(() => true, () => false);
    const kids = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.parentSessionId === mgr.sess.id && s.processState === "live").length;

    const mkTask = async () => (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): alias spawn", body: "b" })).json;
    const spawnWith = async (extra) => {
      const agent = await c.agent(mgr.p.id, c.uniq("sw"));
      const task = await mkTask();
      return call("worker_spawn", { agentId: agent.id, taskId: task.id, ...extra });
    };
    const ws1 = await spawnWith({ kickoffPrompt: "KP-canonical-marker" });
    c.check("worker_spawn with kickoffPrompt starts a worker", !!ws1.workerSessionId && !errOf(ws1), JSON.stringify(ws1).slice(0, 300));
    c.check("the canonical kickoff text reaches that worker", await waitFor(() => c.promptsOf(ws1.workerSessionId).some((t) => t.includes("KP-canonical-marker")), { what: "kickoffPrompt", timeoutMs: 30000 }).then(() => true, () => false));
    await mgr.orch.call("worker_stop", { workerSessionId: ws1.workerSessionId });
    const ws2 = await spawnWith({ kickoff: "KP-alias-marker" });
    c.check("worker_spawn with the kickoff alias starts a worker", !!ws2.workerSessionId && !errOf(ws2), JSON.stringify(ws2).slice(0, 300));
    c.check("the aliased kickoff text reaches that worker", await waitFor(() => c.promptsOf(ws2.workerSessionId).some((t) => t.includes("KP-alias-marker")), { what: "kickoff alias", timeoutMs: 30000 }).then(() => true, () => false));
    await mgr.orch.call("worker_stop", { workerSessionId: ws2.workerSessionId });
    const ws3 = await spawnWith({ kickoffPrompt: "KP-wins-marker", kickoff: "KP-loses-marker" });
    c.check("worker_spawn with both starts a worker", !!ws3.workerSessionId && !errOf(ws3), JSON.stringify(ws3).slice(0, 300));
    const p3 = await waitFor(() => c.promptsOf(ws3.workerSessionId).find((t) => t.includes("KP-wins-marker")), { what: "kickoffPrompt wins", timeoutMs: 30000 }).catch(() => null);
    c.check("the canonical kickoff text wins and the alias text never reaches it", typeof p3 === "string" && !c.promptsOf(ws3.workerSessionId).some((t) => t.includes("KP-loses-marker")), String(p3).slice(0, 200));
    await mgr.orch.call("worker_stop", { workerSessionId: ws3.workerSessionId });
    await waitFor(async () => (await c.sessionRow(ws3.workerSessionId))?.processState !== "live", { what: "the third spawned worker stopped", timeoutMs: 30000 });
    const beforeRefused = await kids();
    const ws4 = await spawnWith({});
    c.check("worker_spawn with neither names both parameters", namesBoth(ws4, "kickoffPrompt", "kickoff"), JSON.stringify(ws4));
    c.eq("and the refused call started no worker", [await kids(), (await c.api.get("/api/sessions")).json.some((s) => s.id === ws4.workerSessionId)], [beforeRefused, false]);
    const m1 = await call("worker_message", { workerSessionId: w.id, text: "MSG-canonical-marker" });
    c.check("worker_message with text delivers", accepted(m1), JSON.stringify(m1));
    c.check("the canonical text reaches the worker", await delivered("MSG-canonical-marker"));
    const m2 = await call("worker_message", { workerSessionId: w.id, message: "MSG-alias-marker" });
    c.check("worker_message with the message alias delivers", accepted(m2), JSON.stringify(m2));
    c.check("the aliased text reaches the worker", await delivered("MSG-alias-marker"));
    const m3 = await call("worker_message", { workerSessionId: w.id, text: "MSG-wins-marker", message: "MSG-loses-marker" });
    c.check("worker_message with both delivers", accepted(m3), JSON.stringify(m3));
    c.check("the canonical text wins", await delivered("MSG-wins-marker") && !c.promptsOf(w.id).some((t) => t.includes("MSG-loses-marker")));
    const m4 = await call("worker_message", { workerSessionId: w.id });
    c.check("worker_message with neither names both parameters", namesBoth(m4, "text", "message"), JSON.stringify(m4));

    const r1 = await call("worker_redirect", { workerSessionId: w.id, text: "RDR-canonical-marker" });
    c.check("worker_redirect with text delivers", accepted(r1), JSON.stringify(r1));
    c.check("the canonical redirect text reaches the worker", await delivered("RDR-canonical-marker"));
    const r2 = await call("worker_redirect", { workerSessionId: w.id, message: "RDR-alias-marker" });
    c.check("worker_redirect with the message alias delivers", accepted(r2), JSON.stringify(r2));
    c.check("the aliased redirect text reaches the worker", await delivered("RDR-alias-marker"));
    const r3 = await call("worker_redirect", { workerSessionId: w.id });
    c.check("worker_redirect with neither names both parameters", namesBoth(r3, "text", "message"), JSON.stringify(r3));

    const body = async (id) => (await c.api.get(`/api/tasks/${id}`)).json.body;
    const pe1 = await call("platform_escalate", { title: c.uniq("alias-escalation-a"), detail: "ESC-canonical-marker" });
    c.check("platform_escalate with detail files a card", typeof pe1.taskId === "string" && !errOf(pe1), JSON.stringify(pe1));
    c.check("the card carries the canonical detail", String(await body(pe1.taskId)).includes("ESC-canonical-marker"));
    const pe2 = await call("platform_escalate", { title: c.uniq("alias-escalation-b"), body: "ESC-alias-marker" });
    c.check("platform_escalate with the body alias files a card", typeof pe2.taskId === "string" && !errOf(pe2), JSON.stringify(pe2));
    c.check("the card carries the aliased text", String(await body(pe2.taskId)).includes("ESC-alias-marker"));
    const pe3 = await call("platform_escalate", { title: c.uniq("alias-escalation-c"), detail: "ESC-wins-marker", body: "ESC-loses-marker" });
    const pe3Body = String(await body(pe3.taskId));
    c.check("with both the canonical detail wins", pe3Body.includes("ESC-wins-marker") && !pe3Body.includes("ESC-loses-marker"), pe3Body.slice(0, 300));
    const pe4 = await call("platform_escalate", { title: c.uniq("alias-escalation-d") });
    c.check("platform_escalate with neither names both parameters", namesBoth(pe4, "detail", "body"), JSON.stringify(pe4));

    const qBody = async (id) => (await c.api.get(`/api/questions/${id}`)).json?.body;
    const q1 = await call("question_ask", { title: "alias q1", body: "QB-canonical" });
    c.check("question_ask with body files a request with that body", typeof q1.questionId === "string" && await qBody(q1.questionId) === "QB-canonical", JSON.stringify(q1));
    const q2 = await call("question_ask", { title: "alias q2", detail: "QD-alias" });
    c.check("question_ask with the detail alias files a request whose body is the aliased text", typeof q2.questionId === "string" && await qBody(q2.questionId) === "QD-alias", JSON.stringify(q2));
    const q3 = await call("question_ask", { title: "alias q3", body: "QB-wins", detail: "QD-loses" });
    c.check("with both the canonical body wins", typeof q3.questionId === "string" && await qBody(q3.questionId) === "QB-wins", JSON.stringify(q3));
    const q4 = await call("question_ask", { title: "alias q4" });
    c.check("question_ask with neither names both parameters", namesBoth(q4, "body", "detail"), JSON.stringify(q4));

    const i1 = await call("idle_report", { state: "working" });
    c.check("idle_report with state records", i1.recorded === true && !errOf(i1), JSON.stringify(i1));
    const i2 = await call("idle_report", { status: "waiting" });
    c.check("idle_report with the status alias records", i2.recorded === true && !errOf(i2), JSON.stringify(i2));
    const i3 = await call("idle_report", { detail: "no state at all" });
    c.check("idle_report with neither names both parameters", namesBoth(i3, "state", "status"), JSON.stringify(i3));
    const idleEvents = ((await call("events_search", { kind: ["idle_report"] })).events ?? []).filter((e) => JSON.stringify(e).includes(mgr.sess.id));
    c.check("the idle reports recorded as working then waiting, and the refused call recorded nothing", idleEvents.length === 2 && idleEvents.some((e) => JSON.stringify(e).includes("working")) && idleEvents.some((e) => JSON.stringify(e).includes("waiting")), JSON.stringify(idleEvents).slice(0, 400));
    const d1 = await call("idle_report", { state: "done", status: "waiting" });
    c.check("with both the canonical state is the one recorded", d1.recorded === true && JSON.stringify(d1).includes("done") && !JSON.stringify(d1).includes("waiting"), JSON.stringify(d1));

    const tk = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): aliased card", body: "b", priority: "p2" })).json;
    const T = c.mcp(mgr.sess, "loom-tasks");
    await T.init();
    const tu = async (args) => (await T.call("tasks_update", args)).data;
    const u1 = await tu({ id: tk.id, priority: "p1" });
    c.check("tasks_update with id updates the card", u1.id === tk.id && u1.priority === "p1" && !errOf(u1), JSON.stringify(u1));
    const u2 = await tu({ taskId: tk.id, priority: "p0" });
    c.check("tasks_update with the taskId alias updates the same card", u2.id === tk.id && u2.priority === "p0" && !errOf(u2), JSON.stringify(u2));
    const u3 = await tu({ id: tk.id, taskId: "not-a-real-id", priority: "p3" });
    c.check("with both the canonical id wins", u3.id === tk.id && u3.priority === "p3" && !errOf(u3), JSON.stringify(u3));
    const u4 = await tu({ priority: "p2" });
    c.check("tasks_update with neither names both parameters", namesBoth(u4, "id", "taskId"), JSON.stringify(u4));
    c.eq("and the refused call wrote nothing", (await c.api.get(`/api/tasks/${tk.id}`)).json.priority, "p3");
    await mgr.orch.call("worker_stop", { workerSessionId: w.id });
  }),
];
