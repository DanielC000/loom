// B1 idle round 10: the unconfirmed-kickoff signals of a worker whose first kickoff is large (TS tests kickoff-confirm-pending-field-expiry and worker-stop-kickoff-confirm-pending-warning).
// The TS tests drive a stub pty. Here a real worker's engine reads its kickoff at once and holds back the UserPromptSubmit hook (FAKE:HOLD_CONFIRM); the daemon's give-up hold is shortened (LOOM_GIVE_UP_HOLD_MS), whose suppressed give-up marks the composer dirty with the kickoff's size while the confirmation is still held.
import { waitFor } from "../lib/client.mjs";
import { calm } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_GIVE_UP_HOLD_MS: "3000" };
const WINDOW_FLOOR_MS = 60000;
const SCALE_ABOVE_CHARS = 8000;
const CHARS_PER_MS = 0.1;
const WINDOW_MAX_EXTRA_MS = 360000;
const expectedWindowMs = (len) => WINDOW_FLOOR_MS + Math.min(WINDOW_MAX_EXTRA_MS, Math.ceil((len - SCALE_ABOVE_CHARS) / CHARS_PER_MS));
const kickoff = (holdMs, chars) => `FAKE:HOLD_CONFIRM ${holdMs} FAKE:LATE_TRANSCRIPT ${"k".repeat(chars)}`;
const rowOf = async (mgr, id) => (await mgr.orch.call("worker_list")).data.find((r) => r.workerSessionId === id);
const dirty = (mgr, id) => waitFor(async () => ((await rowOf(mgr, id))?.composerDirtyLen > 0 ? true : null), { what: `the composer of ${id} marked dirty by the give-up`, timeoutMs: 40000 });

export default [
  S("mcp-large-held-kickoff-reads-pending-on-worker-list-and-status-and-an-ordinary-one-does-not", "a worker whose large kickoff is unconfirmed reads kickoffConfirmPending with its size and the floor-plus-scaled window on worker_list and worker_status, an ordinary-sized held kickoff reads null, and the field reads null after the confirmation cleared the size", ["worker_list", "worker_status", "worker_spawn"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kcp"), { config: { orchestration: { maxConcurrentWorkers: 3 } } }));
    const status = async (id) => (await mgr.orch.call("worker_status", { workerSessionId: id })).data;

    const big = await c.worker(mgr, { title: "feat(judge): large held kickoff", kickoffPrompt: kickoff(25000, 12000) });
    const small = await c.worker(mgr, { title: "feat(judge): ordinary held kickoff", kickoffPrompt: kickoff(25000, 200) });
    await dirty(mgr, big.id);
    await dirty(mgr, small.id);

    const bigRow = await rowOf(mgr, big.id);
    const bigStatus = await status(big.id);
    c.check("(setup) the large kickoff is still unconfirmed: no completed turn yet", bigRow?.neverCompletedTurn === true,JSON.stringify(bigRow)?.slice(0, 300));
    const pending = bigRow?.kickoffConfirmPending;
    c.check("(1) worker_list reads kickoffConfirmPending as an object carrying the kickoff size", pending && typeof pending === "object" && pending.composerDirtyLen > SCALE_ABOVE_CHARS, JSON.stringify(pending));
    c.eq("(2) its window is the flat floor plus the scaled extra for exactly that size", pending?.windowMs, expectedWindowMs(pending?.composerDirtyLen));
    const { sinceMs: _a, ...pendingNoClock } = pending ?? {};
    const { sinceMs: _b, ...statusNoClock } = bigStatus.kickoffConfirmPending ?? {};
    c.eq("(3) worker_status reads the same size and window (the elapsed-time key aside)", statusNoClock, pendingNoClock);

    const smallRow = await rowOf(mgr, small.id);
    c.check("(setup) the ordinary kickoff is unconfirmed too, with a marked composer", smallRow?.neverCompletedTurn === true && smallRow?.composerDirtyLen > 0, JSON.stringify(smallRow)?.slice(0, 300));
    c.check("(4) the large kickoff was read well inside the 60 s floor, so the ordinary one's null is its size and not its age", pending?.sinceMs < WINDOW_FLOOR_MS, JSON.stringify(pending));
    c.eq("(4) an ordinary-sized held kickoff reads null on worker_list", smallRow?.kickoffConfirmPending, null);
    c.eq("(4) and null on worker_status", (await status(small.id)).kickoffConfirmPending, null);

    await waitFor(async () => ((await rowOf(mgr, big.id))?.neverCompletedTurn === false ? true : null), { what: "the held kickoff confirmed and its first turn ended", timeoutMs: 60000 });
    const after = await rowOf(mgr, big.id);
    c.eq("(setup) the large kickoff's first turn completed", after?.neverCompletedTurn, false);
    c.eq("(5) after the confirmation (which clears the size) the field is null on worker_list; no guard check", after?.kickoffConfirmPending, null);
    c.eq("(5) and null on worker_status; no guard check", (await status(big.id)).kickoffConfirmPending, null);
    for (const x of [big, small]) await mgr.orch.call("worker_stop", { workerSessionId: x.id });
  }, { own: true, env: ENV }),

  S("mcp-worker-stop-of-a-large-unconfirmed-kickoff-warns-and-still-stops-and-no-other-stop-warns", "worker_stop answers stopped true with an advisory kickoffConfirmPendingWarning naming the kickoff size when the large kickoff was unconfirmed, and carries no warning for an ordinary held kickoff or for a worker whose kickoff confirmed", ["worker_stop", "worker_spawn"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kcw"), { config: { orchestration: { maxConcurrentWorkers: 3 } } }));
    const stop = async (id) => (await mgr.orch.call("worker_stop", { workerSessionId: id })).data;

    const big = await c.worker(mgr, { title: "feat(judge): large stop kickoff", kickoffPrompt: kickoff(40000, 12000) });
    const small = await c.worker(mgr, { title: "feat(judge): ordinary stop kickoff", kickoffPrompt: kickoff(40000, 200) });
    const done = await c.worker(mgr, { title: "feat(judge): large confirmed kickoff", kickoffPrompt: kickoff(8000, 12000) });
    await dirty(mgr, big.id);
    await dirty(mgr, small.id);
    await c.idle(done.id);
    await calm(c, done.id);
    const doneRow = await rowOf(mgr, done.id);
    c.eq("(setup) the large kickoff of the third worker confirmed and its first turn ended", doneRow?.neverCompletedTurn, false);
    const bigRow = await rowOf(mgr, big.id);
    c.check("(setup) the first worker's large kickoff is still unconfirmed", bigRow?.neverCompletedTurn === true && bigRow?.kickoffConfirmPending?.composerDirtyLen > SCALE_ABOVE_CHARS, JSON.stringify(bigRow)?.slice(0, 300));

    const stoppedBig = await stop(big.id);
    c.eq("(1) the stop of the unconfirmed large kickoff still stops it", stoppedBig.stopped, true);
    const warning = stoppedBig.kickoffConfirmPendingWarning;
    c.check("(2) it carries an advisory warning naming the kickoff's own character count", typeof warning === "string" && warning.includes(`(${bigRow?.kickoffConfirmPending?.composerDirtyLen} chars)`), JSON.stringify(stoppedBig).slice(0, 400));
    c.check("(2) the warning names the window in seconds and says it is advisory", typeof warning === "string" && warning.includes(`~${Math.round(expectedWindowMs(bigRow?.kickoffConfirmPending?.composerDirtyLen) / 1000)}s`) && /advisory/.test(warning), JSON.stringify(warning)?.slice(0, 400));

    const stoppedSmall = await stop(small.id);
    c.eq("(3) the stop of an ordinary held kickoff still stops it", stoppedSmall.stopped, true);
    c.check("(3) and carries no warning key at all", !("kickoffConfirmPendingWarning" in stoppedSmall), JSON.stringify(stoppedSmall));

    const stoppedDone = await stop(done.id);
    c.eq("(4) the stop of a worker whose large kickoff confirmed still stops it", stoppedDone.stopped, true);
    c.check("(4) and carries no warning key at all (the confirmation cleared the size; no guard check)", !("kickoffConfirmPendingWarning" in stoppedDone), JSON.stringify(stoppedDone));
  }, { own: true, env: ENV }),

  S("mcp-large-size-with-a-started-first-turn-reads-no-pending-field-and-no-stop-warning-and-the-size-outlives-the-stop", "while a large kickoff's composer is marked and the engine has printed after the daemon's Enter, worker_list and worker_status read no pending field and worker_stop carries no warning, and after the held Stop the size is still large", ["worker_list", "worker_status", "worker_stop", "worker_spawn"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kcs"), { config: { orchestration: { maxConcurrentWorkers: 2 } } }));
    const stop = async (id) => (await mgr.orch.call("worker_stop", { workerSessionId: id })).data;
    const status = async (id) => (await mgr.orch.call("worker_status", { workerSessionId: id })).data;
    const text = (holdMs) => `FAKE:HOLD_CONFIRM ${holdMs} FAKE:ENTER_OUTPUT ${"k".repeat(12000)}`;
    const marked = (id) => waitFor(async () => ((await rowOf(mgr, id))?.composerDirtyLen > SCALE_ABOVE_CHARS ? true : null), { what: `the composer of ${id} marked with the large kickoff`, timeoutMs: 40000 });

    const held = await c.worker(mgr, { title: "feat(judge): large mark during the hold", kickoffPrompt: text(40000) });
    const ran = await c.worker(mgr, { title: "feat(judge): large mark after the stop", kickoffPrompt: text(12000) });
    await marked(held.id);
    await marked(ran.id);

    const quiet = async (id) => {
      let row;
      await waitFor(async () => { row = await rowOf(mgr, id); return row?.kickoffConfirmPending === null ? true : null; }, { what: `the pending field of ${id} read null`, timeoutMs: 15000 }).catch(() => {});
      return row;
    };
    const heldRow = await quiet(held.id);
    c.check("(setup) the first worker has no completed turn and a size above the scale threshold", heldRow?.neverCompletedTurn === true && heldRow?.composerDirtyLen > SCALE_ABOVE_CHARS, JSON.stringify(heldRow)?.slice(0, 300));
    c.eq("(1) worker_list reads no pending field while the size is large", heldRow?.kickoffConfirmPending, null);
    c.eq("(1) and worker_status reads none either", (await status(held.id)).kickoffConfirmPending, null);
    const stoppedHeld = await stop(held.id);
    c.eq("(2) the stop still stops the worker", stoppedHeld.stopped, true);
    c.check("(2) and carries no warning key although the size is large", !("kickoffConfirmPendingWarning" in stoppedHeld), JSON.stringify(stoppedHeld));

    await waitFor(async () => ((await rowOf(mgr, ran.id))?.neverCompletedTurn === false ? true : null), { what: "the held kickoff confirmed and the first turn ended", timeoutMs: 60000 });
    const after = await quiet(ran.id);
    c.check("(3) after the first turn the size is still above the scale threshold", after?.composerDirtyLen > SCALE_ABOVE_CHARS, JSON.stringify(after)?.slice(0, 300));
    c.eq("(3) and worker_list reads no pending field", after?.kickoffConfirmPending, null);
    c.eq("(3) and worker_status reads none either", (await status(ran.id)).kickoffConfirmPending, null);
    const stoppedRan = await stop(ran.id);
    c.check("(3) and the stop of that worker carries no warning key", !("kickoffConfirmPendingWarning" in stoppedRan), JSON.stringify(stoppedRan));
  }, { own: true, env: ENV }),
];
