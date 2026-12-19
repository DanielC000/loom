// B1 DB round 24, the human REST merge route is tracked like the manager's own confirm (TS test merge-rest-route-tracked, card 361520a0, its first section): a merge confirmed ONLY through POST /api/sessions/:id/merge leaves one durable pending_gate_ops row for the worker's merge key, settled with a pass verdict.
// No route returns the tombstone rows, so they are read from the daemon's own DB file with a read-only handle, before and after the call.
// Not asserted: the REST call and a manager's confirm attaching to one gate run, the bounded wait ceiling, and the dead-owner, recycled-owner and reparent recoveries (TS sections 2 to 6): each needs a gate the test controls call by call, which the judge's gate commands cannot give.
import { confirm, doneWorker, fixture } from "../lib/fsgit.mjs";
import { openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const rowsOf = (c, key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT key, state, verdict FROM pending_gate_ops WHERE key = ?").all(key).map((r) => ({ ...r })); } finally { db.close(); } };

export default [
  own("db-a-merge-through-the-rest-route-leaves-one-settled-pass-row-for-the-workers-merge-key", "a worker merged only through the REST merge route has no pending_gate_ops row before the call and exactly one settled row with a pass verdict under its merge key after it, and the merge landed", ["POST /api/sessions/:id/merge"], async (c) => {
    const { mgr } = await fixture(c);
    const w = await doneWorker(c, mgr, { "rest.txt": "r\n" }, "feat(judge): rest merge worker");
    const key = `merge:${w.id}`;
    c.eq("(row) negative control: the worker's merge key has no row before any confirm (TS L102)", rowsOf(c, key), []);
    const result = await confirm(mgr, w);
    c.eq("(row) the REST confirm answers merged (TS L105 and L106)", result.merged, true);
    c.eq("(row) exactly one row exists under the worker's merge key, settled with a pass verdict (TS L109 to L111)", rowsOf(c, key), [{ key, state: "settled", verdict: "pass" }]);
  }, { own: true }),
];
