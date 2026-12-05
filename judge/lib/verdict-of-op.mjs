import { logSite, siteOf, waitFor } from "./client.mjs";
import { awaitSettled } from "./await-settled.mjs";
import { batchNoteForOp, withPendingFields, soloNoteForOp, soloValueOfNote } from "./settle-note.mjs";
// The verdict of ONE merge op that the daemon never replays (a squash refusal, a transient refusal, a quarantine): each helper makes exactly one mutating call and never repeats it.
// A repeated call after the op settled would mint a new merge, and the scenarios would then read, or pass on, a verdict of the wrong op.

/**
 * One `POST /api/sessions/:id/merge`. The route confirms once and waits inside the daemon for that op by its id (the reference's confirmWorkerMergeUntilSettled),
 * so a merge that outlasts the tool's 12 s sync wait still answers with its own verdict in this one call. The body is the confirm's result without the
 * MCP tool's freshMint/cacheHit fields. A body that still says `pending` means the daemon's own wait ran out: that is a failure here, never a reason to call again.
 */
export async function soloVerdictOfOp(api, workerSessionId) {
  const r = await api.post(`/api/sessions/${workerSessionId}/merge`, {});
  const body = r.json;
  if (r.status !== 200 || body == null || typeof body !== "object") throw new Error(`merge route answered ${r.status}: ${String(r.text).slice(0, 300)}`);
  if (body.pending === true || body.merged === null) throw new Error(`the merge of ${workerSessionId} was still pending when the daemon's own wait ended (op ${body.opId}): ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

export { awaitSettled };

const pendingOpId = (name, answer) => {
  if (typeof answer?.opId !== "string" || !answer.opId) throw new Error(`${name} is pending without an op id: ${JSON.stringify(answer).slice(0, 300)}`);
  return answer.opId;
};

/**
 * One call of `name` whose verdict the scenario does not read: a pending answer is followed only by the read-only `gate_status` poll, so the call that
 * started the op is the only one made. The result is the call's own answer, plus `settled` (the settled gate status) when it was pending.
 */
export async function callUntilSettled(orch, name, args, opts) {
  const site = siteOf();
  const t0 = Date.now();
  const r = await orch.call(name, args);
  logSite(name, r.data, site, Date.now() - t0);
  if (r.data?.status !== "pending") return r;
  const opId = pendingOpId(name, r.data);
  return { ...r, settled: await awaitSettled(orch, opId, opts) };
}

/**
 * One `worker_merge_confirm` call whose verdict the scenario reads: `callUntilSettled`, and when the call went pending, `data` becomes the value rebuilt from the manager's
 * settle note for that op (merged, noteTag, settleNote, plus the pending answer's own fields; any other field throws when read); the note's text is also the result's `note`.
 */
export async function soloCallUntilSettled(orch, args, opts) {
  const r = await callUntilSettled(orch, "worker_merge_confirm", args, opts);
  if (!r.settled) return r;
  const opId = r.data.opId;
  const note = await waitFor(() => soloNoteForOp(orch.notes(), opId), { what: `the manager's settle note for worker_merge_confirm op ${opId}`, timeoutMs: 30000 });
  return { ...r, data: withPendingFields(soloValueOfNote(note, opId), r.data), note };
}

/**
 * One `merge_batch` call whose full result the scenario reads. A pending answer is followed by the read-only poll; only when the settled op
 * is a batch that LANDED (`outcome:"pass"` with `batchLanded:true`: the post-fast-forward read confirmed it, service.ts:25449) is its result
 * read once more. The reference keeps that verdict until superseded (`retainVerdictUntilSuperseded`, service.ts:26024; never-cached outcomes are the
 * ones with a marker, pending-ops.ts:77/407, and a landed batch has none), so the second call attaches to it. It must carry the same op id and not
 * be pending; a different id means a fresh batch was minted and throws. Two `merge_batch` calls at most, the second only after the op settled landed.
 * `batchBranchCount` is the ASSEMBLED count (decision 553ea58c), not the landed one; requiring it to equal the requested count is still the right
 * guard, because a candidate dropped or diverted at assembly lowers it, and the reference replays only when every candidate is finished
 * (`batchAlreadyFinished`, decision cf803152, "never a mixed batch": service.ts:24795/:24815 in the synced reference copy, :24667/:24687 in frozen v0.32.0).
 * Any other settled verdict (a refusal, a forfeit, a red gate) is never replayed here: use `batchVerdictOfOp` and read it from the gate status and the note.
 */
export async function batchResultOfLanded(orch, workerSessionIds, opts) {
  const site = siteOf();
  const t0 = Date.now();
  const first = await orch.call("merge_batch", { workerSessionIds });
  logSite("merge_batch", first.data, site, Date.now() - t0);
  if (first.data?.status !== "pending") return first;
  const opId = pendingOpId("merge_batch", first.data);
  const st = await awaitSettled(orch, opId, opts);
  if (st.outcome !== "pass" || st.batchLanded !== true || st.batchBranchCount !== workerSessionIds.length) throw new Error(`merge_batch op ${opId} settled ${st.outcome} (batchLanded ${st.batchLanded}, batchBranchCount ${st.batchBranchCount} of ${workerSessionIds.length}): not a batch whose every candidate was assembled and landed, so its result is never replayed; read it with batchVerdictOfOp`);
  const second = await orch.call("merge_batch", { workerSessionIds });
  if (second.data?.status === "pending" || second.data?.opId !== opId) throw new Error(`the replay of settled merge_batch op ${opId} answered ${JSON.stringify(second.data).slice(0, 300)}`);
  return second;
}

/** The manager's settle note for a batch op that went pending (reference onSettledAfterPending, sessions/service.ts:25903-25972), found by its `[op <id>]`. */
export const batchSettleNote = (c, mgr, opId) => waitFor(() => batchNoteForOp(c.promptsOf(mgr.sess.id), opId), { what: `the manager's settle note for batch op ${opId}`, timeoutMs: 30000 });

/**
 * One `merge_batch` call. A verdict is returned as it is. A `pending` answer names an op: its state is then read from the read-only `gate_status(opId)` until it settles,
 * and `merge_batch` is never called again. The settled state carries the gate-level verdict (outcome, skipReason, reason), not the batch result's own fields.
 */
export async function batchVerdictOfOp(orch, workerSessionIds, opts = {}) {
  const site = siteOf();
  const t0 = Date.now();
  const first = await orch.call("merge_batch", { workerSessionIds });
  logSite("merge_batch", first.data, site, Date.now() - t0);
  const answer = first.data;
  if (answer == null || typeof answer !== "object") throw new Error(`merge_batch answered nothing usable: ${JSON.stringify(first.data)} (status ${first.status})`);
  if (answer.status !== "pending") return { pending: false, opId: answer.opId, verdict: answer };
  const opId = pendingOpId("merge_batch", answer);
  return { pending: true, opId, status: await awaitSettled(orch, opId, opts) };
}
