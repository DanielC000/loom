// RECONSTRUCTION (not the code that produced probe-exit-run1-4.txt).
// NOT REGISTERED: the probe behind the A4/A5 note of runs/cccf796c-r15/README.md, kept so its four runs (probe-exit-run1.txt to run4.txt) can be repeated.
// Re-run: copy this file to judge/scenarios/zz-probe-r15.mjs, run `node judge/run.mjs --filter probe-r15`, delete the copy; in the copy the imports must be `../lib/...`, not `../../../lib/...`. It is not a judge check: its only assertions are that the successor reached ready and then exited.
// A halted manager recycle (wakes fault planted), a successor that boots normally, and a FAKE:EXIT 1 sent through the human composer route the moment its row first reads ready.
// The run records the gap between the first ready read and the input, whether the successor ended, and whether a recycle_fleet_recovered event followed within 8 s.
import { waitFor } from "../../../lib/client.mjs";
import { halted, softWait } from "../../../lib/halted-recycle.mjs";
import { eventsOf, rowOf } from "../../../lib/never-started.mjs";
import { own } from "../../../lib/runner.mjs";

export default [
  own("probe-r15-halted-successor-fake-exit-at-ready", "probe: a halted recycle's successor told to exit as soon as its row reads ready", ["POST /api/sessions/:id/input"], async (c) => {
    const h = await halted(c, "wake of the probe lineage", { withWorker: true });
    const readySeen = await waitFor(async () => !!(await rowOf(c, h.b.id))?.reachedReadyAt, { what: "the successor reaching ready", timeoutMs: 40000 }).then(() => true, () => false);
    const t0 = Date.now();
    const input = await c.api.post(`/api/sessions/${h.b.id}/input`, { text: "FAKE:EXIT 1" });
    const gapMs = Date.now() - t0;
    await softWait(async () => (await rowOf(c, h.b.id))?.processState === "exited", { what: "the successor ending", timeoutMs: 15000 });
    await softWait(async () => (await eventsOf(c, "recycle_fleet_recovered")).some((e) => e.detail?.deadSuccessorId === h.b.id), { what: "a fleet-recovered event", timeoutMs: 8000 });
    const recovered = (await eventsOf(c, "recycle_fleet_recovered")).filter((e) => e.detail?.deadSuccessorId === h.b.id).length;
    const state = (await rowOf(c, h.b.id))?.processState;
    console.log("PROBE", JSON.stringify({ readySeen, inputStatus: input.status, gapMs, recovered, state }));
    c.check("(setup) the successor reached ready", readySeen);
    c.status("(setup) the exit order is accepted", input, 200);
    c.eq("the successor ended", state, "exited");
  }),
];
