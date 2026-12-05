// B1 DB round 14, a solo merge confirm whose owning manager is recycled, or whose worker is reparented, while the merge gate runs (TS test merge-confirm-solo-owner-recycle).
// The in-flight confirm is a raw call (it answers pending after its sync budget); the gate is held by the fixture's holding gate command.
import { waitFor } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { eventsOf, nextOf } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";
import { doneWorker, fixture, git, holdGate, setCfg } from "../lib/fsgit.mjs";

/** A manager with a done worker whose solo merge confirm is in flight, parked at its held gate command. */
async function confirmHeld(c, file) {
  const f = await fixture(c, { "base.txt": "base\n" }, { gate: false });
  const hold = holdGate(c);
  c.onDone(async () => { hold.release(); });
  c.status("(setup) install the holding gate", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
  const w = await doneWorker(c, f.mgr, { [file]: "from the worker\n" });
  const inflight = f.mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
  await waitFor(() => hold.runs() >= 1, { what: "the held gate running for the confirm", timeoutMs: 60000 });
  return { f, hold, w, inflight };
}
const mergeDone = async (c, w) => (await eventsOf(c, "merge_done")).filter((e) => e.workerSessionId === w.id);

export default [
  own("db-a-solo-merge-confirm-whose-manager-recycled-mid-gate-is-finished-under-the-successor", "a solo worker_merge_confirm whose manager recycles while the gate runs still lands the branch, and the one merge_done event is attributed to the successor that now owns the worker, not to the retired manager", ["worker_merge_confirm", "recycle_me", "worker_report", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    const { f, hold, w, inflight } = await confirmHeld(c, "feature.txt");
    const recycled = (await f.mgr.orch.call("recycle_me", { continuationPrompt: "successor: a merge gate is running" })).data;
    const b = await nextOf(c, f.mgr.sess.id);
    c.eq("(setup) the manager recycled to a successor mid-gate and the worker belongs to it", [recycled.error ?? null, recycled.newManagerSessionId === b.id, (await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.parentSessionId], [null, true, b.id]);
    c.eq("(setup) the in-flight confirm is still pending and nothing is merged yet", [(await inflight).data?.status, (await mergeDone(c, w)).length], ["pending", 0]);
    hold.release();
    const done = await waitFor(async () => { const e = await mergeDone(c, w); return e.length ? e : null; }, { what: "the merge_done event", timeoutMs: 60000 });
    c.eq("exactly one merge_done event is filed and it is attributed to the successor", [done.length, done[0].managerSessionId], [1, b.id]);
    c.eq("the worker's file landed on the canonical branch", git(f.repo, "show", "HEAD:feature.txt"), "from the worker");
  }),

  own("db-a-solo-merge-confirm-whose-worker-moved-to-an-unrelated-manager-mid-gate-keeps-the-confirming-manager", "a solo worker_merge_confirm whose worker is reparented to an unrelated manager while the gate runs still lands the branch, and the merge_done event keeps the confirming manager and never adopts the unrelated one", ["worker_merge_confirm", "worker_report", "GET /api/orchestration/events"], async (c) => {
    const { f, hold, w, inflight } = await confirmHeld(c, "feature.txt");
    const other = await c.manager();
    editLive(c, (db) => db.prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?").run(other.sess.id, w.id));
    c.eq("(setup) the worker now belongs to the unrelated manager and the confirm is still pending", [(await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.parentSessionId, (await inflight).data?.status], [other.sess.id, "pending"]);
    hold.release();
    const done = await waitFor(async () => { const e = await mergeDone(c, w); return e.length ? e : null; }, { what: "the merge_done event", timeoutMs: 60000 });
    c.eq("exactly one merge_done event is filed and it keeps the confirming manager", [done.length, done[0].managerSessionId], [1, f.mgr.sess.id]);
    c.eq("the worker's file landed on the canonical branch", git(f.repo, "show", "HEAD:feature.txt"), "from the worker");
  }),
];
