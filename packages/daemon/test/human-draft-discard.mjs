import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card a33bdfc0 — a human discards a session's stranded raw-terminal draft from the session page, after a
// confirm that shows the draft. Four layers:
//   (A) nextRawDraftInexact: which keys break the keystroke reconstruction, and that only a real free resets it.
//   (B) PtyHost.peekHumanDraft / discardHumanDraft on the REAL PtyHost (fake pty via the createPty seam):
//       a match clears with DEL bytes only (no submit), the queue drains only AFTER the burst, a mismatch /
//       inexact / empty / codex draft is refused with nothing written, and a human keystroke mid-burst stops
//       the REAL writeChunked before its next chunk and keeps delivery held.
//   (C) The REST routes: Tier 0 (a remote token is refused), loopback-secret guarded, 409 bodies carry no
//       draft text, and a success records `human_draft_discarded` with sizes only.
//   (D) Nothing logged during any of it contains the draft text.
// HERMETIC + CLAUDE-FREE: no engine is spawned; Fastify inject only.
// RUN: pnpm build, then `node test/human-draft-discard.mjs` from packages/daemon.
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";

const TMP = mkdtempManaged("loom-draft-discard-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = String(hermeticPort());
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
process.env.LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS = "60000";
// Small chunks with a wide gap, so a 10-unit discard is a 3-chunk burst a keystroke can land inside.
process.env.LOOM_PTY_WRITE_CHUNK_BYTES = "4";
process.env.LOOM_PTY_WRITE_CHUNK_DELAY_MS = "40";
requireHermeticEnv();

// (D) Capture every console line from here on; the draft sentinels must never appear in any of them.
const logged = [];
for (const k of ["log", "warn", "error", "info"]) {
  const orig = console[k].bind(console);
  console[k] = (...args) => { logged.push(args.map(String).join(" ")); orig(...args); };
}

const { PtyHost, nextRawDraftInexact, humanDraftHash } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");

let failures = 0;
const check = (label, cond) => { process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${label}\n`); if (!cond) failures++; };
// Event-driven waits only: poll a state predicate, yielding to the event loop (so the paced chunk timers run)
// between reads. Returns false on timeout so the caller's check reports a FAIL instead of throwing.
async function until(pred, timeoutMs = 5000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await new Promise((r) => setImmediate(r));
  }
  return true;
}

const ALT_V = "\x1bv";
const DEL = "\x7f";

// ===================== (A) the pure inexact tracker =====================
check("A1 plain typing stays exact", nextRawDraftInexact(false, "hello", ALT_V) === false);
check("A2 a bracketed paste makes it inexact (the engine may collapse it to a placeholder)", nextRawDraftInexact(false, "\x1b[200~a\nb\x1b[201~", ALT_V) === true);
check("A3 an arrow key makes it inexact", nextRawDraftInexact(false, "\x1b[D", ALT_V) === true);
check("A4 Up-arrow history recall makes it inexact", nextRawDraftInexact(false, "\x1b[A", ALT_V) === true);
check("A5 Home / End make it inexact", nextRawDraftInexact(false, "\x1b[H", ALT_V) && nextRawDraftInexact(false, "\x1b[F", ALT_V));
check("A6 Tab (completion) makes it inexact", nextRawDraftInexact(false, "\t", ALT_V) === true);
check("A7 a readline Ctrl edit (Ctrl-W) makes it inexact", nextRawDraftInexact(false, "\x17", ALT_V) === true);
check("A8 focus reports and Shift+Tab leave it exact",
  !nextRawDraftInexact(false, "\x1b[I", ALT_V) && !nextRawDraftInexact(false, "\x1b[O", ALT_V) && !nextRawDraftInexact(false, "\x1b[Z", ALT_V));
check("A9 the image-paste key leaves it exact (a chip is tracked)", nextRawDraftInexact(false, ALT_V, ALT_V) === false);
check("A10 sticky: plain typing after an arrow stays inexact", nextRawDraftInexact(true, "abc", ALT_V) === true);
check("A11 sticky: backspace does NOT reset it (a recalled line survives backspace-to-zero)", nextRawDraftInexact(true, DEL, ALT_V) === true);
check("A12 a real free resets it: Enter, Ctrl-C, Ctrl-U, a double Esc; a lone Esc frees nothing (card cbb644e7)",
  !nextRawDraftInexact(true, "\r", ALT_V) && !nextRawDraftInexact(true, "\x03", ALT_V)
  && !nextRawDraftInexact(true, "\x15", ALT_V) && !nextRawDraftInexact(true, "\x1b", ALT_V, "", { doubleEsc: true })
  && nextRawDraftInexact(true, "\x1b", ALT_V) === true);
check("A13 bytes AFTER a free in the same chunk make it inexact (the parser drops them)", nextRawDraftInexact(false, "ab\rcd", ALT_V) === true);
check("A14 a paste then a free in the same chunk resets it (the draft is gone)", nextRawDraftInexact(false, "\x1b[200~x\x1b[Dy\x1b[201~\r", ALT_V) === false);
// One tracked unit must be one engine backspace, or a DEL burst over- / under-deletes:
check("A16 an emoji (a surrogate pair) makes it inexact", nextRawDraftInexact(false, "hi\u{1F44D}", ALT_V) === true);
check("A17 a lone surrogate (a backspace over half an emoji) makes it inexact", nextRawDraftInexact(false, "\ud83d", ALT_V) === true);
check("A18 a combining mark makes it inexact", nextRawDraftInexact(false, "e\u0301", ALT_V) === true);
check("A19 a zero-width joiner makes it inexact", nextRawDraftInexact(false, "a\u200db", ALT_V) === true);
check("A20 a Tab inside a paste makes it inexact", nextRawDraftInexact(false, "\x1b[200~a\tb\x1b[201~", ALT_V) === true);
check("A21 accented and CJK precomposed text stays exact (one unit, one backspace)", nextRawDraftInexact(false, "caf\u00e9 \u65e5\u672c", ALT_V) === false);
check("A22 a halfwidth voiced mark (U+FF76 U+FF9E) makes it inexact", nextRawDraftInexact(false, "\uFF76\uFF9E", ALT_V) === true);
check("A23 a conjoining jamo sequence (L+V+T) makes it inexact", nextRawDraftInexact(false, "\u1100\u1161\u11A8", ALT_V) === true);
check("A24 a joiner typed in its own chunk joins the draft's last character",
  nextRawDraftInexact(false, "\uFF9E", ALT_V, "\uFF76") === true && nextRawDraftInexact(false, "\u0301", ALT_V, "e") === true);
check("A25 after a backspace, a joiner joins the character it now lands after", nextRawDraftInexact(false, "\x7f\uFF9E", ALT_V, "\uFF76a") === true);
check("A26 plain ASCII, precomposed U+00E9 and BMP CJK after an existing draft stay exact",
  nextRawDraftInexact(false, "abc", ALT_V, "xyz") === false && nextRawDraftInexact(false, "\u00e9", ALT_V, "caf") === false
  && nextRawDraftInexact(false, "\u672c", ALT_V, "\u65e5") === false);
check("A15 humanDraftHash is deterministic and covers the image count",
  humanDraftHash("hi", 0) === humanDraftHash("hi", 0) && humanDraftHash("hi", 0) !== humanDraftHash("hi", 1)
  && /^[0-9a-f]{64}$/.test(humanDraftHash("", 0)));

// ===================== (B) the mechanism, real PtyHost =====================
const fakes = [];
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    const writes = [];
    const fake = { ...base, write: (d) => { writes.push(d); }, writes };
    fakes.push(fake);
    return fake;
  }
  imagePasteKey() { return ALT_V; }
}
const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
function freshSession(id) {
  host.spawn({ sessionId: id, cwd: TMP, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(id, { hook_event_name: "SessionStart" });
  return fakes[fakes.length - 1];
}
// The test's tiny chunk size also paces the human's OWN typed bytes; let them finish before a discard so the
// written-bytes assertions see only the burst.
const flushed = (sid) => until(() => (host.live.get(sid)?.chunkedWritesInFlight ?? 0) === 0);
// A discard burst is over once its done callback has run (it clears draftDiscard on every exit path).
const burstOver = (sid) => until(() => !host.live.get(sid)?.draftDiscard);
const REPORT = "QUEUED_REPORT_BODY";
const SECRET_A = "SENTINELA"; // typed draft text that must never be logged
const delCount = (s) => [...s].filter((c) => c === DEL).length;

// B1: match → DEL-only burst, held until the burst ends, then the queue drains.
{
  const SID = "draft-b1";
  const fake = freshSession(SID);
  host.writeStdin(SID, SECRET_A);
  host.writeStdin(SID, "ok ok"); // typed in a second chunk
  host.enqueueStdin(SID, REPORT);
  check("B1 setup: the typed bytes reached the pty", await flushed(SID));
  check("B1 setup: the queued turn is held behind the draft", host.getDrainBlock(SID) === "human-draft" && host.getPending(SID).length === 1);
  const peek = host.peekHumanDraft(SID);
  const expectText = `${SECRET_A}ok ok`;
  check("B1 peek shows the exact draft text, units and hash",
    peek.present && peek.exact && peek.text === expectText && peek.units === expectText.length && peek.images === 0
    && peek.hash === humanDraftHash(expectText, 0));
  const before = fake.writes.length;
  const r = host.discardHumanDraft(SID, peek.hash);
  check("B1 discard accepted with the draft's sizes", r.ok === true && r.units === expectText.length && r.textLength === expectText.length);
  const firstChunk = fake.writes.slice(before).join("");
  check("B1 the first chunk is written at once and is DEL bytes only", firstChunk.length === 4 && delCount(firstChunk) === 4);
  check("B1 still held mid-burst (composer not zeroed yet, nothing drained)",
    host.isComposerDirty(SID) === true && !fake.writes.join("").includes(REPORT));
  check("B1 a second discard during the burst is refused (in-progress)", host.discardHumanDraft(SID, peek.hash).reason === "in-progress");
  check("B1 the burst finished and the held turn was then written",
    (await burstOver(SID)) && (await until(() => fake.writes.slice(before).join("").includes(REPORT))));
  const all = fake.writes.slice(before).join("");
  const reportAt = all.indexOf(REPORT);
  const burst = reportAt >= 0 ? all.slice(0, all.indexOf("\x1b[200~")) : all;
  check("B1 the whole burst is exactly one DEL per draft unit", delCount(burst) === expectText.length && burst === DEL.repeat(expectText.length));
  check("B1 the burst contains no submit/interrupt/escape byte", !/[\r\n\x03\x1b\x15]/.test(burst));
  check("B1 after the burst the composer reads clean and the queued turn drained", host.isComposerDirty(SID) === false && reportAt > 0);
  check("B1 the drain came AFTER every DEL", all.lastIndexOf(DEL) < reportAt);
  const after = host.peekHumanDraft(SID);
  check("B1 peek afterwards: no draft", after.present === false && after.text === "");
  host.stop(SID, "hard");
}

// B2: a stale hash (the draft changed since the confirm) is refused and nothing is written.
{
  const SID = "draft-b2";
  const fake = freshSession(SID);
  host.writeStdin(SID, "abc");
  const shown = host.peekHumanDraft(SID).hash;
  host.writeStdin(SID, "d");
  const before = fake.writes.length;
  const r = host.discardHumanDraft(SID, shown);
  check("B2 a changed draft is refused draft-changed", r.ok === false && r.reason === "draft-changed");
  check("B2 nothing was written", fake.writes.length === before && host.isComposerDirty(SID));
  host.stop(SID, "hard");
}

// B3: an inexact draft (cursor edit, history recall) is shown without text and refused.
{
  const SID = "draft-b3";
  const fake = freshSession(SID);
  host.writeStdin(SID, "abc");
  host.writeStdin(SID, "\x1b[D");
  host.writeStdin(SID, "X");
  const peek = host.peekHumanDraft(SID);
  check("B3 a cursor-edited draft reads inexact with NO text and no hash", peek.present && !peek.exact && peek.text === "" && peek.hash === null);
  check("B3 its cause is untracked input", peek.inexactReason === "untracked-input");
  const before = fake.writes.length;
  const r = host.discardHumanDraft(SID, humanDraftHash("abcX", 0));
  check("B3 a TEXT hash cannot authorize an inexact draft's discard (draft-changed); nothing written",
    r.reason === "draft-changed" && fake.writes.length === before);
  host.writeStdin(SID, "\x15"); // kill-line frees: a fresh draft is exact again
  host.writeStdin(SID, "new");
  check("B3 after a real free a new draft is exact again", host.peekHumanDraft(SID).exact === true);
  host.writeStdin(SID, "\x03");
  host.writeStdin(SID, "\x1b[A"); // Up-arrow recall on an empty composer
  host.writeStdin(SID, "z");
  check("B3 a history recall then typing reads inexact", host.peekHumanDraft(SID).exact === false);
  host.stop(SID, "hard");
}

// B4: no draft → refused; image chips are counted and shown as a count.
{
  const SID = "draft-b4";
  const fake = freshSession(SID);
  check("B4 nothing typed → refused no-draft", host.discardHumanDraft(SID, humanDraftHash("", 0)).reason === "no-draft");
  host.writeStdin(SID, "hi");
  host.writeStdin(SID, ALT_V);
  await flushed(SID);
  const peek = host.peekHumanDraft(SID);
  check("B4 a chip shows as images:1 and counts as a unit", peek.exact && peek.text === "hi" && peek.images === 1 && peek.units === 3);
  const before = fake.writes.length;
  check("B4 discard accepted", host.discardHumanDraft(SID, peek.hash).ok === true);
  check("B4 the burst finished", await burstOver(SID));
  check("B4 one DEL per unit, chip included", fake.writes.slice(before).join("") === DEL.repeat(3) && !host.isComposerDirty(SID));
  host.stop(SID, "hard");
}

// B5: the human types mid-burst → the REAL writeChunked stops before its next chunk; delivery stays held.
{
  const SID = "draft-b5";
  const fake = freshSession(SID);
  host.writeStdin(SID, "0123456789");
  host.enqueueStdin(SID, REPORT);
  await flushed(SID);
  const peek = host.peekHumanDraft(SID);
  const before = fake.writes.length;
  check("B5 discard accepted (a 3-chunk burst)", host.discardHumanDraft(SID, peek.hash).ok === true);
  check("B5 only the first chunk is out so far", delCount(fake.writes.slice(before).join("")) === 4);
  host.writeStdin(SID, "Q"); // the human types again before the next chunk
  // Deterministic, not a timed absence: once the burst's done callback has run, no further chunk can be written.
  check("B5 the burst ended (its done callback ran) after the keystroke", await burstOver(SID));
  const out = fake.writes.slice(before).join("");
  check("B5 no DEL was written after the keystroke (4 before it, none after)", delCount(out) === 4 && out.endsWith("Q"));
  check("B5 delivery is still held and nothing drained", host.isComposerDirty(SID) === true && !out.includes(REPORT) && host.getPending(SID).length === 1);
  check("B5 the draft now reads inexact (shown without text), so the old text hash no longer authorizes a discard",
    host.peekHumanDraft(SID).exact === false && host.discardHumanDraft(SID, peek.hash).reason === "draft-changed");
  check("B5 the peek names the cause: the human typed during the clear",
    host.peekHumanDraft(SID).inexactReason === "typed-during-clear");
  host.writeStdin(SID, "\x15"); // a real free ends the stopped draft
  host.writeStdin(SID, "x");
  check("B5 after a real free the cause is gone and a new draft is exact",
    host.peekHumanDraft(SID).exact === true && host.peekHumanDraft(SID).inexactReason === null);
  host.stop(SID, "hard");
}
{
  // Control: the identical burst with no interrupting keystroke runs to completion (so the stop above is real).
  const SID = "draft-b5-control";
  const fake = freshSession(SID);
  host.writeStdin(SID, "0123456789");
  await flushed(SID);
  const p2 = host.peekHumanDraft(SID);
  const b2 = fake.writes.length;
  host.discardHumanDraft(SID, p2.hash);
  check("B5 control: the burst finished", await burstOver(SID));
  check("B5 control: uninterrupted, the same burst writes all 10 DELs", delCount(fake.writes.slice(b2).join("")) === 10);
  host.stop(SID, "hard");
}

// B7: pinned exact / inexact verdicts through the REAL writeStdin path, and an inexact one is refused unwritten.
{
  const verdict = async (SID, chunks) => {
    const fake = freshSession(SID);
    for (const c of chunks) host.writeStdin(SID, c);
    // The tracker updates synchronously in writeStdin; the paced echo of the human's own bytes doesn't matter here
    // (and a 4 KB paste at this test's 4-byte chunks would take 40 s to flush), so no flush wait.
    const peek = host.peekHumanDraft(SID);
    const before = fake.writes.length;
    const refused = host.discardHumanDraft(SID, humanDraftHash(host.live.get(SID).rawDraftText, 0)).reason;
    const wrote = fake.writes.length !== before;
    await burstOver(SID);
    host.stop(SID, "hard");
    return { peek, refused, wrote };
  };
  const plain = await verdict("draft-b7-plain", ["hello", " world"]);
  check("B7 plain typing: exact, shown, discardable", plain.peek.exact === true && plain.peek.text === "hello world" && plain.refused === undefined);
  const inexactCases = [
    ["small paste", ["\x1b[200~hi\x1b[201~"]],
    ["big paste", [`\x1b[200~${"line of pasted text\n".repeat(200)}\x1b[201~`]],
    ["emoji then backspace", ["hi\u{1F44D}", DEL]],
    ["Tab inside a paste", ["\x1b[200~a\tb\x1b[201~"]],
  ];
  for (const [label, chunks] of inexactCases) {
    const r = await verdict(`draft-b7-${label.replace(/\W+/g, "-")}`, chunks);
    check(`B7 ${label}: inexact (no text, no hash, untracked-input), a text hash is refused (draft-changed), nothing written`,
      r.peek.present && !r.peek.exact && r.peek.text === "" && r.peek.hash === null
      && r.peek.inexactReason === "untracked-input" && r.refused === "draft-changed" && !r.wrote);
  }
}

// B8: a modal hold engaged mid-burst stops it: no zeroing, no drain, inexact with the prompt cause.
{
  const SID = "draft-b8";
  const fake = freshSession(SID);
  host.writeStdin(SID, "0123456789");
  host.enqueueStdin(SID, REPORT);
  await flushed(SID);
  const peek = host.peekHumanDraft(SID);
  const before = fake.writes.length;
  check("B8 discard accepted (a 3-chunk burst)", host.discardHumanDraft(SID, peek.hash).ok === true);
  const live = host.live.get(SID);
  live.midSessionModal = { signature: "test-modal", since: Date.now(), parkedGen: null, parkedAttempt: 0, escalateTimer: null };
  check("B8 the burst ended after the hold engaged", await burstOver(SID));
  const out = fake.writes.slice(before).join("");
  check("B8 only the first chunk went out (4 DELs)", delCount(out) === 4);
  check("B8 not zeroed, not drained: the draft is still held", live.composerLen === 10 && host.isComposerDirty(SID) && !out.includes(REPORT) && host.getPending(SID).length === 1);
  check("B8 inexact, with the prompt cause", live.rawDraftInexact === true && host.peekHumanDraft(SID).inexactReason === "prompt-during-clear");
  check("B8 a new discard while held is refused screen-prompt",
    host.discardHumanDraft(SID, humanDraftHash("x", 0)).reason === "screen-prompt" && fake.writes.slice(before).join("") === out);
  live.midSessionModal = null;
  host.stop(SID, "hard");
}

// B9: the bodyRefused case (ptyWrite drops every write of a generation whose body paste was refused, even with
// no hold or candidate left) stops the burst the same way, and refuses a discard before it starts.
{
  const SID = "draft-b9";
  const fake = freshSession(SID);
  host.writeStdin(SID, "0123456789");
  host.enqueueStdin(SID, REPORT);
  await flushed(SID);
  const peek = host.peekHumanDraft(SID);
  const before = fake.writes.length;
  check("B9 discard accepted (a 3-chunk burst)", host.discardHumanDraft(SID, peek.hash).ok === true);
  const live = host.live.get(SID);
  live.modalBodyRefusedGen = live.submitGeneration;
  check("B9 the burst ended after the body refusal", await burstOver(SID));
  const out = fake.writes.slice(before).join("");
  check("B9 only the first chunk went out (4 DELs)", delCount(out) === 4);
  check("B9 not zeroed, not drained: the draft is still held", live.composerLen === 10 && !out.includes(REPORT) && host.getPending(SID).length === 1);
  check("B9 inexact, with the prompt cause", live.rawDraftInexact === true && host.peekHumanDraft(SID).inexactReason === "prompt-during-clear");
  host.stop(SID, "hard");
}
{
  const SID = "draft-b9-pre";
  const fake = freshSession(SID);
  host.writeStdin(SID, "abc");
  await flushed(SID);
  const live = host.live.get(SID);
  live.modalBodyRefusedGen = live.submitGeneration;
  const before = fake.writes.length;
  const r = host.discardHumanDraft(SID, host.peekHumanDraft(SID).hash);
  check("B9 a body-refused generation refuses the discard up front (screen-prompt), nothing written, still exact",
    r.reason === "screen-prompt" && fake.writes.length === before && live.composerLen === 3 && host.peekHumanDraft(SID).exact === true);
  host.stop(SID, "hard");
}

// B10: not-ready (no SessionStart yet) is refused before anything else.
{
  const SID = "draft-b10";
  host.spawn({ sessionId: SID, cwd: TMP, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  const fake = fakes[fakes.length - 1];
  const before = fake.writes.length;
  check("B10 a session not yet ready refuses not-ready, nothing written",
    host.live.get(SID).ready === false && host.discardHumanDraft(SID, humanDraftHash("", 0)).reason === "not-ready" && fake.writes.length === before);
  host.stop(SID, "hard");
}

// B11: a refused discard has no side effects. A frozen modal candidate on a worker session would make ptyWrite drop
// the burst; the refusal must only read that, never engage a hold (no owner alert, no escalation timer). A session
// being stopped or mid startup cycle refuses not-ready first; a live one refuses screen-prompt.
{
  const stuck = [];
  const origStuck = host.events.onClaudeBootDialogStuck;
  host.events.onClaudeBootDialogStuck = (sid, info) => { stuck.push({ sid, info }); };
  const candidateOn = (live) => {
    live.role = "worker";
    live.modalCandidate = { tail: "", signature: "test-modal", after: "", frameReset: false, shown: true, recent: "", dismissSince: null, settleTimer: null };
  };
  for (const [SID, flag] of [["draft-b11-stopping", "stopping"], ["draft-b11-cycle", "startupCycleInFlight"]]) {
    const fake = freshSession(SID);
    host.writeStdin(SID, "abc");
    await flushed(SID);
    const live = host.live.get(SID);
    const hash = host.peekHumanDraft(SID).hash;
    candidateOn(live);
    live[flag] = true;
    const before = fake.writes.length;
    const r = host.discardHumanDraft(SID, hash);
    check(`B11 ${flag} with a frozen modal candidate → not-ready, nothing written`, r.reason === "not-ready" && fake.writes.length === before);
    check(`B11 ${flag}: no hold engaged, no stuck alert`, live.midSessionModal == null && stuck.length === 0);
    live[flag] = false;
    live.modalCandidate = null;
    host.stop(SID, "hard");
  }
  {
    const SID = "draft-b11-live";
    const fake = freshSession(SID);
    host.writeStdin(SID, "abc");
    await flushed(SID);
    const live = host.live.get(SID);
    const hash = host.peekHumanDraft(SID).hash;
    candidateOn(live);
    const before = fake.writes.length;
    const r = host.discardHumanDraft(SID, hash);
    check("B11 a live session with a frozen modal candidate → screen-prompt, nothing written", r.reason === "screen-prompt" && fake.writes.length === before);
    check("B11 live: the refusal engaged no hold and fired no stuck alert", live.midSessionModal == null && stuck.length === 0);
    live.modalCandidate = null;
    host.stop(SID, "hard");
  }
  host.events.onClaudeBootDialogStuck = origStuck;
}

// B12: writeStdin hands the draft so far to the tracker, so a joiner typed as its own keystroke still makes the
// draft inexact (the engine erases U+FF76 U+FF9E with one backspace), and a discard is refused.
{
  const SID = "draft-b12";
  const fake = freshSession(SID);
  host.writeStdin(SID, "ｶ");
  await flushed(SID);
  check("B12 setup: one halfwidth katakana stays exact", host.peekHumanDraft(SID).exact === true);
  host.writeStdin(SID, "ﾞ");
  await flushed(SID);
  const before = fake.writes.length;
  check("B12 a voiced mark typed as its own keystroke makes the draft inexact, and a text-hash discard is refused",
    host.peekHumanDraft(SID).exact === false && host.discardHumanDraft(SID, humanDraftHash("ｶﾞ", 0)).reason === "draft-changed"
    && fake.writes.length === before);
  host.stop(SID, "hard");
}

// B6: codex and dead sessions.
{
  host.liveCodex.set("draft-codex", { alive: true });
  check("B6 codex: peek says harness codex, no draft", host.peekHumanDraft("draft-codex").harness === "codex" && host.peekHumanDraft("draft-codex").present === false);
  check("B6 codex: discard refused with reason codex", host.discardHumanDraft("draft-codex", humanDraftHash("", 0)).reason === "codex");
  host.liveCodex.delete("draft-codex");
  check("B6 unknown session: peek null, discard not-live", host.peekHumanDraft("nope") === null && host.discardHumanDraft("nope", humanDraftHash("", 0)).reason === "not-live");
}

// ===================== (C) the REST routes =====================
const HOST = "loom-remote-test.example.com", TOKEN = "test-valid-gateway-token", SECRET = "loopback-secret-draft";
const db = new Db(path.join(TMP, "loom.db"));
const now = new Date().toISOString();
db.insertProject({ id: "p1", name: "Proj", repoPath: TMP, vaultPath: TMP, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertAgent({ id: "a1", projectId: "p1", name: "Agent", startupPrompt: "x", position: 0, profileId: null });
db.setPlatformConfig({ remoteAccess: { enabled: true, bindHost: HOST } });
const SID = "draft-c1";
db.insertSession({ id: SID, projectId: "p1", agentId: "a1", engineSessionId: null, title: null, cwd: TMP, processState: "live",
  resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: null, parentSessionId: null });
const stub = {};
const app = await buildServer({
  db, pty: host, sessions: { peekDrainBlock: () => null }, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub,
  userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub, requestShutdown: () => {},
  verifyGatewayToken: (t) => t === TOKEN, loopbackSecret: SECRET,
  remoteEndpoint: { current: { scheme: "https", port: 4444 } },
});
const json = (payload) => (payload ? { "content-type": "application/json" } : {});
const loop = (url, payload, auth = true) => app.inject({ method: "POST", url, remoteAddress: "127.0.0.1",
  headers: { host: "127.0.0.1", origin: "http://127.0.0.1", ...(auth ? { authorization: `Bearer ${SECRET}` } : {}), ...json(payload) }, payload });
const remote = (url, payload) => app.inject({ method: "POST", url, remoteAddress: "203.0.113.7",
  headers: { host: HOST, origin: `https://${HOST}:4444`, authorization: `Bearer ${TOKEN}`, ...json(payload) }, payload });
const SECRET_C = "SENTINELC"; // typed draft text for the route layer
const discardEvents = () => db.listEventsSince(0, 1000).filter((e) => e.kind === "human_draft_discarded");
try {
  await app.ready();
  const fake = freshSession(SID);
  host.writeStdin(SID, SECRET_C);
  await flushed(SID);
  const peekRes = await loop(`/api/sessions/${SID}/draft/peek`, {});
  const peek = peekRes.json();
  check("C1 loopback peek returns the exact draft", peekRes.statusCode === 200 && peek.text === SECRET_C && peek.exact === true);
  check("C2 peek without the loopback secret is refused (401)", (await loop(`/api/sessions/${SID}/draft/peek`, {}, false)).statusCode === 401);
  check("C3 remote token: peek is Tier 0 (403)", (await remote(`/api/sessions/${SID}/draft/peek`, {})).statusCode === 403);
  const before = fake.writes.length;
  check("C4 remote token: discard is Tier 0 (403) and writes nothing",
    (await remote(`/api/sessions/${SID}/draft/discard`, { hash: peek.hash })).statusCode === 403 && fake.writes.length === before);
  check("C5 discard without a well-formed hash → 400", (await loop(`/api/sessions/${SID}/draft/discard`, { hash: "nope" })).statusCode === 400);
  check("C6 unknown session → 404", (await loop(`/api/sessions/no-such/draft/discard`, { hash: peek.hash })).statusCode === 404);
  host.writeStdin(SID, "Z");
  await flushed(SID);
  const afterZ = fake.writes.length;
  const stale = await loop(`/api/sessions/${SID}/draft/discard`, { hash: peek.hash });
  check("C7 a changed draft → 409 draft-changed with the plain sentence", stale.statusCode === 409 && stale.json().reason === "draft-changed"
    && stale.json().error === "The draft changed. Review it again.");
  check("C7 the 409 body carries no draft text", !stale.body.includes(SECRET_C));
  check("C7 no event for a refusal, nothing written", discardEvents().length === 0 && fake.writes.length === afterZ);
  const fresh = (await loop(`/api/sessions/${SID}/draft/peek`, {})).json();
  const ok = await loop(`/api/sessions/${SID}/draft/discard`, { hash: fresh.hash });
  check("C8 the re-reviewed draft discards (200)", ok.statusCode === 200 && ok.json().discarded === true && ok.json().units === SECRET_C.length + 1);
  const evs = discardEvents();
  check("C9 one human_draft_discarded event with sizes only",
    evs.length === 1 && evs[0].managerSessionId === SID && evs[0].detail.actor === "human_rest"
    && evs[0].detail.units === SECRET_C.length + 1 && evs[0].detail.textLength === SECRET_C.length + 1 && evs[0].detail.images === 0);
  check("C9 the event carries no draft text", !JSON.stringify(evs[0]).includes(SECRET_C));
  check("C10 the burst finished", await burstOver(SID));
  check("C10 the composer reads clean once the burst is written", host.isComposerDirty(SID) === false);
  const none = await loop(`/api/sessions/${SID}/draft/discard`, { hash: fresh.hash });
  check("C11 nothing left → 409 no-draft", none.statusCode === 409 && none.json().reason === "no-draft");
  host.liveCodex.set(SID + "-x", { alive: true });
  db.insertSession({ id: SID + "-x", projectId: "p1", agentId: "a1", engineSessionId: null, title: null, cwd: TMP, processState: "live",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: null, parentSessionId: null });
  const cx = await loop(`/api/sessions/${SID}-x/draft/discard`, { hash: fresh.hash });
  check("C12 a codex session → 409 reason codex", cx.statusCode === 409 && cx.json().reason === "codex");
  host.liveCodex.delete(SID + "-x");
  host.stop(SID, "hard");
} finally {
  await app.close();
  db.close?.();
}

// ===================== (D) no draft text in any log line =====================
const leaked = logged.filter((l) => l.includes(SECRET_A) || l.includes(SECRET_C) || l.includes("0123456789"));
check("D1 no captured log line contains any draft text", leaked.length === 0);
check("D2 the discard did log (sizes only), so D1 is not vacuous", logged.some((l) => l.includes("[draft-discard]") && /units=\d+/.test(l)));

process.stdout.write(failures === 0 ? "\nALL PASS\n" : `\n${failures} FAILURE(S)\n`);
await finishAndExit(failures === 0 ? 0 : 1);
