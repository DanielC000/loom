// The manager/worker lifecycle tools of the loom-orchestration mount beyond spawn/report/merge: the worker self-check
// gate, batched landings, transcript and report reads, recovery levers, recycle/revive and the manager's own exit.
// The engine is the judge's fake claude; text it echoes is matched by meaning, never by exact wording.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp, batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const git = (repo, ...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const setGate = (c, p, gateCommand) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { gateCommand } });
const idleWorker = async (c, mgr, title) => { const w = await c.worker(mgr, { title }); await c.idle(w.id); return w; };
const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(3)"';

export default [
  S("merge-gate-runs-refuses-red-and-can-be-switched-off", "a confirmed merge runs the project's gate command and lands only on green; a red gate leaves main and the worktree untouched; with the human-only merge gate off the landing is recorded as ungated", ["worker_merge_confirm (merge gate)", "orchestration.gateCommand", "orchestration.mergeGate"], async (c) => {
    const mgr = await c.manager();
    const cfg = (o) => c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: o });
    const commits = () => git(c.knownPaths.repo, "log", "--format=%s").trim().split(String.fromCharCode(10)).length;
    const ready = async (n) => {
      const w = await idleWorker(c, mgr, `feat(judge): landing ${n}`);
      c.commitIn(w.worktreePath, `l${n}.txt`, `${n}\n`, `feat(judge): landing ${n}`);
      await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
      await mgr.orch.call("worker_merge", { workerSessionId: w.id });
      return w;
    };
    const confirm = async (w) => (await soloVerdictOfOp(c.api, w.id));

    await cfg({ gateCommand: PASS });
    const base = commits();
    const green = await confirm(await ready(1));
    c.eq("a green gate lands the card and says the gate ran", [green.merged, green.gateRan, green.gateSteps?.map((s) => s.status)], [true, true, [0]]);
    c.eq("main gained the one commit", commits(), base + 1);

    await cfg({ gateCommand: FAIL });
    const w2 = await ready(2);
    const red = await confirm(w2);
    c.eq("a red gate refuses the landing and names the failing step", [red.merged, /gate failed/.test(red.reason), red.gateDetail?.exitCode], [false, true, 3]);
    c.eq("main is untouched by a red gate", commits(), base + 1);
    c.check("the worker's worktree is retained for another attempt", fs.existsSync(w2.worktreePath));

    await cfg({ gateCommand: FAIL, mergeGate: "off" });
    const off = await confirm(await ready(3));
    c.eq("with the gate switched off the landing is ungated, and never recorded as a pass", [off.merged, off.gateRan, off.skipReason], [true, false, "gate-disabled"]);
  }),

  S("merge-gate-interval-and-ungated-landing-check", "with a merge-gate interval N the first N landings skip the gate and the next runs it; the ungated-landing safety net can refuse an ungated landing without spending its turn", ["worker_merge_confirm (merge gate interval)", "orchestration.mergeGateInterval", "orchestration.ungatedLandingCheckCommand", "gate_history"], async (c) => {
    const mgr = await c.manager();
    const cfg = (o) => c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: o });
    const commits = () => git(c.knownPaths.repo, "log", "--format=%s").trim().split(String.fromCharCode(10)).length;
    const ready = async (n) => {
      const w = await idleWorker(c, mgr, `feat(judge): landing ${n}`);
      c.commitIn(w.worktreePath, `l${n}.txt`, `${n}\n`, `feat(judge): landing ${n}`);
      await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
      await mgr.orch.call("worker_merge", { workerSessionId: w.id });
      return w;
    };
    const confirm = async (w) => (await soloVerdictOfOp(c.api, w.id));

    await cfg({ gateCommand: FAIL, mergeGate: "off", mergeGateInterval: 2, ungatedLandingCheckCommand: FAIL });
    const base = commits();
    const w1 = await ready(1);
    const refused = await confirm(w1);
    c.eq("a red safety-net check refuses the ungated landing", [refused.merged, refused.ungatedLandingCheckFailed, refused.gateRan], [false, true, false]);
    c.eq("and nothing was squashed", commits(), base);

    await cfg({ ungatedLandingCheckCommand: PASS });
    const first = await confirm(w1);
    c.eq("with the check green the same landing goes through, ungated, as 1 of 2", [first.merged, first.gateRan, first.skipReason, first.mergeGateNote?.includes("1/2")], [true, false, "gate-interval", true]);
    c.eq("the refused attempt did not spend the turn", commits(), base + 1);
    const second = await confirm(await ready(2));
    c.eq("the second landing is ungated too, 2 of 2", [second.merged, second.skipReason, second.mergeGateNote?.includes("2/2")], [true, "gate-interval", true]);
    const third = await confirm(await ready(3));
    c.eq("the landing that would exceed the interval runs the real gate, and its red refuses it", [third.merged, third.gateRan !== false, /build gate failed/.test(third.reason)], [false, true, true]);
    c.eq("so main holds only the two ungated landings", commits(), base + 2);

    const hist = (await mgr.orch.call("gate_history", {})).data.items;
    c.check("gate_history records the ungated landings as skipped, never as passes", hist.filter((i) => i.skipReason === "gate-interval").length === 2 && hist.filter((i) => i.skipReason === "gate-interval").every((i) => i.outcome === "skipped" && i.passed !== true), JSON.stringify(hist.map((i) => [i.outcome, i.skipReason])));
    c.check("the safety-net checks are recorded as their own rows, flagged as checks", hist.some((i) => i.landingCheckOnly === true));
  }),

  S("gate-concurrency-is-bounded-by-the-cap", "worker self-check gates from different workers never run more at once than gate_queue's cap", ["run_gate (worker)", "gate_queue", "GateSemaphore"], async (c) => {
    const mgr = await c.manager();
    const dir = tempDir("lj-sem-");
    const log = path.join(dir, "runs.log").replace(/\\/g, "/");
    const script = path.join(dir, "slow.cjs").replace(/\\/g, "/");
    fs.writeFileSync(script, 'const fs = require("fs"); fs.appendFileSync(process.argv[2], "S\\n"); setTimeout(() => fs.appendFileSync(process.argv[2], "E\\n"), 3000);');
    try {
      await setGate(c, mgr.p, `node "${script}" "${log}"`);
      const ws = [];
      for (const n of [1, 2, 3]) {
        const w = await idleWorker(c, mgr, `feat(judge): sem ${n}`);
        c.commitIn(w.worktreePath, `s${n}.txt`, `${n}\n`, `feat(judge): sem ${n}`);
        ws.push(await w.mcp());
      }
      const cap = (await mgr.orch.call("gate_queue", {})).data.cap;
      await Promise.all(ws.map((m) => m.call("run_gate", {})));
      await waitFor(() => (fs.readFileSync(log, "utf8").match(/E/g) ?? []).length >= 3, { what: "all three gate commands finished", timeoutMs: 90000 });
      let live = 0, peak = 0;
      for (const ev of fs.readFileSync(log, "utf8").trim().split(/\s+/)) { live += ev === "S" ? 1 : -1; peak = Math.max(peak, live); }
      c.eq("the peak number of gate commands running at once is the cap, never more", peak, Math.min(3, cap));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }),

  S("orch-worker-self-check-gate", "run_gate runs the project's gate command in the worker's worktree and records it; without a gate command it says nothing ran; gate_status, gate_history, gate_queue and gate_cancel read it back", ["run_gate", "gate_status (worker)", "gate_queue (worker)", "gate_cancel (worker)", "gate_history", "directive_status", "my_context (worker)"], async (c) => {
    const mgr = await c.manager();
    const w = await idleWorker(c, mgr, "feat(judge): gated");
    const wm = await w.mcp();
    const none = (await wm.call("run_gate", {})).data;
    c.check("with no gateCommand nothing runs, and it says so", none.ran === false && /no gateCommand/.test(none.reason), JSON.stringify(none));

    c.status("a human sets the gate command", await setGate(c, mgr.p, PASS), 200);
    c.commitIn(w.worktreePath, "g.txt", "g\n", "feat(judge): gated");
    const head = git(w.worktreePath, "rev-parse", "HEAD").trim();
    const green = (await wm.call("run_gate", {})).data;
    c.eq("a passing gate command is reported as run and passed, on the worktree's HEAD", [green.ran, green.passed, green.validatedHead, green.headCurrent], [true, true, head, true]);
    c.eq("it ran the configured command as its one step", green.steps.map((s) => [s.step, s.status]), [[PASS, 0]]);
    const st = (await wm.call("gate_status", { opId: green.opId })).data;
    c.eq("gate_status reads the settled run back", [st.state, st.gateType, st.outcome, st.passed, st.validatedHead], ["settled", "worker", "pass", true, head]);
    c.eq("an op that never existed is unknown, not settled", (await wm.call("gate_status", { opId: "no-such-op" })).data.state, "unknown");

    const w2 = await idleWorker(c, mgr, "feat(judge): gated red");
    const w2m = await w2.mcp();
    c.status("the command is changed to one that fails", await setGate(c, mgr.p, FAIL), 200);
    c.commitIn(w2.worktreePath, "g2.txt", "g2\n", "feat(judge): gated red");
    const red = (await w2m.call("run_gate", {})).data;
    c.eq("a failing gate command is reported as run and NOT passed", [red.ran, red.passed], [true, false]);
    c.eq("with the failing exit status in its step", red.steps.map((s) => s.status), [3]);
    const redStatus = (await w2m.call("gate_status", { opId: red.opId })).data;
    c.eq("gate_status agrees it failed", [redStatus.state, redStatus.passed], ["settled", false]);
    c.eq("the first worker cannot read the other worker's op", (await wm.call("gate_status", { opId: red.opId })).data.state, "unknown");

    const hist = (await mgr.orch.call("gate_history", {})).data;
    c.eq("the manager's gate_history holds both runs, newest first", hist.items.map((i) => [i.gateType, i.outcome, i.passed, i.sessionId]), [["worker", "reject", false, w2.id], ["worker", "pass", true, w.id]]);
    c.eq("and the counts say the same", (await mgr.orch.call("gate_history", { countsOnly: true })).data, { total: 2, byGateType: { worker: 2 }, byOutcome: { reject: 1, pass: 1 } });
    const paged = (await mgr.orch.call("gate_history", { limit: 1 })).data;
    c.eq("paging by one returns one item and a next offset", [paged.items.length, paged.nextOffset], [1, 1]);
    const q = (await wm.call("gate_queue", {})).data;
    c.eq("the worker sees an idle gate queue", [q.activeCount, q.queuedCount], [0, 0]);
    const cancel = (await w2m.call("gate_cancel", { opId: red.opId })).data;
    c.eq("cancelling an op that already settled finds nothing live", [cancel.outcome, cancel.opId], ["not_found", red.opId]);

    const me = (await wm.call("my_context", {})).data;
    c.eq("the worker's my_context names the worker and the configured gate", [me.loomSessionId, me.gateCommand.configured, me.gateCommand.command], [w.id, true, FAIL]);
    c.eq("a worker has no directive deliveries yet", (await wm.call("directive_status", {})).data.deliveries, []);
    const sent = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "judge direction" })).data;
    await waitFor(async () => (await wm.call("directive_status", {})).data.deliveryCount === 1, { what: "the direction shows in directive_status", timeoutMs: 30000 });
    const ds = (await wm.call("directive_status", {})).data;
    c.eq("directive_status records the delivery from the manager, by message id", [ds.deliveries[0].fromSession, ds.deliveries[0].receivedBy, sent.msgId.startsWith(ds.deliveries[0].root)], [mgr.sess.id, w.id, true]);
  }),

  S("orch-merge-batch", "merge_batch lands several reviewed worker branches in one pass with one commit each, runs the gate once, and refuses an empty or single-branch batch", ["merge_batch", "gate_history (batched merge)", "worker_list (landed workers leave)"], async (c) => {
    const mgr = await c.manager();
    c.status("a human sets a passing gate command", await setGate(c, mgr.p, PASS), 200);
    const a = await idleWorker(c, mgr, "feat(judge): batch a");
    const b = await idleWorker(c, mgr, "feat(judge): batch b");
    c.commitIn(a.worktreePath, "a.txt", "a\n", "feat(judge): batch a");
    c.commitIn(b.worktreePath, "b.txt", "b\n", "feat(judge): batch b");
    for (const w of [a, b]) await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });

    const empty = await mgr.orch.call("merge_batch", { workerSessionIds: [] });
    c.check("an empty batch is rejected by the schema", empty.isError && /workerSessionIds/.test(JSON.stringify(empty.data)), JSON.stringify(empty.data)?.slice(0, 200));
    c.eq("before the batch main holds only the initial commit", git(c.knownPaths.repo, "log", "--format=%s").trim().split("\n"), ["init"]);

    // Assembling a batch needs `git merge-tree --write-tree` (git >= 2.38); a host with an older git cannot land one, and the judge says so instead of failing on the host.
    let hostCanBatch = true;
    try { git(c.knownPaths.repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch { hostCanBatch = false; }
    if (!hostCanBatch) c.skip("the two-branch merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)");
    if (hostCanBatch) {
    const batch = (await batchResultOfLanded(mgr.orch, [a.id, b.id])).data;
    c.eq("the batch landed both branches and nothing fell back", [batch.ok, batch.landedCount, batch.landed.map((l) => l.workerSessionId).sort(), batch.fallback], [true, 2, [a.id, b.id].sort(), []]);
    c.eq("main gained exactly one commit per branch, each keeping its own subject", git(c.knownPaths.repo, "log", "--format=%s").trim().split("\n").sort(), ["feat(judge): batch a", "feat(judge): batch b", "init"]);
    c.eq("both files are on the main checkout", [fs.existsSync(`${c.knownPaths.repo}/a.txt`), fs.existsSync(`${c.knownPaths.repo}/b.txt`)], [true, true]);
    for (const l of batch.landed) git(c.knownPaths.repo, "merge-base", "--is-ancestor", l.sha, "HEAD");
    c.eq("each landed sha is a commit on main", batch.landed.map((l) => { try { git(c.knownPaths.repo, "merge-base", "--is-ancestor", l.sha, "HEAD"); return true; } catch { return false; } }), [true, true]);
    for (const w of [a, b]) {
      const t = (await c.api.get(`/api/tasks/${w.task.id}`)).json;
      c.eq(`card ${w.task.title} is done and records its sha`, [t.columnKey, !!t.mergedSha], ["done", true]);
    }
    await waitFor(async () => (await mgr.orch.call("worker_list", {})).data.length === 0, { what: "landed workers left the fleet" });
    const h = (await mgr.orch.call("gate_history", {})).data.items.find((i) => i.opId === batch.opId);
    c.eq("gate_history shows one batched merge gate over both branches", [h.gateType, h.outcome, h.batched, h.branchCount], ["merge", "pass", true, 2]);
    }

    const lone = await idleWorker(c, mgr, "feat(judge): batch of one");
    c.commitIn(lone.worktreePath, "c.txt", "c\n", "feat(judge): batch of one");
    await (await lone.mcp()).call("worker_report", { status: "done", summary: "done" });
    const solo = (await mgr.orch.call("merge_batch", { workerSessionIds: [lone.id] })).data;
    c.check("a batch of one is not batched: it reports no landing and hands the branch to the solo path", solo.ok === false && solo.landed.length === 0 && /fewer than 2/.test(solo.fallback?.[0]?.reason ?? "") && solo.fallback[0].started === true, JSON.stringify(solo).slice(0, 300));
    await waitFor(async () => (await c.api.get(`/api/tasks/${lone.task.id}`)).json.columnKey === "done", { what: "the solo fallback landed the lone branch", timeoutMs: 60000 });
    c.eq("and that landing is a single commit on main", git(c.knownPaths.repo, "log", "--format=%s", "-1").trim(), "feat(judge): batch of one");
  }),

  S("orch-worker-reads-and-recovery", "a manager reads a worker's transcript and filed reports and runs the recovery levers on it, and cannot reach another project's worker", ["worker_transcript", "worker_report_get", "worker_relink", "worker_reap", "worker_set_mode", "worker_flush", "worker_restamp_cut_base"], async (c) => {
    const mgr = await c.manager();
    const w = await idleWorker(c, mgr, "feat(judge): recover");
    const id = w.id;
    const turns = (await mgr.orch.call("worker_transcript", { workerSessionId: id })).data;
    c.check("an unpaged transcript is the bare turn list, in order, with the kickoff as a user turn", Array.isArray(turns) && turns.length >= 3 && turns.every((t) => t.role && typeof t.text === "string") && turns.some((t) => t.role === "user" && t.text.includes("judge kickoff")), JSON.stringify(turns)?.slice(0, 200));
    const page = (await mgr.orch.call("worker_transcript", { workerSessionId: id, limit: 1 })).data;
    c.eq("paging asks for an envelope: one turn, the total, and where the next page starts", [page.turns.length, page.totalTurns, page.offset, page.returned, page.nextOffset], [1, turns.length, 0, 1, 1]);
    c.eq("the second page starts where the first ended", (await mgr.orch.call("worker_transcript", { workerSessionId: id, offset: 1, limit: 1 })).data.turns[0], turns[1]);
    c.eq("lastN takes the tail", (await mgr.orch.call("worker_transcript", { workerSessionId: id, lastN: 1 })).data, turns.slice(-1));
    c.check("an unknown worker is an error", /no such worker session/.test((await mgr.orch.call("worker_transcript", { workerSessionId: "no-such-worker" })).data.error ?? ""));

    c.check("before any report there is nothing to read", /no worker_report/.test((await mgr.orch.call("worker_report_get", { workerSessionId: id })).data.error ?? ""));
    const wm = await w.mcp();
    await wm.call("worker_report", { status: "progress", summary: "halfway there" });
    const rep = (await mgr.orch.call("worker_report_get", { workerSessionId: id })).data;
    c.eq("the filed report is read back verbatim from the durable store", [rep.status, rep.summary, rep.taskId], ["progress", "halfway there", w.task.id]);
    c.eq("by its event id too", (await mgr.orch.call("worker_report_get", { workerSessionId: id, eventId: rep.eventId })).data.summary, "halfway there");
    c.check("an unknown event id is refused", /no worker_report event matching/.test((await mgr.orch.call("worker_report_get", { workerSessionId: id, eventId: "nope" })).data.error ?? ""));

    c.eq("worker_relink finds the worker already linked to this manager", (await mgr.orch.call("worker_relink", { workerSessionId: id })).data, { found: true, wasStale: false, relinked: false, parentSessionId: mgr.sess.id });
    c.eq("worker_reap with no stray process kills nothing", (await mgr.orch.call("worker_reap", { workerSessionId: id })).data.killedPids, []);
    c.check("worker_set_mode refuses plan for a worker", /plan mode is not permitted/.test((await mgr.orch.call("worker_set_mode", { workerSessionId: id, mode: "plan" })).data.error ?? ""));
    const auto = (await mgr.orch.call("worker_set_mode", { workerSessionId: id, mode: "auto" })).data;
    c.check("worker_set_mode to auto is accepted and reports what landed", !auto.error && "landed" in auto, JSON.stringify(auto));
    const flush = (await mgr.orch.call("worker_flush", { workerSessionId: id })).data;
    c.eq("worker_flush on a clean composer is a no-op that says so", [flush.ok, flush.reason], [false, "composer-empty"]);
    const dry = (await mgr.orch.call("worker_restamp_cut_base", { workerSessionId: id, dryRun: true })).data;
    c.eq("a dry-run restamp with mainline unmoved is a no-op on the same sha", [dry.ok, dry.noop, dry.dryRun, dry.oldCutBaseSha, dry.newCutBaseSha, dry.branchExtraCount], [true, true, true, git(c.knownPaths.repo, "rev-parse", "HEAD").trim(), git(c.knownPaths.repo, "rev-parse", "HEAD").trim(), 0]);

    const other = await c.manager();
    const foreignRelink = (await other.orch.call("worker_relink", { workerSessionId: id })).data;
    c.check("another project's manager cannot relink it onto itself", foreignRelink.relinked !== true && foreignRelink.parentSessionId !== other.sess.id, JSON.stringify(foreignRelink));
    for (const [tool, args] of [["worker_transcript", {}], ["worker_report_get", {}],["worker_reap", {}], ["worker_set_mode", { mode: "auto" }], ["worker_flush", {}], ["worker_restamp_cut_base", { dryRun: true }]]) {
      const r = await other.orch.call(tool, { workerSessionId: id, ...args });
      c.check(`another project's manager cannot ${tool} this worker`, r.isError || !!r.data?.error || r.data?.found === false || r.data?.ok === false, JSON.stringify(r.data)?.slice(0, 200));
    }
    c.eq("and the worker is still bound to its own manager", (await c.sessionRow(id)).parentSessionId, mgr.sess.id);
  }),

  S("orch-worker-recycle-and-revive", "worker_recycle hands a worker's worktree to a fresh generation, and worker_revive forks a merged worker onto a follow-up card; bad targets are refused", ["worker_recycle", "worker_revive"], async (c) => {
    const mgr = await c.manager();
    const w = await idleWorker(c, mgr, "feat(judge): recycle");
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on from here" })).data;
    c.eq("a fresh generation is bound to the old one", [recycled.gen, recycled.recycledFrom, !!recycled.newWorkerSessionId], [1, w.id, true]);
    const next = recycled.newWorkerSessionId;
    await waitFor(() => c.bootOf(next), { what: "the new generation booted" });
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "the old generation is closed" });
    const row = await c.sessionRow(next);
    c.eq("it keeps the task and the branch", [row.taskId, row.branch, row.parentSessionId], [w.task.id, w.branch, mgr.sess.id]);
    c.check("worker_list carries the new generation as a live worker", (await mgr.orch.call("worker_list", {})).data.some((x) => x.workerSessionId === next && x.processState === "live"));
    await waitFor(() => c.promptsOf(next).some((p) => p.includes("carry on from here")), { what: "the handoff summary reached the new engine", timeoutMs: 30000 });
    c.eq("the handoff summary reached the new engine exactly once", c.promptsOf(next).filter((p) => p.includes("carry on from here")).length, 1);

    await c.idle(next);
    c.commitIn(w.worktreePath, "r.txt", "r\n", "feat(judge): recycle");
    const nm = c.mcp({ id: next, boot: () => c.bootOf(next) }, "loom-orchestration");
    await nm.init();
    await nm.call("worker_report", { status: "done", summary: "recycled work" });
    await mgr.orch.call("worker_merge", { workerSessionId: next });
    c.eq("the recycled generation's work merges", (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: next })).data.merged, true);

    const follow = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "fix(judge): follow up", body: "tidy r.txt" })).json;
    c.check("a taskId that is not on the board is refused", /does not resolve to an existing task/.test((await mgr.orch.call("worker_revive", { workerSessionId: next, taskId: "no-such-task" })).data.error ?? ""));
    const rev = (await mgr.orch.call("worker_revive", { workerSessionId: next, taskId: follow.id, note: "judge note" })).data;
    c.eq("revive forks a new worker from the merged one", [rev.revivedFrom, !!rev.workerSessionId, rev.branch !== w.branch], [next, true, true]);
    c.check("in a fresh worktree on a fresh branch", fs.existsSync(rev.worktreePath) && git(rev.worktreePath, "rev-parse", "--abbrev-ref", "HEAD").trim() === rev.branch, rev.worktreePath);
    c.check("that already contains the landed work", fs.existsSync(`${rev.worktreePath}/r.txt`));
    c.eq("it is bound to the follow-up card", (await c.sessionRow(rev.workerSessionId)).taskId, follow.id);
    c.eq("and is the live fleet", (await mgr.orch.call("worker_list", {})).data.map((x) => x.workerSessionId), [rev.workerSessionId]);
  }),

  S("orch-manager-end-and-recycle", "end_me refuses while the manager has live workers and stops it otherwise; recycle_me hands the seat to a successor and closes the old session", ["end_me", "recycle_me"], async (c) => {
    const busy = await c.manager();
    await idleWorker(c, busy, "feat(judge): keeps the manager");
    const refused = (await busy.orch.call("end_me", {})).data;
    c.eq("end_me is refused while a worker is live", [refused.stopped, refused.reason, refused.count], [false, "live-workers", 1]);
    c.eq("and the manager is still live", (await c.sessionRow(busy.sess.id)).processState, "live");

    const lone = await c.manager();
    c.eq("end_me with nothing to wait on stops the session", (await lone.orch.call("end_me", {})).data, { stopped: true });
    await waitFor(async () => (await c.sessionRow(lone.sess.id))?.processState !== "live", { what: "the manager that ended itself is no longer live", timeoutMs: 40000 });

    const old = await c.manager();
    const out = (await old.orch.call("recycle_me", { continuationPrompt: "judge continuation: pick up the plan" })).data;
    c.eq("recycle_me names a successor one generation on", [out.gen, !!out.newManagerSessionId], [1, true]);
    await waitFor(async () => (await c.sessionRow(old.sess.id))?.processState !== "live", { what: "the predecessor closed", timeoutMs: 40000 });
    await waitFor(() => c.bootOf(out.newManagerSessionId), { what: "the successor booted" });
    const succ = await c.sessionRow(out.newManagerSessionId);
    c.eq("the successor is a live manager on the same agent", [succ.role, succ.agentId, succ.processState], ["manager", old.agent.id, "live"]);
    await waitFor(() => c.promptsOf(out.newManagerSessionId).some((p) => p.includes("pick up the plan")), { what: "the continuation prompt delivered", timeoutMs: 30000 });
    c.eq("the successor was handed the continuation prompt exactly once", c.promptsOf(out.newManagerSessionId).filter((p) => p.includes("pick up the plan")).length, 1);
  }),
];
