import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 8eb004fb, scope 2 — a human can DISCARD an inexact / uncertain terminal draft, on the REAL PtyHost (fake pty
// via the createPty seam, with the output ring seeded from REAL claude bytes, test/fixtures/composer-screen-real-frames.json).
// The mechanism: Ctrl-U presses (one per composer line, plus the newlines between: 2N-1), confirm token = hash of what the
// SCREEN shows (or the unreadable marker), re-read at discard time, and the hold released ONLY when the screen then reads as
// an empty composer. Pinned here:
//   E1  readable multi-line: exact bytes written (only Ctrl-U), delivery waits for the verified repaint, then the hold
//       (all three uncertain fields), the stamp and the queue are released.
//   E2  the screen never reads empty: the draft stays held and inexact, the peek says why, nothing drained.
//   E3  TOCTOU: the screen changed after the confirm was shown => refused, nothing written.
//   E4  an unreadable composer: the fixed burst, no release without a verified-empty read.
//   E5  the R4 case: a key-born hold over an EMPTY composer (idle paste, then double Esc): one harmless Ctrl-U, released.
//   E6  a human keystroke while the clear is being verified stops the release.
//   E7  an @ picker open on the draft: Ctrl-U is accepted (it closes the picker and clears the line) and verified.
//   E8  a text-hash token can never authorize it, and the draft text never reaches a log line.
// HERMETIC + CLAUDE-FREE. RUN: pnpm build, then `node test/human-draft-discard-screen.mjs` from packages/daemon.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";

const TMP = mkdtempManaged("loom-draft-screen-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = String(hermeticPort());
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
process.env.LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS = "60000";
process.env.LOOM_DRAFT_DISCARD_VERIFY_MS = "40"; // the repaint wait before the verification read
requireHermeticEnv();

const logged = [];
for (const k of ["log", "warn", "error", "info"]) {
  const orig = console[k].bind(console);
  console[k] = (...args) => { logged.push(args.map(String).join(" ")); orig(...args); };
}

const { PtyHost, humanDraftHash, humanDraftScreenHash } = await import("../dist/pty/host.js");
const { readComposerFromRing } = await import("../dist/pty/composer-screen.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

let failures = 0;
const check = (label, cond) => { process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${label}\n`); if (!cond) failures++; };
async function until(pred, timeoutMs = 5000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await new Promise((r) => setImmediate(r));
  }
  return true;
}
const here = path.dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(fs.readFileSync(path.join(here, "fixtures", "composer-screen-real-frames.json"), "utf8"));
const at = (label) => fx.marks.find((m) => m.label === label).at;
const frames = (from, to) => fx.raw.slice(at(from), at(to));
const CU = "\x15";
// What a screen discard writes (real-claude probe, card 8eb004fb): Down per extra row, Ctrl-E (end of line), then the Ctrl-U burst.
const burst = (downs, cus) => "\x1b[B".repeat(downs) + "\x05" + CU.repeat(cus);
const ALT_V = "\x1bv";

const fakes = new Map();
let onCtrlU = null; // when set, called with the session id each time a write carries Ctrl-U (the engine "repaints")
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    const writes = [];
    const fake = { ...base, write: (d) => { writes.push(d); if (typeof d === "string" && d.includes(CU)) onCtrlU?.(opts.sessionId); }, writes };
    fakes.set(opts.sessionId, fake);
    return fake;
  }
  imagePasteKey() { return ALT_V; }
}
const outcomes = []; // every onHumanDraftDiscardOutcome the host reported
const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onHumanDraftDiscardOutcome(sessionId, info) { outcomes.push({ sessionId, ...info }); } });
let n = 0;
function fresh(ringText) {
  const id = `scr-${++n}`;
  host.spawn({ sessionId: id, cwd: TMP, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(id, { hook_event_name: "SessionStart" });
  if (ringText !== undefined) setRing(id, ringText);
  return id;
}
function setRing(id, text) {
  const b = Buffer.from(text, "utf8");
  host.live.get(id).ring = { chunks: [b], bytes: b.length, total: b.length };
}
function appendRing(id, text) {
  const live = host.live.get(id); const b = Buffer.from(text, "utf8");
  live.ring.chunks.push(b); live.ring.bytes += b.length; live.ring.total += b.length;
}
const flushed = (id) => until(() => (host.live.get(id)?.chunkedWritesInFlight ?? 0) === 0);
const discardOver = (id) => until(() => !host.live.get(id)?.draftDiscard);
const writesAfter = (id, mark) => fakes.get(id).writes.slice(mark).join("");
const MSG = "QUEUED_MESSAGE_BODY";
const queue = (id) => host.enqueueStdin(id, MSG, "system", undefined, undefined, "agent", undefined, undefined, undefined, "sender-1");
const delivered = (id) => fakes.get(id).writes.join("").includes(MSG);
const SECRET = "aaa111"; // text in the real frames; must never be logged

// ===== E1: a readable multi-line draft =====
{
  const id = fresh(fx.raw.slice(0, at("A pasted")));
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); // an inexact draft in the tracker (the text it holds is not what the screen shows)
  await flushed(id);
  queue(id);
  const peek = host.peekHumanDraft(id);
  check("E1 the peek is inexact with NO tracker text, and carries the SCREEN text", peek.present && !peek.exact && peek.text === "" && peek.hash === null
    && peek.screen?.readable === true && peek.screen.text === "aaa111\nbbb222\nccc333" && peek.screen.rows === 3);
  check("E1 its hash is the screen-namespace hash, not a text hash", peek.screen.hash === humanDraftScreenHash(readComposerFromRing(fx.raw.slice(0, at("A pasted")), 120, 40, true)) && peek.screen.hash !== humanDraftHash("aaa111\nbbb222\nccc333", 0));
  check("E1 a held queue shows human-draft with a since stamp", host.getDrainBlockDetail(id)?.reason === "human-draft" && typeof host.live.get(id).humanDraftBlockedSince === "number");
  const mark = fakes.get(id).writes.length;
  onCtrlU = (sid) => { if (sid === id) appendRing(id, frames("A pasted", "A submitted")); }; // claude repaints an empty composer
  const res = host.discardHumanDraft(id, peek.screen.hash);
  check("E1 accepted as a PENDING screen discard (release is decided later), never a finished one", res.ok === true && res.mode === "screen-pending");
  check("E1 the cursor is already on the LAST row, so NO Down: only Ctrl-E then 2*3-1 = 5 Ctrl-U were written (no DEL, no Ctrl-C, no Enter)", peek.screen.cursorLine === 2 && writesAfter(id, mark) === burst(0, 5));
  check("E1 right after the burst, before the verification read, delivery is still held", !delivered(id) && host.live.get(id).composerLen > 0);
  await discardOver(id);
  await until(() => delivered(id));
  const live = host.live.get(id);
  check("E1 verified empty: the draft, ALL THREE uncertain fields, the stamp and the inexact flag are released",
    live.composerLen === 0 && live.composerUncertainAt === null && live.composerUncertainLen === 0 && live.composerUncertainOrigin === "enter"
    && live.humanDraftBlockedSince === null && live.rawDraftInexact === false && !live.rawDraftDiscardStopped);
  check("E1 the queued message was then delivered", delivered(id));
  check("E1 the verify outcome arrived as its own report: released, and only once", outcomes.filter((o) => o.sessionId === id).length === 1 && outcomes.find((o) => o.sessionId === id).outcome === "released");
  onCtrlU = null;
  host.stop(id, "hard");
}

// ===== E2: the screen never reads empty after the burst =====
{
  const id = fresh(fx.raw.slice(0, at("A pasted")));
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id); queue(id);
  const peek = host.peekHumanDraft(id);
  const res = host.discardHumanDraft(id, peek.screen.hash); // the ring is never repainted: the text is still on screen
  await discardOver(id);
  const live = host.live.get(id);
  check("E2 Ctrl-U was sent but the screen still shows the draft: it stays HELD, nothing drained", res.ok && live.composerLen > 0 && !delivered(id));
  check("E2 the draft is inexact with the 'unverified' cause, shown to the human", live.rawDraftInexact === true && host.peekHumanDraft(id).inexactReason === "unverified-after-clear");
  check("E2 the verify outcome is reported as unverified (not released), and the peek no longer says clearing",
    outcomes.find((o) => o.sessionId === id)?.outcome === "unverified" && !host.peekHumanDraft(id).clearing);
  check("E2 a message still queued, the stamp still in force", host.getPending(id).length === 1 && typeof live.humanDraftBlockedSince === "number");
  const again = host.peekHumanDraft(id);
  check("E2 it can be retried: a fresh peek carries a fresh screen token", again.screen?.readable === true && again.screen.text === "aaa111\nbbb222\nccc333");
  host.stop(id, "hard");
}

// ===== E3: the screen changed after the confirm was shown =====
{
  const id = fresh(fx.raw.slice(0, at("A pasted")));
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id);
  const peek = host.peekHumanDraft(id);
  appendRing(id, frames("A pasted", "A after CU1")); // the human edited it in the terminal
  const mark = fakes.get(id).writes.length;
  const res = host.discardHumanDraft(id, peek.screen.hash);
  check("E3 a stale screen token is refused (draft-changed) and nothing is written", res.ok === false && res.reason === "draft-changed" && writesAfter(id, mark) === "" && !host.live.get(id).draftDiscard);
  host.stop(id, "hard");
}

// ===== E4: an unreadable composer =====
{
  // A real input box (rules, prompt glyph) whose draft holds an emoji: the box is there but its text is not readable.
  const id = fresh("\x1b[10;1H" + "─".repeat(60) + "\x1b[11;1H❯ hi \u{1F44D}" + "\x1b[12;1H" + "─".repeat(60));
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id); queue(id);
  const peek = host.peekHumanDraft(id);
  check("E4 the peek says unreadable: no text, a hash for the unreadable marker", peek.screen?.readable === false && peek.screen.reason === "wide-char" && peek.screen.text === "" && /^[0-9a-f]{64}$/.test(peek.screen.hash));
  const mark = fakes.get(id).writes.length;
  const res = host.discardHumanDraft(id, peek.screen.hash);
  check("E4 accepted, with the fixed unreadable burst (2*12-1 = 23 Ctrl-U) and nothing else, and NO Down (the cursor row of an unreadable composer is unknown)", res.ok === true && writesAfter(id, mark) === burst(0, 23));
  await discardOver(id);
  check("E4 and, with nothing verifiable on screen, the draft stays HELD", host.live.get(id).composerLen > 0 && host.live.get(id).rawDraftDiscardStopped === "unverified" && !delivered(id));
  host.stop(id, "hard");
}

// ===== E5: the R4 case, a key-born hold over an EMPTY composer =====
{
  const id = fresh(fx.raw.slice(0, at("boot"))); // the screen shows an empty composer
  host.writeStdin(id, "\x1b[200~idle paste\x1b[201~"); await flushed(id);
  host.writeStdin(id, "\x1b"); host.writeStdin(id, "\x1b"); // claude CLEARED the composer; Loom cannot know
  await flushed(id);
  queue(id);
  const live = host.live.get(id);
  check("E5 setup: a key-born hold over a draft the screen no longer shows", live.composerUncertainAt !== null && live.composerLen > 0 && host.getDrainBlockDetail(id)?.reason === "human-draft");
  const peek = host.peekHumanDraft(id);
  check("E5 the peek reads the composer as EMPTY (readable, empty, no text)", peek.screen?.readable === true && peek.screen.empty === true && peek.screen.text === "" && peek.screen.rows === 1);
  const mark = fakes.get(id).writes.length;
  const res = host.discardHumanDraft(id, peek.screen.hash);
  check("E5 Ctrl-E and ONE Ctrl-U are written (rows=1, no Down), no DEL, no Enter", res.ok === true && writesAfter(id, mark) === burst(0, 1));
  await discardOver(id); await until(() => delivered(id));
  check("E5 the empty-composer hold is released and the queued message delivered", live.composerLen === 0 && live.composerUncertainAt === null && live.humanDraftBlockedSince === null && delivered(id));
  host.stop(id, "hard");
}

// ===== E6: a keystroke while the clear is being verified =====
{
  const id = fresh(fx.raw.slice(0, at("boot")));
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id); queue(id);
  const peek = host.peekHumanDraft(id);
  const res = host.discardHumanDraft(id, peek.screen.hash);
  host.writeStdin(id, "Z"); // typed before the verification read
  await discardOver(id);
  const live = host.live.get(id);
  check("E6 the human typed during the clear: stays held, inexact, 'typed' cause, nothing drained", res.ok && live.composerLen > 0 && live.rawDraftInexact === true && host.peekHumanDraft(id).inexactReason === "typed-during-clear" && !delivered(id));
  host.stop(id, "hard");
}

// ===== E7: an @ picker open on the draft =====
{
  const id = fresh(fx.raw.slice(0, at("C picker down")));
  host.writeStdin(id, "see @pack"); host.writeStdin(id, "\x1b[B"); await flushed(id); queue(id);
  const live = host.live.get(id);
  const peek = host.peekHumanDraft(id);
  check("E7 setup: the draft is held with the picker's selection (an arrow on a live trigger)", live.composerUncertainAt !== null && peek.screen?.readable === true && peek.screen.text === "see @pack");
  const mark = fakes.get(id).writes.length;
  onCtrlU = (sid) => { if (sid === id) appendRing(id, frames("C picker down", "C CU")); };
  const res = host.discardHumanDraft(id, peek.screen.hash);
  check("E7 accepted (a picker does not make it refuse): Ctrl-E and one Ctrl-U", res.ok === true && writesAfter(id, mark) === burst(0, 1));
  await discardOver(id); await until(() => delivered(id));
  check("E7 verified empty, released, delivered", live.composerLen === 0 && live.composerUncertainAt === null && delivered(id));
  onCtrlU = null;
  host.stop(id, "hard");
}

// ===== E9: an unreadable confirm binds the tracker's draft length and hold episode, not the (repainting) ring =====
{
  const WIDE = "\x1b[10;1H" + "─".repeat(60) + "\x1b[11;1H❯ hi \u{1F44D}" + "\x1b[12;1H" + "─".repeat(60);
  const id = fresh(WIDE);
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id);
  const h1 = host.peekHumanDraft(id).screen.hash;
  appendRing(id, "\x1b[1;1Hspinner 1s"); // unrelated repaint outside the box
  check("E9 a repaint outside the box does NOT change the unreadable token (a spinner must not refuse every confirm)", host.peekHumanDraft(id).screen.hash === h1);
  host.writeStdin(id, "Z"); await flushed(id); // a new keystroke changes the tracked draft
  const h2 = host.peekHumanDraft(id).screen.hash;
  const mark = fakes.get(id).writes.length;
  const stale = host.discardHumanDraft(id, h1);
  check("E9 a keystroke between confirm and discard changes the token: refused draft-changed, nothing written", h2 !== h1 && stale.ok === false && stale.reason === "draft-changed" && writesAfter(id, mark) === "");
  const live = host.live.get(id);
  const h3 = host.peekHumanDraft(id).screen.hash;
  live.composerUncertainAt = (live.composerUncertainAt ?? 0) + 1; // a new hold episode
  const h4 = host.peekHumanDraft(id).screen.hash;
  check("E9 a new hold episode (a fresh uncertain stamp) changes the token too", h4 !== h3);
  host.stop(id, "hard");
}

// ===== E10: no input box on screen => no key is ever written =====
{
  const SUB = fx.raw.slice(0, at("C submitted"));
  const RULE = "─".repeat(60);
  const cases = [
    ["a permission dialog with a free-text style option", SUB + "\x1b[34;1H\x1b[J" + RULE + "\x1b[35;1H Do you want to proceed?" + "\x1b[36;1H❯ yes please" + "\x1b[37;1H  2. No, and tell Claude what to do" + "\x1b[38;1H" + RULE],
    ["a box-shaped numbered option list", SUB + "\x1b[34;1H\x1b[J" + RULE + "\x1b[35;1H❯ 1. Yes" + "\x1b[36;1H  2. No" + "\x1b[37;1H" + RULE],
    ["no frame at all", ""],
    // The review's host-seam repro: a bordered dialog. The upward walk meets the top border with no glyph (was too-tall).
    ["a rounded-box dialog", SUB + "\x1b[30;1H\x1b[J╭" + "─".repeat(58) + "╮" + "\x1b[31;1H│ Do you want to proceed?" + "\x1b[32;1H│ ❯ 1. Yes" + "\x1b[33;1H│   2. No" + "\x1b[34;1H╰" + "─".repeat(58) + "╯"],
    ["a pointer that is not at column 0 between rules", SUB + "\x1b[34;1H\x1b[J" + RULE + "\x1b[35;1H  ❯ Yes" + "\x1b[36;1H" + RULE],
    ["an unmodelled scroll region (DECSTBM)", "\x1b[5;20r" + SUB],
    ["a block taller than the composer cap with no glyph in reach (too-tall)", "\x1b[15;1H" + RULE + Array.from({ length: 14 }, (_, i) => `\x1b[${16 + i};1H  x`).join("") + "\x1b[30;1H" + RULE],
    // Round 3: on a ROLLED ring the digits of a numbered option were never painted in the window, so the numbered
    // test used to run blind (an unknown cell read as a space) and the lone glyph read as an empty composer row.
    ["a rolled ring: lone glyph over an unpainted numbered option", "\x1b[10;1H" + RULE + "\x1b[11;1H❯" + "\x1b[12;1H  2. No" + "\x1b[13;1H" + RULE, true],
  ];
  for (const [label, ring, rolledRing] of cases) {
    const id = fresh(ring);
    host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id); queue(id);
    if (rolledRing) host.live.get(id).ring.total = host.live.get(id).ring.bytes + 4096;
    const peek = host.peekHumanDraft(id);
    const mark = fakes.get(id).writes.length;
    const res = host.discardHumanDraft(id, peek.screen.hash);
    check(`E10 ${label}: the peek is unreadable (${peek.screen.reason}) and the discard REFUSES (no-composer)`, peek.screen.readable === false && ["no-prompt", "no-frame", "unsupported-sequence", "too-tall"].includes(peek.screen.reason) && res.ok === false && res.reason === "no-composer");
    check(`E10 ${label}: no Ctrl-U or any byte was written, no discard in flight, still held`, writesAfter(id, mark) === "" && !host.live.get(id).draftDiscard && host.live.get(id).composerLen > 0);
    host.stop(id, "hard");
  }
}

// ===== E11: a ROLLED ring (ring.total > ring.bytes) at the host seam =====
{
  const RULE = "─".repeat(60);
  const id = fresh("\x1b[10;1H" + RULE + "\x1b[11;1H❯" + " ".repeat(10) + "\x1b[12;1H" + RULE); // glyph, 10 painted blanks and rules; the rest of the row never seen
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id);
  const live = host.live.get(id);
  live.ring.total = live.ring.bytes + 4096; // 4 KiB rolled off the front: nothing proves the unpainted cells blank
  const peek = host.peekHumanDraft(id);
  check("E11 a rolled ring that never painted the composer's cells reads UNREADABLE (unknown-cells), not as an empty composer", peek.screen.readable === false && peek.screen.reason === "unknown-cells");
  check("E11 negative control: the identical bytes on a whole ring read as an empty composer", (() => { live.ring.total = live.ring.bytes; const p = host.peekHumanDraft(id); live.ring.total = live.ring.bytes + 4096; return p.screen.readable === true && p.screen.empty === true; })());
  const mark = fakes.get(id).writes.length;
  const res = host.discardHumanDraft(id, peek.screen.hash);
  await discardOver(id);
  check("E11 the discard writes the fixed burst but, unable to verify a rolled ring, never releases the hold", res.ok === true && writesAfter(id, mark) === burst(0, 23) && live.composerLen > 0 && live.rawDraftDiscardStopped === "unverified");
  host.stop(id, "hard");
}

// ===== E12: an on-screen prompt that appears AFTER the burst but BEFORE the verify read stops the release =====
{
  const id = fresh(fx.raw.slice(0, at("boot")));
  host.writeStdin(id, "\x1b[200~idle paste\x1b[201~"); await flushed(id);
  host.writeStdin(id, "\x1b"); host.writeStdin(id, "\x1b"); await flushed(id);
  queue(id);
  const live = host.live.get(id);
  const peek = host.peekHumanDraft(id);
  onCtrlU = (sid) => { if (sid === id) live.midSessionModal = { signature: "test-modal", since: Date.now(), parkedGen: null, parkedAttempt: 0, escalateTimer: null }; };
  const res = host.discardHumanDraft(id, peek.screen.hash);
  await discardOver(id);
  onCtrlU = null;
  const out = outcomes.filter((o) => o.sessionId === id);
  check("E12 the modal appeared in the verify window: the (empty-reading) screen does NOT release the hold", res.ok && live.composerLen > 0 && live.rawDraftInexact === true && live.rawDraftDiscardStopped === "prompt" && !delivered(id));
  check("E12 the outcome is reported as stopped by a prompt", out.length === 1 && out[0].outcome === "stopped" && out[0].cause === "prompt");
  live.midSessionModal = null;
  host.stop(id, "hard");
}

// ===== E13: Downs are exactly (last row - cursor row), from the reader's cursor row =====
{
  const painted = fx.raw.slice(0, at("A pasted")); // 3-line draft, cursor on the last row
  const cases = [["cursor on line 1 of 3", "\x1b[2A", 0, 2], ["cursor on line 2 of 3", "\x1b[1A", 1, 1], ["cursor already on the last line", "", 2, 0]];
  for (const [label, move, line, downs] of cases) {
    const id = fresh(painted + move);
    host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id);
    const peek = host.peekHumanDraft(id);
    const mark = fakes.get(id).writes.length;
    const res = host.discardHumanDraft(id, peek.screen.hash);
    check(`E13 ${label}: cursorLine=${line}, ${downs} Down(s), Ctrl-E, 5 Ctrl-U`, peek.screen.cursorLine === line && res.ok === true && writesAfter(id, mark) === burst(downs, 5));
    await discardOver(id);
    host.stop(id, "hard");
  }
}

// ===== E14: the "screen history too old" wording is keyed on what the read could not KNOW, not on a rolled ring alone =====
{
  const cases = [
    ["rolled ring, NO frame at all (could not know)", "", true],
    ["rolled ring, lone glyph over unpainted digits (a cell it needed was unknown)", "\x1b[10;1H" + "─".repeat(60) + "\x1b[11;1H❯" + "\x1b[12;1H  2. No" + "\x1b[13;1H" + "─".repeat(60), true],
    ["rolled ring, a no-prompt read from KNOWN cells (a dialog may be showing)", "\x1b[3;1H❯ an earlier message" + "\x1b[4;1H" + " ".repeat(120) + "\x1b[5;1H" + "─".repeat(60), false],
    ["whole ring, no frame (nothing rolled: not 'too old')", "", false],
  ];
  for (const [label, ring, unverified] of cases) {
    const id = fresh(ring);
    host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id);
    host.live.get(id).ring.total = host.live.get(id).ring.bytes + (label.startsWith("whole") ? 0 : 4096);
    const peek = host.peekHumanDraft(id);
    const mark = fakes.get(id).writes.length;
    const res = host.discardHumanDraft(id, peek.screen.hash);
    const flagged = peek.screen.rolled === true;
    check(`E14 ${label}: refused no-composer, nothing written, unverified wording ${unverified ? "ON" : "OFF"}`,
      res.ok === false && res.reason === "no-composer" && writesAfter(id, mark) === "" && flagged === unverified && (res.rolled === true) === unverified);
    host.stop(id, "hard");
  }
}

// ===== E15: the allowlist is the only door: a MISSING or UNKNOWN future reason refuses with 0 bytes =====
{
  for (const [label, read] of [["a reason this code has never heard of", { readable: false, reason: "some-new-reason" }], ["no reason at all", { readable: false }]]) {
    const id = fresh(fx.raw.slice(0, at("A pasted")));
    host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id);
    host.readLiveComposer = () => read; // stub the reader on this one instance
    const peek = host.peekHumanDraft(id);
    const mark = fakes.get(id).writes.length;
    const res = host.discardHumanDraft(id, peek.screen.hash);
    delete host.readLiveComposer;
    check(`E15 ${label}: refused no-composer through composerBoxEstablished, 0 bytes written`, res.ok === false && res.reason === "no-composer" && writesAfter(id, mark) === "");
    host.stop(id, "hard");
  }
}

// ===== E8: tokens and logs =====
{
  const id = fresh(fx.raw.slice(0, at("A pasted")));
  host.writeStdin(id, "\x1b[200~x\x1b[201~"); await flushed(id);
  const mark = fakes.get(id).writes.length;
  const wrong = host.discardHumanDraft(id, humanDraftHash("aaa111\nbbb222\nccc333", 0));
  check("E8 the TEXT hash of what the screen shows cannot authorize a screen discard", wrong.ok === false && wrong.reason === "draft-changed" && writesAfter(id, mark) === "");
  host.stop(id, "hard");
}
check("E8 no log line contains the draft text", logged.every((l) => !l.includes(SECRET)));
check("E8 the discard did log (sizes only), so the check above is not vacuous", logged.some((l) => l.includes("[draft-discard]") && /presses=\d+/.test(l)));

process.stdout.write(failures === 0 ? "\nALL PASS\n" : `\n${failures} FAILURE(S)\n`);
await finishAndExit(failures === 0 ? 0 : 1);
