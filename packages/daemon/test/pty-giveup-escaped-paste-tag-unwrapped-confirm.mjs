// Card 9ef08537 — give-up purge path: a late confirmation that arrives as the UNWRAPPED, forward-escaped echo of a
// given-up generation (reported === intended with literal paste tags escaped, no composer wrap) must purge that
// generation's still-queued duplicate exactly as a raw echo does; any non-exact neighbour must not.
// Shape UNVERIFIED against the real engine (see docs/decisions/9ef08537-*.md); safe because it is exact signature equality.
// Mirrors pty-giveup-pasted-content-wrap-confirm.mjs's harness (real PtyHost + a silent fake pty, so the give-up is genuine).
// RUN: node test/pty-giveup-escaped-paste-tag-unwrapped-confirm.mjs  (build first)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
import { waitUntil as sharedWaitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const submitLog = [];
const realConsoleLog = console.log.bind(console);
const realConsoleError = console.error.bind(console);
const realConsoleWarn = console.warn.bind(console);
console.log = (...args) => { if (typeof args[0] === "string" && args[0].startsWith("[submit]")) submitLog.push(args[0]); realConsoleLog(...args); };
console.error = (...args) => { if (typeof args[0] === "string" && args[0].startsWith("[submit]")) submitLog.push(args[0]); realConsoleError(...args); };
console.warn = (...args) => { if (typeof args[0] === "string" && args[0].startsWith("[submit]")) submitLog.push(args[0]); realConsoleWarn(...args); };

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-gu-esc-"));
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_SUBMIT_ENTER_DELAY_MS = "20";
process.env.LOOM_SUBMIT_VERIFY_TIMEOUT_MS = "150";
process.env.LOOM_SUBMIT_MAX_ATTEMPTS = "2";
process.env.LOOM_GIVE_UP_REQUEUE_LIMIT = "1";
process.env.LOOM_GIVE_UP_HOLD_MS = "60000";

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const busyLog = {};
const events = { onEngineSessionId() {}, onBusy(id, busy) { (busyLog[id] ??= []).push(busy); }, onContextStats() {}, onRateLimited() {}, onExit() {} };
class SilentTestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) { const base = super.createPty(opts); return { ...base, write() {} }; }
}
const host = new SilentTestPtyHost(events);

function spawnReady(sessionId) {
  host.spawn({ sessionId, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sessionId, { hook_event_name: "SessionStart" });
}
function confirmNormally(sessionId, text) {
  host.enqueueStdin(sessionId, text, "system", undefined, undefined, "agent");
  host.deliverHook(sessionId, { hook_event_name: "UserPromptSubmit", prompt: text });
  host.deliverHook(sessionId, { hook_event_name: "Stop" });
}

const TEXT = 'GEN1 quoting <pasted_content id="aa11"> and </pasted_content id="aa11"> in prose.';
const esc = (s) => s.replace(/<(\/?)pasted_content/g, "<\\$1pasted_content");
const SIDS = [];

/** Gen 1 gives up (silent pty), a healthy gen 2 becomes current (so the content-blind FIFO fallback no longer
 *  covers gen 1), then `echo` arrives. Returns whether gen 1's requeued duplicate was purged. */
async function purgedBy(name, echo) {
  SIDS.push(name);
  spawnReady(name);
  host.enqueueStdin(name, TEXT);
  await sharedWaitUntil(() => busyLog[name]?.at(-1) === false, { timeoutMs: 10_000, intervalMs: 2, label: `giveup-esc ${name}: give-up` });
  check(`(setup ${name}) gen 1 gave up and its text sits requeued`, submitLog.some((l) => l.includes("GIVE-UP RECOVERY")) && host.getPendingEntries(name).some((m) => m.text === TEXT));
  confirmNormally(name, `HEALTHY_UNRELATED_GEN_2_${name}`);
  host.deliverHook(name, { hook_event_name: "UserPromptSubmit", prompt: echo });
  return !host.getPendingEntries(name).some((m) => m.text === TEXT);
}

try {
  check("fixture sanity: the escape adds 2 chars", esc(TEXT).length === TEXT.length + 2);
  check("control: a raw echo purges the requeued duplicate", await purgedBy("ctl-raw", TEXT) === true);
  check("unwrapped fully-escaped echo purges the requeued duplicate", await purgedBy("pos", esc(TEXT)) === true);
  const e = esc(TEXT);
  check("NEG one char lost from the escaped echo does NOT purge", await purgedBy("neg-lossy", e.slice(0, 20) + e.slice(21)) === false);
  check("NEG partially escaped echo does NOT purge", await purgedBy("neg-partial", TEXT.replace("<pasted_content", "<\\pasted_content")) === false);
  check("NEG unrelated echo does NOT purge", await purgedBy("neg-unrelated", "SOMETHING_ENTIRELY_UNRELATED") === false);
} finally {
  for (const sid of SIDS) { try { host.stop(sid, "hard"); } catch { /* ignore */ } }
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
