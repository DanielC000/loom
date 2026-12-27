// Card 5184b47f: question_resolve records the owner's words only when the NEWEST owner message is confirmed by a
// prompt hook that reports the written text. Real PtyHost (fake pty, hooks applied by hand), the real manager MCP
// handler and the real SessionService; every row asserts the STORED Request.
// Not covered: a real engine (which report forms it uses, and whether a hook precedes the model's reading).
//
// Run: 1) build (turbo builds shared first), 2) node test/pty-owner-confirm-resolve.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-ocr-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const db = new Db(path.join(tmpHome, "ocr.db"));
const now = new Date().toISOString();
db.insertProject({ id: "p", name: "P", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "Mgr", startupPrompt: "MGR", position: 0 });

let sessions;
class Host extends createSeamHost(PtyHost) {
  submitCodex() { /* the codex rows are about the numbers, not codex's own writes */ }
}
const host = new Host({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onOwnerMessageAccepted: (sid) => sessions.handleOwnerMessageAccepted(sid),
});
sessions = new SessionService(db, host, new OrchestrationControl());
const router = new OrchestrationMcpRouter(db, sessions, {}, host);

let n = 0;
/** A manager session with a ready, idle pty. */
function mk() {
  const id = `m${++n}`;
  db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  host.spawn({ sessionId: id, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(id, { hook_event_name: "SessionStart" });
  return id;
}
const say = (sid, text, sender = "human") =>
  host.enqueueStdin(sid, text, "human", undefined, undefined, "agent", undefined, text, undefined, sender);
const other = (sid, text) => host.enqueueStdin(sid, text, "system", undefined, undefined, "agent");
const written = (sid) => host.live.get(sid).lastPrompt;
const report = (sid, prompt = written(sid)) => host.deliverHook(sid, { hook_event_name: "UserPromptSubmit", prompt });
const stop = (sid) => host.deliverHook(sid, { hook_event_name: "Stop" });
const notification = "<task-notification>\n<task-id>x</task-id>\n</task-notification>";

/** File a Request and resolve it the way the agent does. Returns the tool result and the stored row. */
async function resolve(sid) {
  const id = `q${++n}`;
  db.insertQuestion({
    id, sessionId: sid, projectId: "p", type: "decision", title: id, body: "b", options: ["A", "B"], recommendation: null, taskId: null,
    permissionAction: null, permissionScopeHint: null, permissionExpiresAt: null, credentialEnvVar: null,
    provisionTarget: null, provisionConnectionId: null, provisionBindingState: "none", state: "pending", chosenOption: null,
    note: null, createdAt: now, answeredAt: null, consumedAt: null, cancelledReason: null, cancelledBy: null, cancelledAt: null,
  });
  const res = await router.buildServer(sid, "manager")._registeredTools.question_resolve.handler({ questionId: id, chosenOption: "A" });
  return { out: JSON.parse(res.content[0].text), row: db.getQuestion(id) };
}
const recorded = (r, note) => r.row.state === "answered" && r.row.note === note && r.row.chosenOption === "A";
const refused = (r) => r.row.state === "pending" && r.row.note === null && typeof r.out.error === "string";
const unconfirmed = (r) => refused(r) && r.out.error.includes("not confirmed as delivered")
  && r.out.error.includes("Do not call question_resolve again for this now") && r.out.error.includes("Requests inbox");

try {
  { // 1. written, then a turn the engine starts by itself
    const s = mk(); say(s, "no, take B");
    check("1 the active-turn getter the Companion reads is filled at the write, as before", host.getActiveTurnOwnerText(s) === "no, take B");
    report(s, notification);
    check("1 a notification's hook confirms nothing: refused", unconfirmed(await resolve(s)));
    stop(s);
    check("1 nor does its Stop", unconfirmed(await resolve(s)));
    report(s, "no, take B");
    check("1 the message's own hook, arriving after that Stop, records it", recorded(await resolve(s), "no, take B"));
  }
  { // 2. a newer message still queued
    const s = mk(); say(s, "A"); report(s);
    say(s, "no, take B");
    check("2 a queued newer message refuses; the older one is not recorded", unconfirmed(await resolve(s)));
    stop(s); // drains it
    check("2 written but not reported: still refused", unconfirmed(await resolve(s)));
    report(s);
    check("2 once reported, the newer one is recorded", recorded(await resolve(s), "no, take B"));
  }
  { // 3. never reported
    const s = mk(); say(s, "yes"); stop(s);
    check("3 written, never reported: refused", unconfirmed(await resolve(s)));
  }
  { // 4. the ordinary case, in every known form
    const forms = [
      ["as written", "go with A", (t) => t],
      ["in the paste frame", "go with A", (t) => `\n\n<pasted_content id="ab12">\n${t}\n</pasted_content id="ab12">\n`],
      ["trailing newline trimmed", "go with A\n", () => "go with A"],
      ["a tab reported as spaces inside the frame", "go\twith A", () => `\n\n<pasted_content id="ab12">\ngo    with A\n</pasted_content id="ab12">\n`],
    ];
    for (const [label, text, asReported] of forms) {
      const s = mk(); say(s, text); report(s, asReported(written(s)));
      check(`4 one message, one call, ${label}: recorded byte for byte`, recorded(await resolve(s), text));
      stop(s); other(s, "[loom:worker-report] done"); report(s);
      check(`4 ${label}: still recorded from a later turn`, recorded(await resolve(s), text));
    }
    const s = mk(); say(s, "no"); report(s, "I said no");
    check("4 a report that only CONTAINS the text confirms nothing", refused(await resolve(s)));
    const p = mk(); say(p, "no way"); report(p, "no");
    check("4 a report of only a part of the text confirms nothing", refused(await resolve(p)));
  }
  { // 5. same sender joined into one turn
    const s = mk(); other(s, "[loom:x] busy"); say(s, "first"); say(s, "second"); stop(s); report(s);
    check("5 two messages joined into one turn: the last words are recorded", recorded(await resolve(s), "second"));
  }
  { // 6. a second report of the same write is a recall, not ours
    const s = mk(); say(s, "yes"); report(s); stop(s); report(s);
    const r = await resolve(s);
    check("6 a second report of one write marks an uncaptured owner turn: refused", refused(r) && r.out.error.includes("could not be verified"));
  }
  { // 7. queue order, delete
    const s = mk(); other(s, "[loom:x] busy"); say(s, "older", "g1"); say(s, "newer", "g2");
    const ids = host.getPendingEntries(s).map((e) => e.id);
    host.reorderQueued(s, [ids[1], ids[0]]);
    stop(s); report(s); stop(s); report(s);
    check("7 reordered: the older one delivered last does not replace the newer", recorded(await resolve(s), "newer"));
    const d = mk(); say(d, "old"); report(d); say(d, "new");
    host.deleteQueued(d, host.getPendingEntries(d)[0].id);
    check("7 the newest deleted from the queue: the older one is not recorded", unconfirmed(await resolve(d)));
  }
  { // 8. edit of a queued message
    const s = mk(); other(s, "[loom:x] busy"); say(s, "take A");
    host.editQueued(s, host.getPendingEntries(s)[0].id, "take B");
    stop(s); report(s);
    check("8 an edited queued message records the edited words", recorded(await resolve(s), "take B"));
  }
  { // 9. usage limit: the replay keeps the number
    const s = mk(); say(s, "A");
    host.deliverHook(s, { hook_event_name: "StopFailure", error: "rate_limit" });
    say(s, "no, take B");
    check("9 queued while parked: refused", unconfirmed(await resolve(s)));
    host.resumeAfterRateLimit(s);
    check("9 the replay was written", written(s) === "A" && host.live.get(s).busy === true);
    report(s, "A");
    check("9 the replayed older message does not pass the newer queued one", unconfirmed(await resolve(s)));
  }
  { // 10. inbox_pull
    const s = mk(); say(s, "A"); report(s); say(s, "no, take B");
    host.consumePending(s);
    check("10 a pulled message is delivered by the pull: recorded", recorded(await resolve(s), "no, take B"));
  }
  { // 11. recycle
    const p = mk(); say(p, "A"); report(p);
    const s = mk(); db.setOrchestration(s, { recycledFrom: p });
    check("11 a session with a successor records nothing", (await resolve(p)).out.error?.includes("replaced by its successor"));
    say(s, "S says A"); report(s); stop(s);
    check("11 control: the successor records its own confirmed message", recorded(await resolve(s), "S says A"));
    say(p, "typed to the predecessor");
    check("11 a message typed to the predecessor raises the successor's number", unconfirmed(await resolve(s)));
    say(s, "S again"); report(s); stop(s);
    check("11 and a newer one typed to the successor records again", recorded(await resolve(s), "S again"));
    const t = mk(); db.setOrchestration(t, { recycledFrom: s });
    say(t, "T"); report(t); stop(t);
    report(p); stop(p); say(p, "to the first of the chain");
    check("11 the raise goes down the whole chain", unconfirmed(await resolve(t)));

    const o = mk(); const f = mk(); db.setOrchestration(f, { recycledFrom: o });
    say(f, "older on the successor"); report(f); stop(f);
    other(o, "[loom:x] busy"); host.live.get(o).pending.push({ id: "c1", logicalId: "c1", text: "newer", source: "human", kind: "agent", ownerText: "newer" });
    sessions.carryPendingToSuccessor(o, f, host.flushPending(o), []);
    check("11 a carried owner message raises the successor's number", unconfirmed(await resolve(f)));
    const g = mk(); say(g, "G"); report(g); stop(g);
    const e = mk(); other(e, "[loom:x] busy"); other(e, "[loom:x] queued");
    sessions.carryPendingToSuccessor(e, g, host.flushPending(e), []);
    check("11 control: a carry without an owner message changes nothing", recorded(await resolve(g), "G"));

    const h = mk(); say(h, "H"); report(h); stop(h);
    const dead = mk(); db.setOrchestration(dead, { recycledFrom: h });
    sessions.recoverFleetAfterFailedRecycleSuccessor(h, dead, "manager");
    check("11 handed back after a failed recycle: the older words are not recorded", unconfirmed(await resolve(h)));
    const k = mk(); say(k, "K"); report(k); stop(k);
    const early = `m${++n}`;
    db.insertSession({ id: early, projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: tmpHome, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.setOrchestration(early, { recycledFrom: k });
    sessions.reconcileNeverStartedRecycleSuccessor(early, false);
    check("11 a successor that died before its start: the older words are not recorded", unconfirmed(await resolve(k)));
  }
  { // 12. raw terminal
    const s = mk(); host.writeStdin(s, "typed A\r");
    check("12 a raw line not yet reported: refused", refused(await resolve(s)));
    report(s, "typed A");
    check("12 reported: recorded", recorded(await resolve(s), "typed A"));
  }
  { // 13. codex has no hook: confirmed at the write
    host.liveCodex.set("cx", {
      kind: "codex", alive: true, bootReady: true, busy: false, stopping: false, drainHeld: false, pending: [], recentOwnerTurns: [],
      ownerAttributionSeq: 0, activeTurnOwnerText: null,
    });
    host.enqueueStdin("cx", "codex A", "human", undefined, undefined, "agent", undefined, "codex A");
    check("13 codex: an ordinary message is confirmed at the write", host.getOwnerReplyForResolve("cx").words === "codex A");
    host.liveCodex.get("cx").busy = true;
    host.enqueueStdin("cx", "codex B", "human", undefined, undefined, "agent", undefined, "codex B");
    check("13 codex: a queued newer one withholds the older", host.getOwnerReplyForResolve("cx").words === null);
  }
  { // 14. no owner message at all
    const r = await resolve(mk());
    check("14 no owner message: refused, ends the calls, points at the inbox", refused(r) && r.out.error.includes("no owner reply yet") && r.out.error.includes("Requests inbox"));
  }
  const queued = (s) => host.getPendingEntries(s);
  const giveUp = (s) => host.requeueGiveUpOrigin(s, host.live.get(s).submitGeneration);
  const unhold = (s) => { for (const m of host.live.get(s).pending) m.giveUpHeldUntil = 0; };
  const unheard = (r) => refused(r) && r.out.error.includes("could not be verified") && r.out.error.includes("Do not call") && r.out.error.includes("Requests inbox");
  { // 15. an edit is a new message: a late report of the write from before it records nothing
    const s = mk(); say(s, "take A"); giveUp(s);
    host.editQueued(s, queued(s)[0].id, "no, take B");
    check("15 control: the edited copy waits in the queue", queued(s)[0]?.text === "no, take B");
    report(s, "take A");
    check("15 given up, edited, late report of the first write: nothing recorded", unconfirmed(await resolve(s)));

    const u = mk(); say(u, "take A"); giveUp(u);
    host.editQueued(u, queued(u)[0].id, "take A");
    report(u, "take A");
    check("15 an edit that changes nothing takes no number: the late report records", recorded(await resolve(u), "take A"));
  }
  { // 16. a draft gives the written turn back, the owner edits it, then sends their own box
    const s = mk(); say(s, "take A");
    host.writeStdin(s, "x");
    check("16 control: the draft gave the turn back", queued(s)[0]?.text === "take A");
    host.editQueued(s, queued(s)[0].id, "no, take B");
    report(s, "take A");
    check("16 the text from before the edit is not recorded", refused(await resolve(s)));
  }
  { // 17. an older held message edited after a newer one was confirmed
    const s = mk(); other(s, "[loom:x] busy"); say(s, "A", "g1"); say(s, "B", "g2");
    host.live.get(s).pending[0].giveUpHeldUntil = Date.now() + 60_000;
    stop(s); report(s); // a held entry is skipped, so the Stop drains B
    check("17 control: the newer message was written past the held one", written(s) === "B" && queued(s)[0]?.text === "A");
    host.editQueued(s, queued(s)[0].id, "no, take C");
    check("17 edited after a newer confirmed one: refused until the edit is confirmed", unconfirmed(await resolve(s)));
    unhold(s); stop(s); report(s);
    check("17 an edit of an older message is never recorded, also once delivered", written(s) === "no, take C" && unconfirmed(await resolve(s)));
    stop(s); say(s, "D"); report(s);
    check("17 a new message of the owner records again", recorded(await resolve(s), "D"));
    const t = mk(); other(t, "[loom:x] busy"); say(t, "take A"); say(t, "no, take B");
    host.editQueued(t, queued(t)[0].id, "take A.");
    stop(t); report(t);
    check("17 a typo mended in the older of two queued messages never records it", written(t).includes("take A.") && written(t).includes("no, take B") && unconfirmed(await resolve(t)));
  }
  { // 18. an edit raises the successor's number
    const p = mk(); other(p, "[loom:x] busy"); say(p, "waiting on the predecessor");
    const s = mk(); db.setOrchestration(s, { recycledFrom: p });
    say(s, "S"); report(s); stop(s);
    check("18 control: the successor records before the edit", recorded(await resolve(s), "S"));
    host.editQueued(p, queued(p)[0].id, "changed on the predecessor");
    check("18 an edit on the predecessor raises the successor's number", unconfirmed(await resolve(s)));
  }
  { // 19. a lost report and a recall of the older message
    const s = mk(); say(s, "take A"); stop(s);
    say(s, "take B"); report(s); stop(s);
    report(s, "take A");
    check("19 a first report of an OLDER write, with nothing outstanding, withholds the newer words", unheard(await resolve(s)));
  }
  { // 20. a late report of a text that is not the owner's, inside the owner's confirmed turn
    const s = mk(); host.enqueueStdin(s, "[loom:worker-report] done", "system", undefined, undefined, "agent", undefined, undefined, undefined, "w1"); stop(s);
    say(s, "yes"); report(s);
    report(s, "[loom:worker-report] done");
    check("20 it does not withhold the confirmed reply", recorded(await resolve(s), "yes"));
    report(s, "something Loom never wrote");
    check("20 control: an unknown text with nothing outstanding still withholds it", unheard(await resolve(s)));
  }
  { // 21. the refusal names what holds now: the newer message before the older marker
    const s = mk(); say(s, "A"); report(s); stop(s); report(s, "typed elsewhere"); stop(s);
    check("21 control: the marker alone names the terminal", unheard(await resolve(s)));
    other(s, "[loom:x] busy"); say(s, "B");
    check("21 a newer queued message: refused as not delivered, not as a terminal reply", unconfirmed(await resolve(s)));
  }
  { // 22. a second write after a give-up, reported in the engine's frame
    const s = mk(); say(s, "A"); giveUp(s); unhold(s); stop(s);
    check("22 control: written a second time", written(s).includes("A") && queued(s).length === 0);
    report(s);
    check("22 the second write's report records", recorded(await resolve(s), "A"));
  }
  { // 23. senders joined across: nothing is attributed
    const s = mk(); say(s, "old"); report(s); stop(s);
    host.live.get(s).pending.push(
      { id: "j1", logicalId: "j1", text: "one", source: "human", kind: "warning", ownerText: "one", ownerTextSeq: ++host.live.get(s).ownerAttributionSeq, senderId: "g1" },
      { id: "j2", logicalId: "j2", text: "two", source: "system", kind: "warning", senderId: "g2" });
    stop(s); report(s);
    check("23 a turn joined across senders is refused", written(s).includes("one") && written(s).includes("two") && unconfirmed(await resolve(s)));
  }
  { // 24. refused at the door takes no number; refused by a dialog after the write stays unconfirmed
    const s = mk(); say(s, "A"); report(s); stop(s);
    host.live.get(s).midSessionModal = { signature: "t", since: Date.now(), parkedGen: null, parkedAttempt: 0, escalateTimer: null };
    say(s, "typed at a dialog");
    host.live.get(s).midSessionModal = null;
    check("24 a message refused at the door leaves the older one recordable", recorded(await resolve(s), "A"));
    say(s, "B"); host.requeueGiveUpOrigin(s, host.live.get(s).submitGeneration, true);
    check("24 a body a dialog refused is not recorded before its report", unconfirmed(await resolve(s)));
  }
  { // 25. the raw line the hook does not confirm
    const s = mk(); host.writeStdin(s, "typed A\r"); report(s, "something else");
    check("25 a dropped raw line keeps its own wording", unheard(await resolve(s)));
  }
  { // 26. a terminal Enter raises the successor too; so does codex
    const p = mk(); const s = mk(); db.setOrchestration(s, { recycledFrom: p });
    say(s, "S"); report(s); stop(s);
    host.writeStdin(p, "typed at the predecessor\r");
    check("26 a terminal line at the predecessor raises the successor's number", unconfirmed(await resolve(s)));
    say(s, "S again"); report(s); stop(s);
    host.liveCodex.set(p + "-cx", { kind: "codex", alive: true, bootReady: true, busy: true, stopping: false, drainHeld: false, pending: [], recentOwnerTurns: [], ownerAttributionSeq: 0, activeTurnOwnerText: null });
    const cx = p + "-cx";
    db.insertSession({ id: cx, projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.setOrchestration(s, { recycledFrom: cx });
    host.enqueueStdin(cx, "to codex", "human", undefined, undefined, "agent", undefined, "to codex");
    check("26 a message to a codex predecessor raises the successor's number", unconfirmed(await resolve(s)));
  }
  { // 27. codex: an older queued message edited after a newer one was delivered
    const id = "cx-edit";
    const live = { kind: "codex", alive: true, bootReady: true, busy: true, stopping: false, drainHeld: false, pending: [], recentOwnerTurns: [], ownerAttributionSeq: 0, activeTurnOwnerText: null };
    host.liveCodex.set(id, live);
    for (const t of ["A", "B"]) host.enqueueStdin(id, t, "human", undefined, undefined, "agent", undefined, t);
    host.reorderQueued(id, [live.pending[1].id, live.pending[0].id]);
    host.drainCodexPending(id, live);
    check("27 codex: the drained newer message is confirmed", host.getOwnerReplyForResolve(id).words === "B");
    host.editQueued(id, live.pending[0].id, "no, take C");
    check("27 codex: an edit withholds the delivered words", host.getOwnerReplyForResolve(id).words === null);
    host.drainCodexPending(id, live);
    check("27 codex: an edited older message is not recorded once delivered either", host.getOwnerReplyForResolve(id).words === null);
    host.enqueueStdin(id, "D", "human", undefined, undefined, "agent", undefined, "D");
    host.drainCodexPending(id, live);
    check("27 codex: an edit of the newest queued message is recorded once delivered", host.getOwnerReplyForResolve(id).words === "D");
    live.busy = true;
    host.enqueueStdin(id, "E", "human", undefined, undefined, "agent", undefined, "E");
    host.editQueued(id, live.pending[0].id, "E2");
    host.drainCodexPending(id, live);
    check("27 codex: the newest, edited, records the edited words", host.getOwnerReplyForResolve(id).words === "E2");
  }
  { // 28. the Lead's tool against the real host
    const s = mk(); say(s, "lead reply"); report(s);
    const id = `q${++n}`;
    db.insertQuestion({ id, sessionId: s, projectId: "p", type: "decision", title: id, body: "b", options: ["A", "B"], recommendation: null, taskId: null, permissionAction: null, permissionScopeHint: null, permissionExpiresAt: null, credentialEnvVar: null, provisionTarget: null, provisionConnectionId: null, provisionBindingState: "none", state: "pending", chosenOption: null, note: null, createdAt: now, answeredAt: null, consumedAt: null, cancelledReason: null, cancelledBy: null, cancelledAt: null });
    await new PlatformMcpRouter(db, sessions, undefined, host).buildServer(s)._registeredTools.question_resolve.handler({ questionId: id, chosenOption: "A" });
    check("28 the Lead records the confirmed words", db.getQuestion(id).note === "lead reply" && db.getQuestion(id).state === "answered");
  }
  const worker = (sid, text) => host.enqueueStdin(sid, text, "system", undefined, undefined, "agent", undefined, undefined, undefined, "w1");
  { // 29. an owner text recalled in the terminal during a confirmed owner turn is never spared
    const s = mk(); other(s, "[loom:x] busy"); say(s, "A", "g1"); say(s, "B", "g2");
    host.live.get(s).pending[0].giveUpHeldUntil = Date.now() + 60_000;
    stop(s); report(s);
    host.editQueued(s, queued(s)[0].id, "take A2"); unhold(s); stop(s); report(s); stop(s);
    say(s, "C"); report(s);
    check("29 control: C is recordable inside its turn", recorded(await resolve(s), "C"));
    report(s, "take A2");
    check("29 an edited older message recalled inside the turn withholds: nothing older is recorded", unheard(await resolve(s)));

    const t = mk(); say(t, "take A"); report(t); stop(t); say(t, "take B"); report(t);
    report(t, "take A");
    check("29 an older owner message recalled inside the turn withholds the newer words", unheard(await resolve(t)));

    const u = mk(); other(u, "[loom:x] queued by nobody known"); stop(u); say(u, "yes"); report(u);
    report(u, "[loom:x] queued by nobody known");
    check("29 a text of unknown origin counts as maybe the owner's", unheard(await resolve(u)));

    const v = mk(); worker(v, "same words"); stop(v); say(v, "same words"); report(v); stop(v);
    say(v, "newer"); report(v);
    report(v, "same words");
    check("29 a text the owner also wrote is not spared because a worker wrote it too", unheard(await resolve(v)));
  }
  { // 30. a late non-owner report while a newer owner message is queued takes a number
    const s = mk(); worker(s, "[loom:worker-report] early"); stop(s); say(s, "yes"); report(s);
    say(s, "no, take B");
    report(s, "[loom:worker-report] early");
    stop(s); report(s);
    check("30 the queued message is then refused until the owner writes again", unheard(await resolve(s)));
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  cleanupPathSync(tmpHome);
}
console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
