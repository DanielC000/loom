// Card 9ef08537 — the engine's escape of a literal `<pasted_content`/`</pasted_content` tag, reported WITHOUT the
// paste-wrap framing (reported === intended with the tags forward-escaped, e.g. +2 chars for two occurrences),
// must be recognised as benign; every lossy / partial / unescaped neighbour must stay a loud mismatch.
// HERMETIC: the REAL PtyHost state machine + a FAKE pty (createSeamHost). The hook payload is SYNTHESIZED, so this
// proves what the MATCHER does for each assumed engine-reported shape — NOT that the real engine emits it.
// Run: node test/prompt-mismatch-escaped-paste-tag-unwrapped.mjs  (build first)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-esc-"));
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

class H extends createSeamHost(PtyHost) {
  createPty(o) { const b = super.createPty(o); return { ...b, write() {} }; }
}
const push = [];
const host = new H({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {}, onPromptMismatchUnmatched(sid, info) { push.push({ sid, info }); } });

let n = 0;
/** One (intended, reported) pair on a fresh session. */
function run(intended, reported) {
  const sid = `s${n++}`;
  host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sid, { hook_event_name: "SessionStart" });
  const arms = [];
  const orig = console.log;
  console.log = (m) => { if (typeof m === "string" && m.includes("[prompt-mismatch-arm]")) arms.push(m); };
  try {
    host.enqueueStdin(sid, intended);
    host.deliverHook(sid, { hook_event_name: "UserPromptSubmit", prompt: reported });
  } finally { console.log = orig; }
  return { arms, pushed: push.filter((p) => p.sid === sid) };
}
const quiet = (r) => r.arms.length === 0 && r.pushed.length === 0;
const loud = (r) => r.arms.length === 1 && /arm=fallback-unrecognized/.test(r.arms[0]);

const O = '<pasted_content id="x">', C = '</pasted_content id="x">';
const pad = "Some prose about the wrapper. ".repeat(10);
const esc = (s) => s.replace(/<(\/?)pasted_content/g, "<\\$1pasted_content");
const wrapOf = (s, id = "824e") => `\n\n<pasted_content id="${id}">\n${s}\n</pasted_content id="${id}">\n`;

const openTwice = `${pad}quote ${O} and again ${O}\n${pad}`;
const openClose = `${pad}${O}a${C} then ${O}b${C}\n${pad}`;

// --- positives: the exact forward escape, unwrapped
check("controls: plain-equal report is quiet", quiet(run(openTwice, openTwice)));
check("unwrapped, both open tags escaped (+2, the card's shape): benign", quiet(run(openTwice, esc(openTwice))));
check("unwrapped, open+close tags all escaped (+4): benign", quiet(run(openClose, esc(openClose))));
check("fixture sanity: the escape adds exactly one char per raw tag", esc(openTwice).length === openTwice.length + 2 && esc(openClose).length === openClose.length + 4);
const trailing = `${openTwice}   `;
check("trailing-whitespace intended, report = escape(intended.trimEnd()) (same trim rule as the wrap recogniser): benign", quiet(run(trailing, esc(trailing.trimEnd()))));
const preEscaped = `${pad}prose quoting <\\pasted_content already, and a raw ${O}\n${pad}`;
check("author-typed backslash left alone, only the raw tag escaped: benign", quiet(run(preEscaped, esc(preEscaped))));

// --- negatives: must stay loud
check("NEG partial escape (only the first of two open tags escaped)", loud(run(openTwice, openTwice.replace(O, "<\\pasted_content id=\"x\">"))));
check("NEG partial escape (opening tags escaped, closing left raw)", loud(run(openClose, openClose.replace(/<pasted_content/g, "<\\pasted_content"))));
const dropped = esc(openTwice);
check("NEG escaped report missing one char (content loss)", !quiet(run(openTwice, dropped.slice(0, 5) + dropped.slice(6))));
check("NEG escaped report with one extra char", !quiet(run(openTwice, esc(openTwice) + "x")));
check("NEG unescaped +1 mismatch (no tags involved)", !quiet(run(pad, `${pad}x`)));
check("NEG double-escaped (backslash twice)", loud(run(openTwice, openTwice.replace(/<pasted_content/g, "<\\\\pasted_content"))));
check("NEG leading-whitespace stripped escaped report (not trimEnd)", !quiet(run(`  ${openTwice}`, esc(openTwice))));

// --- the already-handled wrapped arm stays recognised (regression pin for the sibling recogniser)
check("wrapped + fully escaped inner: still benign (aeb62a82's arm, untouched)", quiet(run(openTwice, wrapOf(esc(openTwice)))));

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
