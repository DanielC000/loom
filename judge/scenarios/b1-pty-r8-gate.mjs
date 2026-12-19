// B1 pty round 8, the completion note of a worker's own run_gate (TS test worker-run-gate-completion-nudge): a gate that outlives the 12 s synchronous wait answers pending with an op id and its verdict comes later as one note to the worker, a gate that settles inside the wait gets none.
// The gate command sleeps then exits; each case has its own worker (a re-call within the retention window of a settled gate is answered from the retained verdict), the project's gateCommand is set before each run and the daemon admits one gate at a time.
// A timeout is the daemon's own kill at gateCommandTimeoutMs (the extension of a quiet gate is off).
import { waitFor } from "../lib/client.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const DONE = "[loom:gate-done]";
const FAILED = "[loom:gate-failed]";
const SLOW_MS = 14000;
const exitAfter = (ms, code) => `node -e "setTimeout(()=>process.exit(${code}),${ms})"`;
const clean = (n) => n.split("[loom:mint-time]")[0].trim();
const gateNotes = (c, id) => [...notesOf(c.promptsOf(id), DONE), ...notesOf(c.promptsOf(id), FAILED)].map(clean);

export default [
  S("pty-worker-run-gate-that-outlasts-the-synchronous-wait-draws-one-completion-note-naming-its-op-and-one-that-settles-inside-it-draws-none", "a worker's run_gate that outlives the synchronous wait answers pending with an op id and then draws exactly one gate-done note when it passes, one gate-failed note naming a failed build when it exits non-zero, one gate-failed note naming a timeout when the daemon kills it, each carrying that op id, while a gate that passes inside the wait answers its verdict and draws no note", ["run_gate", "PATCH /api/projects/:id/config"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) the project may hold the four workers at once", await setCfg(c, mgr.p, { maxConcurrentWorkers: 6 }), 200);
    const gate = async (title, cfg) => {
      const w = await c.worker(mgr, { title });
      await c.idle(w.id);
      c.status("(setup) the project's gate is set", await setCfg(c, mgr.p, cfg), 200);
      return { w, run: (await (await w.mcp()).call("run_gate", {})).data };
    };
    const slow = async (title, cfg, tag) => {
      const { w, run } = await gate(title, cfg);
      c.check("(setup) the gate does not answer a verdict inside the wait and returns an op id", typeof run.opId === "string" && run.passed === undefined && run.status === "pending", JSON.stringify(run).slice(0, 300));
      const note = await waitFor(() => notesOf(c.promptsOf(w.id), tag).map(clean).find((n) => n.includes(run.opId)), { what: `the ${tag} note naming op ${run.opId} reaching the worker`, timeoutMs: 90000 }).catch(() => "");
      await afterQueued(c, w.id);
      return { w, run, note, count: gateNotes(c, w.id).length };
    };

    const pass = await slow("feat(judge): gate that passes after the wait", { gateCommand: exitAfter(SLOW_MS, 0) }, DONE);
    c.eq("(pass) the worker got one note, a gate-done naming the op id and that the gate passed", [pass.count, pass.note.startsWith(`${DONE} op ${pass.run.opId} — gate passed`)], [1, true]);
    const fail = await slow("feat(judge): gate that fails after the wait", { gateCommand: exitAfter(SLOW_MS, 1) }, FAILED);
    c.eq("(fail) the worker got one note, a gate-failed naming the op id and the failed build", [fail.count, fail.note.startsWith(`${FAILED} op ${fail.run.opId} — build gate failed`)], [1, true]);
    const timeout = await slow("feat(judge): gate that times out after the wait", { gateCommand: `node -e "setInterval(()=>{},1000)"`, gateCommandTimeoutMs: 15000 }, FAILED);
    c.eq("(timeout) the worker got one note, a gate-failed naming the op id and the timeout", [timeout.count, timeout.note.startsWith(`${FAILED} op ${timeout.run.opId} — `), timeout.note.includes("gate timed out")], [1, true, true]);
    c.check("(setup) the three ops are three different ops", new Set([pass.run.opId, fail.run.opId, timeout.run.opId]).size === 3);

    await afterQueued(c, mgr.sess.id);
    c.eq("the manager was told none of the three slow gates' results: each note went to the worker that ran the gate", gateNotes(c, mgr.sess.id).length, 0);
    const quick = await gate("feat(judge): gate that passes inside the wait", { gateCommand: exitAfter(0, 0), gateCommandTimeoutMs: 600000 });
    await afterQueued(c, quick.w.id);
    c.eq("(fast) a gate that passes inside the wait answers its verdict at once and the worker got no note", [quick.run.passed, gateNotes(c, quick.w.id).length], [true, 0]);
  }, { own: true, env: { LOOM_GATE_TIMEOUT_EXTEND_ENABLED: "0" } }),
];
