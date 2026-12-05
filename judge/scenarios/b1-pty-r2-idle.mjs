// B1 pty round 2: the idle-manager watchdog (TS tests idle-watcher, idle-nudge-board-delta).
// The judge's own daemon runs with LOOM_IDLE_NUDGE_MINUTES=0.04 (a manager counts as idle after 2.4 seconds) and LOOM_IDLE_WATCH_INTERVAL_MS=5000 (the watcher's floor), so a nudge is
// waited for as an event instead of a clock. A silent tick is anchored on the watcher's own skip line for that manager, which it prints once whenever the reason changes.
import { waitFor } from "../lib/client.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const OPTS = { own: true, env: ENV };
const nudgesOf = (c, id) => notesOf(c.promptsOf(id), "[loom:idle]");
const soon = async (fn, what, timeoutMs = 45000) => { try { return await waitFor(fn, { what, timeoutMs }); } catch { return null; } };
const skipSeen = (c, id, reason) => soon(() => c.daemon.stdoutAll.includes(`[idle-watcher] skip ${id} reason=${reason}`), `the watcher's ${reason} skip line for ${id}`);
const escalationsOf = async (c, id) => (await c.api.get("/api/orchestration/events?kinds=idle_escalated")).json.filter((e) => e.managerSessionId === id);
const card = async (c, p, title, { held = false } = {}) => {
  const made = (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body: "judge body" })).json;
  if (held) c.status("(setup) the card is held", await c.api.post(`/api/tasks/${made.id}`, { held: true }), 200);
  return made;
};
const pause = (c, scope) => c.api.post("/api/orchestration/pause", { scope });
const resume = (c, scope) => c.api.post("/api/orchestration/resume", { scope });

export default [
  S("pty-idle-manager-is-nudged-with-its-board-and-escalated-once-after-two-unanswered-nudges", "an idle manager with one open card, one held card and no workers is nudged twice with a message that names the open card by id and title and states its held and deferred flags, leaves the held card out of the count, and carries the board-delta line; the third idle tick files one idle_escalated event instead of a nudge and the manager is then skipped as suppressed", ["POST /api/projects/:id/tasks"], async (c) => {
    const p = await c.project();
    const open = await card(c, p, "feat(judge): open card");
    await card(c, p, "feat(judge): held card", { held: true });
    const mgr = await c.manager(p);
    const id = mgr.sess.id;
    await soon(() => nudgesOf(c, id).length >= 2, "two idle nudges");
    const esc = await soon(async () => { const e = await escalationsOf(c, id); return e.length ? e : null; }, "the idle_escalated event");
    c.check("the watcher skips the manager as suppressed once it escalated", !!(await skipSeen(c, id, "suppressed")), c.daemon.stdoutTail.slice(-600));
    const nudges = nudgesOf(c, id);
    c.eq("exactly two nudges were sent before the escalation", nudges.length, 2);
    const first = nudges[0] ?? "";
    c.check("the nudge asks why the manager is idle and points at idle_report", /Why are you idle\?/.test(first) && first.includes("idle_report"), first);
    c.check("it names the one open card by id prefix and title with both flags false, and counts only that card", first.includes(`no live workers and 1 actionable task(s): ${open.id.slice(0, 8)} feat(judge): open card (held:false, deferred:false)`), first);
    c.check("the held card is not named", !first.includes("held card"), first);
    c.check("it carries the board-delta line saying no board read was recorded, and the hint not to re-pull the board", first.includes("[loom:board-delta] not computed") && first.includes("no need to re-pull the whole board"), first);
    c.eq("one idle_escalated event for that manager, carrying the cap reason and the unanswered count", [(esc ?? []).length, esc?.[0]?.detail], [1, { reason: "unanswered_cap", unanswered: 2 }]);
    c.eq("later ticks add neither another escalation nor another nudge", [(await escalationsOf(c, id)).length, nudgesOf(c, id).length], [1, 2]);
  }, OPTS),

  S("pty-idle-manager-with-only-a-held-card-or-a-disabled-watcher-or-a-pause-is-skipped", "an idle manager is not nudged while its board holds only a held card, while its project turned the idle nudge off, or while its own scope is paused, each skip named on the watcher's own line, and the paused one is nudged once resumed", ["POST /api/orchestration/pause", "POST /api/orchestration/resume", "PATCH /api/projects/:id/config"], async (c) => {
    c.status("(setup) every scope is paused while the three managers are made", await pause(c, "global"), 200);
    const pHeld = await c.project();
    await card(c, pHeld, "feat(judge): held only", { held: true });
    const held = await c.manager(pHeld);
    const pOff = await c.project();
    c.status("(setup) this project turns the idle nudge off", await c.api.patch(`/api/projects/${pOff.id}/config`, { config: { orchestration: { idleNudgeMinutes: 0 } } }), 200);
    await card(c, pOff, "feat(judge): open card in a project with the watcher off");
    const off = await c.manager(pOff);
    const pPause = await c.project();
    await card(c, pPause, "feat(judge): open card of a paused manager");
    const paused = await c.manager(pPause);
    c.status("(setup) the third manager's own scope is paused", await pause(c, paused.sess.id), 200);
    c.status("(setup) the global pause is lifted", await resume(c, "global"), 200);

    c.check("a board holding only a held card is skipped as nothing actionable", !!(await skipSeen(c, held.sess.id, "nothing-actionable")), c.daemon.stdoutTail.slice(-500));
    c.check("a project with the idle nudge off is skipped as disabled", !!(await skipSeen(c, off.sess.id, "disabled")), c.daemon.stdoutTail.slice(-500));
    c.check("a manager whose own scope is paused is skipped as human-paused", !!(await skipSeen(c, paused.sess.id, "human-paused")), c.daemon.stdoutTail.slice(-500));
    c.eq("none of the three has been nudged", [held, off, paused].map((m) => nudgesOf(c, m.sess.id).length), [0, 0, 0]);
    c.status("the paused scope is resumed", await resume(c, paused.sess.id), 200);
    const got = await soon(() => nudgesOf(c, paused.sess.id).length >= 1, "the resumed manager's nudge");
    c.check("the resumed manager is nudged", !!got);
    c.eq("the held-only and the disabled managers were evaluated in that same tick and are still not nudged", [held, off].map((m) => nudgesOf(c, m.sess.id).length), [0, 0]);
  }, OPTS),

  S("pty-idle-report-snoozes-or-suppresses-the-nudges-and-working-resumes-them", "after its first nudge a manager that reports waiting is skipped as snoozed, one that reports done is skipped as suppressed, and neither is nudged again, while one that reports working is nudged again on a later tick", ["POST /mcp/:sessionId (loom-orchestration idle_report)"], async (c) => {
    c.status("(setup) every scope is paused while the three managers are made", await pause(c, "global"), 200);
    const make = async (title) => { const p = await c.project(); await card(c, p, title); return c.manager(p); };
    const waiting = await make("feat(judge): card of the waiting manager");
    const done = await make("feat(judge): card of the done manager");
    const working = await make("feat(judge): card of the working manager");
    c.status("(setup) the global pause is lifted", await resume(c, "global"), 200);
    const say = async (m, state) => {
      const first = await soon(() => nudgesOf(c, m.sess.id).length >= 1, "a first nudge");
      c.check(`the ${state} manager got its first nudge`, !!first);
      c.eq(`the ${state} report is recorded`, (await m.orch.call("idle_report", { state })).data.recorded, true);
      return nudgesOf(c, m.sess.id).length;
    };
    await say(waiting, "waiting");
    await say(done, "done");
    const workingAtReport = await say(working, "working");
    c.check("the waiting manager is skipped as snoozed", !!(await skipSeen(c, waiting.sess.id, "snoozed")), c.daemon.stdoutTail.slice(-500));
    c.check("the done manager is skipped as suppressed", !!(await skipSeen(c, done.sess.id, "suppressed")), c.daemon.stdoutTail.slice(-500));
    c.check("the working manager is nudged again", !!(await soon(() => nudgesOf(c, working.sess.id).length > workingAtReport, `a nudge of the working manager past the ${workingAtReport} it had at its report`)));
    c.eq("the waiting and the done managers still have only their first nudge", [waiting, done].map((m) => nudgesOf(c, m.sess.id).length), [1, 1]);  }, OPTS),

  S("pty-idle-nudge-digests-the-board-since-the-managers-own-last-read", "the nudge of a manager that never read its board says the delta was not computed, the nudge of one that read it with tasks_list and then had a card created names that card as created since its last read, and after a second read the next nudge says zero changes", ["POST /mcp/:sessionId (loom-tasks tasks_list)", "POST /api/orchestration/pause"], async (c) => {
    c.status("(setup) every scope is paused while the two managers are made and one reads its board", await pause(c, "global"), 200);
    const pA = await c.project();
    await card(c, pA, "feat(judge): card of the manager that never reads");
    const never = await c.manager(pA);
    const pB = await c.project();
    await card(c, pB, "feat(judge): first card of the manager that reads");
    const reads = await c.manager(pB);
    const tasks = c.mcp(reads.sess);
    await tasks.init();
    c.eq("(setup) the manager reads its board", (await tasks.call("tasks_list", {})).isError, false);
    const added = await card(c, pB, "feat(judge): card created after the read");
    c.status("(setup) the global pause is lifted", await resume(c, "global"), 200);
    await soon(() => nudgesOf(c, reads.sess.id).length >= 1, "a first nudge of the reading manager");
    c.status("(setup) the scopes are paused again so the second read lands before the next nudge", await pause(c, "global"), 200);
    c.eq("(setup) the manager reads its board again", (await tasks.call("tasks_list", {})).isError, false);
    c.status("(setup) the pause is lifted", await resume(c, "global"), 200);
    await soon(() => nudgesOf(c, never.sess.id).length >= 1, "a first nudge of the other manager");
    const neverNudge = nudgesOf(c, never.sess.id)[0] ?? "";
    const readsNudge = nudgesOf(c, reads.sess.id)[0] ?? "";
    c.check("the manager that never read says the delta was not computed, and not as a measured zero", neverNudge.includes("[loom:board-delta] not computed") && !neverNudge.includes("0 changes"), neverNudge);
    c.check("the manager that read is told one card was created since its read, naming it", /\[loom:board-delta\] since your last board read \(.*\): 1 created \(/.test(readsNudge) && readsNudge.includes(added.id.slice(0, 8)), readsNudge);

    await soon(() => nudgesOf(c, reads.sess.id).length >= 2, "a second nudge");
    const second = nudgesOf(c, reads.sess.id)[1] ?? "";
    c.check("the next nudge reports a measured zero since the second read", /\[loom:board-delta\] 0 changes since your last board read \(.*\) — nothing new to re-check\./.test(second), second);
  }, OPTS),
];
