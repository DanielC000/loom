import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 8eb004fb — the pure composer-screen reader (`readComposerFromRing`, pty/composer-screen.ts) against REAL
// claude.exe pty bytes (test/fixtures/composer-screen-real-frames.json, a haiku session captured at 120x40, ids and
// paths redacted), plus the cases where it must say "unreadable" instead of guessing.
//
// GROUND TRUTH for the real frames is not this reader: it is the engine's own transcript, read back after each
// state in the capture session. After "A after CU1" (3-line paste, ONE Ctrl-U) the next submitted turn was
// "aaa111\nbbb222\nMARKA", i.e. Ctrl-U kills ONE line; after "B CU3" (three Ctrl-U) it was "ddd111\nMARKB"; after "C CU"
// (an @ picker open on a Down selection, one Ctrl-U) it was "MARKC". The expectations below are those.
// RUN: pnpm build, then `node test/composer-screen.mjs` from packages/daemon.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { finishAndExit } from "./_tmp-fixture.mjs";

const { readComposerFromRing, replayScreen, composerReadKey, COMPOSER_MAX_ROWS } = await import("../dist/pty/composer-screen.js");

let failures = 0;
const check = (label, cond) => { process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${label}\n`); if (!cond) failures++; };

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(fs.readFileSync(path.join(here, "fixtures", "composer-screen-real-frames.json"), "utf8"));
const at = (label) => fx.marks.find((m) => m.label === label).at;
const readAt = (label, fromStart = true) => readComposerFromRing(fx.raw.slice(0, at(label)), 120, 40, fromStart);

// ===== real frames, ground truth from the transcript =====
check("R1 a fresh claude composer reads empty (the Try placeholder is not text)", (() => { const r = readAt("boot"); return r.readable && r.empty && r.text === "" && r.rows === 1; })());
check("R2 a pasted 3-line draft reads as its 3 lines", (() => { const r = readAt("A pasted"); return r.readable && r.text === "aaa111\nbbb222\nccc333" && r.rows === 3 && !r.empty; })());
check("R3 after ONE Ctrl-U only the last line is gone (transcript: aaa111/bbb222 survived)", (() => { const r = readAt("A after CU1"); return r.readable && r.text === "aaa111\nbbb222"; })());
check("R4 a Ctrl-U on a line that is already empty only joins it up; 3 presses leave one line (transcript: ddd111)", (() => {
  const a = readAt("B CU1"), b = readAt("B CU2"), c = readAt("B CU3");
  return a.readable && a.text === "ddd111\neee222" && b.readable && b.text === "ddd111\neee222" && c.readable && c.text === "ddd111";
})());
check("R5 a draft with an @ picker open reads as the typed text, picker rows are not the draft", (() => { const r = readAt("C picker down"); return r.readable && r.text === "see @pack" && r.rows === 1; })());
check("R6 one Ctrl-U closes the picker and empties the composer (transcript: MARKC only)", (() => { const r = readAt("C CU"); return r.readable && r.empty; })());
check("R7 a submitted draft reads empty again", ["A submitted", "B submitted", "C submitted"].every((l) => { const r = readAt(l); return r.readable && r.empty; }));

// ===== it must refuse to guess =====
check("U1 an empty ring has no frame", (() => { const r = readComposerFromRing("", 120, 40, true); return !r.readable && r.reason === "no-frame"; })());
check("U2 the NEGATIVE CONTROL for R2: the same bytes with the start cut off (a rolled ring) are unreadable, not mis-read", (() => {
  const raw = fx.raw.slice(0, at("A pasted"));
  const tail = raw.slice(raw.indexOf("aaa111") - 8); // starts mid-frame: the prompt glyph row was painted before it
  const r = readComposerFromRing(tail, 120, 40, false);
  return !r.readable;
})());
check("U3 a rolled ring whose composer rows are fully painted in the window still reads, but only with no gaps", (() => {
  // A full repaint of the box: the rule, the prompt row and the rule again, with no cursor-skipped gaps.
  const frame = "\x1b[2J\x1b[1;1H" + "─".repeat(60) + "\x1b[2;1H❯ hello\x1b[3;1H" + "─".repeat(60) + "\x1b[2;8H";
  const r = readComposerFromRing(frame, 120, 40, false);
  return r.readable && r.text === "hello";
})());
check("U4 a gap (cursor-forward skip) inside a composer row is unreadable on a rolled ring, a space on a whole ring", (() => {
  const frame = "\x1b[1;1H" + "─".repeat(60) + "\x1b[2;1H❯ ab\x1b[2Ccd\x1b[3;1H" + "─".repeat(60);
  const rolled = readComposerFromRing(frame, 120, 40, false);
  const whole = readComposerFromRing(frame, 120, 40, true);
  return !rolled.readable && (rolled.reason === "unknown-cells" || rolled.blind === true) && whole.readable && whole.text === "ab  cd";
})());
check("U5 a wide character in the composer is unreadable (it shifts every later column)", (() => {
  const frame = "\x1b[1;1H" + "─".repeat(60) + "\x1b[2;1H❯ hi \u{1F44D}\x1b[3;1H" + "─".repeat(60);
  const r = readComposerFromRing(frame, 120, 40, true);
  return !r.readable && r.reason === "wide-char";
})());
check("U6 the Try placeholder text is empty ONLY with the cursor parked at its start; the same words typed are a draft", (() => {
  const base = "\x1b[1;1H" + "─".repeat(60) + "\x1b[2;1H\x1b[2m❯ Try \"fix lint errors\"\x1b[3;1H" + "─".repeat(60);
  const parked = readComposerFromRing(base + "\x1b[2;3H", 120, 40, true);
  const typed = readComposerFromRing(base + "\x1b[2;21H", 120, 40, true);
  return parked.readable && parked.empty && typed.readable && !typed.empty && typed.text === "Try \"fix lint errors\"";
})());
check("U6b (item 4) a NON-dim `Try \"x\"` typed by the human with the cursor Home (col 3) is a draft, never the empty placeholder", (() => {
  const base = "\x1b[1;1H" + "─".repeat(60) + "\x1b[2;1H❯ Try \"x\"\x1b[3;1H" + "─".repeat(60) + "\x1b[2;3H";
  const r = readComposerFromRing(base, 120, 40, true);
  return r.readable && !r.empty && r.text === "Try \"x\"";
})());
check("U6c the faint attribute survives claude's SGR shapes: 38;2 colour args never toggle faint, 22 ends it, a partly-faint line is a draft", (() => {
  const top = "\x1b[1;1H" + "─".repeat(60) + "\x1b[2;1H❯ ";
  const bot = "\x1b[3;1H" + "─".repeat(60) + "\x1b[2;3H";
  const dimmed = readComposerFromRing(top + "\x1b[2mTry \"a\"" + bot, 120, 40, true);
  const colourTwo = readComposerFromRing(top + "\x1b[38;2;2;2;2mTry \"a\"" + bot, 120, 40, true); // r=2 must not mean faint
  const ended = readComposerFromRing(top + "\x1b[2mTry\x1b[22m \"a\"" + bot, 120, 40, true);
  return dimmed.readable && dimmed.empty && colourTwo.readable && !colourTwo.empty && ended.readable && !ended.empty;
})());
check("U7 a composer taller than the cap is unreadable", (() => {
  let f = "\x1b[1;1H";
  const top = 2;
  f += `\x1b[${top};1H❯ one`;
  for (let i = 1; i <= COMPOSER_MAX_ROWS + 3; i++) f += `\x1b[${top + i};1H  line${i}`;
  f += `\x1b[${top + COMPOSER_MAX_ROWS + 4};1H` + "─".repeat(60);
  const r = readComposerFromRing(f, 120, 40, true);
  return !r.readable;
})());
check("U8 an unsupported scroll region taints the read", (() => {
  const frame = "\x1b[5;20r\x1b[1;1H" + "─".repeat(60) + "\x1b[2;1H❯ x\x1b[3;1H" + "─".repeat(60);
  const r = readComposerFromRing(frame, 120, 40, true);
  return !r.readable && r.reason === "unsupported-sequence";
})());
check("U9 garbage never throws: truncated escapes, lone ESC, huge params, NULs", (() => {
  const junk = ["\x1b", "\x1b[", "\x1b[99999999999999;99999999999H", "\x1b]0;title", "\x00\x00\x00", "\x1b[?2004", "\ud83d"];
  for (const j of junk) { const r = readComposerFromRing(fx.raw.slice(0, at("A pasted")) + j, 120, 40, true); if (typeof r.readable !== "boolean") return false; }
  return typeof readComposerFromRing(null, 120, 40, true).readable === "boolean";
})());
check("U10 bounded: 3 MB of ring is cut to its tail and still returns quickly", (() => {
  const big = "x".repeat(3 * 1024 * 1024) + fx.raw.slice(0, at("A pasted"));
  const t0 = performance.now();
  const r = readComposerFromRing(big, 120, 40, true);
  return typeof r.readable === "boolean" && performance.now() - t0 < 3000;
})());
check("U11 scrolling: output past the bottom row scrolls the grid, and a CUP-positioned composer is still found", (() => {
  const lines = "line\r\n".repeat(60);
  const frame = lines + "\x1b[36;1H" + "─".repeat(60) + "\x1b[37;1H❯ scrolled\x1b[38;1H" + "─".repeat(60);
  const r = readComposerFromRing(frame, 120, 40, true);
  return r.readable && r.text === "scrolled";
})());

// ===== rolled ring: no gap is ever read as blank =====
const RULE = "─".repeat(60);
check("U12 (blocking 1) the review's probe: a rolled ring that painted only the glyph and the rules is UNREADABLE, never an empty composer", (() => {
  const frame = "\x1b[10;1H" + RULE + "\x1b[11;1H❯ " + "\x1b[12;1H" + RULE;
  const r = readComposerFromRing(frame, 120, 40, false);
  return !r.readable; // (no-prompt/blind since the numbered-option probe cannot run on unpainted cells; either way unreadable)
})());
check("U12d a rolled ring whose glyph row is painted through the probe cells but not the rest of the row is unknown-cells", (() => {
  const frame = "\x1b[10;1H" + RULE + "\x1b[11;1H❯" + " ".repeat(10) + "\x1b[12;1H" + RULE;
  const r = readComposerFromRing(frame, 120, 40, false);
  return !r.readable && r.reason === "unknown-cells";
})());
check("U13 (round 3 blocking) a rolled ring with a LONE glyph over an unpainted `  2. No` row is no-prompt, flagged blind (its digits are unknown)", (() => {
  const frame = "\x1b[10;1H" + RULE + "\x1b[11;1H❯" + "\x1b[12;1H  2. No" + "\x1b[13;1H" + RULE;
  const r = readComposerFromRing(frame, 120, 40, false);
  return !r.readable && r.reason === "no-prompt" && r.blind === true;
})());
check("U13b control: the same shape with the digits PAINTED is no-prompt as a numbered option, and NOT blind", (() => {
  const frame = "\x1b[10;1H" + RULE + "\x1b[11;1H❯ 1. Yes     " + "\x1b[12;1H  2. No" + "\x1b[13;1H" + RULE;
  const r = readComposerFromRing(frame, 120, 40, false);
  return !r.readable && r.reason === "no-prompt" && !r.blind;
})());
check("U14 a block with more rows than the composer cap and no glyph in reach is too-tall (and, like every non-established reason, never written into)", (() => {
  let f = "\x1b[15;1H" + RULE;
  for (let i = 16; i <= 29; i++) f += `\x1b[${i};1H  x`;
  f += "\x1b[30;1H" + RULE;
  const r = readComposerFromRing(f, 120, 40, true);
  return !r.readable && r.reason === "too-tall";
})());
check("U12b the SAME bytes on a ring that holds everything since spawn read as empty (the gap is blank only then)", (() => {
  const frame = "\x1b[10;1H" + RULE + "\x1b[11;1H❯ " + "\x1b[12;1H" + RULE;
  const r = readComposerFromRing(frame, 120, 40, true);
  return r.readable && r.empty;
})());
check("U12c a rolled ring with the composer row explicitly erased inside the window (EL) reads empty", (() => {
  const frame = "\x1b[10;1H" + RULE + "\x1b[11;1H❯ \x1b[K" + "\x1b[12;1H" + RULE;
  const r = readComposerFromRing(frame, 120, 40, false);
  return r.readable && r.empty;
})());

// ===== only claude's input box is a composer =====
const submittedC = fx.raw.slice(0, at("C submitted"));
check("D0 the unmodified C-submitted frame still reads as the empty composer (control for the dialog cases below)", (() => {
  const r = readComposerFromRing(submittedC, 120, 40, true);
  return r.readable && r.empty;
})());
check("D1 (blocking 2) the composer replaced by a permission dialog is no-prompt: its selected option is not a draft", (() => {
  // erase from the box's top rule down, then paint a dialog whose selected option row has no rule directly above it
  const dialog = "\x1b[34;1H\x1b[J" + RULE + "\x1b[35;1H Do you want to proceed?" + "\x1b[36;1H❯ yes please" + "\x1b[37;1H  2. No, and tell Claude" + "\x1b[38;1H" + RULE;
  const r = readComposerFromRing(submittedC + dialog, 120, 40, true);
  return !r.readable && r.reason === "no-prompt";
})());
check("D2 a dialog whose first option sits directly under a rule (box-shaped) is still no-prompt: a numbered option is not a draft", (() => {
  const dialog = "\x1b[34;1H\x1b[J" + RULE + "\x1b[35;1H❯ 1. Yes" + "\x1b[36;1H  2. No" + "\x1b[37;1H" + RULE;
  const r = readComposerFromRing(submittedC + dialog, 120, 40, true);
  return !r.readable && r.reason === "no-prompt";
})());
check("D3 a prompt glyph on a transcript row ABOVE the box (no rule directly over it) is not the composer", (() => {
  const frame = "\x1b[3;1H❯ an earlier message" + "\x1b[4;1H  a reply line" + "\x1b[5;1H" + RULE;
  const r = readComposerFromRing(frame, 120, 40, true);
  return !r.readable && r.reason === "no-prompt";
})());

// ===== keys =====
check("K1 the confirm token separates text from unreadable and never collides", (() => {
  const a = composerReadKey({ readable: true, text: "x", rows: 1, empty: false });
  const b = composerReadKey({ readable: true, text: "y", rows: 1, empty: false });
  const c = composerReadKey({ readable: false, reason: "no-frame" });
  return a !== b && a !== c && b !== c && c === "unreadable";
})());
check("K2 replayScreen exposes the grid for the extractor tests (a CUP then text lands there)", (() => {
  const s = replayScreen("\x1b[3;5Hhi", 20, 6, false);
  return s.cells[2][4] === "h" && s.cells[2][5] === "i" && s.cells[0][0] === undefined;
})());

process.stdout.write(failures === 0 ? "\nALL PASS\n" : `\n${failures} FAILURE(S)\n`);
await finishAndExit(failures === 0 ? 0 : 1);
