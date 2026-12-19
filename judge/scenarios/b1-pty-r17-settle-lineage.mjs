// B1 pty round 17 (TS test pending-op-settle-lineage, cases (A) and (B), card 05c36bf4): a manager that recycles while its own worker_merge_confirm is still pending has the settle notice delivered to its live successor, never to the predecessor.
// The merge gate is a command held until a release file exists, so the confirm goes pending and the gate's end is placed by the judge after the recycle. (A) the gate passes and the successor is handed [loom:merge-done]; (B) it fails and the successor is handed [loom:merge-rejected], the push that suppresses the generic echo.
// Cases (C) gate/worker recycle, (D) merge_batch, (E) the still-live settle window and (F) the halted control are not built (see b1-pty-round17.tsv).
import { waitFor } from "../lib/client.mjs";
import { fixture, setCfg } from "../lib/fsgit.mjs";
import { holdUntil } from "../lib/gate-park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { afterQueued, occurrencesOf } from "../lib/notes.mjs";
import { successorOf } from "../lib/recycle.mjs";
import { S } from "../lib/runner.mjs";

const count = (prompts, tag) => occurrencesOf(prompts, tag);

const others = (prompts, tags) => tags.reduce((n, tag) => n + count(prompts, tag), 0);

const settle = (exit, tag, otherTags) => async (c) => {
  const f = await fixture(c, undefined, { gate: false });
  const hold = holdUntil(c, exit);
  c.status("(setup) a gate command that holds until released", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
  c.onDone(async () => { hold.release(); });
  const w = await idleWorker(c, f.mgr, "feat(judge): settle lineage worker");
  c.commitIn(w.worktreePath, "settle-lineage.txt", "x\n", "feat(judge): settle lineage work");
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  c.check("(setup) the worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).isError);
  const confirm = (await f.mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id })).data;
  c.eq("(setup) the confirm degrades to pending while the gate is held", [confirm.status, confirm.workerSessionId], ["pending", w.id]);
  const recycled = (await f.mgr.orch.call("recycle_me", { continuationPrompt: "successor: the settle handoff" })).data;
  c.check("(setup) the manager recycles with its merge still pending", !recycled.error, JSON.stringify(recycled).slice(0, 300));
  const next = await successorOf(c, f.mgr.sess.id);
  await waitFor(() => c.promptsOf(next.id).some((p) => p.includes("successor: the settle handoff")), { what: "the successor's handoff turn", timeoutMs: 60000 });
  const toPredecessor = async () => ((await c.api.get("/api/orchestration/events?kinds=session_message_queued")).json ?? []).filter((e) => e.workerSessionId === f.mgr.sess.id && [tag, ...otherTags].some((t) => String(e.detail?.text).includes(t))).length;
  c.eq("(setup) before the gate ends neither manager has a settle notice and none is recorded as queued for the predecessor", [count(c.promptsOf(next.id), tag), await toPredecessor()], [0, 0]);
  hold.release();
  await waitFor(() => count(c.promptsOf(next.id), tag) > 0, { what: `the successor's ${tag}`, timeoutMs: 60000 }).catch(() => null);
  await afterQueued(c, next.id);
  c.eq(`the successor is handed ${tag} once and no other settle notice, and none is recorded as queued for the dead predecessor`, [count(c.promptsOf(next.id), tag), others(c.promptsOf(next.id), otherTags), await toPredecessor()], [1, 0, 0]);
};

export default [
  S("pty-merge-done-notice-of-a-confirm-pending-when-the-manager-recycled-reaches-the-successor-and-never-the-predecessor", "a manager recycles while its worker's merge gate is held; when the gate passes the successor is handed the merge-done notice once and the predecessor none", ["worker_merge_confirm", "recycle_me"], settle(0, "[loom:merge-done]", ["[loom:merge-rejected]", "[loom:merge-failed]"])),
  S("pty-merge-rejected-notice-of-a-confirm-pending-when-the-manager-recycled-reaches-the-successor-and-never-the-predecessor", "a manager recycles while its worker's merge gate is held; when the gate fails the successor is handed the merge-rejected notice once and the predecessor none", ["worker_merge_confirm", "recycle_me"], settle(1, "[loom:merge-rejected]", ["[loom:merge-done]", "[loom:merge-failed]"])),
];
