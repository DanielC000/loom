// Seeded state-machine sequences over the gate queue, in a fixed round plan whose worker assignment, gate colours and
// choices come from the seed alone:
//   A  cap+1 worker run_gates at once on an empty queue; the op beyond the cap is queued, so it is cancelled strictly;
//   .  a directed re-fire inside the retain window must be answered with the earlier op (the accepted TS replay, finding F6);
//   C  after the window, a fresh run_gate runs for real, then the manager confirms that worker's merge: the merge reuses the
//      self-check (no second gate, no new gate_history row);
//   D  a merge confirm and a worker run_gate race for the cap, the run is cancelled (running or queued), and the merge must
//      land exactly when its branch is green.
// Every round drains and the retain window is waited out before the next, so no fire is ever answered by a replay except
// the directed one and the command list of a seed is the same on every run. A fire that is replayed anywhere else is red.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { waitFor } from "../lib/client.mjs";
import { Run, rng, seedsFor } from "../lib/sequence.mjs";
import { own } from "../lib/runner.mjs";
import { soloCallUntilSettled, soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const SEEDS = [20261122, 20261123];
const WORKERS = 3;
const KINDS = ["fire", "cancel-queued", "cancel", "drain", "replay", "wait", "merge-reuse", "merge"];
const GATE = `node -e "setTimeout(()=>process.exit(require('fs').existsSync('judge-red.txt')?3:0),2500)"`;
const SETTLE_MS = 60000;
// run_gate re-serves a worker's settled result for 5 s (finding F6); waiting longer makes a fresh fire a real op.
const RETAIN_WAIT_MS = 6500;

const LISTS = ["running", "queued", "repoGuardOnly", "squashing", "waitingOnSelfCheck"];
const idsOf = (q) => LISTS.flatMap((k) => (q[k] ?? []).map((o) => o.opId));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

async function gates(seed, c) {
  const run = new Run(c, "seq-gate-queue", "gates", seed);
  const g = rng(seed);
  const cap = 1 + (seed % 2);
  c.check(`gates seed ${seed}: the platform gate cap is set to ${cap}`, (await c.api.patch("/api/platform/config", { maxConcurrentGates: cap })).status === 200, "patch");
  const mgr = await c.manager();
  const obs = c.mcp(mgr.sess, "loom-orchestration");
  await obs.init();
  await c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: { gateCommand: GATE, mergeGate: "on" } });
  const repo = mgr.p.repoPath;
  if (!repo) throw new Error("the project record carries no repoPath");
  const ws = [];
  for (let i = 0; i < WORKERS; i++) {
    const w = await c.worker(mgr, { title: `feat(judge): gate seq ${seed}-${i}` });
    await c.idle(w.id);
    const red = i > 0 && g.chance(0.4);
    c.commitIn(w.worktreePath, `f${i}.txt`, `${i}\n`, `feat(judge): gate seq ${seed}-${i}`);
    if (red) c.commitIn(w.worktreePath, "judge-red.txt", "red\n", `feat(judge): gate seq red ${seed}-${i}`);
    ws.push({ i, w, m: await w.mcp(), m2: await w.mcp(), red, merged: false, commits: 0 });
  }
  const ops = [];
  const queue = async () => (await obs.call("gate_queue", {})).data;
  const history = async () => (await obs.call("gate_history", {})).data.items;
  const commitNew = (x) => c.commitIn(x.w.worktreePath, `n${++x.commits}.txt`, `${x.commits}\n`, `feat(judge): gate seq ${seed}-${x.i} commit ${x.commits}`);
  const landed = () => Number(git(repo, "rev-list", "--count", "HEAD"));

  /** The queue invariants, read at fixed points of the plan only. */
  const sample = async () => {
    const q = await queue();
    run.inv("running ops never exceed the cap", q.running.length <= cap && q.cap === cap, { cap: q.cap, running: q.running.length });
    run.inv("the counts match the lists", q.activeCount === q.running.length && q.queuedCount === q.queued.length, { a: q.activeCount, r: q.running.length, qc: q.queuedCount, q: q.queued.length });
    const pos = (id) => ops.findIndex((o) => o.opId === id);
    const newestRunning = Math.max(-1, ...q.running.map((o) => pos(o.opId)));
    const oldestQueued = Math.min(Infinity, ...q.queued.map((o) => pos(o.opId)));
    run.inv("arrival order: every queued op arrived after every running op", oldestQueued === Infinity || newestRunning === -1 || oldestQueued > newestRunning, { running: q.running.map((o) => pos(o.opId)), queued: q.queued.map((o) => pos(o.opId)) });
    return q;
  };

  /** Fire and wait until the op shows in the queue; no answer without an op is allowed here. */
  const track = async (kind, worker, fire) => {
    const before = new Set(idsOf(await queue()));
    const promise = fire();
    promise.catch(() => null);
    let answered = null;
    promise.then((r) => { answered = r; }, () => null);
    const q = await waitFor(async () => { const cur = await queue(); return answered || idsOf(cur).some((id) => !before.has(id) && !ops.some((o) => o.opId === id)) ? cur : null; }, { what: `${kind} op of worker ${worker.i} appears in the queue`, timeoutMs: 20000 });
    const entry = LISTS.flatMap((k) => q[k] ?? []).find((o) => !before.has(o.opId) && !ops.some((x) => x.opId === o.opId));
    run.inv(`a ${kind} outside the retain window queues a new op and is never answered from an earlier one`, !!entry, { answered: answered && answered.data, known: ops.map((o) => [o.opId.slice(0, 6), o.worker.i, o.kind]) });
    if (!entry) return null;
    run.inv(`a ${kind} op is attributed to the firing worker's card`, entry.taskId === worker.w.task.id, entry);
    const op = { opId: entry.opId, kind, worker, cancelAnswer: null, promise, expect: worker.red ? "reject" : "pass", list: LISTS.find((k) => (q[k] ?? []).some((o) => o.opId === entry.opId)) };
    ops.push(op);
    await sample();
    return op;
  };

  /** Poll until every op settles; the checks are folded into one invariant per drain so their counts do not depend on timing. */
  const drain = async (fired) => {
    run.step(`wait for ${fired.length} ops to settle`, "drain");
    let maxRunning = 0;
    let orderOk = true;
    await waitFor(async () => {
      const q = await queue();
      maxRunning = Math.max(maxRunning, q.running.length);
      const pos = (id) => ops.findIndex((o) => o.opId === id);
      const newestRunning = Math.max(-1, ...q.running.map((o) => pos(o.opId)));
      if (q.queued.some((o) => pos(o.opId) >= 0 && pos(o.opId) < newestRunning)) orderOk = false;
      return idsOf(q).every((id) => !fired.some((o) => o.opId === id));
    }, { what: "every op of the round settles", timeoutMs: SETTLE_MS, intervalMs: 250 });
    run.inv("while the round drained, running ops never exceeded the cap and queued ops never overtook running ones", maxRunning <= cap && orderOk, { maxRunning, cap, orderOk });
    return Promise.all(fired.map((o) => o.promise.catch(() => null)));
  };
  const waitOutRetainWindow = async () => { run.step(`wait ${RETAIN_WAIT_MS} ms so no worker's settled gate is re-served`, "wait"); await sleep(RETAIN_WAIT_MS); };

  await sample();
  const [w0, ...others] = ws;

  // A: cap+1 fires on an empty queue; the one beyond the cap is queued and cancelled strictly.
  const order = [w0, ...g.shuffle(others)].slice(0, cap + 1);
  const roundA = [];
  for (const [k, x] of order.entries()) {
    run.step(`run_gate from worker ${x.i} (${x.red ? "red" : "green"}) on a new commit`, "fire");
    commitNew(x);
    const op = await track("run", x, () => x.m.call("run_gate", {}));
    if (!op) continue;
    roundA.push(op);
    if (k >= cap) {
      run.inv("an op beyond the cap waits in the queue", op.list === "queued", op);
      run.step(`cancel the queued run op of worker ${x.i}`, "cancel-queued");
      const a = (await x.m2.call("gate_cancel", { opId: op.opId })).data;
      run.inv("cancelling an op that is still queued answers cancelled for the queued phase", a?.outcome === "cancelled" && a.phase === "queued", a);
      op.cancelAnswer = a?.outcome;
      op.expect = "cancelled";
    }
  }
  const resultsA = await drain(roundA);
  const op0 = roundA[0];

  // The directed replay: a run_gate on a NEW commit inside the retain window is answered with the earlier op and its head.
  run.step("re-fire worker 0's run_gate on a new commit inside the retain window", "replay");
  commitNew(w0);
  const validated = resultsA[0]?.data?.validatedHead ?? (await w0.m2.call("gate_status", { opId: op0.opId })).data?.validatedHead;
  const again = (await w0.m.call("run_gate", {})).data;
  const headNow = git(w0.w.worktreePath, "rev-parse", "HEAD");
  run.inv("a re-fire inside the retain window is answered with the earlier op and the head it validated, not the new commit", again?.opId === op0.opId && again.validatedHead === validated && validated !== headNow, { again: again && [again.opId, again.validatedHead], earlier: [op0.opId, validated], head: headNow });
  await waitOutRetainWindow();

  // C: a real run for worker 0, then its merge reuses that self-check.
  run.step("run_gate from worker 0 (green) after the window", "fire");
  const opC = await track("run", w0, () => w0.m.call("run_gate", {}));
  if (opC) {
    await drain([opC]);
    run.step("confirm worker 0's merge after its own green run_gate", "merge-reuse");
    const rowsBefore = (await history()).filter((h) => h.sessionId === w0.w.id).length;
    const mainBefore = landed();
    await w0.m.call("worker_report", { status: "done", summary: "s" });
    await mgr.orch.call("worker_merge", { workerSessionId: w0.w.id });
    const res = (await soloVerdictOfOp(c.api, w0.w.id));
    w0.merged = true;
    run.inv("the merge of a branch whose head just passed its own run_gate reports the self-check it reused and ran no gate", res?.merged === true && res.gateRan === false && res.reusedOpId === opC.opId, res);
    const rowsAfter = (await history()).filter((h) => h.sessionId === w0.w.id);
    const reuseRow = rowsAfter.find((h) => h.gateType === "merge");
    run.inv("that merge adds exactly one gate_history row, a merge row that records no gate run, and lands one commit", rowsAfter.length === rowsBefore + 1 && reuseRow?.outcome === "pass" && reuseRow.gateRan === false && landed() === mainBefore + 1, { rowsBefore, mainBefore, reuseRow: reuseRow && { ...reuseRow, output: undefined } });
  }

  // D: a merge and a run race for the cap; the run is cancelled whatever phase it is in.
  const [mw, rw] = g.shuffle(others);
  const roundD = [];
  const mainBeforeD = landed();
  run.step(`confirm the merge of worker ${mw.i} (${mw.red ? "red" : "green"}) on a new commit`, "merge");
  commitNew(mw);
  await mw.m.call("worker_report", { status: "done", summary: "s" });
  await mgr.orch.call("worker_merge", { workerSessionId: mw.w.id });
  mw.merged = true;
  const mergeOp = await track("merge", mw, () => soloCallUntilSettled(mgr.orch, { workerSessionId: mw.w.id }));
  if (mergeOp) roundD.push(mergeOp);
  run.step(`run_gate from worker ${rw.i} (${rw.red ? "red" : "green"}) on a new commit`, "fire");
  commitNew(rw);
  const runOp = await track("run", rw, () => rw.m.call("run_gate", {}));
  if (runOp) {
    roundD.push(runOp);
    run.step(`cancel worker ${rw.i}'s run op wherever it is`, "cancel");
    const a = (await rw.m2.call("gate_cancel", { opId: runOp.opId })).data;
    run.inv("gate_cancel answers cancelled, or not_found / not_cancelled when it lost the race, never an error", !a?.error && ["cancelled", "not_found", "not_cancelled"].includes(a?.outcome), a);
    runOp.cancelAnswer = a?.outcome;
    if (a?.outcome === "cancelled") runOp.expect = "cancelled";
  }
  const resultsD = await drain(roundD);
  if (mergeOp) {
    const res = resultsD[roundD.indexOf(mergeOp)]?.data;
    const oldGit = res?.merged === false && /unknown option: --attr-source/.test(resultsD[roundD.indexOf(mergeOp)]?.note ?? res.reason ?? "");
    if (oldGit) {
      c.skip(`gates seed ${seed}: a merge after another landing is verified`, "this host's git is older than 2.41 and has no --attr-source, which the daemon's verification of a union-merged branch needs (finding F7)");
    } else run.inv("a merge confirm lands exactly when its branch is green and is refused when red", res?.merged === !mw.red, { red: mw.red, res });
    if (!oldGit) run.inv("main gained exactly one commit for a green merge and none for a red one", landed() - mainBeforeD === (mw.red ? 0 : 1), { red: mw.red, gained: landed() - mainBeforeD });
  }

  const end = await queue();
  run.inv("the queue ends empty", idsOf(end).length === 0, end);
  const hist = await history();
  run.inv("op ids are unique", new Set(ops.map((o) => o.opId)).size === ops.length, ops.map((o) => o.opId));
  for (const o of ops) {
    const rows = hist.filter((h) => h.opId === o.opId);
    run.inv("every op appears once in gate_history", rows.length === 1, { op: o.opId, kind: o.kind, rows: rows.length });
    if (rows[0]) run.inv("every op reads the outcome its command, its cancel answer and its branch colour predict", rows[0].outcome === o.expect, { kind: o.kind, got: rows[0].outcome, want: o.expect, red: o.worker.red, cancel: o.cancelAnswer });
  }
  run.inv("gate_history holds exactly the ops the plan fired plus the one merge row of the reusing merge (the replay added none)", hist.length === ops.length + 1, { rows: hist.length, ops: ops.length });
  run.finish(KINDS, 8);
  for (const x of ws) await mgr.orch.call("worker_stop", { workerSessionId: x.w.id });
  await waitFor(async () => (await mgr.orch.call("worker_list", {})).data.every((w) => w.processState !== "live") && (await Promise.all(ws.map((x) => c.engineGone(c.bootOf(x.w.id)?.pid)))).every(Boolean), { what: "this seed's workers stopped", timeoutMs: 40000 });
}

export default [
  own("seq-gate-queue", `seeded gate-queue sequences (seeds ${SEEDS.join(",")}, one fixed round plan per seed, every command kind per seed): the cap, arrival order, a strict cancel of a queued op, the retain-window replay, a merge reusing a worker's own green self-check, and a merge racing a run for the cap`, ["run_gate", "gate_cancel", "gate_queue", "gate_history", "worker_merge_confirm", "PATCH /api/platform/config"], async (c) => {
    for (const seed of seedsFor(SEEDS)) await gates(seed, c);
  }),
];
