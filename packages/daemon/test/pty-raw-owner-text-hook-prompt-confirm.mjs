// Card 1262d003: a raw-terminal (/ws/term) owner reply is reconstructed from keystrokes (nextRawDraftState),
// which cannot mirror Claude's Ink editor. REAL SPECIMEN (Kleinkram request 16332cc7): question_resolve attested
// the note "ich will nur lese" plus an EARLIER, complete owner turn — NOT the owner's real answer. The real
// answer was never attributed and getRecentOwnerTurns()[0] quoted an older turn. Which path dropped the real
// answer is UNPROVEN (candidates, all pinned below: a Ctrl-W-glued reconstruction, a >30s-stale pending, a history
// recall with an empty reconstruction, a submit() superseding the pending). The invariant pinned here: EVERY owner
// raw submit that ends up dropped unattributed sets the rank-minted marker (reason "unverified"/"race"), so the
// ring fallback refuses instead of quoting an older turn; an attributed raw turn must be confirmed by hook.prompt.
//
// REAL PtyHost state machine + FAKE pty (createSeamHost) — no real claude/daemon/network.
// RUN: node test/pty-raw-owner-text-hook-prompt-confirm.mjs  (build first: `pnpm --filter @loom/daemon build`).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpHome = path.join(os.tmpdir(), `loom-rawhp-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { PtyHost, normalizeRawOwnerPrompt, HUMAN_COMPOSER_SENDER_ID } = await import("../dist/pty/host.js");
const { resolveOwnerTextForQuestionResolve, resolveQuestionForAgent } = await import("../dist/mcp/questionTool.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    return { ...base, write: () => {} };
  }
}
const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });

const stop = (sid) => host.deliverHook(sid, { hook_event_name: "Stop" });
const submitHook = (sid, prompt) => host.deliverHook(sid, prompt === undefined
  ? { hook_event_name: "UserPromptSubmit" }
  : { hook_event_name: "UserPromptSubmit", prompt });
// A Loom turn is never written while a raw Enter still waits for its hook (card 543f1fb9: submit() holds it). These
// rows are about the write that comes AFTER that hold's deadline, so end the hold first.
const submitAfterHold = (sid, ...args) => { host.live.get(sid).humanSubmitHeldUntil = null; host.submit(sid, ...args); };
const SIDS = [];
function newSession(name) {
  const sid = `sess-${name}`;
  host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sid, { hook_event_name: "SessionStart" });
  SIDS.push(sid);
  return sid;
}
const resolveRefusal = (sid) => {
  const r = resolveOwnerTextForQuestionResolve(host, sid);
  // A refusal returns BEFORE any db access, so a null db is safe — and a NON-refusing resolve must be reported
  // as a FAIL here (never reach the null db, which would throw and silently skip every later section).
  const out = r.discard === null ? {} : resolveQuestionForAgent(null, sid, "q", undefined, r.ownerText, r.discard);
  return { r, out, refused: out !== null && typeof out === "object" && typeof out.error === "string" && /terminal/.test(out.error) };
};
const refusesUnverified = (label, sid) => {
  const { r, out, refused } = resolveRefusal(sid);
  check(`${label}: question_resolve REFUSES (never reaches the db)`, refused);
  check(`${label}: discard === "unverified" and the wording is the unverified one`, r.discard === "unverified" && refused && /could not be verified/.test(out.error) && !/raced an in-flight/.test(out.error));
};
const refusesRace = (label, sid) => {
  const { r, out, refused } = resolveRefusal(sid);
  check(`${label}: question_resolve REFUSES`, refused);
  check(`${label}: discard === "race" and the wording is the race one`, r.discard === "race" && refused && /raced an in-flight/.test(out.error));
};

const CTRL_W = "\x17";
const ALT_BKSP = "\x1b\x7f";
const UP = "\x1b[A";
const REAL = "Ja das ist vertretbar. Ich schicke dir den Code sobald ich ihn habe";
const EARLIER = "du hast volle entscheidungsbefugnis, mach einfach";

try {
  // ===== 1. THE SPECIMEN: an earlier full owner turn exists; the real answer is glued (Ctrl-W) =====
  {
    const sid = newSession("A");
    host.writeStdin(sid, `${EARLIER}\r`);
    submitHook(sid, EARLIER);
    stop(sid);
    host.writeStdin(sid, "ich will nur lese");
    host.writeStdin(sid, CTRL_W);
    host.writeStdin(sid, `${REAL}\r`);
    submitHook(sid, REAL);
    check("1: the glued reconstruction is NOT attributed as the active turn text", host.getActiveTurnOwnerText(sid) === null);
    check("1: ring is exactly [earlier] — the glued text never enters it", JSON.stringify(host.getRecentOwnerTurns(sid)) === JSON.stringify([EARLIER]));
    check("1: no consumer can see any substring of the deleted draft", !host.getRecentOwnerTurns(sid).some((t) => t.includes("ich will nur lese")));
    const { r } = resolveRefusal(sid);
    check("1: the fallback WOULD quote the older turn (ring[0]) — which is exactly why the marker must refuse", r.ownerText === EARLIER);
    refusesUnverified("1", sid);
  }

  // ===== 2. Alt-Backspace variant =====
  {
    const sid = newSession("B");
    host.writeStdin(sid, "ich will nur lese");
    host.writeStdin(sid, ALT_BKSP.repeat(4));
    host.writeStdin(sid, "Ja\r");
    submitHook(sid, "Ja");
    check("2: Alt-Backspace variant attributes nothing", host.getActiveTurnOwnerText(sid) === null && host.getRecentOwnerTurns(sid).length === 0);
    refusesUnverified("2", sid);
  }

  // ===== 3. consecutive owner messages: never concatenated; a later confirmed turn clears the marker =====
  {
    const sid = newSession("C");
    host.writeStdin(sid, "first answer\r");
    submitHook(sid, "first answer");
    check("3: a clean raw turn confirmed by hook.prompt attributes verbatim", host.getActiveTurnOwnerText(sid) === "first answer" && host.getRecentOwnerTurns(sid)[0] === "first answer");
    stop(sid);
    host.writeStdin(sid, "junk");
    host.writeStdin(sid, CTRL_W);
    host.writeStdin(sid, "second answer\r");
    submitHook(sid, "second answer");
    check("3: ring[0] is still the first answer, with NO concatenation", host.getRecentOwnerTurns(sid).length === 1 && host.getRecentOwnerTurns(sid)[0] === "first answer");
    refusesUnverified("3", sid);
    stop(sid);
    host.writeStdin(sid, "third answer\r");
    submitHook(sid, "third answer");
    check("3: a later confirmed turn attributes and clears the marker", host.getActiveTurnOwnerText(sid) === "third answer" && host.hasRaceDiscardedOwnerSubmit(sid) === false && resolveRefusal(sid).r.discard === null);
    check("3: ring is [third, first] — each turn separate, never joined", JSON.stringify(host.getRecentOwnerTurns(sid)) === JSON.stringify(["third answer", "first answer"]));
  }

  // ===== 4. normalisation is trim + CRLF->LF ONLY =====
  {
    const sid = newSession("D");
    host.writeStdin(sid, "line one\r");
    submitHook(sid, "  line one\r\n");
    check("4: trailing CRLF / surrounding whitespace on hook.prompt still confirms", host.getActiveTurnOwnerText(sid) === "line one");
    stop(sid);
    // SYNTHETIC: multi-line text cannot be TYPED (Enter submits), and a REAL bracketed paste is wrapped by the engine
    // (next section) — so this only exercises the CRLF->LF step of the normaliser against an unwrapped report.
    host.writeStdin(sid, "\x1b[200~a\nb\x1b[201~");
    host.writeStdin(sid, "\r");
    submitHook(sid, "a\r\nb");
    check("4 (synthetic): CRLF inside the text normalises to LF and confirms", host.getActiveTurnOwnerText(sid) === "a\nb");
    check("4: normalizeRawOwnerPrompt is exactly trim + CRLF->LF", normalizeRawOwnerPrompt(" a\r\nb \n") === "a\nb" && normalizeRawOwnerPrompt("a  b") === "a  b");
  }

  // ===== 5. a REAL engine paste arrives wrapped in pasted_content tags: it ALWAYS refuses =====
  {
    const sid = newSession("P");
    host.writeStdin(sid, "\x1b[200~line a\nline b\x1b[201~");
    host.writeStdin(sid, "\r");
    submitHook(sid, '\n\n<pasted_content id="ab12cd">\nline a\nline b\n</pasted_content id="ab12cd">\n');
    check("5: a wrapped paste attributes nothing", host.getActiveTurnOwnerText(sid) === null && host.getRecentOwnerTurns(sid).length === 0);
    refusesUnverified("5", sid);
  }

  // ===== 6. looser-looking differences must still REFUSE (placeholder / chip / whitespace / prefix) =====
  {
    const sid = newSession("E");
    host.writeStdin(sid, "look at this\r");
    submitHook(sid, "look at this [Image #1]");
    check("6: an image-chip suffix refuses", host.getActiveTurnOwnerText(sid) === null && host.getOwnerSubmitDiscardReason(sid) === "unverified");
    const sid2 = newSession("E2");
    host.writeStdin(sid2, "a  b\r");
    submitHook(sid2, "a b");
    check("6: internal whitespace differences refuse", host.getActiveTurnOwnerText(sid2) === null && host.getOwnerSubmitDiscardReason(sid2) === "unverified");
    const sid3 = newSession("E3");
    host.writeStdin(sid3, "abc\r");
    submitHook(sid3, "abcdef");
    check("6: a prefix/substring relation refuses", host.getActiveTurnOwnerText(sid3) === null);
  }

  // ===== 7. hook.prompt ABSENT: legacy behaviour, no marker =====
  {
    const sid = newSession("F");
    host.writeStdin(sid, "plain line\r");
    submitHook(sid, undefined);
    check("7: no hook.prompt -> the reconstruction is attributed exactly as before", host.getActiveTurnOwnerText(sid) === "plain line" && host.getRecentOwnerTurns(sid)[0] === "plain line");
    check("7: and no marker is set", host.hasRaceDiscardedOwnerSubmit(sid) === false && host.getOwnerSubmitDiscardReason(sid) === null);
    const sid2 = newSession("F2");
    host.writeStdin(sid2, "junk");
    host.writeStdin(sid2, CTRL_W);
    host.writeStdin(sid2, "real\r");
    submitHook(sid2, undefined);
    check("7: absent hook.prompt keeps the legacy (glued) result unchanged — pinned", host.getActiveTurnOwnerText(sid2) === "junkreal");
  }

  // ===== 8. DROP PATH (i): a STALE pending (> TTL) is dropped with a marker, never silently =====
  {
    const sid = newSession("S");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    host.writeStdin(sid, "my real answer typed while busy\r");
    host.live.get(sid).pendingRawOwnerSubmitAt = Date.now() - 120_000; // age it past RAW_OWNER_SUBMIT_TTL_MS (no sleep)
    submitHook(sid, "my real answer typed while busy");
    check("8: a stale pending is not attributed", host.getActiveTurnOwnerText(sid) === null && JSON.stringify(host.getRecentOwnerTurns(sid)) === JSON.stringify([EARLIER]));
    refusesUnverified("8", sid);
  }

  // ===== 9. DROP PATH (ii): history recall (Up, Enter) reconstructs to NOTHING, yet hook.prompt has text =====
  {
    const sid = newSession("H");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    host.writeStdin(sid, UP);
    host.writeStdin(sid, "\r");
    check("9: precondition — Up+Enter leaves NO pending reconstruction", host.live.get(sid).pendingRawOwnerSubmit === null);
    submitHook(sid, "a recalled older prompt");
    check("9: the recalled text is not attributed", host.getActiveTurnOwnerText(sid) === null && JSON.stringify(host.getRecentOwnerTurns(sid)) === JSON.stringify([EARLIER]));
    refusesUnverified("9", sid);
    // negative controls for the no-pending rule: nothing owner-ish happened, so no marker
    const n1 = newSession("H1");
    submitHook(n1, undefined);
    check("9 neg: a UserPromptSubmit WITHOUT a prompt sets no marker", host.hasRaceDiscardedOwnerSubmit(n1) === false);
    const n2 = newSession("H2");
    submitHook(n2, "   ");
    check("9 neg: a whitespace-only prompt sets no marker", host.hasRaceDiscardedOwnerSubmit(n2) === false);
    const n3 = newSession("H3");
    submitHook(n3, "<task-notification>done</task-notification>");
    check("9 neg: an engine task-notification turn sets no marker", host.hasRaceDiscardedOwnerSubmit(n3) === false);
    const n4 = newSession("H4");
    host.submit(n4, "agent kickoff text");
    submitHook(n4, "agent kickoff text");
    check("9 neg: a Loom submit() turn confirmed by its own hook sets no marker", host.hasRaceDiscardedOwnerSubmit(n4) === false);
  }

  // ===== 10. DROP PATH (iii): submit() supersedes a pending raw submit =====
  {
    const sid = newSession("U");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    host.writeStdin(sid, "owner raw answer\r");
    submitAfterHold(sid, "agent/Loom text"); // no ownerText: the owner's raw reply is lost
    check("10: agent text superseding the pending sets the marker", host.hasRaceDiscardedOwnerSubmit(sid) === true && host.live.get(sid).pendingRawOwnerSubmit === null);
    refusesUnverified("10", sid);
    const sid2 = newSession("U2");
    host.writeStdin(sid2, "owner raw answer\r");
    submitAfterHold(sid2, "composer text", undefined, "composer text"); // an attributed OWNER composer turn
    check("10: an attributed owner composer turn superseding it needs NO marker and captures the words", host.hasRaceDiscardedOwnerSubmit(sid2) === false && host.getActiveTurnOwnerText(sid2) === "composer text");
  }

  // ===== 11. the host-level RACE branch writes reason "race"; both overwrite orders keep the newest reason =====
  {
    const sid = newSession("R");
    host.submit(sid, "agent turn in flight"); // enterConfirmed=false: a submit()'s own Enter is outstanding
    check("11: precondition — a submit is outstanding", host.live.get(sid).enterConfirmed === false);
    host.writeStdin(sid, "owner reply raced in\r");
    submitHook(sid, "agent turn in flight");
    check("11: the race branch sets the marker with reason 'race'", host.hasRaceDiscardedOwnerSubmit(sid) === true && host.getOwnerSubmitDiscardReason(sid) === "race");
    check("11: and attributes nothing", host.getActiveTurnOwnerText(sid) === null);
    refusesRace("11 race", sid);
    // race -> unverified
    stop(sid);
    host.writeStdin(sid, "junk"); host.writeStdin(sid, CTRL_W); host.writeStdin(sid, "later\r");
    submitHook(sid, "later");
    check("11: race -> unverified overwrite: reason is now 'unverified'", host.getOwnerSubmitDiscardReason(sid) === "unverified");
    refusesUnverified("11 race->unverified", sid);
    // unverified -> race
    stop(sid);
    host.submit(sid, "another agent turn");
    host.writeStdin(sid, "raced again\r");
    submitHook(sid, "another agent turn");
    check("11: unverified -> race overwrite: reason is now 'race'", host.getOwnerSubmitDiscardReason(sid) === "race");
    refusesRace("11 unverified->race", sid);
    // rank: a confirmed owner turn outranks and clears whichever marker is set
    stop(sid);
    host.writeStdin(sid, "finally clean\r");
    submitHook(sid, "finally clean");
    check("11: a later confirmed owner turn clears the marker (discard === null)", resolveRefusal(sid).r.discard === null && host.getActiveTurnOwnerText(sid) === "finally clean");
  }

  // ===== 12. the fake-less default: a pty with no reason reader behaves as the legacy 'race' =====
  {
    const r = resolveOwnerTextForQuestionResolve({ getActiveTurnOwnerText: () => null, hasRaceDiscardedOwnerSubmit: () => true }, "x");
    check("12: a marker with no reason reader resolves to discard 'race'", r.discard === "race");
    const none = resolveOwnerTextForQuestionResolve({ getActiveTurnOwnerText: () => null }, "x");
    check("12: no marker -> discard null", none.discard === null);
    const out = resolveQuestionForAgent(null, "x", "q", undefined, null, "race");
    check("12: race refusal wording", /raced an in-flight agent turn/.test(out.error));
  }

  // ===== 13. site (iii) marks UNCONDITIONALLY; the 2400d0bc rank rule decides whether an attribution clears it =====
  const activeAgentTurn = (sid) => { host.submit(sid, "agent turn in flight"); submitHook(sid, "agent turn in flight"); };
  const mk = (id, text, extra) => ({ id, text, source: "agent", kind: "agent", logicalId: id, ...extra });
  {
    // PROBE A: a multi-sender batch (human entry WITH ownerText + a worker entry) fails closed -> nothing attributed.
    const sid = newSession("PA");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    host.writeStdin(sid, "NEW raw answer\r");
    submitAfterHold(sid, "a\n\nb", undefined, undefined, false, null, "drain", [
      mk("m1", "a", { ownerText: "queued composer", senderId: "human" }),
      mk("m2", "b", { senderId: "worker-1" }),
    ]);
    check("13 A: the multi-sender batch attributed nothing (fail closed)", host.getActiveTurnOwnerText(sid) === null);
    check("13 A: marker set although an origin member carried ownerText", host.hasRaceDiscardedOwnerSubmit(sid) === true);
    refusesUnverified("13 A", sid);
  }
  {
    // PROBE B: a queued origin entry whose ownerTextSeq ranks OLDER than the raw submit attributes but must not clear.
    const sid = newSession("PB");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    host.writeStdin(sid, "NEW raw answer\r");
    submitAfterHold(sid, "queued composer", undefined, undefined, false, "human", "drain", [mk("m1", "queued composer", { ownerText: "queued composer", ownerTextSeq: 0, senderId: "human" })]);
    check("13 B: the older-ranked queued text IS attributed (ring[0])", host.getRecentOwnerTurns(sid)[0] === "queued composer");
    check("13 B: but the older rank does not clear the marker", host.hasRaceDiscardedOwnerSubmit(sid) === true);
    // The active-turn path never consults the marker by design (2400d0bc), so resolve after the turn ends.
    stop(sid);
    check("13 B: the fallback would quote the queued composer text (ring[0]) — why the marker must refuse", resolveRefusal(sid).r.ownerText === "queued composer");
    refusesUnverified("13 B", sid);
  }
  {
    // Fresh composer (no seq supplied -> freshly minted, newer): clears the marker and resolves to its own text.
    const sid = newSession("PC");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    activeAgentTurn(sid);
    host.writeStdin(sid, "NEW raw answer\r"); // mid-turn, no UPS yet
    // The first Stop is the pre-existing turn's own (consumes the 3ff89cbc latch); the second Stop STANDS IN for the
    // HUMAN_SUBMIT_CONFIRM_HOLD_MS (20 s) deadline expiring and the reconcile tick draining the held entry — in
    // production nothing sends a second Stop.
    stop(sid); stop(sid); // no UPS ever arrives for the raw submit, which stays pending
    check("13 C: precondition — the raw submit is still pending after the Stop", host.live.get(sid).pendingRawOwnerSubmit === "NEW raw answer");
    // The REAL production shape (POST /api/sessions/:id/input, gateway/server.ts): enqueueStdin mints the entry's
    // ownerTextSeq at ENQUEUE time and submit() later receives it as the origin's EARLIER rank.
    host.enqueueStdin(sid, "composer words", "human", undefined, undefined, "agent", undefined, "composer words", undefined, HUMAN_COMPOSER_SENDER_ID);
    check("13 C: precondition — the composer entry was delivered immediately (raw pending superseded)", host.live.get(sid).pendingRawOwnerSubmit === null && host.live.get(sid).busy === true);
    submitHook(sid, "composer words"); stop(sid);
    const { r } = resolveRefusal(sid);
    check("13 C: a composer turn enqueued AFTER the raw submit clears the marker and resolves to its own text", r.discard === null && r.ownerText === "composer words" && host.hasRaceDiscardedOwnerSubmit(sid) === false);
  }
  {
    // 13 D (the round-3 regression): a bare "y" answering a TUI prompt (no UserPromptSubmit) stays pending; a normal
    // composer answer enqueued afterwards must NOT be falsely refused once its turn ends.
    const sid = newSession("PD");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    activeAgentTurn(sid);
    host.writeStdin(sid, "y\r"); // mid-turn, answers a TUI prompt: no UserPromptSubmit follows
    stop(sid); stop(sid); // see 13 C: the second Stop stands in for the HUMAN_SUBMIT_CONFIRM_HOLD_MS (20 s) deadline + reconcile drain; production sends no second Stop
    check("13 D: precondition — the raw y is pending after the Stop", host.live.get(sid).pendingRawOwnerSubmit === "y");
    host.enqueueStdin(sid, "composer answer", "human", undefined, undefined, "agent", undefined, "composer answer", undefined, HUMAN_COMPOSER_SENDER_ID);
    check("13 D: precondition — the composer answer was delivered immediately", host.live.get(sid).pendingRawOwnerSubmit === null && host.live.get(sid).busy === true);
    submitHook(sid, "composer answer"); stop(sid);
    const { r } = resolveRefusal(sid);
    check("13 D: raw y -> Stop -> composer answer via enqueueStdin resolves to the composer text, discard null", r.discard === null && r.ownerText === "composer answer" && host.hasRaceDiscardedOwnerSubmit(sid) === false);
  }
  {
    // 13 E: a composer entry enqueued BEFORE the raw submit (older rank), delivered after it, still refuses.
    const sid = newSession("PE");
    activeAgentTurn(sid);
    // turn active: the composer entry queues behind it (rank minted now), then a raw answer is authored AFTER it
    host.enqueueStdin(sid, "queued first", "human", undefined, undefined, "agent", undefined, "queued first", undefined, HUMAN_COMPOSER_SENDER_ID);
    check("13 E: precondition — the composer entry is queued, not delivered", host.live.get(sid).pending.length === 1);
    host.writeStdin(sid, "NEWER raw answer\r");
    stop(sid); stop(sid); // 2nd Stop releases the hold and drains the queued composer entry (rank older than the raw submit)
    check("13 E: precondition — the queued entry drained and superseded the raw pending", host.live.get(sid).pending.length === 0 && host.live.get(sid).pendingRawOwnerSubmit === null);
    submitHook(sid, "queued first"); stop(sid);
    check("13 E: the older queued composer text is attributed (ring[0])", host.getRecentOwnerTurns(sid)[0] === "queued first");
    refusesUnverified("13 E", sid);
  }
  {
    // 13 F: the captured rank must not survive its consumption. Raw A authored (rank captured) and CONFIRMED by its
    // hook; a composer C then queues behind the active turn (rank newer than A's); a history-recall UPS fires site (c)
    // and mints the marker at drop time. A stale captured rank (A's) would let C (older than the recall) clear the
    // marker when it drains — the fallback would then quote C, older than the dropped recall.
    const sid = newSession("PF");
    host.writeStdin(sid, "raw A\r"); submitHook(sid, "raw A");
    check("13 F: precondition — raw A was confirmed and its captured rank consumed", host.live.get(sid).pendingRawOwnerSubmit === null && host.live.get(sid).pendingRawOwnerSubmitSeq === null);
    host.enqueueStdin(sid, "composer C", "human", undefined, undefined, "agent", undefined, "composer C", undefined, HUMAN_COMPOSER_SENDER_ID);
    check("13 F: precondition — composer C is queued behind the active turn", host.live.get(sid).pending.length === 1);
    submitHook(sid, "a recalled older prompt"); // no submit() outstanding, no pending reconstruction -> site (c)
    check("13 F: precondition — the recall marked the drop", host.hasRaceDiscardedOwnerSubmit(sid) === true);
    stop(sid); // A's turn ends; this single Stop drains C (a second Stop would let C's own hook trip site (c) and mask the stale-rank case)
    check("13 F: precondition — C drained", host.live.get(sid).pending.length === 0);
    submitHook(sid, "composer C"); stop(sid);
    check("13 F: C is attributed (ring[0]) but older than the recall, so it does not clear the marker", host.getRecentOwnerTurns(sid)[0] === "composer C" && host.hasRaceDiscardedOwnerSubmit(sid) === true);
    refusesUnverified("13 F", sid);
  }
  {
    // 13 G (card 1405dce7): a CONFIRMED raw submit is attributed at its AUTHORING rank, not a fresh hook-time mint.
    // Raw A Enter -> composer C enqueued (queued behind the active turn, newer rank) -> A's UPS confirms -> inbox_pull
    // must attribute C (ring[0] === C); a hook-time mint ranked A above C and the pull skipped C.
    const sid = newSession("PG");
    activeAgentTurn(sid);
    host.writeStdin(sid, "raw A\r");
    host.enqueueStdin(sid, "composer C", "human", undefined, undefined, "agent", undefined, "composer C", undefined, HUMAN_COMPOSER_SENDER_ID);
    check("13 G: precondition — C is queued and raw A is still pending", host.live.get(sid).pending.length === 1 && host.live.get(sid).pendingRawOwnerSubmit === "raw A");
    submitHook(sid, "raw A");
    check("13 G: raw A confirmed and attributed", host.getRecentOwnerTurns(sid)[0] === "raw A" && host.live.get(sid).pendingRawOwnerSubmit === null);
    check("13 G: precondition — C is still queued", host.live.get(sid).pending.length === 1);
    host.consumePending(sid);
    check("13 G: inbox_pull attributes C — ring[0] is C, not the older raw A", host.getRecentOwnerTurns(sid)[0] === "composer C" && host.getActiveTurnOwnerText(sid) === "composer C");
  }
  {
    // Documented (not accidental) false-"unverified": a bare "y" typed to a TUI permission/resume prompt starts no
    // turn, so it stays pending; a later Loom submit() supersedes it and marks. Fails toward refusal.
    const sid = newSession("PY");
    host.writeStdin(sid, `${EARLIER}\r`); submitHook(sid, EARLIER); stop(sid);
    host.writeStdin(sid, "y\r"); // answers a TUI prompt: no UserPromptSubmit follows
    check("13 y: precondition — the y stays pending (no hook consumed it)", host.live.get(sid).pendingRawOwnerSubmit === "y");
    submitAfterHold(sid, "agent text");
    check("13 y: a later Loom submit() marks it unverified", host.getOwnerSubmitDiscardReason(sid) === "unverified");
    refusesUnverified("13 y", sid);
    stop(sid);
    host.writeStdin(sid, "real next answer\r"); submitHook(sid, "real next answer");
    check("13 y: the next attributed owner turn clears it", resolveRefusal(sid).r.discard === null);
  }
} finally {
  for (const sid of SIDS) { try { host.stop(sid, "hard"); } catch { /* ignore */ } }
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
