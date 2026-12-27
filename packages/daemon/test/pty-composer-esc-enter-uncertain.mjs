// Card cbb644e7: a menu-closing Esc, a suggestion-accepting Enter and a modal-answering Enter must NOT read
// as a freed composer. Byte sequences below are the ones sent to a REAL claude.exe v2.1.346 (bare node-pty
// harness, 2026-12-12): there a lone Esc kept the typed text with an @ menu open, a / menu open and no menu
// open; Esc, 150/500 ms, Esc cleared it but 900 ms did not; Down then Enter on an @ suggestion ACCEPTED it
// (no submit); Enter in the Alt+P model picker answered the modal and left the draft; Up with a human submit
// queued behind a running turn pulled that prompt into the composer.
//
// PART A is the pure trackers; PART B the real PtyHost state machine on a fake pty (no claude, no daemon).
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-cbb644e7-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { PtyHost, nextComposerLen, nextRawDraftState, nextRawDraftInexact, isDoubleEsc, isUpArrowKey, DOUBLE_ESC_FREE_MS, draftHasLiveTrigger, isSuggestionNavKey } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const ESC = "\x1b";
const DOWN = "\x1b[B";
const ALT_P = "\x1bp";

// ===================== PART A — pure trackers =====================
check("A0 the double-Esc window is the named 400 ms constant", DOUBLE_ESC_FREE_MS === 400);
// A, B, D: a lone Esc keeps the draft in all three trackers, whatever menu is open.
for (const [label, draft] of [["@ menu", "hello @zz"], ["/ menu", "/he"], ["no menu", "hello world"]]) {
  check(`A1 [${label}] a lone Esc keeps composerLen`, nextComposerLen(draft.length, ESC) === draft.length);
  const st = nextRawDraftState(draft, ESC);
  check(`A2 [${label}] a lone Esc keeps rawDraftText`, st.text === draft && st.submitted === null);
  check(`A3 [${label}] a lone Esc leaves an exact draft exact and an inexact one inexact`,
    nextRawDraftInexact(false, ESC, undefined, draft) === false && nextRawDraftInexact(true, ESC, undefined, draft) === true);
}
// D3: the boundary of the double-Esc rule (measured: cleared at 150/500 ms, kept at 900 ms).
check("A4 no previous Esc is never a double Esc", isDoubleEsc(null, 1_000) === false);
check("A5 399 ms after the previous Esc IS a double Esc", isDoubleEsc(1_000, 1_399) === true);
check("A6 400 ms after the previous Esc IS a double Esc (inclusive)", isDoubleEsc(1_000, 1_400) === true);
check("A7 401 ms after the previous Esc is NOT a double Esc", isDoubleEsc(1_000, 1_401) === false);
check("A8 a double Esc frees all three trackers",
  nextComposerLen(11, ESC, undefined, { doubleEsc: true }) === 0
  && nextRawDraftState("hello world", ESC, undefined, 0, { doubleEsc: true }).text === ""
  && nextRawDraftInexact(true, ESC, undefined, "hello world", { doubleEsc: true }) === false);
// D2: the single-chunk Esc Esc keeps today's behaviour (length unchanged, inexact).
check("A9 a single-chunk ESC ESC holds the length and marks the draft inexact",
  nextComposerLen(11, ESC + ESC) === 11 && nextRawDraftInexact(false, ESC + ESC, undefined, "hello world") === true);
// C3: Down then Enter on an @ suggestion (accepted, not submitted).
check("A10 Down arrow makes the draft inexact", nextRawDraftInexact(false, DOWN, undefined, "hello @packag") === true);
check("A11 CONTROL — without the uncertain flag an Enter on that draft frees it (the old, wrong behaviour)",
  nextComposerLen(13, "\r") === 0 && nextRawDraftInexact(true, "\r", undefined, "hello @packag") === false);
check("A12 with the uncertain flag the Enter holds the length", nextComposerLen(13, "\r", undefined, { uncertainEnter: true }) === 13);
check("A13 with the uncertain flag the draft stays inexact", nextRawDraftInexact(true, "\r", undefined, "hello @packag", { uncertainEnter: true }) === true);
check("A14 Ctrl-C and Ctrl-U still free an uncertain draft",
  nextComposerLen(13, "\x03", undefined, { uncertainEnter: true }) === 0 && nextComposerLen(13, "\x15", undefined, { uncertainEnter: true }) === 0);
check("A15 an Enter INSIDE a bracketed paste is still draft content, uncertain or not",
  nextComposerLen(0, "\x1b[200~ab\ncd\x1b[201~", undefined, { uncertainEnter: true }) === 5);
check("A16 an uncertain Enter on an EMPTY draft frees (nothing to hold)", nextComposerLen(0, "\r", undefined, { uncertainEnter: true }) === 0);
// F: Alt+P modal over a draft, then Enter.
check("A17 Alt+P makes a draft inexact", nextRawDraftInexact(false, ALT_P, undefined, "draft text") === true);
check("A18 the Enter that answers the modal holds the length", nextComposerLen(10, "\r", undefined, { uncertainEnter: true }) === 10);
check("A19 isUpArrowKey matches the CSI and SS3 forms only", isUpArrowKey("\x1b[A") && isUpArrowKey("\x1bOA") && !isUpArrowKey("\x1b[B") && !isUpArrowKey("a"));
// Fix round 1: live-trigger detection + the Tab / arrow keys + the uncertain-portion snapshot.
check("A20 a live @ word and a leading-/ word are triggers",
  draftHasLiveTrigger("hello @zz") && draftHasLiveTrigger("@") && draftHasLiveTrigger("/he") && draftHasLiveTrigger("/"));
check("A21 CONTROL — plain text, a closed @ word, and a slash word that is not the whole draft are not triggers",
  !draftHasLiveTrigger("hello world") && !draftHasLiveTrigger("hello @zz done") && !draftHasLiveTrigger("see /he") && !draftHasLiveTrigger("/help arg") && !draftHasLiveTrigger("a@b") && !draftHasLiveTrigger(""));
check("A22 Tab and the four arrows (CSI and SS3) are suggestion keys; a letter and Esc are not",
  isSuggestionNavKey("\t") && isSuggestionNavKey("\x1b[A") && isSuggestionNavKey("\x1b[B") && isSuggestionNavKey("\x1b[C") && isSuggestionNavKey("\x1b[D") && isSuggestionNavKey("\x1bOB")
  && !isSuggestionNavKey("a") && !isSuggestionNavKey("\x1b") && !isSuggestionNavKey("\x1b[200~"));
{
  const o = { uncertainEnter: true };
  const len = nextComposerLen(13, "\rabc", undefined, o);
  check("A23 an uncertain Enter reports the length AT the Enter and keeps counting what follows it", o.uncertainSnapshot === 13 && len === 16);
}

// ===================== PART B — the live state machine =====================
const fakes = [];
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    const writes = [];
    const fake = { ...base, write: (d) => { writes.push(d); }, writes };
    fakes.push(fake);
    return fake;
  }
}
const events = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} };
const host = new TestPtyHost(events);
function freshSession(id) {
  host.spawn({ sessionId: id, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(id, { hook_event_name: "SessionStart" });
  return fakes[fakes.length - 1];
}
const REPORT = "WORKER_REPORT_BODY";
const held = (id, fake) => host.isComposerDirty(id) && !fake.writes.join("").includes(REPORT) && host.getPending(id).length === 1;
/** A turn the engine is already running: typing before its hook would find it unsent, and Loom takes it back (card 543f1fb9). */
function runningTurn(id) {
  host.enqueueStdin(id, "TURN_ONE");
  host.deliverHook(id, { hook_event_name: "UserPromptSubmit", prompt: "TURN_ONE" });
}

try {
  // A, B, D: a lone Esc keeps the hold; a double Esc releases it.
  for (const [tag, draft] of [["@ menu", "hello @zz"], ["/ menu", "/he"], ["no menu", "hello world"]]) {
    const SID = `sess-esc-${tag.replace(/\W/g, "")}`;
    const fake = freshSession(SID);
    host.writeStdin(SID, draft);
    host.enqueueStdin(SID, REPORT);
    host.writeStdin(SID, ESC);
    check(`B1 [${tag}] a lone Esc keeps the composer dirty and the report held`, held(SID, fake));
    host.reconcile();
    check(`B2 [${tag}] a reconcile tick still does not deliver`, held(SID, fake));
    host.writeStdin(SID, ESC);
    if (tag === "no menu") {
      check(`B3 [${tag}] the second Esc inside the window clears it and the report delivers`,
        host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    } else {
      // Measured on claude.exe v2.1.346 (Esc, 200 ms, Esc): with an @ menu or a / menu open the draft was KEPT.
      check(`B3 [${tag}] a menu is open: the second Esc is eaten, the draft stays dirty and the report held`, held(SID, fake));
      host.writeStdin(SID, ESC);
      check(`B3b [${tag}] the THIRD Esc (the second of a fresh pair) clears it, as the real claude did`,
        host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    }
    host.stop(SID, "hard");
  }

  // Item 2(c): a double Esc while a turn runs. Measured: the first Esc interrupted, the draft was KEPT.
  {
    const SID = "sess-busy-esc";
    const fake = freshSession(SID);
    runningTurn(SID);
    host.writeStdin(SID, "my unfinished draft");
    host.enqueueStdin(SID, REPORT);
    host.writeStdin(SID, ESC);
    host.writeStdin(SID, ESC);
    check("B20 a double Esc during a running turn does not free the draft", held(SID, fake));
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("B21 the interrupted turn's Stop does not release it (an uncertain hold)", held(SID, fake));
    host.writeStdin(SID, "\x7f".repeat(40));
    check("B22 backspaces cannot empty it", host.isComposerDirty(SID) === true);
    host.writeStdin(SID, "\x15");
    check("B23 a human Ctrl-U releases it and the report delivers", host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
    // CONTROL: the same pair on an EMPTY composer while busy holds nothing (interrupt and walk away).
    const SID2 = "sess-busy-esc-empty";
    const fake2 = freshSession(SID2);
    host.enqueueStdin(SID2, "TURN_ONE");
    host.writeStdin(SID2, ESC);
    host.writeStdin(SID2, ESC);
    check("B24 CONTROL — a double Esc with no draft holds nothing", host.isComposerDirty(SID2) === false);
    host.stop(SID2, "hard");
    void fake2;
  }

  // Item 3: Tab / an arrow on a live trigger marks the draft uncertain; a control without a trigger does not.
  for (const [tag, draft, key] of [["@ + Tab", "hello @packag", "\t"], ["@ + Down", "hello @packag", "\x1b[B"], ["/ + Tab", "/mod", "\t"], ["/ + Up", "/mod", "\x1b[A"]]) {
    const SID = `sess-nav-${tag.replace(/\W/g, "")}`;
    const fake = freshSession(SID);
    host.writeStdin(SID, draft);
    host.writeStdin(SID, key);
    host.enqueueStdin(SID, REPORT);
    host.writeStdin(SID, "\x7f".repeat(draft.length + 20));
    check(`B25 [${tag}] backspacing everything after a completion on a live trigger leaves the draft held`, held(SID, fake));
    host.writeStdin(SID, "\x15");
    check(`B26 [${tag}] a human Ctrl-U releases it`, host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
  }
  {
    const SID = "sess-nav-ctl";
    freshSession(SID);
    host.writeStdin(SID, "hello world");
    host.writeStdin(SID, "\t");
    host.writeStdin(SID, "\x7f".repeat(11));
    check("B27 CONTROL — a Tab with no live trigger is not floored: backspace-to-empty frees as before", host.isComposerDirty(SID) === false);
    host.writeStdin(SID, "\x1b[200~pasted body\x1b[201~");
    host.writeStdin(SID, "\x7f".repeat(11));
    check("B28 CONTROL — a paste then backspace-all still frees (an inexact draft is NOT floored)", host.isComposerDirty(SID) === false);
    host.stop(SID, "hard");
  }

  // Blocker (CR S1/S2/S3): a releasing UserPromptSubmit frees only the UNCERTAIN portion; text typed after the
  // uncertain Enter stays dirty. A paste then Enter is ALWAYS an uncertain Enter, so this is the dominant flow.
  const PASTE = "\x1b[200~pasted prompt body\x1b[201~";
  {
    const SID = "sess-s1";
    const fake = freshSession(SID);
    runningTurn(SID);
    host.writeStdin(SID, PASTE);
    host.writeStdin(SID, "\r");
    host.writeStdin(SID, "follow-up thought");
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("S1a busy: a Stop does not release anything; the report is held", held(SID, fake));
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "pasted prompt body" });
    check("S1b busy: the queued paste's UserPromptSubmit leaves the follow-up draft dirty", host.isComposerDirty(SID) === true);
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("S1c nothing drains onto the follow-up draft", !fake.writes.join("").includes(REPORT) && host.getPending(SID).length === 1);
    host.writeStdin(SID, "\x7f".repeat(40));
    check("S1d the remainder is exact, so backspace-to-empty frees it and the report delivers",
      host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
  }
  {
    const SID = "sess-s2";
    const fake = freshSession(SID);
    host.writeStdin(SID, PASTE);
    host.writeStdin(SID, "\r");
    host.writeStdin(SID, "next");
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "pasted prompt body" });
    check("S2a idle: text typed before the UserPromptSubmit stays dirty after it, the report held", held(SID, fake));
    const peek = host.peekHumanDraft(SID);
    check("S2b the remainder keeps its own exactness (typed text: exact, discardable)", peek.present === true && peek.exact === true && peek.text === "next");
    host.deliverHook(SID, { hook_event_name: "Stop" });
    host.writeStdin(SID, "\x15");
    check("S2c Ctrl-U frees it and the report delivers", host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
  }
  {
    const SID = "sess-s3";
    const fake = freshSession(SID);
    host.writeStdin(SID, "abc");
    host.writeStdin(SID, "\r");
    host.writeStdin(SID, "next");
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "abc" });
    host.enqueueStdin(SID, REPORT);
    check("S3 CONTROL — an exact draft's Enter then new typing: the UserPromptSubmit leaves the new draft dirty", held(SID, fake));
    host.stop(SID, "hard");
  }
  {
    // A paste with nothing typed after it still releases completely (the existing B8 shape, via a paste).
    const SID = "sess-s4";
    const fake = freshSession(SID);
    host.writeStdin(SID, PASTE);
    host.writeStdin(SID, "\r");
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "pasted prompt body" });
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("S4 a paste + Enter with nothing after it releases fully and the report delivers", host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
  }
  {
    // Text typed after the Enter that is itself a Tab-completed live trigger is a FRESH uncertain hold on release.
    const SID = "sess-s5";
    const fake = freshSession(SID);
    host.writeStdin(SID, PASTE);
    host.writeStdin(SID, "\r");
    host.writeStdin(SID, "see @pack");
    host.writeStdin(SID, "\t");
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "pasted prompt body" });
    host.writeStdin(SID, "\x7f".repeat(40));
    check("S5 a completion typed after the uncertain Enter stays held after the release, even through backspaces", held(SID, fake));
    host.writeStdin(SID, "\x03");
    check("S5b Ctrl-C releases it", host.isComposerDirty(SID) === false);
    host.stop(SID, "hard");
  }

  {
    // R2: the Tab-held remainder left by a release is KEY-born, so the NEXT queued prompt's UserPromptSubmit must not free it.
    const SID = "sess-r2";
    const fake = freshSession(SID);
    runningTurn(SID);
    host.writeStdin(SID, "q1\r");
    host.writeStdin(SID, PASTE);
    host.writeStdin(SID, "\r");
    host.writeStdin(SID, "see @pack");
    host.writeStdin(SID, "\t");
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "Stop" });
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "q1" });
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("R2a q1's UserPromptSubmit releases the paste's hold but leaves the Tab-held remainder", held(SID, fake));
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "pasted prompt body" });
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("R2b the paste's own UserPromptSubmit does NOT release the key-born remainder: the report stays held", held(SID, fake));
    host.writeStdin(SID, "\x15");
    check("R2c Ctrl-U releases it", host.isComposerDirty(SID) === false);
    host.stop(SID, "hard");
  }

  // Fix round 2: a KEY-born hold (Tab/arrow on a trigger, an eaten busy Esc pair, the Up-arrow hold) is never
  // released by a UserPromptSubmit (that hook belongs to another turn); its own Enter converts it to an Enter-born one.
  {
    const SID = "sess-p1";
    const fake = freshSession(SID);
    host.writeStdin(SID, "hello @pack");
    host.writeStdin(SID, "\t");
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "an earlier queued prompt" });
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("P1 a Tab-born hold survives another turn's UserPromptSubmit and Stop, the report held", held(SID, fake));
    host.writeStdin(SID, "\r");
    check("P1b its own Enter keeps it held (an Enter-born hold now)", held(SID, fake));
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "hello @packaging\\" });
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("P1c the next UserPromptSubmit releases the Enter-born hold and the report delivers", host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
  }
  {
    // P6: a busy double Esc over a draft, with another prompt's UserPromptSubmit landing afterwards.
    const SID = "sess-p6";
    const fake = freshSession(SID);
    runningTurn(SID);
    host.writeStdin(SID, "my unfinished draft");
    host.writeStdin(SID, ESC);
    host.writeStdin(SID, ESC);
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "TURN_ONE" });
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("P6 an eaten busy Esc pair's hold survives a UserPromptSubmit and Stop", held(SID, fake));
    host.writeStdin(SID, "\x03");
    check("P6b Ctrl-C releases it", host.isComposerDirty(SID) === false);
    host.stop(SID, "hard");
  }
  {
    const SID = "sess-p7";
    const fake = freshSession(SID);
    host.enqueueStdin(SID, "TURN_ONE");
    host.writeStdin(SID, "yo\r");
    host.writeStdin(SID, "\x1b[A");
    host.enqueueStdin(SID, REPORT);
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "TURN_ONE" });
    check("P7 the Up-arrow hold survives a UserPromptSubmit", host.isComposerDirty(SID) === true && !fake.writes.join("").includes(REPORT));
    host.writeStdin(SID, "\x03");
    host.stop(SID, "hard");
  }
  // A double Esc never frees a held or inexact draft (rawDraftText is not the composer content there).
  {
    const SID = "sess-d1";
    const fake = freshSession(SID);
    host.writeStdin(SID, "hello @pack");
    host.writeStdin(SID, "\t");
    host.enqueueStdin(SID, REPORT);
    host.writeStdin(SID, ESC);
    host.writeStdin(SID, ESC);
    check("D1 a double Esc over a Tab-held draft does not free it", held(SID, fake));
    host.writeStdin(SID, "\x15");
    check("D1b Ctrl-U still does", host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
    const SID2 = "sess-d2";
    const fake2 = freshSession(SID2);
    host.writeStdin(SID2, "\x1b[200~pasted body\x1b[201~");
    host.enqueueStdin(SID2, REPORT);
    host.writeStdin(SID2, ESC);
    host.writeStdin(SID2, ESC);
    check("D2 a double Esc over an inexact (pasted) draft does not free it", held(SID2, fake2));
    host.writeStdin(SID2, "\x15");
    check("D2b Ctrl-U frees it", host.isComposerDirty(SID2) === false);
    host.stop(SID2, "hard");
    const SID3 = "sess-d3";
    freshSession(SID3);
    host.writeStdin(SID3, "plain exact draft");
    host.writeStdin(SID3, ESC);
    host.writeStdin(SID3, ESC);
    check("D3 CONTROL — an exact plain draft keeps the measured double-Esc free", host.isComposerDirty(SID3) === false);
    host.stop(SID3, "hard");
  }
  // Gaps: the inexact remainder, the floor AT the snapshot, and a Stop between the two Escs.
  {
    const SID = "sess-g1";
    freshSession(SID);
    host.writeStdin(SID, PASTE);
    host.writeStdin(SID, "\r");
    host.writeStdin(SID, "x\x1b[D");
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "pasted prompt body" });
    const peek = host.peekHumanDraft(SID);
    check("G1 the remainder typed with an untracked key stays dirty and INEXACT after the release", peek.present === true && peek.exact === false);
    host.writeStdin(SID, "\x15");
    host.stop(SID, "hard");
  }
  {
    const SID = "sess-g2";
    freshSession(SID);
    host.writeStdin(SID, PASTE);
    host.writeStdin(SID, "\r");
    host.writeStdin(SID, "ab");
    host.writeStdin(SID, "\x7f".repeat(5));
    host.writeStdin(SID, "xy");
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "pasted prompt body" });
    const peek = host.peekHumanDraft(SID);
    check("G2 backspaces floor at the snapshot, so 'xy' survives the release", host.isComposerDirty(SID) === true && peek.units === 2);
    host.writeStdin(SID, "\x15");
    host.stop(SID, "hard");
  }
  {
    const SID = "sess-g3";
    const fake = freshSession(SID);
    runningTurn(SID);
    host.writeStdin(SID, "my unfinished draft");
    host.writeStdin(SID, ESC);
    host.deliverHook(SID, { hook_event_name: "Stop" });
    host.enqueueStdin(SID, REPORT);
    host.writeStdin(SID, ESC);
    check("G3 a Stop landing between the two Escs of a busy pair still holds the draft", held(SID, fake));
    host.writeStdin(SID, "\x15");
    host.stop(SID, "hard");
  }

  // C3 + Stop-does-not-release: @ menu, Down, Enter (accepted a suggestion).
  {
    const SID = "sess-accept";
    const fake = freshSession(SID);
    host.writeStdin(SID, "hello @packag");
    host.writeStdin(SID, DOWN);
    host.enqueueStdin(SID, REPORT);
    host.writeStdin(SID, "\r");
    check("B4 Down then Enter on an @ suggestion leaves the composer dirty and the report held", held(SID, fake));
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("B5 a Stop hook does NOT release the uncertain hold (a running turn's Stop must not free a composer that still holds text)", held(SID, fake));
    host.reconcile();
    check("B6 a reconcile tick does not release it either", held(SID, fake));
    host.writeStdin(SID, "\x7f".repeat(40));
    check("B7 backspaces cannot empty a draft the tracker cannot see", host.isComposerDirty(SID) === true);
    host.deliverHook(SID, { hook_event_name: "UserPromptSubmit", prompt: "hello @packaging\\" });
    check("B8 a UserPromptSubmit after the uncertain Enter releases the hold", host.isComposerDirty(SID) === false);
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("B9 once released, the held report delivers on the turn boundary", fake.writes.join("").includes(REPORT) && host.getPending(SID).length === 0);
    host.stop(SID, "hard");
  }

  // F: Alt+P modal over a draft, Enter answers the modal; a human Ctrl-U releases.
  {
    const SID = "sess-modal";
    const fake = freshSession(SID);
    host.writeStdin(SID, "draft text");
    host.writeStdin(SID, ALT_P);
    host.enqueueStdin(SID, REPORT);
    host.writeStdin(SID, "\r");
    check("B10 an Enter that answers a modal over a draft leaves the composer dirty and the report held", held(SID, fake));
    host.writeStdin(SID, "\x15");
    check("B11 a human Ctrl-U releases the uncertain hold and the report delivers", host.isComposerDirty(SID) === false && fake.writes.join("").includes(REPORT));
    host.stop(SID, "hard");
  }

  // CONTROL: an exact typed draft's Enter is still a plain submit (no uncertain hold, no change to today).
  {
    const SID = "sess-exact";
    freshSession(SID);
    host.writeStdin(SID, "abc");
    host.writeStdin(SID, "\r");
    check("B12 an exact draft's Enter frees the composer as before", host.isComposerDirty(SID) === false);
    host.stop(SID, "hard");
  }

  // E2: Up arrow while a human submit is queued behind a running turn pulls it into the composer.
  {
    const SID = "sess-up";
    const fake = freshSession(SID);
    const r = host.enqueueStdin(SID, "TURN_ONE");
    check("B13 setup: a turn is running", r.delivered === true);
    host.writeStdin(SID, "yo\r");
    host.writeStdin(SID, "\x1b[A");
    check("B14 Up over a queued human submit holds the composer", host.isComposerDirty(SID) === true);
    host.enqueueStdin(SID, REPORT);
    check("B15 the next delivery is held behind it", !fake.writes.join("").includes(REPORT));
    host.deliverHook(SID, { hook_event_name: "Stop" });
    check("B16 a Stop does not release it", host.isComposerDirty(SID) === true);
    host.writeStdin(SID, "\x03");
    check("B17 a human Ctrl-C releases it", host.isComposerDirty(SID) === false);
    host.stop(SID, "hard");
  }
  // E2 controls: Up with NO queued human submit, and Up after the turn ended, must not hold.
  {
    const SID = "sess-up-ctl1";
    freshSession(SID);
    host.enqueueStdin(SID, "TURN_ONE");
    host.writeStdin(SID, "\x1b[A");
    check("B18 CONTROL — Up during a busy turn with no human submit does not hold", host.isComposerDirty(SID) === false);
    host.stop(SID, "hard");
    const SID2 = "sess-up-ctl2";
    freshSession(SID2);
    host.enqueueStdin(SID2, "TURN_ONE");
    host.writeStdin(SID2, "yo\r");
    host.deliverHook(SID2, { hook_event_name: "UserPromptSubmit", prompt: "TURN_ONE" });
    host.deliverHook(SID2, { hook_event_name: "Stop" });
    host.writeStdin(SID2, "\x1b[A");
    check("B19 CONTROL — Up after the turn ended does not hold", host.isComposerDirty(SID2) === false);
    host.stop(SID2, "hard");
  }
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
