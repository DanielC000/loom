// Card cfec1b48 — the `[prompt-mismatch] … UserPromptSubmit carried no usable 'prompt' field (keys=…)` line
// names the hook body's key set, and the hook body is attacker-influenced (anything holding the session's hook
// token), bounded only by the gateway body limit (~1 MiB). The key list must be bounded by COUNT and per-key
// length so one hook cannot write ~1 MiB of chosen key names into the shared daemon log.
// Drives the REAL PtyHost UserPromptSubmit path with a FAKE pty (same seam as pty-prompt-mismatch.mjs).
// RUN: node test/pty-prompt-mismatch-hook-keys-bounded.mjs  (build first).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `lm-hkeys-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) { return { ...super.createPty(opts), write: () => {} }; }
}
const host = new TestPtyHost({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onPromptMismatchUnmatched() {},
});

const SIDS = [];
// Returns the single `[prompt-mismatch] … no usable 'prompt'` line the hook produced.
function absentFieldLine(name, hookBody) {
  const sid = `sess-${name}`; SIDS.push(sid);
  host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sid, { hook_event_name: "SessionStart" });
  host.enqueueStdin(sid, "an outstanding turn");
  const lines = [];
  const orig = console.log;
  console.log = (msg) => { if (typeof msg === "string" && msg.includes("no usable 'prompt'")) lines.push(msg); };
  try { host.deliverHook(sid, { hook_event_name: "UserPromptSubmit", ...hookBody }); } finally { console.log = orig; }
  return lines;
}

// Explicit ceiling for the whole line: fixed prose (~200) + sid + 16 entries of <= ~45 chars + the "+N more" entry.
const MAX_LINE = 1500;

try {
  // CONTROL: an ordinary small hook is BYTE-IDENTICAL to the pre-fix rendering.
  {
    const body = { session_id: "abc", transcript_path: "/x", cwd: "/y" };
    const lines = absentFieldLine("small", body);
    const keys = Object.keys({ hook_event_name: "UserPromptSubmit", ...body });
    check("control: exactly one line for a small hook", lines.length === 1);
    check("control: small key set renders byte-identically to JSON.stringify(Object.keys(hook))", (lines[0] ?? "").includes(`(keys=${JSON.stringify(keys)})`));
  }
  // 10k keys: bounded line, count tail names the overflow.
  {
    const body = {};
    for (let i = 0; i < 10_000; i++) body[`key_${i}`] = 1;
    const lines = absentFieldLine("many", body);
    check("10k keys: exactly one line", lines.length === 1);
    check(`10k keys: line is bounded (<= ${MAX_LINE}; got ${lines[0]?.length})`, (lines[0]?.length ?? Infinity) <= MAX_LINE);
    check("10k keys: overflow is counted (+N more)", /\+\d{4,} more/.test(lines[0] ?? ""));
    check("10k keys: the first keys are still named", (lines[0] ?? "").includes('"hook_event_name"'));
  }
  // One 1 MiB key: bounded line, key logged as length+hash signature, never the value.
  {
    const huge = "K".repeat(1024 * 1024);
    const lines = absentFieldLine("huge", { [huge]: 1 });
    check("1 MiB key: exactly one line", lines.length === 1);
    check(`1 MiB key: line is bounded (<= ${MAX_LINE}; got ${lines[0]?.length})`, (lines[0]?.length ?? Infinity) <= MAX_LINE);
    check("1 MiB key: logged as a len+hash signature", /<refused len=1048576 hash=[0-9a-f]{8}>/.test(lines[0] ?? ""));
    check("1 MiB key: the key text itself is absent", !(lines[0] ?? "").includes("KKKKKKKK"));
  }
  // A short key with a control char / space is not a plain identifier: signature, and still one line.
  {
    const lines = absentFieldLine("ctl", { "a\nb c": 1 });
    check("non-identifier key (newline/space) is signature-logged, line stays single", lines.length === 1 && !(lines[0] ?? "").includes("a\\nb") && /<refused len=5 hash=/.test(lines[0] ?? ""));
  }
} finally {
  for (const sid of SIDS) { try { host.stop(sid, "hard"); } catch { /* ignore */ } }
  cleanupPathSync(tmpHome);
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
