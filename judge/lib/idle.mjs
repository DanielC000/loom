// Shared helpers of the worker-idle B1 scenarios (scenarios/b1-idle-r*.mjs). A queued-kind [loom:worker-idle] copy reaches only a BUSY manager on this reference (an idle manager's enqueue throws and the
// call site swallows it), so those scenarios hold the manager busy with FAKE:SLEEP across the worker's idle edge; an fyi copy is held on the manager and rides its next real turn.
// A turn can carry several notices (a coalesced run, a held fyi bundle), so every assertion runs on the notice's own segment, never on a whole turn. idleLines cuts at any next `[loom:` tag; idleSpans reads a notice that embeds a tag to its true end.
import { waitFor } from "./client.mjs";

export const HOLD_MS = 14000;
export const queueOf = async (c, id) => (await c.api.get(`/api/sessions/${id}/queue`)).json.pending;
export const calm = async (c, id) => {
  let ok = 0;
  await waitFor(async () => { ok = !(await c.sessionRow(id)).busy && !(await queueOf(c, id)).length ? ok + 1 : 0; return ok >= 12; }, { what: `session ${id} calm`, timeoutMs: 45000, intervalMs: 150 });
};
export const holdManager = async (c, mgr, ms = HOLD_MS) => {
  await calm(c, mgr.sess.id);
  c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: `FAKE:SLEEP ${ms}` }), 200);
  await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
};
/** The manager must still be asleep when the worker's turn has ended: a lost ordering is a red here, not a silent pass. */
export const assertManagerBusy = async (c, mgr) => c.check("(setup) the manager was still busy when the worker's turn ended", (await c.sessionRow(mgr.sess.id)).busy === true);
export const driveEdge = async (c, w, mgr) => {
  await calm(c, w.id);
  const n = c.promptsOf(w.id).length;
  c.status("(setup) the worker is given a turn", await c.api.post(`/api/sessions/${w.id}/input`, { text: "go on" }), 200);
  await waitFor(async () => c.promptsOf(w.id).length > n && (await c.sessionRow(w.id)).busy === false, { what: `worker ${w.id} turn ended`, timeoutMs: 30000 });
  if (mgr) await assertManagerBusy(c, mgr);
};
/** Everything the manager receives from `from` on, up to and including a marker queued behind the held notices. */
export const drained = async (c, mgr, from) => {
  const marker = c.uniq("MARK");
  c.status("(setup) a marker is queued behind the held notices", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: marker }), 200);
  await waitFor(() => c.promptsOf(mgr.sess.id).some((p) => p.includes(marker)), { what: "the marker reaching the manager", timeoutMs: 60000 });
  return c.promptsOf(mgr.sess.id).slice(from).join("\n---\n");
};
/** One segment per `[loom:worker-idle] worker <id>` tag, cut at the next `[loom:` tag, a turn rule or the end. */
export const idleLines = (text, id) => [...text.matchAll(new RegExp(`\\[loom:worker-idle\\] worker ${id}`, "g"))].map((m) => {
  const rest = text.slice(m.index);
  const cut = rest.slice(1).search(/\[loom:|\n---\n|──────/);
  return cut < 0 ? rest : rest.slice(0, cut + 1);
});
/** One span per notice, cut at the next `[loom:worker-idle]` tag, the next held fyi entry (`- [loom:<other>]`, the bundle's line format), the bundle's closing tag or a turn boundary, so a notice that embeds another tag mid-text (the merge-parked one names `[loom:merge-done]`) is read to its true end and no further. */
export const idleSpans = (text, id) => [...text.matchAll(new RegExp(`\\[loom:worker-idle\\] worker ${id}`, "g"))].map((m) => {
  const rest = text.slice(m.index);
  const cut = rest.slice(1).search(/\[loom:worker-idle\]|\s-\s+\[loom:|\[\/loom:fyi\]|\n---\n|──────/);
  return cut < 0 ? rest : rest.slice(0, cut + 1);
});
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A matcher for a whole notice copy: string parts are literal, RegExp parts are the holes (turn counter, minutes), and it must start and end exactly where the copy does. Test it on `span.trimEnd()`. */
export const wholeCopy = (...parts) => new RegExp(`^${parts.map((p) => (typeof p === "string" ? literal(p) : p.source)).join("")}$`);
/** The whole parked-awaiting-your-reply copy for a worker whose last report had `status` (test it on `span.trimEnd()`). */
export const parkedCopy = (id, task, status) => wholeCopy(`[loom:worker-idle] worker ${id} (task ${task}) is idle after calling worker_report(${status}) — it IS parked awaiting your reply, not stalled. If you haven't replied yet, worker_message it with direction; if it looks stuck anyway, pull it first: worker_transcript ${id}.`);
/** The manager stays idle across the edge: an FYI copy (wake, background or merge parked) is held, not enqueued, and rides the manager's next real turn, here the marker's. */
export const idleEdge = async (c, mgr, w) => {
  await calm(c, mgr.sess.id);
  const from = c.promptsOf(mgr.sess.id).length;
  await driveEdge(c, w);
  const text = await drained(c, mgr, from);
  const turns = c.promptsOf(mgr.sess.id).slice(from);
  const carrier = turns.find((p) => p.includes(`[loom:worker-idle] worker ${w.id}`));
  return { text, turns: turns.map((p) => p.slice(0, 80)), rode: !!carrier && carrier === turns.at(-1) && carrier.includes("[loom:fyi, no action needed]") };
};
/** Reads `from` after the manager is calm, so a notice left from an earlier edge is not counted, then holds the manager busy. */
export const nudge = async (c, mgr, w, ms) => {
  await calm(c, mgr.sess.id);
  const from = c.promptsOf(mgr.sess.id).length;
  await holdManager(c, mgr, ms);
  return { from, drive: () => driveEdge(c, w, mgr) };
};
export const idleWorker = async (c, mgr, title) => { const w = await c.worker(mgr, { title }); await c.idle(w.id); await calm(c, w.id); return w; };
export const report = async (w, args) => (await w.mcp()).call("worker_report", args);
export const wake = async (c, w, note) => {
  const t = await w.mcp("loom-tasks");
  const r = await t.call("wake_me", { minutes: 600, note });
  c.check(`(setup) ${note}: the wake is scheduled`, !r.isError, JSON.stringify(r.data));
  return Object.assign(t, { wakeAt: r.data?.wakeAt });
};
