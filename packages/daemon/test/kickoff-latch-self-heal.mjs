import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The kickoff latch (`Live.kickoffPending`, card 198fcd14) must never strand a session, and must hold the handoff FIRST.
//
// Hermetic: a REAL PtyHost over the seam fixture (fake pty, no claude, no DB, no daemon).
//   (a) kickoff QUEUED, then flushPending (worker_redirect's flush) + a new enqueue -> the new message IS written.
//   (b) kickoff QUEUED, then consumePending (inbox_pull's removal) + a later report -> the report IS written.
//   (c1) a NON-held session carrying a queued report: the report is held (visible as `kickoff-pending`) and the
//        handoff is written FIRST, the report after it.
//   (c2) the same session with an EMPTY queue: a new arrival does not take enqueueStdin's idle shortcut ahead of the handoff.
// Run: 1) build, 2) node test/kickoff-latch-self-heal.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-klsh-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_FIRST_TURN_STALE_MS = "300"; // read at host.js import: heal the spawn-time optimistic busy quickly
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const fakes = [];
class SeamHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const writes = [];
    const fake = { ...super.createPty(opts), write: (d) => writes.push(d), writes };
    fakes.push(fake);
    return fake;
  }
}
const quiet = (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const host = new SeamHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
const written = (fake) => fake.writes.join("");
const countIn = (fake, marker) => written(fake).split(marker).length - 1;

// A manager-role session whose startup prompt is `kickoff`. `pre` runs between spawn and SessionStart.
const spawnManager = (id, kickoff, pre) => {
  quiet(() => host.spawn({ sessionId: id, cwd: tmpHome, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    role: "manager", browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null, startupPrompt: kickoff }));
  const fake = fakes[fakes.length - 1];
  if (pre) pre(host.live.get(id));
  // SessionStart WITHOUT the MCP handshake: markReady runs, the kickoff guarantee (which gates on mcpSeen) has not run yet.
  quiet(() => host.deliverHook(id, { hook_event_name: "SessionStart" }));
  return fake;
};
const healBusy = (id, label) => waitUntil(() => { quiet(() => host.reconcile()); return host.isBusy(id) === false; }, { timeoutMs: 20_000, label });
const latch = (id) => host.live.get(id).kickoffPending;

try {
  // ============ (a)/(b) the kickoff is QUEUED, then another path removes it ============
  for (const [tag, remove, later] of [
    ["a", (id) => host.flushPending(id), "REDIRECT"],
    ["b", (id) => host.consumePending(id), "LATE REPORT"],
  ]) {
    const id = `m-${tag}`;
    const fake = spawnManager(id, `KICK ${tag}`, (live) => { live.drainHeld = true; }); // held: the guarantee must QUEUE the kickoff
    await waitUntil(() => host.live.get(id).ready === true, { timeoutMs: 20_000, label: `(${tag}) ready` });
    quiet(() => host.markMcpSeen(id));
    await waitUntil(() => latch(id)?.queued === true && host.getPending(id).some((t) => t.includes(`KICK ${tag}`)), { timeoutMs: 40_000, label: `(${tag}) the guarantee queued the kickoff` });
    check(`(${tag}) premise: the kickoff is queued, nothing written, the latch is still set`, countIn(fake, `KICK ${tag}`) === 0 && latch(id) != null);
    await healBusy(id, `(${tag}) the optimistic busy is healed`);
    quiet(() => remove(id)); // the kickoff leaves the queue WITHOUT being drained
    check(`(${tag}) premise: the queue is empty, the latch is set`, host.getPending(id).length === 0 && latch(id) != null);
    quiet(() => host.enqueueStdin(id, later, "system", undefined, undefined, "agent"));
    host.live.get(id).drainHeld = false;
    // A stranded session never writes it: a timeout here is the FAIL below, not a crash.
    await waitUntil(() => { quiet(() => host.reconcile()); return countIn(fake, later) >= 1; }, { timeoutMs: 8_000, label: `(${tag}) the later message is written` }).catch(() => {});
    check(`(${tag}) the later message is written (the session is not stranded)`, countIn(fake, later) === 1);
    check(`(${tag}) the latch cleared itself`, latch(id) == null);
  }

  // ============ (c1) a carried report waits behind the handoff ============
  {
    const id = "m-c1";
    let fake;
    fake = spawnManager(id, "HANDOFF C1", () => { quiet(() => host.enqueueStdin(id, "CARRIED REPORT C1", "system", undefined, undefined, "agent")); });
    await waitUntil(() => host.live.get(id).ready === true, { timeoutMs: 20_000, label: "(c1) ready" });
    await healBusy(id, "(c1) the optimistic busy is healed before the guarantee runs");
    quiet(() => host.reconcile());
    check("(c1) the carried report is NOT written ahead of the handoff", host.isBusy(id) === false && countIn(fake, "CARRIED REPORT C1") === 0 && host.getPending(id).some((t) => t.includes("CARRIED REPORT C1")));
    check("(c1) the hold is visible as kickoff-pending", host.getDrainBlock(id) === "kickoff-pending");
    quiet(() => host.markMcpSeen(id));
    await waitUntil(() => countIn(fake, "HANDOFF C1") >= 1, { timeoutMs: 40_000, label: "(c1) the handoff is written" });
    check("(c1) the handoff is the first turn written, the report is not in it", !written(fake).includes("CARRIED REPORT C1"));
    check("(c1) the handoff is written once and the report still waits", countIn(fake, "HANDOFF C1") === 1 && host.getPending(id).some((t) => t.includes("CARRIED REPORT C1")));
    check("(c1) control: the hold reason is gone once the handoff is written", host.getDrainBlock(id) !== "kickoff-pending");
  }

  // ============ (c2) a new arrival on an idle, empty queue does not jump the handoff ============
  {
    const id = "m-c2";
    const fake = spawnManager(id, "HANDOFF C2");
    await waitUntil(() => host.live.get(id).ready === true, { timeoutMs: 20_000, label: "(c2) ready" });
    await healBusy(id, "(c2) the optimistic busy is healed before the guarantee runs");
    const r = quiet(() => host.enqueueStdin(id, "NEW ARRIVAL C2", "system", undefined, undefined, "agent"));
    check("(c2) the arrival is queued, not delivered ahead of the handoff", !(r && r.delivered) && host.isBusy(id) === false && countIn(fake, "NEW ARRIVAL C2") === 0);
    quiet(() => host.markMcpSeen(id));
    await waitUntil(() => countIn(fake, "HANDOFF C2") >= 1, { timeoutMs: 40_000, label: "(c2) the handoff is written" });
    check("(c2) the handoff is written before the arrival", !written(fake).includes("NEW ARRIVAL C2") && countIn(fake, "HANDOFF C2") === 1);
  }
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
