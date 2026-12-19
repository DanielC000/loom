// B1 MCP round 5: the worker_list / worker_status signal fields (TS tests worker-never-completed-turn-signal, worker-context-telemetry-signal, worker-context-surface, worker-liveness-signal, worker-list-mid-session-modal-since).
import { waitFor } from "../lib/client.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";

const rowOf = async (mgr, id) => (await mgr.orch.call("worker_list")).data.find((r) => r.workerSessionId === id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default [
  S("mcp-worker-list-reads-no-completed-turn-as-decidable-and-keeps-an-unmeasured-context-null-on-every-row-shape", "worker_list and worker_status read neverCompletedTurn true while a worker's first turn runs and false once it ends, contextTelemetry true on a claude worker and null (never false) on the cap-queued placeholder, ctxInputTokens and ctxPct null and never 0 on a worker with no measurement, and the healthy worker carries null in the modal-hold and unconfirmed-delivery fields", ["worker_list", "worker_status", "worker_spawn"], async (c) => {
    const p = await c.project(c.uniq("sig"), { config: { orchestration: { maxConcurrentWorkers: 1 } } });
    const mgr = await c.manager(p);
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const w = await c.worker(mgr, { title: "feat(judge): signal worker", kickoffPrompt: "FAKE:SLEEP 9000" });
    const first = await rowOf(mgr, w.id);
    c.check("(setup) the worker is in its first turn", first?.busy === true, JSON.stringify(first)?.slice(0, 300));
    c.eq("(1) a worker still in its first turn reads neverCompletedTurn true", first?.neverCompletedTurn, true);
    c.eq("(1) and ctxInputTokens null, not 0", first?.ctxInputTokens, null);
    c.eq("(1) and ctxPct null, not 0", first?.ctxPct, null);
    c.eq("(2) a claude worker reads contextTelemetry true", first?.contextTelemetry, true);
    c.eq("(3) its model is null before any measurement", first?.model, null);
    c.eq("(3) midSessionModalSince is null on a healthy worker", first?.midSessionModalSince, null);
    c.eq("(3) kickoffConfirmPending is null once the kickoff is accepted", first?.kickoffConfirmPending, null);
    const statusFirst = (await call("worker_status", { workerSessionId: w.id }));
    c.check("(4) worker_status carries the same neverCompletedTurn and contextTelemetry and a null ctxPct", statusFirst.neverCompletedTurn === true && statusFirst.contextTelemetry === true && statusFirst.ctxPct === null, JSON.stringify(statusFirst).slice(0, 300));
    c.eq("(4) worker_status reads midSessionModalSince null on the healthy worker", statusFirst.midSessionModalSince, null);

    const t2 = await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): queued behind the cap", body: "b" });
    const agent = await c.agent(p.id, c.uniq("dev"));
    const refused = await call("worker_spawn", { taskId: t2.json.id, agentId: agent.id, kickoffPrompt: "GO" });
    c.check("(setup) the second spawn is refused by the cap and queued", /concurrency cap/.test(refused.error ?? "") && !!refused.capQueued, JSON.stringify(refused).slice(0, 300));
    const placeholder = (await call("worker_list")).find((r) => r.processState === "cap-queued");
    c.check("(5) the cap-queued placeholder row is a bare intent with no session id", placeholder?.workerSessionId === null, JSON.stringify(placeholder)?.slice(0, 300));
    c.eq("(5) its contextTelemetry is null, never a silent false", placeholder?.contextTelemetry, null);
    c.eq("(5) its neverCompletedTurn is true: the intent never started", placeholder?.neverCompletedTurn, true);
    c.check("(5) its ctxInputTokens and ctxPct are null", placeholder?.ctxInputTokens === null && placeholder?.ctxPct === null, JSON.stringify(placeholder)?.slice(0, 300));

    await c.idle(w.id);
    const after = await rowOf(mgr, w.id);
    c.eq("(6) once the first turn ends the worker reads neverCompletedTurn false", after?.neverCompletedTurn, false);
    c.check("(6) while its context stays unmeasured: ctxInputTokens and ctxPct null, never 0 (a completed turn without a measurement is the anomaly the flag separates)", after?.ctxInputTokens === null && after?.ctxPct === null, JSON.stringify(after)?.slice(0, 300));
    const statusAfter = await call("worker_status", { workerSessionId: w.id });
    c.eq("(6) worker_status agrees: neverCompletedTurn false", statusAfter.neverCompletedTurn, false);
    c.eq("(6) and unconfirmedDeliveryMs is null with nothing outstanding", [after?.unconfirmedDeliveryMs, statusAfter.unconfirmedDeliveryMs], [null, null]);
    for (const x of (await call("worker_list")).filter((r) => r.processState === "live")) await call("worker_stop", { workerSessionId: x.workerSessionId });
  }),

  S("mcp-worker-list-last-engine-output-advances-with-output-and-freezes-when-the-worker-is-silent", "a live worker's lastEngineOutputAt is a number that advances when the engine prints again after a delivered message and stays frozen across reads while the worker is idle, it differs from lastActivity, and worker_status carries the same reading", ["worker_list", "worker_status", "worker_message"], async (c) => {
    const mgr = await c.manager();
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const w = await c.worker(mgr, { title: "feat(judge): liveness worker" });
    await c.idle(w.id);
    await waitFor(async () => { const a = (await rowOf(mgr, w.id))?.lastEngineOutputAt; await sleep(700); return a === (await rowOf(mgr, w.id))?.lastEngineOutputAt ? true : null; }, { what: "the engine's trailing output settled", timeoutMs: 12000 }).catch(() => null);
    const v1 = await rowOf(mgr, w.id);
    c.check("(1) lastEngineOutputAt is a number on a live worker", typeof v1?.lastEngineOutputAt === "number", JSON.stringify(v1?.lastEngineOutputAt));
    const status1 = await call("worker_status", { workerSessionId: w.id });
    c.eq("(2) worker_status carries the same reading", status1.lastEngineOutputAt, v1?.lastEngineOutputAt);
    c.check("(2) it is an epoch-ms number, lastActivity is the ISO text of the turn boundary", typeof v1?.lastActivity === "string" && v1.lastActivity !== String(v1.lastEngineOutputAt), JSON.stringify([v1?.lastActivity, v1?.lastEngineOutputAt]));
    await sleep(900);
    const v2 = await rowOf(mgr, w.id);
    c.eq("(3) with no further engine output the reading FREEZES across an idle second", v2?.lastEngineOutputAt, v1?.lastEngineOutputAt);
    c.check("(3) real time has clearly moved past the frozen reading", Date.now() - v2.lastEngineOutputAt >= 800, String(Date.now() - v2.lastEngineOutputAt));

    const sent = await call("worker_message", { workerSessionId: w.id, text: "FAKE:SLEEP 1500" });
    c.check("(setup) the message is accepted", !sent.error, JSON.stringify(sent).slice(0, 200));
    const v3 = await waitFor(async () => { const r = await rowOf(mgr, w.id); return r?.lastEngineOutputAt > v1.lastEngineOutputAt ? r : null; }, { what: "lastEngineOutputAt advances after the message", timeoutMs: 20000 }).catch(() => null);
    c.check("(4) the reading advances once the engine prints again", v3?.lastEngineOutputAt > v1.lastEngineOutputAt, JSON.stringify([v1.lastEngineOutputAt, v3?.lastEngineOutputAt]));
    await waitFor(async () => (await rowOf(mgr, w.id))?.busy === false, { what: "the message turn ends", timeoutMs: 30000 });
    await waitFor(async () => { const a = (await rowOf(mgr, w.id))?.lastEngineOutputAt; await sleep(700); return a === (await rowOf(mgr, w.id))?.lastEngineOutputAt ? true : null; }, { what: "the message turn's trailing output settled", timeoutMs: 12000 }).catch(() => null);
    const v4 = await rowOf(mgr, w.id);
    const v5 = await (async () => { await sleep(600); return rowOf(mgr, w.id); })();
    c.eq("(4) and freezes again once idle", v5?.lastEngineOutputAt, v4?.lastEngineOutputAt);
  }),

  own("mcp-worker-context-percent-follows-the-stored-tokens-and-model-and-the-report-carries-it-or-says-unknown", "after the judge stores a measured ctxInputTokens for two workers, worker_list and worker_status report ctxPct as the rounded share of the model's window (70 for 700000 on a 1M model, 75 for 150000 on the default 200k window), a worker with no measurement stays null, and each worker's own done report reaches the manager as a notification carrying ctx 70% or 75% with the token count or ctx unknown, with the same ctxInputTokens and ctxPct in the stored report event (null for the unmeasured worker)", ["worker_list", "worker_status", "worker_report", "events_search"], async (c) => {
    const mgr = await c.manager();
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const a = await c.worker(mgr, { title: "feat(judge): ctx a" });
    const b = await c.worker(mgr, { title: "feat(judge): ctx b" });
    const u = await c.worker(mgr, { title: "feat(judge): ctx unmeasured" });
    for (const w of [a, b, u]) await c.idle(w.id);
    await rebootManager(c, mgr, (db) => {
      db.prepare("UPDATE sessions SET ctx_input_tokens = 700000, model = 'claude-sonnet-5' WHERE id = ?").run(a.id);
      db.prepare("UPDATE sessions SET ctx_input_tokens = 150000, model = NULL WHERE id = ?").run(b.id);
    });
    const live = await waitFor(async () => { const rows = (await call("worker_list")).filter((r) => r.processState === "live"); return rows.length === 3 ? rows : null; }, { what: "all three workers live after the boot", timeoutMs: 60000 });
    const by = (id) => live.find((r) => r.workerSessionId === id);
    c.check("(1) the stored measurement is read back: 700000 tokens on a claude-sonnet-5 worker", by(a.id)?.ctxInputTokens === 700000 && by(a.id)?.model === "claude-sonnet-5", JSON.stringify(by(a.id))?.slice(0, 300));
    c.eq("(1) its ctxPct is 70, a 1M window", by(a.id)?.ctxPct, 70);
    c.eq("(2) 150000 tokens with no model reads ctxPct 75, the 200k default window", by(b.id)?.ctxPct, 75);
    c.check("(3) the unmeasured worker stays null on both fields, never 0", by(u.id)?.ctxInputTokens === null && by(u.id)?.ctxPct === null, JSON.stringify(by(u.id))?.slice(0, 300));
    c.eq("(4) worker_status agrees for the measured worker", (await call("worker_status", { workerSessionId: a.id })).ctxPct, 70);
    c.eq("(4) and for the unmeasured one it is null", (await call("worker_status", { workerSessionId: u.id })).ctxPct, null);

    const say = (w, label) => c.api.post(`/api/sessions/${w.id}/input`, { text: `FAKE:MCP loom-orchestration worker_report ${JSON.stringify({ status: "done", summary: label, noChanges: true })}` });
    for (const [w, label] of [[a, "DONE-CTX-A"], [b, "DONE-CTX-B"], [u, "DONE-CTX-U"]]) c.status(`(setup) the ${label} report is requested`, await say(w, label), 200);
    const framed = async (label) => waitFor(() => c.promptsOf(mgr.sess.id).find((t) => t.includes(label)) ?? null, { what: `the manager's notification of ${label}`, timeoutMs: 60000 }).catch((e) => { console.log("DBG mgr", JSON.stringify(c.promptsOf(mgr.sess.id).map((t) => t.slice(0, 160))), "worker a", JSON.stringify(c.promptsOf(a.id).map((t) => t.slice(0, 200)))); throw e; });
    const fa = await framed("DONE-CTX-A");
    c.check("(5) the measured worker's report reaches the manager with ctx 70% and the token count", fa.includes("| ctx: 70% (700000 tokens)"), fa.slice(0, 400));
    const fb = await framed("DONE-CTX-B");
    c.check("(5) the 150000-token report carries ctx 75%", fb.includes("| ctx: 75% (150000 tokens)"), fb.slice(0, 400));
    const fu = await framed("DONE-CTX-U");
    c.check("(6) the unmeasured worker's report says ctx unknown", fu.includes(" | ctx: unknown"), fu.slice(0, 400));
    c.check("(6) and never renders a 0% reading", !fu.includes("ctx: 0%"), fu.slice(0, 400));
    const detailOf = async (w) => (await waitFor(async () => { const r = (await call("events_search", { kind: ["worker_report"], taskId: w.task.id, limit: 10 })).events ?? []; return r.length ? r : null; }, { what: "the stored report event", timeoutMs: 30000 }))[0]?.detail;
    const da = await detailOf(a);
    c.check("(7) the stored report event carries ctxInputTokens 700000 and ctxPct 70", da?.ctxInputTokens === 700000 && da?.ctxPct === 70, JSON.stringify(da));
    const du = await detailOf(u);
    c.check("(7) the unmeasured worker's stored report carries present null ctxInputTokens and ctxPct, not omitted and not 0", du && "ctxInputTokens" in du && "ctxPct" in du && du.ctxInputTokens === null && du.ctxPct === null, JSON.stringify(du));
  }),

  own("mcp-worker-message-and-redirect-warn-of-a-heavy-context-at-or-above-the-ratio-and-never-below-or-unmeasured-or-disabled", "worker_message and worker_redirect answer a contextWarning naming the live percentage and advising a recycle exactly when the stored context is at or above the project's workerContextWarnRatio (60% exactly fires, 50% does not, an unmeasured worker does not, a ratio of 0 disables it), the warning rides a held message and a redirect that discards a queued one beside that redirect's own advisory, and an exhausted worker gets an exhaustion warning naming worker_recycle even with the ratio off", ["worker_message", "worker_redirect"], async (c) => {
    const p1 = await c.project(c.uniq("warn"), { config: { orchestration: { workerContextWarnRatio: 0.6, maxConcurrentWorkers: 8 } } });
    const p0 = await c.project(c.uniq("nowarn"), { config: { orchestration: { workerContextWarnRatio: 0, maxConcurrentWorkers: 8 } } });
    const m1 = await c.manager(p1);
    const m0 = await c.manager(p0);
    const w = {};
    for (const k of ["low", "edge", "high", "none", "busy"]) w[k] = await c.worker(m1, { title: `feat(judge): warn ${k}` });
    for (const k of ["off", "exhausted"]) w[k] = await c.worker(m0, { title: `feat(judge): warn ${k}` });
    for (const x of Object.values(w)) await c.idle(x.id);
    await rebootManager(c, m1, (db) => {
      const set = db.prepare("UPDATE sessions SET ctx_input_tokens = ?, model = NULL WHERE id = ?");
      set.run(100000, w.low.id); set.run(120000, w.edge.id); set.run(150000, w.high.id); set.run(150000, w.busy.id); set.run(190000, w.off.id);
      db.prepare("UPDATE sessions SET context_exhausted_at = ? WHERE id = ?").run(new Date().toISOString(), w.exhausted.id);
    });
    await waitFor(() => { const b = c.bootOf(m0.sess.id); return b && Object.values(b.mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)) ? b : null; }, { what: "the second manager's engine boot on the new port", timeoutMs: 60000 });
    m0.orch = c.mcp(m0.sess, "loom-orchestration");
    await m0.orch.init();
    const send = async (m, tool, id) => (await m.orch.call(tool, { workerSessionId: id, text: `ordinary ${tool}` })).data;
    const planted = { [w.low.id]: 100000, [w.edge.id]: 120000, [w.high.id]: 150000, [w.none.id]: null, [w.busy.id]: 150000 };
    for (const x of [w.low, w.edge, w.high, w.none, w.busy]) await waitFor(async () => { const r = await rowOf(m1, x.id); return r?.processState === "live" && r.ctxInputTokens === planted[x.id]; }, { what: `worker ${x.id} live with its stored context reading`, timeoutMs: 60000 });

    const lowMsg = await send(m1, "worker_message", w.low.id);
    c.check("(setup) the 50% worker accepts the message", !lowMsg.error && typeof lowMsg.msgId === "string", JSON.stringify(lowMsg));
    c.eq("(1) below the ratio no contextWarning rides the message", lowMsg.contextWarning, undefined);
    c.eq("(1) nor the redirect", (await send(m1, "worker_redirect", w.low.id)).contextWarning, undefined);
    const edgeMsg = await send(m1, "worker_message", w.edge.id);
    c.check("(2) exactly at the ratio the warning fires and names 60%", typeof edgeMsg.contextWarning === "string" && edgeMsg.contextWarning.includes("60%"), JSON.stringify(edgeMsg));
    const highMsg = await send(m1, "worker_message", w.high.id);
    c.check("(3) above the ratio it names 75% and advises a recycle", typeof highMsg.contextWarning === "string" && highMsg.contextWarning.includes("75%") && /recycle/i.test(highMsg.contextWarning), JSON.stringify(highMsg));
    const highRed = await send(m1, "worker_redirect", w.high.id);
    c.check("(3) the redirect carries the same 75% warning", typeof highRed.contextWarning === "string" && highRed.contextWarning.includes("75%"), JSON.stringify(highRed));
    const noneMsg = await send(m1, "worker_message", w.none.id);
    c.eq("(4) an unmeasured worker gets no warning, it is not read as 0 or as full", noneMsg.contextWarning, undefined);
    c.eq("(4) nor on a redirect", (await send(m1, "worker_redirect", w.none.id)).contextWarning, undefined);
    c.eq("(5) a ratio of 0 disables the advisory even at 95% occupancy", (await send(m0, "worker_message", w.off.id)).contextWarning, undefined);
    c.eq("(5) and on the redirect", (await send(m0, "worker_redirect", w.off.id)).contextWarning, undefined);

    c.status("(setup) the 75% worker takes a long turn", await c.api.post(`/api/sessions/${w.busy.id}/input`, { text: "FAKE:SLEEP 25000" }), 200);
    await waitFor(async () => (await rowOf(m1, w.busy.id))?.busy === true, { what: "the long turn is running", timeoutMs: 20000 });
    const held = await send(m1, "worker_message", w.busy.id);
    c.check("(6) a message held behind the busy turn is queued", held.delivered === false && held.deliveryState === "queued", JSON.stringify(held));
    c.check("(6) it still carries the 75% warning", typeof held.contextWarning === "string" && held.contextWarning.includes("75%"), JSON.stringify(held));
    c.eq("(6) and none of the held-too-long advisory (the gates are independent)", held.advisory, undefined);
    const redirected = await send(m1, "worker_redirect", w.busy.id);
    c.eq("(7) the redirect discards the one queued message", redirected.discarded, 1);
    c.check("(7) it carries its own discard advisory", typeof redirected.advisory === "string" && redirected.advisory.includes("1 queued message"), JSON.stringify(redirected));
    c.check("(7) and the context warning beside it", typeof redirected.contextWarning === "string" && redirected.contextWarning.includes("75%"), JSON.stringify(redirected));

    const exhausted = await send(m0, "worker_message", w.exhausted.id);
    c.check("(8) an exhausted worker's warning names exhaustion and no percentage", typeof exhausted.contextWarning === "string" && /exhaust/i.test(exhausted.contextWarning) && !exhausted.contextWarning.includes("%"), JSON.stringify(exhausted));
    c.check("(8) and advises worker_recycle", typeof exhausted.contextWarning === "string" && exhausted.contextWarning.includes("worker_recycle"), JSON.stringify(exhausted));
  }),

  S("mcp-worker-list-counts-the-other-sessions-sharing-a-worktree-path-and-reads-zero-when-nothing-does", "after a worker is stopped and the same card is spawned again onto the same worktree path, worker_list and worker_status read worktreePathAliases 1 on the new worker (a plain re-spawn is not a recycle: gen 0 and no recycledFrom), a worker alone on its path reads a measured 0, and the stopped worker's own row reads 1 too", ["worker_list", "worker_status", "worker_spawn", "worker_stop"], async (c) => {
    const mgr = await c.manager();
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const agent = await c.agent(mgr.p.id, c.uniq("dev"));
    const task = async (title) => (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title, body: "b" })).json;
    const spawn = async (t) => (await call("worker_spawn", { agentId: agent.id, taskId: t.id, kickoffPrompt: "GO" }));
    const solo = await spawn(await task("feat(judge): alone on its path"));
    const t = await task("feat(judge): respawned");
    const first = await spawn(t);
    c.check("(setup) both spawns succeed", typeof solo.workerSessionId === "string" && typeof first.workerSessionId === "string", JSON.stringify([solo, first]).slice(0, 300));
    c.check("(1) a worker alone on its path reads a measured zero, not null", (await rowOf(mgr, solo.workerSessionId))?.worktreePathAliases === 0, JSON.stringify((await rowOf(mgr, solo.workerSessionId))?.worktreePathAliases));
    c.eq("(1) the first worker of the respawned card reads 0 too", (await rowOf(mgr, first.workerSessionId))?.worktreePathAliases, 0);
    await call("worker_stop", { workerSessionId: first.workerSessionId });
    await waitFor(async () => (await c.sessionRow(first.workerSessionId))?.processState !== "live", { what: "the first worker stopped", timeoutMs: 40000 });
    const second = await spawn(t);
    c.check("(setup) the respawn lands a second session on the same worktree path", typeof second.workerSessionId === "string" && second.workerSessionId !== first.workerSessionId && second.worktreePath === first.worktreePath, JSON.stringify(second).slice(0, 300));
    const secondRow = await rowOf(mgr, second.workerSessionId);
    c.check("(2) the respawn is not a recycle chain: gen 0 and no recycledFrom", (await c.sessionRow(second.workerSessionId))?.gen === 0 && !(await c.sessionRow(second.workerSessionId))?.recycledFrom, JSON.stringify(await c.sessionRow(second.workerSessionId))?.slice(0, 200));
    c.eq("(2) it reads worktreePathAliases 1: one other session shares its exact path", secondRow?.worktreePathAliases, 1);
    c.eq("(2) worker_status reads the same count", (await call("worker_status", { workerSessionId: second.workerSessionId })).worktreePathAliases, 1);
    c.eq("(2) the stopped worker's own row counts the new one: symmetric", (await call("worker_status", { workerSessionId: first.workerSessionId })).worktreePathAliases, 1);
    c.eq("(3) the worker alone on its own path still reads 0", (await rowOf(mgr, solo.workerSessionId))?.worktreePathAliases, 0);
    for (const x of (await call("worker_list")).filter((r) => r.processState === "live")) await call("worker_stop", { workerSessionId: x.workerSessionId });
  }),

  S("mcp-fields-projection-keeps-exactly-the-asked-keys-on-events-and-requests-and-ignores-an-unknown-name-and-never-adds-an-id", "events_search and requests_list return the full rows by default, and with a fields list their rows carry exactly the named keys (the totals and paging stay untouched), an unknown field name is silently dropped and the id key is never added on its own", ["events_search", "requests_list", "question_ask", "platform_escalate"], async (c) => {
    const mgr = await c.manager();
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const esc = await call("platform_escalate", { title: "projection probe", detail: "d", severity: "low" });
    const ask = await call("question_ask", { title: "Ship it?", body: "gate green", options: ["yes", "no"], recommendation: "yes" });
    c.check("(setup) an escalation event and a request exist", !!esc.taskId && !!ask.questionId, JSON.stringify([esc, ask]).slice(0, 300));

    const ev = await call("events_search", { kind: ["platform_escalate"] });
    c.check("(1) the default events read carries taskId, taskTitle, loomSessionId and detail", ev.total === 1 && ev.events.length === 1 && ev.events[0].taskId === esc.taskId && typeof ev.events[0].taskTitle === "string" && typeof ev.events[0].loomSessionId === "string" && "detail" in ev.events[0], JSON.stringify(ev).slice(0, 400));
    const evP = await call("events_search", { kind: ["platform_escalate"], fields: ["kind", "ts"] });
    c.check("(2) a projection leaves total, returned and nextOffset untouched", evP.total === 1 && evP.returned === 1 && evP.nextOffset === null, JSON.stringify(evP).slice(0, 300));
    c.eq("(2) the event keys are exactly the two asked for", Object.keys(evP.events[0]).sort(), ["kind", "ts"]);
    c.eq("(2) and the value is the real one", evP.events[0].kind, "platform_escalate");
    const evT = await call("events_search", { kind: ["platform_escalate"], fields: ["kind", "thisFieldDoesNotExist"] });
    c.eq("(3) an unknown field name is silently ignored: only the real key remains", Object.keys(evT.events[0]), ["kind"]);
    c.check("(4) the id is not added on its own", !("id" in (await call("events_search", { kind: ["platform_escalate"], fields: ["kind"] })).events[0]), "");

    const rq = await call("requests_list");
    c.check("(5) the default requests read carries type, state, createdAt and agentId", rq.total === 1 && rq.items.length === 1 && rq.items[0].type === "decision" && rq.items[0].state === "pending" && typeof rq.items[0].createdAt === "string" && "agentId" in rq.items[0], JSON.stringify(rq).slice(0, 400));
    const rqP = await call("requests_list", { fields: ["id", "title"] });
    c.check("(6) a projection leaves total and hasMore untouched", rqP.total === 1 && rqP.hasMore === false, JSON.stringify(rqP).slice(0, 300));
    c.eq("(6) the request keys are exactly the two asked for", Object.keys(rqP.items[0]).sort(), ["id", "title"]);
    c.eq("(6) and the title is the real one", rqP.items[0].title, "Ship it?");
    const rqT = await call("requests_list", { fields: ["title", "thisFieldDoesNotExist"] });
    c.eq("(7) an unknown field name is silently ignored on requests too", Object.keys(rqT.items[0]), ["title"]);
    c.check("(8) the id is not added on its own for requests either", !("id" in (await call("requests_list", { fields: ["title"] })).items[0]), "");
  }),

  S("mcp-worker-list-flags-a-worker-that-exited-without-a-report-and-clears-it-for-an-intended-stop-a-no-op-retire-or-a-moved-card", "a worker whose engine exits without ever reporting stays in worker_list with archivedWithoutReport true (and worker_status agrees) while its card is still in progress, moving the card to review clears it, while a worker the manager stopped and a worker that reported noChanges and auto-retired are never flagged and worker_status reads archivedWithoutReport false for them", ["worker_list", "worker_status", "worker_stop"], async (c) => {
    const p = await c.project(c.uniq("arch"), { config: { orchestration: { crashRecoveryMaxAttempts: 0, maxConcurrentWorkers: 6 } } });
    const mgr = await c.manager(p);
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const gone = (id) => waitFor(async () => { try { return (await c.sessionRow(id))?.processState !== "live"; } catch { return null; } }, { what: `worker ${id} no longer live`, timeoutMs: 30000 }).catch(() => false);
    const strand = await c.worker(mgr, { title: "feat(judge): strands" });
    const moved = await c.worker(mgr, { title: "feat(judge): moved on" });
    const stopped = await c.worker(mgr, { title: "feat(judge): stopped" });
    const retired = await c.worker(mgr, { title: "feat(judge): no-op retire" });
    for (const x of [strand, moved, stopped, retired]) await c.idle(x.id);
    c.status("(setup) the strand worker's engine exits with no report", await c.api.post(`/api/sessions/${strand.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    c.status("(setup) the second worker's engine exits with no report", await c.api.post(`/api/sessions/${moved.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    await gone(strand.id); await gone(moved.id);
    const flagged = await waitFor(async () => { const r = (await call("worker_list")).find((x) => x.workerSessionId === strand.id); return r?.archivedWithoutReport === true ? r : null; }, { what: "the stranded worker is flagged", timeoutMs: 20000 }).catch(() => null);
    c.check("(1) worker_list keeps the stranded worker visible with archivedWithoutReport true and its task", flagged?.archivedWithoutReport === true && flagged.taskId === strand.task.id && flagged.processState !== "live", JSON.stringify(flagged)?.slice(0, 300));
    c.eq("(1) worker_status says the same", (await call("worker_status", { workerSessionId: strand.id })).archivedWithoutReport, true);
    const liveRows = (await call("worker_list")).filter((x) => x.processState === "live");
    c.check("(1) the two live workers read false", liveRows.length === 2 && liveRows.every((x) => x.archivedWithoutReport === false), JSON.stringify(liveRows.map((x) => x.archivedWithoutReport)));

    c.eq("(2) before its card moves the second stranded worker is flagged too", (await call("worker_list")).find((x) => x.workerSessionId === moved.id)?.archivedWithoutReport, true);
    c.status("(setup) the second worker's card moves to review", await c.api.post(`/api/tasks/${moved.task.id}`, { columnKey: "review" }), 200);
    const placeholder = (id) => waitFor(async () => (await call("worker_list")).find((x) => x.workerSessionId === id && x.processState === "dangling") ?? null, { what: `worker ${id} listed as a dangling placeholder`, timeoutMs: 15000 }).catch(() => null);
    const movedRow = await placeholder(moved.id);
    c.check("(2) once the card left the active lane the worker is listed only as the dangling placeholder of its branch, unflagged", movedRow?.archivedWithoutReport === false, JSON.stringify(movedRow));
    c.eq("(2) and its real session row is archived out of the live session list", await c.sessionRow(moved.id), undefined);
    c.eq("(2) and worker_status reads false", (await call("worker_status", { workerSessionId: moved.id })).archivedWithoutReport, false);

    const stop = await call("worker_stop", { workerSessionId: stopped.id });
    c.check("(setup) the manager stops the third worker", !stop.error, JSON.stringify(stop));
    await gone(stopped.id);
    const dangling = await waitFor(async () => (await call("worker_list")).find((x) => x.workerSessionId === stopped.id && x.processState === "dangling") ?? null, { what: "the stopped worker's dangling placeholder", timeoutMs: 15000 }).catch(() => null);
    c.eq("(3) worker_status reads false", (await call("worker_status", { workerSessionId: stopped.id })).archivedWithoutReport, false);
    c.check("(3) an intended stop is listed as the dangling placeholder of its branch, never flagged as stranded", dangling?.processState === "dangling" && dangling.archivedWithoutReport === false, JSON.stringify(dangling));
    c.eq("(3) and its real session row is archived out of the live session list", await c.sessionRow(stopped.id), undefined);

    c.status("(setup) the fourth worker reports done with noChanges", await c.api.post(`/api/sessions/${retired.id}/input`, { text: `FAKE:MCP loom-orchestration worker_report ${JSON.stringify({ status: "done", summary: "nothing to change", noChanges: true })}` }), 200);
    await gone(retired.id);
    const retiredRow = await placeholder(retired.id);
    c.check("(4) a worker that reported noChanges and auto-retired is listed only as the dangling placeholder of its branch, unflagged", retiredRow?.archivedWithoutReport === false, JSON.stringify(retiredRow));
    c.eq("(4) and its real session row is archived out of the live session list", await c.sessionRow(retired.id), undefined);
    c.eq("(4) and worker_status reads archivedWithoutReport false: no false alarm on the healthy path", (await call("worker_status", { workerSessionId: retired.id })).archivedWithoutReport, false);
  }),
];
