// Card 961ef636 — a QUOTED dialog footer (delivered manager message, assistant prose, tool output) must not
// raise a mid-session modal candidate. Record: docs/decisions/20ff76de-mid-session-modal-hold.md ("Quoted footer").
//
// Sections: (1) REAL-byte excerpts from the two 2026-12-07 incident windows (scrubbed, footer region only),
// (2) a SYNTHETIC tool-output shape (a Read of a fixture line — labelled synthetic), (3) pure-function rows
// (Rust sibling ports: isQuotedFooter, footerIsOwnEchoFragment + its open-turn bound),
// (4) real modals still detected, (5) host-level: no candidate for the quoted shapes, and a REAL modal with
// a row-10 `/effort` statusline repaint never drops or un-shows a real modal's candidate.
//
// The footer words are assembled from parts below so this file never carries the literal footer in one piece.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-msmq-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_READY_FALLBACK_MS = "60000";
process.env.LOOM_CLAUDE_BOOT_DIALOG_STUCK_TIMEOUT_MS = "60000";
const SETTLE_MS = 150;
process.env.LOOM_MODAL_DISMISS_SETTLE_MS = String(SETTLE_MS);

const host_ = await import("../dist/pty/host.js");
const { PtyHost, detectMidSessionModal, collapseBoot } = host_;
const { REAL_FIRST_SCREEN_RAW, REAL_STATUS_REPAINT_AFTER, OWNER_SECOND_SCREEN } = await import("./_fixture-teach-auto-mode-modal.mjs");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const ESC = "\x1b";
const CONFIRM = ["Enter to", "con" + "firm"].join(" ");
const CANCEL = ["Esc to", "can" + "cel"].join(" ");
const FOOT = `${CONFIRM} · ${CANCEL}`;
const BG = `${ESC}[48;2;55;55;55m`, W = `${ESC}[38;2;255;255;255m`, R = `${ESC}[m`;

// ---- (1) REAL excerpt A: the Lead's DELIVERED message rendered in the worker (grey bg, wrap padding; the footer
// is quoted in double quotes and written with plain spaces). Bytes from the incident window, text-scrubbed.
const WORKER_BEFORE =
  `${BG}  ${W}2. Write PREDICTION first: commit each hand-derived expected value and each   ${R}\r\n` +
  `${BG}  ${W}mutant's predicted failing assertion BEFORE the first test run. Your corpus   ${R}\r\n` +
  `${BG}  ${W}paragraph for "`;
const WORKER_FOOT = `${CONFIRM}   ${CANCEL}`;
const WORKER_AFTER = `" contradicts itself. Derive   ${R}\r\n${BG}  ${W}that row step by step from the prediction file, and report a    ${R}\r\n`;
// ---- (1) REAL excerpt B: the Lead's OWN assistant prose quoting the footer (ESC[1C word spacing, cursor moves).
const LEAD_BEFORE =
  `${ESC}[15;1H●${R}${ESC}[1CThe${ESC}[1Cmodal${ESC}[1Calert${ESC}[1Cis${ESC}[1Ca${ESC}[1Cfalse${ESC}[1Calarm,${ESC}[1Cso${ESC}[1CI${ESC}[1Cleft${ESC}[16;3Hthe${ESC}[1Cworker${ESC}[1Crunning.${ESC}[1CNothing${ESC}[1Cwas${ESC}[1Con${ESC}[1Cits${ESC}[1Cscreen:${ESC}[1Cit${ESC}[1Cread${ESC}[1Ca${ESC}[1Ctest${ESC}[1Cfixture${ESC}[1Cthat\r\n  contains the text "`;
const LEAD_AFTER = `", and Loom's modal          detector${ESC}[1Ctook${ESC}[1Cthat${ESC}[1Cfor${ESC}[1Ca${ESC}[1Clive${ESC}[1Cdialog.`;
// ---- (2) SYNTHETIC tool output: a Read render of a fixture line whose string ends with the footer.
const READ_OUTPUT =
  `${ESC}[38;2;153;153;153m⎿  Read 1 line${R}\r\n     7  export const SCREEN = "  Teach auto mode about your environment?\\n\\n  ←/→ to change · Enter to continue · ${CANCEL}";\r\n`;

const verdict = (s, opts) => detectMidSessionModal(s, opts);
const cut = (s) => s.slice(0, s.indexOf(CANCEL) + CANCEL.length); // chunk ends exactly at the footer's last word
const A = WORKER_BEFORE + WORKER_FOOT + WORKER_AFTER;
// The prompt Loom submitted is plain text (the engine renders it with colour/padding), so the echo is the plain message.
const PLAIN_A = `2. Write PREDICTION first: commit each hand-derived expected value and each mutant's predicted failing assertion BEFORE the first test run. Your corpus paragraph for "${WORKER_FOOT}" contradicts itself. Derive that row step by step from the prediction file, and report a`;
const B = LEAD_BEFORE + FOOT + LEAD_AFTER;
check("(1) REAL worker window (delivered message, quoted, grey bg): null", verdict(A) === null);
check("(1) REAL worker window cut at the footer's last word (closing quote not yet arrived), own prompt echoed: null", verdict(cut(A), { echoText: PLAIN_A, echoTurnOpen: true }) === null);
check("(1) ...but with the echoed prompt's turn CLOSED (stale lastPrompt) the same window is detected", verdict(cut(A), { echoText: PLAIN_A, echoTurnOpen: false }) === "unknown-modal" && verdict(cut(A), { echoText: PLAIN_A }) === "unknown-modal");
check("(1) REAL lead prose window (quoted, ESC[1C spacing): null", verdict(B) === null);
// Named residual: a chunk that ends exactly at the footer's last word, before the closing quote, with no echo of it.
check("(1) residual: the lead prose window cut BEFORE its closing quote (no echo) is still detected", verdict(cut(B)) === "unknown-modal");
const HAZARD = `Run this command?\r\n  1. Yes\r\n  2. No, and tell Claude what to do instead \`npm run build\`\r\n${FOOT}`;
check("(1) HAZARD: a live frame whose last option row ends in a backtick, then the live footer, no chrome: still detected", verdict(HAZARD) === "unknown-modal");
check("(2) SYNTHETIC Read-tool output (footer at the end of a quoted string): null", verdict(READ_OUTPUT) === null);

// ---- (3) pure rows
const c = (s) => collapseBoot(s);
const foot = c(FOOT);
const rows = [
  ["straight double quotes", `"${foot}"`, true],
  ["curly double quotes", `“${foot}”`, true],
  ["single quotes", `'${foot}'`, true],
  ["backtick", `\`${foot}\``, true],
  ["only a closing quote", `see:${foot}"`, true],
  // Each quote char as the CLOSING char on its own (dropping any one from MODAL_QUOTE_CHAR_RE must fail a row).
  ["only a closing U+201C (left double quote)", `see:${foot}“`, true],
  ["only a closing U+2018 (left single quote)", `see:${foot}‘`, true],
  ["only a closing U+2019 (right single quote)", `see:${foot}’`, true],
  // HAZARD (manager round): a real dialog's last option row can end in a backtick/quote right before its live footer.
  ["opening quote only (real dialog whose last row ends in a backtick)", `3.Allow\`npmrunbuild\`${foot}`, false],
  ["opening quote only (straight quote)", `says"${foot}`, false],
  ["idle mode chrome after is NOT evidence (painted under live modals)", `${foot}⏵⏵automodeon(shift+tabtocycle)`, false],
  ["/effort statusline after is NOT evidence (row 10 repaint slot)", `${foot}◐medium·/effort`, false],
  ["UNquoted prose (named residual: still a footer)", `Thedialogsays:${foot}`, false],
  ["bare footer", foot, false],
  ["interrupt hint after (a spinner can sit behind a real prompt)", `${foot}esctointerrupt`, false],
];
for (const [label, flat, want] of rows) {
  const start = flat.search(/enterto/i);
  const end = flat.search(/esctocancel/i) + "esctocancel".length;
  check(`(3) isQuotedFooter: ${label} -> ${want}`, typeof host_.isQuotedFooter === "function" && host_.isQuotedFooter(flat, start, end) === want);
}
const echoLong = c(`Please verify that the prompt shows ${FOOT} and then continue the long task`);
const flatFrag = c(`Please verify that the prompt shows ${FOOT}`);
const fragStart = flatFrag.search(/enterto/i);
const fragEnd = flatFrag.length;
const fragFn = host_.footerIsOwnEchoFragment;
check("(3) footerIsOwnEchoFragment: partial echo (footer chunk landed mid-render) -> true", typeof fragFn === "function" && fragFn(flatFrag, fragStart, fragEnd, echoLong) === true);
check("(3) footerIsOwnEchoFragment: unrelated preceding text -> false", typeof fragFn === "function" && fragFn(c(`Completelydifferentscreentext:${foot}`), 31, 31 + foot.length, echoLong) === false);
check("(3) footerIsOwnEchoFragment: echo shorter than the minimum -> false", typeof fragFn === "function" && fragFn(flatFrag, fragStart, fragEnd, "short") === false);
const partialTail = `> Please verify that the prompt shows: ${FOOT}`;
const partialEcho = `Please verify that the prompt shows: ${FOOT} and then continue the long task`;
check("(3) detect: the footer chunk lands mid-render of the session's own prompt (unquoted) with echoText -> null", verdict(partialTail, { echoText: partialEcho, echoTurnOpen: true }) === null);
check("(3) the same partial echo with the turn closed (or no turn flag) is still detected", verdict(partialTail, { echoText: partialEcho, echoTurnOpen: false }) === "unknown-modal" && verdict(partialTail, { echoText: partialEcho }) === "unknown-modal");
// footerStart - from < 16 safety bound: a short context before the footer never counts as an echo fragment.
const shortFlat = c(`Hi ${FOOT}`);
check("(3) footerIsOwnEchoFragment: fewer than 16 chars of context before the footer -> false even if the echo contains it",
  typeof fragFn === "function" && fragFn(shortFlat, shortFlat.search(/enterto/i), shortFlat.length, c(`Hi ${FOOT} and a long enough continuation`)) === false);
// Echo context width pinned at exactly MODAL_ECHO_CONTEXT_CHARS = 24: the 24 chars before the footer must be in the echo
// (kills any wider window), and the 25th char need not be; a window narrower than 24 matches the 23-char-only echo (kills it).
const ctx24 = "abcdefghijklmnopqrstuvwx";
const longTail = " and a long enough continuation";
const widthFlat = c(`ZZZZ${ctx24}${foot}`);
const widthStart = widthFlat.search(/enterto/i);
check("(3) footerIsOwnEchoFragment: echo holds exactly the 24 chars before the footer -> true (a >24 window would need a 25th)",
  typeof fragFn === "function" && fragFn(widthFlat, widthStart, widthFlat.length, c(`${ctx24}${foot}${longTail}`)) === true);
check("(3) footerIsOwnEchoFragment: echo holds only 23 chars before the footer -> false (a <24 window would match)",
  typeof fragFn === "function" && fragFn(widthFlat, widthStart, widthFlat.length, c(`${ctx24.slice(1)}${foot}${longTail}`)) === false);
// Fragment minimum boundary: exactly 16 chars of context passes (`< 16`), 15 does not.
const min16 = c(`${ctx24.slice(0, 16)}${foot}`);
check("(3) footerIsOwnEchoFragment: exactly 16 chars of context before the footer -> true (boundary is `< 16`, not `<= 16`)",
  typeof fragFn === "function" && fragFn(min16, min16.search(/enterto/i), min16.length, c(`${min16}${longTail}`)) === true);
const min15 = c(`${ctx24.slice(0, 15)}${foot}`);
check("(3) footerIsOwnEchoFragment: 15 chars of context before the footer -> false",
  typeof fragFn === "function" && fragFn(min15, min15.search(/enterto/i), min15.length, c(`${min15}${longTail}`)) === false);
// specific signature + footer quoted: the quote rule hands classifySpecificModal "no footer".
const TRUST_Q = `Is this a project you trust?\r\n"${FOOT}"`;
check("(3) specific signature + closing-quoted footer: the footer is not credited as live (bare text keeps the specific name, fail toward visible)", verdict(TRUST_Q) === "workspace-trust");
check("(3) specific signature + closing-quoted footer + live-frame chrome after: quoted output -> null", verdict(`${TRUST_Q}\r\n⏵⏵ auto mode on (shift+tab to cycle)`) === null);
check("(3) negative control: the SAME tail without echoText is still detected", verdict(partialTail) === "unknown-modal");
check("(3) residual: an UNquoted quote of a footer in assistant prose is still detected", verdict(`● The dialog says: ${FOOT}`) === "unknown-modal");
check("(3) idle chrome / statusline after the footer is NOT evidence at detection: still detected", verdict(`${FOOT}⏵⏵ auto mode on (shift+tab to cycle)`) === "unknown-modal" && verdict(`${FOOT}${ESC}[10;59H◐ medium · /effort`) === "unknown-modal");
check("(3) interrupt hint after the footer is NOT idle chrome -> still detected", verdict(`${FOOT}\r\nWorking (3s · esc to interrupt)`) === "unknown-modal");

// ---- (4) every real modal fixture still detected
check("(4) REAL Teach first screen detected", verdict(REAL_FIRST_SCREEN_RAW) === "unknown-modal");
check("(4) REAL Teach first screen + status repaints detected", verdict(REAL_FIRST_SCREEN_RAW + REAL_STATUS_REPAINT_AFTER.repeat(8)) === "unknown-modal");
check("(4) OWNER_SECOND_SCREEN detected", verdict(OWNER_SECOND_SCREEN) === "unknown-modal");

// ---- (5) host level
const fakes = new Map();
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    let dataCb = null;
    const fake = { ...base, write() {}, onData: (cb) => { dataCb = cb; return { dispose() {} }; }, feed: (s) => dataCb?.(s) };
    fakes.set(opts.sessionId, fake);
    return fake;
  }
}
const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {}, onClaudeBootDialogStuck() {}, onClaudeBootDialogResolved() {} });
const spawnOne = (id) => {
  host.spawn({ sessionId: id, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "manager" });
  host.deliverHook(id, { hook_event_name: "SessionStart", session_id: `eng-${id}` });
  return fakes.get(id);
};
const candidate = (id) => host.live.get(id).modalCandidate != null;
const feedShape = (id, s, prompt = "a manager message is delivered") => { const f = spawnOne(id); host.submit(id, prompt); f.feed(s); return f; };

const ctl = feedShape("ctl-real", REAL_FIRST_SCREEN_RAW);
check("(5) positive control: a REAL modal makes a candidate", candidate("ctl-real"));
for (const [id, s, prompt] of [["q-worker", A], ["q-worker-cut", cut(A), PLAIN_A], ["q-lead", B], ["q-read", READ_OUTPUT]]) {
  feedShape(id, s, prompt);
  check(`(5) host: ${id} raises NO candidate`, !candidate(id));
}
feedShape("hazard", HAZARD);
check("(5) host: the backtick-row HAZARD frame DOES raise a candidate", candidate("hazard"));
// Status repaints at the statusline slot (row 10, right-aligned: the idle statusline's /effort lives in that SAME slot)
// must neither drop a not-engaged candidate nor clear `shown` on an engaged one. The control: a redrawn composer box
// (real dismissal evidence) DOES drop a not-engaged candidate after the settle — the same wait sees both.
const REPAINT = `${ESC}[10;59H${ESC}[38;2;153;153;153m◐ medium · /effort${ESC}[m${ESC}[11;25H6${ESC}[1C9`;
const BOX = `\r\n${"─".repeat(120)}\r\n❯ \r\n${"─".repeat(120)}`;
const ctlBox = spawnOne("ctl-box"); ctlBox.feed(REAL_FIRST_SCREEN_RAW); // NO submit: an ENGAGED hold is never released by the screen
const effort = spawnOne("eff-free"); effort.feed(REAL_FIRST_SCREEN_RAW);
check("(5) both not-engaged candidates exist first", candidate("ctl-box") && candidate("eff-free"));
ctlBox.feed(BOX); effort.feed(REPAINT.repeat(3)); ctl.feed(REPAINT.repeat(3));
const boxDropped = await waitUntil(() => !candidate("ctl-box"), { timeoutMs: SETTLE_MS * 20, intervalMs: 10, label: "box-dismissal" }).then(() => true, () => false);
check("(5) control: a redrawn composer box drops a not-engaged candidate after the settle", boxDropped);
check("(5) the real modal + a row-10 `/effort` statusline repaint is STILL a candidate at that moment (not dropped)", candidate("eff-free"));
check("(5) ...and its `shown` is still true", host.live.get("eff-free").modalCandidate?.shown === true);
check("(5) engaged hold (submit pending) + the same repaint keeps `shown` true", host.live.get("ctl-real").modalCandidate?.shown === true);
// Stale echo: lastPrompt is never cleared, so once the turn ended the fragment rule must not hide the footer.
const stale = spawnOne("q-stale"); host.submit("q-stale", PLAIN_A);
host.deliverHook("q-stale", { hook_event_name: "Stop", session_id: "eng-q-stale" });
check("(5) precondition: the session is no longer busy after Stop", host.live.get("q-stale").busy === false);
stale.feed(cut(A));
check("(5) host: the same fragment after the turn ENDED raises a candidate (stale lastPrompt hides nothing)", candidate("q-stale"));

for (const id of fakes.keys()) { try { host.kill?.(id); } catch { /* best effort */ } }
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
