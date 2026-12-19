#!/usr/bin/env node
// Self-test of lib/verdict-of-op.mjs against fake clients (no daemon, no waiting): every case counts the mutating calls and requires exactly one,
// and each variant that calls the mutating tool again after a pending answer (what callSettled does) must fail the same cases.
process.env.JUDGE_QUIET_CALL_LOG = "1";
import { McpClient } from "../lib/client.mjs";
import { awaitSettled, batchResultOfLanded, batchVerdictOfOp, callUntilSettled, soloCallUntilSettled, soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const OP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

function fakeOrch({ merge, status }) {
  const calls = { merge_batch: 0, gate_status: 0 };
  return { calls, call: async (name) => { calls[name]++; return { status: 200, data: name === "merge_batch" ? merge(calls.merge_batch) : status(calls.gate_status) }; } };
}
function fakeApi(answer) {
  const calls = { post: 0 };
  return { calls, post: async () => { calls.post++; return answer(calls.post); } };
}
const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };

/** What callSettled does: a pending answer is followed by a new mutating call. */
async function recallingBatch(orch, ids, { sleep }) {
  for (;;) {
    const a = (await orch.call("merge_batch", { workerSessionIds: ids })).data;
    if (a?.status !== "pending") return { pending: false, opId: a?.opId, verdict: a };
    await sleep(1000);
  }
}
async function recallingSolo(api, id) {
  for (;;) {
    const r = await api.post(`/api/sessions/${id}/merge`, {});
    if (r.json?.pending !== true) return r.json;
  }
}

const settled = (extra = {}) => ({ state: "settled", gateType: "merge", outcome: "skipped", ...extra });
const fresh = { ok: true, landedCount: 2, opId: OTHER };

async function run(batchFn, soloFn) {
  const failures = [];
  const t = (label, ok) => { if (!ok) failures.push(label); };
  const attempt = async (fn) => { try { return { value: await fn() }; } catch (error) { return { error }; } };

  { // the op settles before the first answer: the verdict is that answer
    const o = fakeOrch({ merge: () => ({ ok: false, quarantined: true, opId: OP }), status: () => settled() });
    const r = await batchFn(o, ["a"], clock());
    t("batch: answered verdict is returned", r.pending === false && r.verdict.quarantined === true && r.opId === OP);
    t("batch: answered verdict: one merge_batch call, no gate_status", o.calls.merge_batch === 1 && o.calls.gate_status === 0);
  }
  { // pending, then it settles
    const states = ["queued", "running", "running"];
    const o = fakeOrch({ merge: (n) => (n === 1 ? { opId: OP, status: "pending" } : fresh), status: (n) => (n <= states.length ? { state: states[n - 1] } : settled({ opId: OP, reason: "r" })) });
    const r = await batchFn(o, ["a"], clock());
    t("batch: pending then settled returns the settled status of that op", r.pending === true && r.opId === OP && r.status.state === "settled" && r.status.reason === "r");
    t("batch: pending then settled: exactly one merge_batch call", o.calls.merge_batch === 1);
    t("batch: pending then settled: gate_status was polled until settled", o.calls.gate_status === 4);
  }
  { // far slower than the sync wait plus a re-call gap
    const c = clock();
    const o = fakeOrch({ merge: (n) => (n === 1 ? { opId: OP, status: "pending" } : fresh), status: () => (c.now() < 600000 ? { state: "running" } : settled()) });
    const r = await batchFn(o, ["a"], { ...c, timeoutMs: 900000, pollMs: 5000 });
    t("batch: a settle 600 s after the first answer is still that op's", r.pending === true && r.opId === OP);
    t("batch: a slow settle: exactly one merge_batch call", o.calls.merge_batch === 1);
  }
  { // a null answer
    const o = fakeOrch({ merge: () => null, status: () => settled() });
    const r = await attempt(() => batchFn(o, ["a"], clock()));
    t("batch: a null answer throws", r.error instanceof Error);
    t("batch: a null answer: exactly one merge_batch call", o.calls.merge_batch === 1);
  }
  { // gate_status answers for another op
    const o = fakeOrch({ merge: (n) => (n === 1 ? { opId: OP, status: "pending" } : fresh), status: () => settled({ opId: OTHER }) });
    const r = await attempt(() => batchFn(o, ["a"], clock()));
    t("batch: a gate_status answer for a different op id throws", r.error instanceof Error);
    t("batch: a different op id: exactly one merge_batch call", o.calls.merge_batch === 1);
  }
  { // the op never settles
    const o = fakeOrch({ merge: (n) => (n === 1 ? { opId: OP, status: "pending" } : fresh), status: () => ({ state: "running" }) });
    const r = await attempt(() => batchFn(o, ["a"], { ...clock(), timeoutMs: 30000 }));
    t("batch: an op that never settles throws at the deadline", r.error instanceof Error);
    t("batch: never settles: exactly one merge_batch call", o.calls.merge_batch === 1);
  }
  { // the op is unknown to gate_status
    const o = fakeOrch({ merge: (n) => (n === 1 ? { opId: OP, status: "pending" } : fresh), status: () => ({ state: "never_existed" }) });
    const r = await attempt(() => batchFn(o, ["a"], clock()));
    t("batch: a state that is not settled throws", r.error instanceof Error && o.calls.merge_batch === 1);
  }

  { // solo: a verdict
    const a = fakeApi(() => ({ status: 200, json: { merged: false, quarantined: true, opId: OP } }));
    const v = await soloFn(a, "w");
    t("solo: the verdict body is returned", v.quarantined === true && v.opId === OP);
    t("solo: one post", a.calls.post === 1);
  }
  { // solo: the daemon's own wait ran out
    const a = fakeApi((n) => (n === 1 ? { status: 200, json: { merged: null, pending: true, opId: OP } } : { status: 200, json: { merged: true, opId: OTHER } }));
    const r = await attempt(() => soloFn(a, "w"));
    t("solo: a pending body throws", r.error instanceof Error);
    t("solo: a pending body: exactly one post", a.calls.post === 1);
  }
  { // solo: a refusal status and a null body
    const a = fakeApi(() => ({ status: 400, json: { error: "x" }, text: "x" }));
    const r = await attempt(() => soloFn(a, "w"));
    t("solo: a 400 throws with one post", r.error instanceof Error && a.calls.post === 1);
    const b = fakeApi(() => ({ status: 200, json: null, text: "" }));
    const r2 = await attempt(() => soloFn(b, "w"));
    t("solo: a null body throws with one post", r2.error instanceof Error && b.calls.post === 1);
  }
  return failures;
}

let bad = 0;
const real = await run(batchVerdictOfOp, soloVerdictOfOp);
console.log(real.length === 0 ? "PASS  the helpers satisfy every case" : `FAIL  the helpers fail: ${real.join("; ")}`);
if (real.length) bad++;

const recalling = await run(recallingBatch, recallingSolo);
console.log(recalling.length > 0 ? `PASS  a variant that calls the mutating tool again is caught (${recalling.length} cases fail)` : "FAIL  a re-calling variant passed every case");
if (recalling.length === 0) bad++;
const recallsBatchOnly = await run(recallingBatch, soloVerdictOfOp);
console.log(recallsBatchOnly.some((l) => l.startsWith("batch")) && !recallsBatchOnly.some((l) => l.startsWith("solo")) ? "PASS  a batch-only re-caller is caught by the batch cases alone" : "FAIL  the batch cases did not isolate a batch re-caller");
if (!(recallsBatchOnly.some((l) => l.startsWith("batch")) && !recallsBatchOnly.some((l) => l.startsWith("solo")))) bad++;
const recallsSoloOnly = await run(batchVerdictOfOp, recallingSolo);
console.log(recallsSoloOnly.some((l) => l.startsWith("solo")) && !recallsSoloOnly.some((l) => l.startsWith("batch")) ? "PASS  a solo-only re-caller is caught by the solo cases alone" : "FAIL  the solo cases did not isolate a solo re-caller");
if (!(recallsSoloOnly.some((l) => l.startsWith("solo")) && !recallsSoloOnly.some((l) => l.startsWith("batch")))) bad++;

// A variant that polls but trusts any gate_status answer, whatever op it names.
const trustingBatch = async (orch, ids, o) => {
  const first = (await orch.call("merge_batch", { workerSessionIds: ids })).data;
  if (first?.status !== "pending") return { pending: false, opId: first?.opId, verdict: first };
  for (let i = 0; i < 5000; i++) { const st = (await orch.call("gate_status", { opId: first.opId })).data; if (st.state === "settled") return { pending: true, opId: first.opId, status: st }; await o.sleep(500); }
  throw new Error("never settled");
};
const trusting = await run(trustingBatch, soloVerdictOfOp);
console.log(trusting.some((l) => /different op id/.test(l)) ? "PASS  a variant that ignores the op id gate_status names is caught" : "FAIL  the op id check was not exercised");
if (!trusting.some((l) => /different op id/.test(l))) bad++;

// ---- the callSettled / callUntilSettled / batchResultOfLanded cases: the mutating call is made exactly once, or exactly twice for a replay of a landed batch ----
const mutating = ["worker_merge_confirm", "merge_batch"];
function fake({ answers, status, notes = [] }) {
  const calls = { mutating: 0, gate_status: 0 };
  return { calls, notes: () => notes, call: async (name, args) => {
    if (name === "gate_status") { calls.gate_status++; return { status: 200, data: status(calls.gate_status, args) }; }
    calls.mutating++;
    return { status: 200, data: answers(calls.mutating) };
  } };
}
const landed = { state: "settled", gateType: "merge", outcome: "pass", passed: true, batchLanded: true, batchBranchCount: 2 };
const pend = { opId: OP, status: "pending" };

/** The old callSettled: a pending answer is followed by a second mutating call after a sleep. */
async function recallingCallSettled(client, name, args) {
  for (let i = 0; i < 5; i++) { const r = await client.call(name, args); if (r.data?.status !== "pending") return r; }
  throw new Error("still pending");
}
/** A variant that reads the result of a settled batch whatever it settled as (no landed check). */
async function replayingAnything(orch, ids, opts) {
  const first = await orch.call("merge_batch", { workerSessionIds: ids });
  if (first.data?.status !== "pending") return first;
  await awaitSettled(orch, first.data.opId, opts).catch(() => null);
  return orch.call("merge_batch", { workerSessionIds: ids });
}

async function runCalls(settledFn, untilFn, landedFn) {
  const failures = [];
  const t = (label, ok) => { if (!ok) failures.push(label); };
  const attempt = async (fn) => { try { return { value: await fn() }; } catch (error) { return { error }; } };
  const safe = (fn) => { try { return fn() === true; } catch { return false; } };
  const client = (o) => { const mc = new McpClient("http://x.invalid/mcp/x", "t"); mc.call = o.call; if (o.notes) mc.notes = o.notes; return mc; };

  { // callSettled
    const o = fake({ answers: () => ({ merged: true, opId: OP }), status: () => landed });
    const r = await settledFn(client(o), "worker_merge_confirm", {});
    t("callSettled: an answered verdict is returned", r.data.merged === true);
    t("callSettled: an answered verdict: one mutating call", o.calls.mutating === 1);
    const solo = (tag, op, text = "") => `[loom:${tag}] worker w1 (task T1) [op ${op}] ${text}`;
    const states = ["queued", "running"];
    const pst = (n) => (n <= states.length ? { state: states[n - 1] } : { ...landed, opId: OP });
    const p = fake({ answers: (n) => (n === 1 ? pend : { merged: false, opId: OTHER }), status: pst, notes: [solo("merge-failed", OTHER, "— another op"), "[loom:merge-done] unrelated", solo("merge-done", OP, "merged.")] });
    const pr = await attempt(() => settledFn(client(p), "worker_merge_confirm", { workerSessionId: "w1" }));
    t("callSettled: a pending confirm is rebuilt from the settle note of its own op id, not another op's", pr.value?.data?.merged === true && pr.value.data.opId === OP && pr.value.data.noteTag === "merge-done");
    t("callSettled: a pending confirm: exactly one mutating call, then the read-only poll to settled", p.calls.mutating === 1 && p.calls.gate_status === 3);
    const rej = fake({ answers: (n) => (n === 1 ? pend : { merged: true, opId: OTHER }), status: pst, notes: [solo("merge-rejected", OP, "— the gate failed")] });
    const rr = await attempt(() => settledFn(client(rej), "worker_merge_confirm", { workerSessionId: "w1" }));
    t("callSettled: a pending confirm whose note is a rejection reads merged false", rr.value?.data?.merged === false && rr.value.data.noteTag === "merge-rejected" && rej.calls.mutating === 1);
    const unc = await attempt(() => pr.value.data.gateRan);
    t("callSettled: a field the settle note does not carry throws, naming the REST helper", unc.error instanceof Error && /gateRan/.test(unc.error.message) && /soloVerdictOfOp/.test(unc.error.message));
    const bn = (tag, text) => `[loom:${tag}] merge_batch [op ${OP}] ${text}`;
    const done = bn("merge-batch-done", "landed 1 branch(es) on main: task T1 (branch loom/aaa, commit abcdef12). 1 candidate(s) routed to an individual worker_merge_confirm instead (each already notified separately). Per-candidate reasons: worker 22222222: a merge commit; rebase onto main.");
    const b = fake({ answers: (n) => (n === 1 ? pend : { ok: true, opId: OTHER }), status: pst, notes: [done] });
    const br = await attempt(() => settledFn(client(b), "merge_batch", { workerSessionIds: ["11111111-x", "22222222-y"] }));
    const bd = br.value?.data;
    t("callSettled: a pending merge_batch that landed is rebuilt from its note: ok, landed rows, the fallback row with the full worker id", bd?.ok === true && bd.landedCount === 1 && bd.landed[0].branch === "loom/aaa" && bd.landed[0].sha8 === "abcdef12" && bd.fallback[0].workerSessionId === "22222222-y" && /rebase onto main/.test(bd.fallback[0].reason));
    t("callSettled: a pending merge_batch: exactly one mutating call, then the poll", b.calls.mutating === 1 && b.calls.gate_status === 3);
    const row = await attempt(() => bd.landed[0].sha);
    t("callSettled: a landed row field the note does not carry throws, naming the replay helper", row.error instanceof Error && /batchResultOfLanded/.test(row.error.message));
    const bf = fake({ answers: (n) => (n === 1 ? pend : { ok: true, opId: OTHER }), status: () => ({ state: "settled", outcome: "fail", passed: false }), notes: [bn("merge-batch-failed", "landed nothing via the batch path (the gate failed) — 2 candidate(s) routed to an individual worker_merge_confirm instead (each already notified separately).")] });
    const bfr = await attempt(() => settledFn(client(bf), "merge_batch", { workerSessionIds: ["a", "b"] }));
    t("callSettled: a pending merge_batch that landed nothing reads ok false, no landed rows, its reason, one mutating call", bfr.value?.data?.ok === false && bfr.value.data.landed.length === 0 && bfr.value.data.reason === "the gate failed" && bfr.value.data.routed === 2 && bf.calls.mutating === 1);
    // two warning notes coalesced into ONE turn by the daemon's drain separator: each op reads only its own note
    const RULE = "\n\n────────\n\n";
    const coalesced = solo("merge-rejected", OTHER, "— the gate failed") + RULE + solo("merge-done", OP, "merged.");
    const co = fake({ answers: (n) => (n === 1 ? pend : { merged: false, opId: OTHER }), status: pst, notes: [coalesced] });
    const cr = await attempt(() => settledFn(client(co), "worker_merge_confirm", { workerSessionId: "w1" }));
    t("callSettled: a confirm whose note rides a coalesced turn behind another op's rejection reads merged true", cr.value?.data?.merged === true && cr.value.data.noteTag === "merge-done" && co.calls.mutating === 1);
    const co2 = fake({ answers: (n) => (n === 1 ? pend : { merged: true, opId: OTHER }), status: pst, notes: [solo("merge-done", OTHER, "merged.") + RULE + solo("merge-rejected", OP, "— the gate failed")] });
    const cr2 = await attempt(() => settledFn(client(co2), "worker_merge_confirm", { workerSessionId: "w1" }));
    t("callSettled: a confirm whose note rides a coalesced turn behind another op's merge reads merged false", cr2.value?.data?.merged === false && cr2.value.data.noteTag === "merge-rejected");
    const bnote = (op, branch, sha) => `[loom:merge-batch-done] merge_batch [op ${op}] landed 1 branch(es) on main: task T1 (branch ${branch}, commit ${sha}). 0 candidate(s) routed to an individual worker_merge_confirm instead.`;
    const cb = fake({ answers: (n) => (n === 1 ? pend : { ok: true, opId: OTHER }), status: pst, notes: [bnote(OTHER, "loom/other", "99999999") + RULE + bnote(OP, "loom/mine", "abcdef12")] });
    const cbr = await attempt(() => settledFn(client(cb), "merge_batch", { workerSessionIds: ["a"] }));
    t("callSettled: two batch-done notes in one turn: the batch reads only its own landed rows", cbr.value?.data?.landed?.length === 1 && cbr.value.data.landed[0].branch === "loom/mine" && cbr.value.data.landed[0].sha8 === "abcdef12");
    // the pending answer's own fields ride into the rebuilt value, its note under another key
    const pf = fake({ answers: (n) => (n === 1 ? { ...pend, workerSessionId: "w1", supersededBy: "identity-mismatch", cachedVerdictIdentity: "aaa", currentIdentity: "bbb", currentMainTip: "ccc", note: "pending text" } : { merged: true, opId: OTHER }), status: pst, notes: [solo("merge-done", OP, "merged.")] });
    const pfr = await attempt(() => settledFn(client(pf), "worker_merge_confirm", { workerSessionId: "w1" }));
    const pd = pfr.value?.data;
    t("callSettled: a pending confirm keeps the supersededBy, identity and main-tip fields its pending answer carried", safe(() => pd.supersededBy === "identity-mismatch" && pd.cachedVerdictIdentity === "aaa" && pd.currentIdentity === "bbb" && pd.currentMainTip === "ccc" && pd.merged === true));
    t("callSettled: the pending answer's own note is kept as mcpNote and `note` stays unset on the value", safe(() => pd.mcpNote === "pending text" && !("note" in pd) && !("status" in pd)));
    const noSource = fake({ answers: () => pend, status: pst });
    const ns = await attempt(() => settledFn(client({ ...noSource, notes: undefined }), "worker_merge_confirm", {}));
    t("callSettled: a pending answer on a client with no manager note source throws after one mutating call", ns.error instanceof Error && noSource.calls.mutating === 1);
    const other = fake({ answers: () => pend, status: () => ({ ...landed, opId: OTHER }), notes: [solo("merge-done", OP, "merged.")] });
    const od = await attempt(() => settledFn(client(other), "worker_merge_confirm", {}));
    t("callSettled: a gate_status answer for a different op id throws, with one mutating call", od.error instanceof Error && other.calls.mutating === 1);
    const n = fake({ answers: () => null, status: () => landed });
    const z = await attempt(() => settledFn(client(n), "worker_merge_confirm", {}));
    t("callSettled: a null answer is returned for the site to judge, with one call", z.value?.data === null && n.calls.mutating === 1);
  }
  { // callUntilSettled
    const o = fake({ answers: () => ({ merged: false, opId: OP }), status: () => landed });
    const r = await untilFn(o, "worker_merge_confirm", {}, clock());
    t("until: an answered verdict is returned without a gate_status read", r.data.merged === false && r.settled === undefined && o.calls.mutating === 1 && o.calls.gate_status === 0);
    const states = ["queued", "running"];
    const p = fake({ answers: (n) => (n === 1 ? pend : { merged: true, opId: OTHER }), status: (n) => (n <= states.length ? { state: states[n - 1] } : { ...landed, opId: OP }) });
    const s = await untilFn(p, "worker_merge_confirm", {}, clock());
    t("until: a settle between two polls returns the settled status of that op", s.settled?.state === "settled" && s.settled.opId === OP && s.data.status === "pending");
    t("until: a settle between two polls: exactly one mutating call, polled until settled", p.calls.mutating === 1 && p.calls.gate_status === 3);
    const c600 = clock();
    const slow = fake({ answers: (n) => (n === 1 ? pend : { merged: true, opId: OTHER }), status: () => (c600.now() < 600000 ? { state: "running" } : landed) });
    const sl = await untilFn(slow, "worker_merge_confirm", {}, { ...c600, timeoutMs: 900000, pollMs: 5000 });
    t("until: a settle 600 s after the first answer is still that op's, with one mutating call", sl.settled?.state === "settled" && slow.calls.mutating === 1);
    const other = fake({ answers: (n) => (n === 1 ? pend : { merged: true }), status: () => ({ ...landed, opId: OTHER }) });
    const od = await attempt(() => untilFn(other, "worker_merge_confirm", {}, clock()));
    t("until: a gate_status answer for a different op id throws, with one mutating call", od.error instanceof Error && other.calls.mutating === 1);
    const noId = fake({ answers: () => ({ status: "pending" }), status: () => landed });
    const ni = await attempt(() => untilFn(noId, "worker_merge_confirm", {}, clock()));
    t("until: a pending answer without an op id throws, with one mutating call", ni.error instanceof Error && noId.calls.mutating === 1);
    const never = fake({ answers: (n) => (n === 1 ? pend : { merged: true }), status: () => ({ state: "running" }) });
    const nv = await attempt(() => untilFn(never, "worker_merge_confirm", {}, { ...clock(), timeoutMs: 30000 }));
    t("until: an op that never settles throws at the deadline, with one mutating call", nv.error instanceof Error && never.calls.mutating === 1);
    const nul = fake({ answers: () => null, status: () => landed });
    const nr = await attempt(() => untilFn(nul, "worker_merge_confirm", {}, clock()));
    t("until: a null answer is returned for the site to judge, with one call", nr.value?.data === null && nul.calls.mutating === 1);
  }
  { // batchResultOfLanded
    const full = { ok: true, landedCount: 2, opId: OP };
    const a = fake({ answers: () => full, status: () => landed });
    const r = await landedFn(a, ["a", "b"], clock());
    t("landed: an answered batch is returned with one call and no gate_status", r.data.opId === OP && a.calls.mutating === 1 && a.calls.gate_status === 0);
    const states = ["queued", "running"];
    const p = fake({ answers: (n) => (n === 1 ? pend : full), status: (n) => (n <= states.length ? { state: states[n - 1] } : { ...landed, opId: OP }) });
    const l = await landedFn(p, ["a", "b"], clock());
    t("landed: a pending batch that settled landed returns the replayed result of the same op", l.data.ok === true && l.data.opId === OP);
    t("landed: a pending batch that settled landed: exactly two mutating calls, the second after the poll", p.calls.mutating === 2 && p.calls.gate_status === 3);
    // a settle 600 s later: the daemon keeps the landed verdict until superseded, so the replay is still that op's
    const kept = clock();
    const retained = fake({ answers: (n) => (n === 1 ? pend : full), status: () => (kept.now() < 600000 ? { state: "running" } : landed) });
    const k = await landedFn(retained, ["a", "b"], { ...kept, timeoutMs: 900000, pollMs: 5000 });
    t("landed: a replay 600 s after the first answer carries the same op id", k.data.opId === OP && retained.calls.mutating === 2);
    // the same gap against a daemon that only kept the verdict for 5 s: the replay mints a new op and the helper must refuse it
    const ttl = clock();
    const forgetting = fake({ answers: (n) => (n === 1 ? pend : { ...full, opId: OTHER }), status: () => (ttl.now() < 600000 ? { state: "running" } : landed) });
    const f = await attempt(() => landedFn(forgetting, ["a", "b"], { ...ttl, timeoutMs: 900000, pollMs: 5000 }));
    t("landed: a replay that mints a new op id throws, after exactly two mutating calls", f.error instanceof Error && forgetting.calls.mutating === 2);
    for (const [label, st] of [["a mixed batch (1 of 2 candidates assembled)", { ...landed, batchBranchCount: 1 }], ["a forfeited batch (pass, not landed)", { ...landed, batchLanded: false }], ["a red gate", { state: "settled", outcome: "fail", passed: false }], ["an unverified landing", { ...landed, batchLanded: undefined }], ["a skipped batch", { state: "settled", outcome: "skipped" }]]) {
      const q = fake({ answers: (n) => (n === 1 ? pend : full), status: () => st });
      const e = await attempt(() => landedFn(q, ["a", "b"], clock()));
      t(`landed: ${label} is never replayed: it throws after exactly one mutating call`, e.error instanceof Error && q.calls.mutating === 1);
    }
    const pp = fake({ answers: () => pend, status: () => landed });
    const rp = await attempt(() => landedFn(pp, ["a", "b"], clock()));
    t("landed: a replay that is pending again throws, after exactly two mutating calls", rp.error instanceof Error && pp.calls.mutating === 2);
    const od = fake({ answers: (n) => (n === 1 ? pend : full), status: () => ({ ...landed, opId: OTHER }) });
    const x = await attempt(() => landedFn(od, ["a", "b"], clock()));
    t("landed: a gate_status answer for a different op id throws, with one mutating call", x.error instanceof Error && od.calls.mutating === 1);
    const nul = fake({ answers: () => null, status: () => landed });
    const nr = await attempt(() => landedFn(nul, ["a", "b"], clock()));
    t("landed: a null answer is returned for the site to judge, with one call", nr.value?.data === null && nul.calls.mutating === 1);
  }
  void mutating;
  return failures;
}

const callsReal = await runCalls((c, n, a) => c.callSettled(n, a), (o, n, a, opts) => callUntilSettled(o, n, a, opts), (o, ids, opts) => batchResultOfLanded(o, ids, opts));
console.log(callsReal.length === 0 ? "PASS  callSettled, callUntilSettled and batchResultOfLanded satisfy every case" : `FAIL  they fail: ${callsReal.join("; ")}`);
if (callsReal.length) bad++;
const callsRecalling = await runCalls((c, n, a) => recallingCallSettled(c, n, a), (o, n, a, opts) => callUntilSettled(o, n, a, opts), (o, ids, opts) => batchResultOfLanded(o, ids, opts));
const onlyCallSettled = callsRecalling.length > 0 && callsRecalling.every((l) => l.startsWith("callSettled"));
console.log(onlyCallSettled ? "PASS  the old callSettled (a second call after a pending answer) is caught by the callSettled cases alone" : `FAIL  the callSettled re-caller was not isolated: ${callsRecalling.join("; ")}`);
if (!onlyCallSettled) bad++;
const callsReplayAny = await runCalls((c, n, a) => c.callSettled(n, a), (o, n, a, opts) => callUntilSettled(o, n, a, opts), replayingAnything);
const onlyLanded = callsReplayAny.length > 0 && callsReplayAny.every((l) => l.startsWith("landed"));
console.log(onlyLanded ? "PASS  a batch reader that replays any settled verdict is caught by the landed cases alone" : `FAIL  the replay-anything variant was not isolated: ${callsReplayAny.join("; ")}`);
if (!onlyLanded) bad++;
const untilRecalling = await runCalls((c, n, a) => c.callSettled(n, a), async (o, n, a) => { for (let i = 0; i < 5; i++) { const r = await o.call(n, a); if (r.data?.status !== "pending") return r; } throw new Error("still pending"); }, (o, ids, opts) => batchResultOfLanded(o, ids, opts));
const onlyUntil = untilRecalling.length > 0 && untilRecalling.every((l) => l.startsWith("until"));
console.log(onlyUntil ? "PASS  a callUntilSettled that calls again after a pending answer is caught by the until cases alone" : `FAIL  the until re-caller was not isolated: ${untilRecalling.join("; ")}`);
if (!onlyUntil) bad++;

// ---- soloCallUntilSettled: one mutating call, the value rebuilt from this op's own note ----
{
  const solo = (tag, op, text = "") => `[loom:${tag}] worker w1 (task T1) [op ${op}] ${text}`;
  const RULE = "\n\n────────\n\n";
  const mk = (answer, notes) => fake({ answers: answer, status: (n) => (n <= 1 ? { state: "running" } : { ...landed, opId: OP }), notes });
  const failures = [];
  const t = (label, ok) => { if (!ok) failures.push(label); };
  const safe = (fn) => { try { return fn() === true; } catch { return false; } };
  const answered = mk(() => ({ merged: true, opId: OP }), []);
  const a = await soloCallUntilSettled(answered, { workerSessionId: "w1" }, clock());
  t("soloUntil: an answered verdict is returned as it is with one call and no poll", a.data.merged === true && answered.calls.mutating === 1 && answered.calls.gate_status === 0);
  const p = mk((n) => (n === 1 ? pend : { merged: false, opId: OTHER }), [solo("merge-rejected", OTHER, "— no") + RULE + solo("merge-done", OP, "merged.")]);
  const r = await soloCallUntilSettled(p, { workerSessionId: "w1" }, clock());
  t("soloUntil: a pending confirm is rebuilt from its own op's note inside a coalesced turn, with one mutating call", safe(() => r.data.merged === true && r.data.noteTag === "merge-done" && /^\[loom:merge-done\]/.test(r.note) && p.calls.mutating === 1));
  const rej = mk((n) => (n === 1 ? pend : { merged: true, opId: OTHER }), [solo("merge-rejected", OP, "— the gate failed")]);
  const rr = await soloCallUntilSettled(rej, { workerSessionId: "w1" }, clock());
  t("soloUntil: a pending confirm whose note is a rejection reads merged false", rr.data.merged === false && rej.calls.mutating === 1);
  console.log(failures.length === 0 ? "PASS  soloCallUntilSettled satisfies every case" : `FAIL  soloCallUntilSettled fails: ${failures.join("; ")}`);
  if (failures.length) bad++;
}

process.exit(bad ? 1 : 0);
