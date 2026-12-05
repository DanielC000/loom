// B1 pty round 2: what a daemon restart tells the sessions it resumes (TS tests restart-resume-coherence, restart-draft-loss-note, restart-wake-classification).
// The restart is the one the supervised daemon_restart tool leaves behind: the judge stops its own daemon, writes the restart-intent file the tool would have written
// into the daemon home, and boots the daemon over it (lib/legacy-db.mjs downgradeAndBoot); the boot resumes every captured session and the fake engine records the turns it is given.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:daemon-restarted]";
const nudgesOf = (c, id) => notesOf(c.promptsOf(id), TAG);
const FILE_READ_NOTE = /file-read tracking/;
const RE_READ = /Read a file again before you Edit it/;
const DRAFT_NOTE = /UNSENT draft sitting in your raw-terminal input box/;

/** Boots the daemon over a restart intent naming `entries`, waits until every named session has an engine again, and until the boot says the fleet was resumed. */
async function restartOver(c, requester, entries, { expectNudged, intentExtra = {} }) {
  const ids = entries.map((e) => e.sessionId);
  for (const id of ids) await waitFor(async () => (await c.sessionRow(id))?.engineSessionId, { what: `engine session id of ${id}` });
  const before = ids.map((id) => c.bootCount(id));
  const intent = { reason: "deploy merged daemon code", managerSessionId: requester, requestedAt: new Date().toISOString(), resume: entries, ...intentExtra };
  await downgradeAndBoot(c, () => fs.writeFileSync(path.join(c.daemon.loomHome, "restart-intent.json"), JSON.stringify(intent)));
  for (const [k, id] of ids.entries()) await c.bootAfter(id, before[k], { timeoutMs: 60000 });
  await waitFor(() => c.daemon.stdoutTail.includes(`self-host restart: resumed ${ids.length} session(s)`), { what: "the boot's fleet-resumed line", timeoutMs: 40000 });
  await waitFor(() => expectNudged.every((id) => nudgesOf(c, id).length >= 1), { what: "the resume turns of the sessions that get one", timeoutMs: 70000 });
}

const plainSession = async (c, project) => {
  const sess = await c.session((await c.agent(project.id)).id);
  await c.mcp(sess).init();
  return sess;
};

export default [
  S("pty-restart-resume-is-one-coherent-turn-per-nudged-session-and-silent-for-the-rest", "a daemon restart that resumes a requester manager, its worker, a plain session and a bystander manager of another project with nothing to do gives the requester and the worker exactly one turn each, the daemon-restarted note carrying the file-read reset and the requester's code-is-live wording or the worker's continue wording and no bare-continue disclaimer, and gives the plain session and the bystander no turn", ["POST /api/agents/:id/sessions", "POST /internal/shutdown"], async (c) => {
    const req = await c.manager();
    await c.idle(req.sess.id);
    const w = await c.worker(req);
    await w.mcp();
    const plain = await plainSession(c, req.p);
    const by = await c.manager();
    await c.idle(by.sess.id);
    await restartOver(c, req.sess.id, [
      { sessionId: req.sess.id, role: "manager", parentSessionId: null },
      { sessionId: w.id, role: "worker", parentSessionId: req.sess.id },
      { sessionId: plain.id, role: null, parentSessionId: null },
      { sessionId: by.sess.id, role: "manager", parentSessionId: null },
    ], { expectNudged: [req.sess.id, w.id] });

    const reqTurns = nudgesOf(c, req.sess.id);
    const wTurns = nudgesOf(c, w.id);
    c.eq("the requester and the worker each get exactly one daemon-restarted turn", [reqTurns.length, wTurns.length], [1, 1]);
    c.check("the requester's turn says the merged code is now live", /now LIVE/.test(reqTurns[0]), reqTurns[0]);
    c.check("the worker's turn tells it to continue its assigned task", /Continue your assigned task/.test(wTurns[0]), wTurns[0]);
    c.eq("both turns note that the restart reset the file-read tracking and say to read a file again before editing it", [reqTurns[0], wTurns[0]].map((t) => FILE_READ_NOTE.test(t) && RE_READ.test(t)), [true, true]);
    c.eq("neither turn carries the bare-continue disclaimer", [reqTurns[0], wTurns[0]].map((t) => /Continue from where you left off/.test(t) || /treat them as a single turn/.test(t)), [false, false]);
    c.eq("neither session was handed a standalone bare-continue turn", [req.sess.id, w.id].map((id) => c.promptsOf(id).some((p) => /^\s*continue from where you left off\.?\s*$/i.test(p))), [false, false]);
    c.eq("the plain session and the bystander manager were resumed and got no daemon-restarted turn", [nudgesOf(c, plain.id).length, nudgesOf(c, by.sess.id).length], [0, 0]);
  }, { own: true }),

  S("pty-restart-resume-tells-a-session-with-an-unsent-draft-that-the-draft-was-lost", "a session that had an unsent draft in its input box when the restart was captured is told so on resume: a worker gets the note on its continue turn, a bystander manager and a plain session that would otherwise resume silently get a turn that is only the note, and the requester's code-is-live turn carries it, while a bystander manager without a draft still gets nothing", ["POST /api/agents/:id/sessions", "POST /internal/shutdown"], async (c) => {
    const req = await c.manager();
    await c.idle(req.sess.id);
    const w = await c.worker(req);
    await w.mcp();
    const plain = await plainSession(c, req.p);
    const byDraft = await c.manager();
    await c.idle(byDraft.sess.id);
    const byClean = await c.manager();
    await c.idle(byClean.sess.id);
    await restartOver(c, req.sess.id, [
      { sessionId: req.sess.id, role: "manager", parentSessionId: null, hadUnsentDraft: true },
      { sessionId: w.id, role: "worker", parentSessionId: req.sess.id, hadUnsentDraft: true },
      { sessionId: plain.id, role: null, parentSessionId: null, hadUnsentDraft: true },
      { sessionId: byDraft.sess.id, role: "manager", parentSessionId: null, hadUnsentDraft: true },
      { sessionId: byClean.sess.id, role: "manager", parentSessionId: null },
    ], { expectNudged: [req.sess.id, w.id, plain.id, byDraft.sess.id] });

    const turns = (id) => nudgesOf(c, id);
    c.eq("each of the four sessions with a draft gets the lost-draft note", [req.sess.id, w.id, plain.id, byDraft.sess.id].map((id) => DRAFT_NOTE.test(turns(id).join("\n"))), [true, true, true, true]);
    c.eq("the worker's note rides its one continue turn", [turns(w.id).length, /Continue your assigned task/.test(turns(w.id)[0])], [1, true]);
    c.check("the requester's code-is-live turn carries the note", /now LIVE/.test(turns(req.sess.id)[0]) && DRAFT_NOTE.test(turns(req.sess.id)[0]), turns(req.sess.id)[0]);
    c.eq("the plain session and the bystander manager with a draft each get one turn that is only the resume line and the note", [plain.id, byDraft.sess.id].map((id) => [turns(id).length, /^\[loom:daemon-restarted\] .*You were resumed\./.test(turns(id)[0] ?? ""), /Continue|re-check/.test(turns(id)[0] ?? "")]), [[1, true, false], [1, true, false]]);
    c.eq("the bystander manager without a draft gets no turn", turns(byClean.sess.id).length, 0);
  }, { own: true }),

  S("pty-restart-resume-gives-a-bystander-manager-a-turn-only-when-the-restart-touched-it", "when another manager asked for the restart, a bystander manager with an empty board and no workers resumes with no turn, while a bystander whose live worker was resumed with it is told who restarted the daemon and that one of its workers was resumed, in manager wording that sends it back to its workers", ["POST /api/agents/:id/sessions", "POST /internal/shutdown"], async (c) => {
    const req = await c.manager();
    await c.idle(req.sess.id);
    const quiet = await c.manager();
    await c.idle(quiet.sess.id);
    const busy = await c.manager();
    await c.idle(busy.sess.id);
    const w = await c.worker(busy);
    await w.mcp();
    await restartOver(c, req.sess.id, [
      { sessionId: req.sess.id, role: "manager", parentSessionId: null },
      { sessionId: quiet.sess.id, role: "manager", parentSessionId: null },
      { sessionId: busy.sess.id, role: "manager", parentSessionId: null },
      { sessionId: w.id, role: "worker", parentSessionId: busy.sess.id },
    ], { expectNudged: [req.sess.id, busy.sess.id, w.id] });

    const turn = nudgesOf(c, busy.sess.id)[0];
    c.eq("the requester gets the code-is-live turn", /now LIVE/.test(nudgesOf(c, req.sess.id)[0]), true);
    c.eq("the bystander manager with nothing on its board and no worker gets no turn", nudgesOf(c, quiet.sess.id).length, 0);
    c.eq("the bystander whose worker was resumed gets exactly one turn", nudgesOf(c, busy.sess.id).length, 1);
    c.check("that turn names the other manager's restart and says one of its live workers was resumed", /Another manager restarted the daemon/.test(turn) && /1 of your live workers were resumed/.test(turn), turn);
    c.check("it is manager wording: resume orchestrating and re-check the workers, never the worker's continue line", /Resume orchestrating from where you left off/.test(turn) && !/Continue your assigned task/.test(turn), turn);
  }, { own: true }),

  S("pty-restart-resume-names-the-cap-queued-spawns-the-restart-dropped", "a restart whose intent lists cap-queued worker_spawn intents tells each manager that had some, by one note naming the intent's op id, card, queue time and label and saying the restart dropped them: the requester's code-is-live turn carries it and a bystander manager that would otherwise resume silently gets a turn that is only the note, while a manager with none stays silent", ["POST /internal/shutdown"], async (c) => {
    const req = await c.manager();
    await c.idle(req.sess.id);
    const bystander = await c.manager();
    await c.idle(bystander.sess.id);
    const control = await c.manager();
    await c.idle(control.sess.id);
    const queuedAt = "2026-11-19T10:00:00.000Z";
    const entry = (mgr, n) => ({ opId: `op-${mgr.sess.id.slice(0, 8)}-${n}`, managerSessionId: mgr.sess.id, agentId: "agent-x", taskId: `task-${n}`, kickoffLabel: `kickoff label ${n} of ${mgr.sess.id.slice(0, 8)}`, queuedAt });
    await restartOver(c, req.sess.id, [
      { sessionId: req.sess.id, role: "manager", parentSessionId: null },
      { sessionId: bystander.sess.id, role: "manager", parentSessionId: null },
      { sessionId: control.sess.id, role: "manager", parentSessionId: null },
    ], { expectNudged: [req.sess.id, bystander.sess.id], intentExtra: { capQueued: { [req.sess.id]: [entry(req, 1)], [bystander.sess.id]: [entry(bystander, 1), entry(bystander, 2)] } } });

    const note = (m) => nudgesOf(c, m.sess.id).join("\n");
    c.check("the requester's code-is-live turn carries the note for its one dropped intent, with op id, card, queue time and label", /now LIVE/.test(note(req)) && note(req).includes("1 cap-queued worker_spawn intent(s) you had pending were DROPPED by this restart") && note(req).includes(`opId ${entry(req, 1).opId} (task task-1, queued ${queuedAt}): "${entry(req, 1).kickoffLabel}"`), note(req));
    const turns = nudgesOf(c, bystander.sess.id);
    c.check("the bystander gets one turn that is only the resume line and a note naming both of its dropped intents", turns.length === 1 && /^\[loom:daemon-restarted\] .*You were resumed\./.test(turns[0]) && turns[0].includes("2 cap-queued worker_spawn intent(s)") && turns[0].includes(entry(bystander, 1).opId) && turns[0].includes(entry(bystander, 2).opId) && !/Resume orchestrating/.test(turns[0]), turns.join("\n"));
    c.check("the note says the queue is in memory only and tells the manager to call worker_spawn again itself", /in-memory only and never survives a restart/.test(note(bystander)) && /worker_spawn yourself/.test(note(bystander)), note(bystander));
    c.eq("the manager with no dropped intent gets no turn", nudgesOf(c, control.sess.id).length, 0);
  }, { own: true }),

  S("pty-restart-resume-replays-queued-messages-in-order-skipping-a-malformed-one-and-keeps-a-held-one-held", "the messages a restart intent carries as queued for a session are put back in its queue on resume: a malformed element is skipped without stopping the ones around it, the ordinary message is delivered promptly, and a message whose give-up hold deadline the intent carries is not delivered until that deadline has passed, after the ordinary one", ["POST /internal/shutdown"], async (c) => {
    const req = await c.manager();
    await c.idle(req.sess.id);
    const target = await c.manager();
    await c.idle(target.sess.id);
    const HELD = "REPLAY-HELD message that was held at capture";
    const FREE = "REPLAY-FREE message queued behind the held one";
    const BEFORE = "REPLAY-BEFORE the malformed element";
    const holdUntil = Date.now() + 100000;
    await restartOver(c, req.sess.id, [
      { sessionId: req.sess.id, role: "manager", parentSessionId: null },
      { sessionId: target.sess.id, role: "manager", parentSessionId: null },
    ], { expectNudged: [req.sess.id], intentExtra: { pending: { [target.sess.id]: [HELD, BEFORE, null, FREE] }, pendingHolds: { [target.sess.id]: { 0: holdUntil } } } });

    const seen = (text) => c.promptsOf(target.sess.id).find((p) => p.includes(text));
    const free = await waitFor(() => seen(FREE), { what: "the ordinary replayed message", timeoutMs: 60000 }).catch(() => null);
    const deliveredFreeAt = Date.now();
    c.check("the ordinary replayed messages were delivered although a malformed element sat between them, and the malformed one left no trace", !!free && !!seen(BEFORE) && !c.promptsOf(target.sess.id).some((p) => p.includes("null")), JSON.stringify(c.promptsOf(target.sess.id).map((p) => p.slice(0, 80))));
    c.check("they arrived before the held message's deadline, which the intent carried", deliveredFreeAt < holdUntil - 5000, `${holdUntil - deliveredFreeAt} ms left on the hold`);
    c.eq("the held message has not been delivered while its hold runs", !!seen(HELD), false);
    const held = await waitFor(() => seen(HELD), { what: "the held message after its deadline", timeoutMs: 150000 }).catch(() => null);
    c.check("the held message is delivered once its deadline has passed, not lost", !!held && Date.now() >= holdUntil, String(held));
    const order = c.promptsOf(target.sess.id).filter((p) => p.includes("REPLAY-")).map((p) => (p.includes(HELD) ? "held" : "other"));
    c.eq("the held message came last", order.at(-1), "held");
  }, { own: true }),

  S("pty-restart-resume-brings-back-the-whole-captured-fleet-across-projects-and-counts-the-one-it-could-not", "a restart intent that names sessions of two projects resumes every one of them: the requester gets the code-is-live turn, a manager of another project whose worker was resumed gets the other-manager turn, each worker gets its task turn, a plain session gets none, a worker's worktree is still there afterwards, and a captured id that no session answers to is counted as unresumable in the boot's fleet line without stopping the rest", ["POST /internal/shutdown"], async (c) => {
    const req = await c.manager();
    await c.idle(req.sess.id);
    const w1 = await c.worker(req);
    await w1.mcp();
    const other = await c.manager();
    await c.idle(other.sess.id);
    const w2 = await c.worker(other);
    await w2.mcp();
    const plain = await plainSession(c, other.p);
    const entries = [
      { sessionId: req.sess.id, role: "manager", parentSessionId: null },
      { sessionId: w1.id, role: "worker", parentSessionId: req.sess.id },
      { sessionId: other.sess.id, role: "manager", parentSessionId: null },
      { sessionId: w2.id, role: "worker", parentSessionId: other.sess.id },
      { sessionId: plain.id, role: null, parentSessionId: null },
    ];
    const intent = { reason: "deploy merged daemon code", managerSessionId: req.sess.id, requestedAt: new Date().toISOString(), resume: [...entries, { sessionId: "00000000-0000-4000-8000-000000000000", role: "worker", parentSessionId: req.sess.id }] };
    for (const e of entries) await waitFor(async () => (await c.sessionRow(e.sessionId))?.engineSessionId, { what: `engine session id of ${e.sessionId}` });
    const before = entries.map((e) => c.bootCount(e.sessionId));
    await downgradeAndBoot(c, () => fs.writeFileSync(path.join(c.daemon.loomHome, "restart-intent.json"), JSON.stringify(intent)));
    for (const [k, e] of entries.entries()) await c.bootAfter(e.sessionId, before[k], { timeoutMs: 60000 });
    await waitFor(() => c.daemon.stdoutAll.includes("self-host restart: resumed 5 session(s) across the fleet, 1 unresumable (skipped)"), { what: "the boot's fleet line with its unresumable count", timeoutMs: 40000 }).catch(() => null);
    await waitFor(() => [req.sess.id, w1.id, other.sess.id, w2.id].every((id) => nudgesOf(c, id).length >= 1), { what: "the resume turns", timeoutMs: 70000 }).catch(() => null);
    c.check("the boot says five sessions were resumed across the fleet and one captured id was unresumable", c.daemon.stdoutAll.includes("self-host restart: resumed 5 session(s) across the fleet, 1 unresumable (skipped)"), c.daemon.stdoutAll.split("\n").filter((l) => l.includes("self-host restart")).join("\n"));
    c.check("the requester gets exactly one turn, the full code-is-live one: it says to verify the live behavior and never that no action is needed", nudgesOf(c, req.sess.id).length === 1 && /now LIVE/.test(nudgesOf(c, req.sess.id)[0]) && /verify the live behavior/i.test(nudgesOf(c, req.sess.id)[0]) && !/no action is needed/i.test(nudgesOf(c, req.sess.id)[0]), JSON.stringify(nudgesOf(c, req.sess.id).map((n) => n.slice(0, 200))));
    c.check("the manager of the other project gets the other-manager turn that says its worker was resumed", /Another manager restarted the daemon/.test(nudgesOf(c, other.sess.id)[0] ?? "") && /1 of your live workers were resumed/.test(nudgesOf(c, other.sess.id)[0] ?? ""), nudgesOf(c, other.sess.id)[0]);
    c.eq("each worker gets one task turn", [w1.id, w2.id].map((id) => [nudgesOf(c, id).length, /Continue your assigned task/.test(nudgesOf(c, id)[0] ?? "")]), [[1, true], [1, true]]);
    c.eq("the plain session gets none", nudgesOf(c, plain.id).length, 0);
    c.eq("both workers' worktrees are still on disk", [w1, w2].map((w) => fs.existsSync(path.join(w.worktreePath, ".git"))), [true, true]);
  }, { own: true }),

  S("pty-restart-resume-of-an-old-format-intent-brings-back-only-the-requester-and-its-workers", "a restart intent written by an older daemon, with no captured fleet and only a flat list of the requester's worker ids, resumes the requester and those workers and nothing else: the requester gets the code-is-live turn, each of its workers the task turn, and a manager of another project is not resumed", ["POST /internal/shutdown"], async (c) => {
    const req = await c.manager();
    await c.idle(req.sess.id);
    const w1 = await c.worker(req);
    await w1.mcp();
    const bystander = await c.manager();
    await c.idle(bystander.sess.id);
    for (const id of [req.sess.id, w1.id, bystander.sess.id]) await waitFor(async () => (await c.sessionRow(id))?.engineSessionId, { what: `engine session id of ${id}` });
    const before = [req.sess.id, w1.id].map((id) => c.bootCount(id));
    const bystanderBoots = c.bootCount(bystander.sess.id);
    const intent = { reason: "deploy merged daemon code", managerSessionId: req.sess.id, requestedAt: new Date().toISOString(), workerSessionIds: [w1.id] };
    await downgradeAndBoot(c, () => fs.writeFileSync(path.join(c.daemon.loomHome, "restart-intent.json"), JSON.stringify(intent)));
    await c.bootAfter(req.sess.id, before[0], { timeoutMs: 60000 });
    await c.bootAfter(w1.id, before[1], { timeoutMs: 60000 });
    const line = await waitFor(() => c.daemon.stdoutAll.includes("self-host restart: resumed 2 session(s) across the fleet"), { what: "the boot's fleet line", timeoutMs: 40000 }).catch(() => null);
    c.check("the boot says exactly two sessions were resumed across the fleet, with no unresumable, parked or skipped count after it", !!line && /self-host restart: resumed 2 session\(s\) across the fleet \(requester [0-9a-f]{8}\)\s*$/m.test(c.daemon.stdoutAll), c.daemon.stdoutAll.split("\n").filter((l) => l.includes("self-host restart")).join("\n"));
    await waitFor(() => nudgesOf(c, req.sess.id).length >= 1 && nudgesOf(c, w1.id).length >= 1, { what: "the resume turns", timeoutMs: 70000 }).catch(() => null);
    c.eq("the requester gets the code-is-live turn and the worker its task turn", [/now LIVE/.test(nudgesOf(c, req.sess.id)[0] ?? ""), /Continue your assigned task/.test(nudgesOf(c, w1.id)[0] ?? "")], [true, true]);
    c.eq("the bystander manager was not resumed: no new engine, no turn", [c.bootCount(bystander.sess.id) === bystanderBoots, nudgesOf(c, bystander.sess.id).length], [true, 0]);
  }, { own: true }),

  S("pty-restart-resume-skips-malformed-cap-queued-entries-and-still-notes-the-rest", "a restart intent whose cap-queued list is not an array, or mixes valid entries with a null, a string and an entry of the wrong shape, does not stop the resume: the manager with a non-array list gets no note, the one with the mixed list is told about its two valid entries only, and a manager later in the list still gets its own note", ["POST /internal/shutdown"], async (c) => {
    const notArray = await c.manager();
    await c.idle(notArray.sess.id);
    const mixed = await c.manager();
    await c.idle(mixed.sess.id);
    const later = await c.manager();
    await c.idle(later.sess.id);
    const queuedAt = "2026-11-19T10:00:00.000Z";
    const valid = (mgr, n) => ({ opId: `op-${mgr.sess.id.slice(0, 8)}-${n}`, managerSessionId: mgr.sess.id, agentId: "agent-x", taskId: `task-${n}`, kickoffLabel: `label ${n}`, queuedAt });
    await restartOver(c, later.sess.id, [
      { sessionId: notArray.sess.id, role: "manager", parentSessionId: null },
      { sessionId: mixed.sess.id, role: "manager", parentSessionId: null },
      { sessionId: later.sess.id, role: "manager", parentSessionId: null },
    ], { expectNudged: [mixed.sess.id, later.sess.id], intentExtra: { capQueued: {
      [notArray.sess.id]: { foo: "bar" },
      [mixed.sess.id]: [valid(mixed, 1), null, "a bare string", { opId: 5, kickoffLabel: null }, valid(mixed, 2)],
      [later.sess.id]: [valid(later, 1)],
    } } });

    const text = (m) => nudgesOf(c, m.sess.id).join("\n");
    c.eq("a list that is not an array gives no turn", nudgesOf(c, notArray.sess.id).length, 0);
    c.check("the mixed list is reported as two entries, naming both valid ones", text(mixed).includes("2 cap-queued worker_spawn intent(s)") && text(mixed).includes(valid(mixed, 1).opId) && text(mixed).includes(valid(mixed, 2).opId), text(mixed));
    c.check("what was malformed never shows in the note", !text(mixed).includes("a bare string") && !text(mixed).includes("null"), text(mixed));
    c.check("the manager after them in the list still got its own note", text(later).includes(valid(later, 1).opId), text(later));
  }, { own: true }),
];
