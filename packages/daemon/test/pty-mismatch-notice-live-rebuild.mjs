// Card c766d1ec — the exact-repeat mismatch-notice dedupe must survive a `Live` rebuild for the SAME
// session (park-wake resume rebuilds the Live; `submitGeneration` restarts at 1, so the same
// (gen, writtenHash, reportedHash) tuple recurs). Mirrors pty-prompt-mismatch.mjs scenario 14's fixture:
// the REAL PtyHost state machine + a fake pty, no real claude/daemon.
// RUN: node test/pty-mismatch-notice-live-rebuild.mjs  (build first: pnpm --filter @loom/daemon build)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-mmnr-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { PtyHost, MISMATCH_NOTICE_MEMORY_TTL_MS, MISMATCH_NOTICE_MEMORY_MAX_SESSIONS } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { cleanupPathSync } = await import("./_tmp-fixture.mjs");

const host = new (createSeamHost(PtyHost))({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onPromptMismatchUnmatched() {},
});

const INTENDED = "the message this turn actually intended to submit, long enough to stay clearly above the small-bucket bound";
const STRANDED = "completely unrelated content that shares nothing at all with what this turn intended to submit — a wholly different string";
const STRANDED_OTHER = "an entirely separate string sharing nothing at all with what this turn intended, so its reported hash differs";

function spawn(sid) {
  host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sid, { hook_event_name: "SessionStart" });
}
// Simulates the park-wake resume: the old Live is gone, a fresh one (gen back to 1) is built for the SAME id.
function rebuild(sid) { host.live.delete(sid); spawn(sid); }

// One detection on `sid` at gen=1: returns the console lines it produced. Awaits the notice's own deferred
// `setTimeout(0)` enqueue (host.ts) so it lands on THIS Live, never on a Live rebuilt right after.
async function detect(sid, reported) {
  host.enqueueStdin(sid, INTENDED);
  const lines = [];
  const orig = console.log;
  console.log = (m) => { if (typeof m === "string" && m.includes("[prompt-mismatch")) lines.push(m); };
  try { host.deliverHook(sid, { hook_event_name: "UserPromptSubmit", prompt: reported }); } finally { console.log = orig; }
  // TIMING-GUARD-SAFE: sync-probe-no-macrotask — one macrotask tick is the exact bound for a setTimeout(fn, 0)
  // scheduled by the call above (FIFO); same reasoning as pty-prompt-mismatch.mjs scenario 14.
  await new Promise((r) => setTimeout(r, 0));
  return lines;
}
const suppressedIn = (lines) => lines.filter((l) => l.includes("[prompt-mismatch-notice-suppressed]")).length;
const deliveredArm = (lines) => lines.some((l) => l.includes("[prompt-mismatch-arm]") && l.includes("disposition=delivered"));
const pendingNotices = (sid) => host.getPendingEntries(sid).filter((e) => e.text.includes("[loom:prompt-mismatch]")).length;

try {
  // ----- A. same session, Live rebuilt, identical signature => suppressed, count accumulates across rebuilds.
  {
    const sid = "sess-rebuild-A";
    spawn(sid);
    const first = await detect(sid, STRANDED);
    check("A: first occurrence is delivered (not suppressed)", suppressedIn(first) === 0 && deliveredArm(first));
    rebuild(sid);
    check("A: setup — rebuilt Live carries no signature of its own", host.live.get(sid).lastMismatchNoticeSignature === null);
    const second = await detect(sid, STRANDED);
    check("A: after rebuild the identical (gen,hashes) tuple is SUPPRESSED", suppressedIn(second) === 1 && !deliveredArm(second));
    check("A: no notice was enqueued on the rebuilt Live", pendingNotices(sid) === 0);
    check("A: suppression count starts at 1", host.getLastMismatchNoticeSuppressed(sid)?.count === 1);
    rebuild(sid);
    const third = await detect(sid, STRANDED);
    check("A: a second rebuild suppresses again", suppressedIn(third) === 1);
    check("A: count ACCUMULATES across the rebuild (2, not reset to 1)", host.getLastMismatchNoticeSuppressed(sid)?.count === 2);
  }

  // ----- B. NEGATIVE: different reported hash on the same session after a rebuild => delivered.
  {
    const sid = "sess-rebuild-B";
    spawn(sid);
    await detect(sid, STRANDED);
    rebuild(sid);
    const lines = await detect(sid, STRANDED_OTHER);
    check("B: a genuinely different mismatch (different reportedHash) after rebuild is DELIVERED", suppressedIn(lines) === 0 && deliveredArm(lines));
    check("B: its notice was enqueued", pendingNotices(sid) === 1);
  }

  // ----- C. NEGATIVE: a different session with the identical tuple => delivered.
  {
    const a = "sess-rebuild-C1", b = "sess-rebuild-C2";
    spawn(a); await detect(a, STRANDED);
    spawn(b);
    const lines = await detect(b, STRANDED);
    check("C: a DIFFERENT session with the identical tuple is DELIVERED", suppressedIn(lines) === 0 && deliveredArm(lines));
  }

  // ----- D. TTL expiry => delivered.
  {
    const sid = "sess-rebuild-D";
    spawn(sid); await detect(sid, STRANDED);
    const entry = host.mismatchNoticeMemory.get(sid);
    check("D: setup — memory entry exists", !!entry);
    entry.at -= MISMATCH_NOTICE_MEMORY_TTL_MS + 1;
    rebuild(sid);
    const lines = await detect(sid, STRANDED);
    check("D: past the TTL the identical tuple is DELIVERED again", suppressedIn(lines) === 0 && deliveredArm(lines));
  }

  // ----- E. bound: the memory never exceeds its max size, oldest evicted.
  {
    for (let i = 0; i < MISMATCH_NOTICE_MEMORY_MAX_SESSIONS + 5; i++) {
      host.mismatchNoticeMemory.delete(`bound-${i}`);
      host.rememberMismatchNotice(`bound-${i}`, { lastMismatchNoticeSignature: { gen: 1, writtenHash: "w", reportedHash: "r" }, lastMismatchNoticeSuppressed: null });
    }
    check("E: memory size is capped at the max", host.mismatchNoticeMemory.size === MISMATCH_NOTICE_MEMORY_MAX_SESSIONS);
    check("E: the oldest entry was evicted, the newest kept",
      !host.mismatchNoticeMemory.has("bound-0") && host.mismatchNoticeMemory.has(`bound-${MISMATCH_NOTICE_MEMORY_MAX_SESSIONS + 4}`));
  }
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
