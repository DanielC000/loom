import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 8eb004fb, scope 1 — a delivery held by a human draft is VISIBLE: `getDrainBlockDetail` reports when the hold
// began (`since`) and how many messages wait (`queued`) so the web can raise an attention item after a threshold.
// What is pinned here, on the REAL PtyHost (fake pty via the createPty seam):
//   (A) `since` is the first moment a drain was actually blocked by the draft with something queued: NOT the moment
//       the draft began (a slow typist is not flagged the instant a message queues), and NOT while an earlier gate
//       (busy) is what holds the queue.
//   (B) every way the hold can end nulls it, and a NEW hold episode never inherits a stale stamp: composer clear
//       (Ctrl-U, backspace-to-empty), a submit, an inexact-draft Ctrl-U, the queue emptied under it (flushPending, as
//       worker_redirect does; consumePending), the UserPromptSubmit release of an Enter-born hold, a stop, a discard,
//       and a fresh spawn (recycle). The cbb644e7 lesson: a release path added for one origin missed another.
//   (C) only a `human-draft` block carries `since`/`queued`; every other reason is `{reason}` alone.
// HERMETIC + CLAUDE-FREE. RUN: pnpm build, then `node test/human-draft-held-visibility.mjs` from packages/daemon.
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";

const TMP = mkdtempManaged("loom-draft-held-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = String(hermeticPort());
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
process.env.LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS = "60000";
requireHermeticEnv();

const { PtyHost } = await import("../dist/pty/host.js");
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
const ALT_V = "\x1bv";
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
let n = 0;
function fresh() {
  const id = `held-${++n}`;
  host.spawn({ sessionId: id, cwd: TMP, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(id, { hook_event_name: "SessionStart" });
  return id;
}
const since = (id) => host.live.get(id).humanDraftBlockedSince;
const detail = (id) => host.getDrainBlockDetail(id);
const MSG = (i) => `queued-message-${i}`;
const queue = (id, i = 1) => host.enqueueStdin(id, MSG(i), "system", undefined, undefined, "agent", undefined, undefined, undefined, `sender-${i}`);
const idleFor = (ms) => { const t = Date.now(); return until(() => Date.now() - t >= ms); };

// ===================== (A) what `since` is =====================
{
  const id = fresh();
  host.writeStdin(id, "typing slowly");
  const typedAt = Date.now();
  check("A1 a draft alone stamps nothing: no queue, no hold episode", since(id) === null && detail(id) === null);
  await idleFor(70);
  queue(id);
  const d = detail(id);
  check("A2 a message queued behind the draft reports human-draft with since and queued=1", d?.reason === "human-draft" && typeof d.since === "number" && d.queued === 1);
  check("A3 since is the moment the queue was blocked, NOT when the draft began (>= 70 ms later)", d.since - typedAt >= 60);
  const first = d.since;
  queue(id, 2);
  const d2 = detail(id);
  check("A4 a second message raises queued and leaves since where it was", d2.queued === 2 && d2.since === first);
  host.stop(id, "hard");
}
{
  const id = fresh();
  const live = host.live.get(id);
  live.busy = true; // an earlier gate holds the queue
  host.writeStdin(id, "draft while a turn runs");
  queue(id);
  const d = detail(id);
  check("A5 while a turn is running the block is `busy`, with no since and nothing stamped", d?.reason === "busy" && d.since === undefined && since(id) === null);
  live.busy = false;
  host.drainPending(id); // the turn ended: this drain is the first one the draft actually blocks
  const after = detail(id);
  check("A6 once the turn ends the draft is what blocks, and since is stamped then", after?.reason === "human-draft" && since(id) !== null && after.since === since(id));
  host.stop(id, "hard");
}

// ===================== (B) every way the hold ends =====================
const held = (id) => { host.writeStdin(id, "unsent text"); queue(id); return detail(id)?.since; };

{ // Ctrl-U frees the composer: the queue drains and the stamp is gone
  const id = fresh(); const s = held(id);
  check("B0 setup: the hold is stamped", typeof s === "number" && since(id) === s);
  host.writeStdin(id, "\x15");
  check("B1 Ctrl-U (a real free) nulls it", since(id) === null && host.isComposerDirty(id) === false);
  host.stop(id, "hard");
}
{ // backspace-to-empty
  const id = fresh(); host.writeStdin(id, "ab"); queue(id);
  check("B2 setup", typeof since(id) === "number");
  host.writeStdin(id, "\x7f\x7f");
  check("B2 backspace-to-empty nulls it", since(id) === null);
  host.stop(id, "hard");
}
{ // Enter submits the draft
  const id = fresh(); host.writeStdin(id, "ab"); queue(id);
  host.writeStdin(id, "\r");
  check("B3 an Enter submit nulls it", since(id) === null);
  host.stop(id, "hard");
}
{ // an inexact draft cleared by Ctrl-U: the tracker frees on it as well
  const id = fresh(); host.writeStdin(id, "\x1b[200~pasted\x1b[201~"); queue(id);
  check("B4 setup: an inexact (pasted) draft holds the queue", detail(id)?.reason === "human-draft" && typeof since(id) === "number");
  host.writeStdin(id, "\x15");
  check("B4 Ctrl-U over an inexact draft nulls it", since(id) === null);
  host.stop(id, "hard");
}
{ // the queue is emptied UNDER the draft (worker_redirect = flushPending then a fresh enqueue; also consumePending)
  const id = fresh(); const s1 = held(id);
  const removed = host.flushPending(id);
  check("B5 flushPending (the worker_redirect path) empties the queue and nulls the stamp while the draft stays", removed.length === 1 && since(id) === null && host.isComposerDirty(id) === true && detail(id) === null);
  await idleFor(40);
  queue(id, 2);
  const d = detail(id);
  check("B5b the NEXT hold episode gets a fresh stamp, never the stale one", d?.reason === "human-draft" && d.since > s1 && d.queued === 1);
  const got = host.consumePending(id);
  check("B6 consumePending (inbox_pull) empties the queue and nulls the stamp", got.length === 1 && since(id) === null && detail(id) === null);
  host.stop(id, "hard");
}
{ // the queue is emptied by a path that does not touch the stamp: a new episode still starts clean (the enqueue edge)
  const id = fresh(); const s1 = held(id);
  host.live.get(id).pending.length = 0; // any emptying path that forgets the stamp
  await idleFor(40);
  queue(id, 3);
  check("B7 an empty->non-empty queue edge resets a stale stamp even if the emptying path forgot it", detail(id)?.since > s1);
  host.stop(id, "hard");
}
{ // an Enter-born uncertain hold released by the engine's own UserPromptSubmit
  const id = fresh();
  host.writeStdin(id, "\x1b[200~pasted text\x1b[201~");
  host.writeStdin(id, "\r"); // an Enter over an inexact draft: held as uncertain (cbb644e7)
  queue(id);
  check("B8 setup: an uncertain Enter hold stamps", host.live.get(id).composerUncertainAt !== null && typeof since(id) === "number");
  host.deliverHook(id, { hook_event_name: "UserPromptSubmit", prompt: "pasted text" });
  check("B8 the UserPromptSubmit release nulls it", since(id) === null && host.live.get(id).composerUncertainAt === null);
  host.stop(id, "hard");
}
{ // a key-born hold is cleared only by an explicit human clear, and that nulls it
  const id = fresh();
  host.writeStdin(id, "hello @pa");
  host.writeStdin(id, "\t"); // Tab on a live @ trigger: a key-born uncertain hold
  queue(id);
  check("B9 setup: a Tab on a live trigger holds, and stamps", host.live.get(id).composerUncertainAt !== null && typeof since(id) === "number");
  host.writeStdin(id, "\x03");
  check("B9 Ctrl-C (an explicit clear) nulls it", since(id) === null);
  host.stop(id, "hard");
}
{ // a stop clears the queue
  const id = fresh(); held(id);
  host.stop(id, "soft");
  check("B10 a stop empties the queue and nulls the stamp", since(id) === null && host.getPending(id).length === 0);
  host.stop(id, "hard");
}
{ // a recycle / respawn is a NEW session entry
  const id = fresh(); held(id);
  host.stop(id, "hard");
  const id2 = fresh();
  check("B11 a fresh spawn starts with no stamp", since(id2) === null);
  host.stop(id2, "hard");
}

// ===================== (C) shape =====================
{
  const id = fresh();
  host.live.get(id).busy = true;
  queue(id);
  const d = detail(id);
  check("C1 a non-draft block is `{reason}` alone", d?.reason === "busy" && !("since" in d) && !("queued" in d));
  check("C2 no block at all is null", (() => { host.live.get(id).pending.length = 0; return detail(id) === null; })());
  check("C3 an unknown session is null", host.getDrainBlockDetail("nope") === null);
  host.stop(id, "hard");
}

process.stdout.write(failures === 0 ? "\nALL PASS\n" : `\n${failures} FAILURE(S)\n`);
await finishAndExit(failures === 0 ? 0 : 1);
