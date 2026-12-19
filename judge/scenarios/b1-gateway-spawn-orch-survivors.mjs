// Checks for the gateway, spawn and orchestration mutants the independent set left alive: i42 (the SessionStart hook post is acknowledged but never delivered) and i51 (one project's share of the gate cap rounds down).
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own, S } from "../lib/runner.mjs";

const HOLD = `node -e "const f=require('fs');setInterval(()=>{if(f.existsSync('release.txt'))process.exit(0)},100);setTimeout(()=>process.exit(1),150000)"`;
const soon = (fn, what, timeoutMs = 25000) => waitFor(fn, { what, timeoutMs }).catch(() => null);

export default [
  S("hook-session-start-reaches-the-session-that-the-engine-fired-it-for", "a session whose engine fires its SessionStart hook has the engine's own session id captured and reaches ready, so the hook post was delivered to the session and not merely acknowledged", ["POST /internal/hook"], async (c) => {
    const p = await c.project();
    const sess = await c.startSession((await c.agent(p.id)).id);
    const engineId = sess.boot().engineSessionId;
    c.check("(setup) the fake engine booted with an engine session id of its own", typeof engineId === "string" && engineId.length > 0, JSON.stringify(sess.boot()).slice(0, 300));
    const row = await soon(async () => { const s = await c.sessionRow(sess.id); return s?.engineSessionId && s.reachedReadyAt ? s : null; }, `session ${sess.id} captured and ready`);
    c.check("the session captured an engine session id and reached ready after its SessionStart hook", !!row, JSON.stringify(await c.sessionRow(sess.id)).slice(0, 400));
    c.eq("the captured engine session id is the one the engine fired the hook with", row?.engineSessionId, engineId);
  }),

  own("orch-gate-cap-three-lets-each-of-two-contending-projects-hold-two-slots", "with the gate cap at 3 and a queued waiter from another project, a project holding one slot is admitted to a second the moment a slot frees, because one project's share is the cap halved and rounded up", ["run_gate (cap)", "GET /api/gates/active"], async (c) => {
    c.status("a gate cap of three", await c.api.patch("/api/platform/config", { maxConcurrentGates: 3 }), 200);
    const mgrA = await c.manager();
    const mgrB = await c.manager();
    for (const m of [mgrA, mgrB]) c.status("a gate command that holds until its worktree has a release file", await c.api.patch(`/api/projects/${m.p.id}/config`, { orchestration: { gateCommand: HOLD, mergeGate: "on" } }), 200);
    const ready = async (mgr, n) => {
      const w = await c.worker(mgr, { title: `feat(judge): share ${n}` });
      await c.idle(w.id);
      c.commitIn(w.worktreePath, `share${n}.txt`, `${n}\n`, `feat(judge): share ${n}`);
      return { w, wm: await w.mcp(), pending: null };
    };
    const [b1, b2, b3] = [await ready(mgrB, "b1"), await ready(mgrB, "b2"), await ready(mgrB, "b3")];
    const [a1, a2] = [await ready(mgrA, "a1"), await ready(mgrA, "a2")];
    const release = async (x) => fs.writeFileSync(path.join(x.w.worktreePath, "release.txt"), "go\n");
    c.onDone(async () => { for (const x of [b1, b2, b3, a1, a2]) await release(x); await Promise.all([b1, b2, b3, a1, a2].map((x) => x.pending?.catch(() => null))); });
    const entries = async () => (await c.api.get("/api/gates/active")).json.gates;
    const view = async () => (await entries()).map((e) => [e.projectId === mgrA.p.id ? "A" : "B", e.phase, e.sessionId]);
    const holders = async (project, phase) => (await view()).filter(([p, ph]) => p === project && ph === phase).length;
    const fire = async (x, want) => {
      x.pending = x.wm.call("run_gate", {});
      x.pending.catch(() => null);
      await soon(async () => (await entries()).some((e) => e.sessionId === x.w.id && e.phase === want), `${x.w.id} ${want}`);
    };

    await fire(b1, "running");
    await fire(b2, "running");
    await fire(a1, "running");
    c.eq("(setup) three gates hold the three slots, two of them project B's", [await holders("A", "running"), await holders("B", "running")], [1, 2]);
    await fire(a2, "queued");
    await fire(b3, "queued");
    c.eq("(setup) project A's second gate and project B's third wait, in that order", (await entries()).filter((e) => e.phase === "queued").sort((x, y) => x.queuePosition - y.queuePosition).map((e) => e.sessionId), [a2.w.id, b3.w.id]);

    const held = (x) => entries().then((es) => es.some((e) => e.sessionId === x.w.id && e.phase === "running"));
    c.eq("(setup) immediately before the release, the same three gates still hold the slots, so none ended by its own timeout", [await held(b1), await held(b2), await held(a1)], [true, true, true]);
    await release(b1);
    const admitted = await soon(async () => (await entries()).some((e) => e.sessionId === a2.w.id && e.phase === "running"), "project A's second gate admitted", 15000);
    c.check("when a slot frees, project A's second gate is admitted ahead of project B's third", !!admitted, JSON.stringify(await view()));
    c.eq("so project A holds two slots, project B one, and B's third gate still waits", [await holders("A", "running"), await holders("B", "running"), await holders("B", "queued")], [2, 1, 1]);
  }),
];
