// Hermetic regression test for cards ef78c885 and 543f1fb9: a rate-limit replay that arrives while a person is
// mid-draft, with an earlier give-up's text still counted as stranded, writes NOTHING and changes none of the
// composer accounting.
//
// Before card 543f1fb9, `resumeAfterRateLimit`'s direct submit() fell to the plain `else` branch here (both dirty
// branches need `composerLen === 0`) and pasted onto the draft. Card ef78c885 kept that branch from stamping
// `composerBodyWrittenForGen`, so a later decisive confirm could not zero the older, never-cleared text. submit()
// now holds the turn above all of that; the guard in the `else` branch stays as a second fence that no caller
// reaches any more. What is left to prove is the hold, and that the older contribution is untouched.
//
// NOT covered: the `else` branch's own stamp (unreachable from any caller).
//
// RUN (daemon must be built first): from packages/daemon, `node test/pty-composerlen-else-no-clear-stamp.mjs`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-ce-"));
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_SUBMIT_ENTER_DELAY_MS = "50";
process.env.LOOM_SUBMIT_VERIFY_TIMEOUT_MS = "600";
process.env.LOOM_SUBMIT_MAX_ATTEMPTS = "3";
process.env.LOOM_REASSERT_SETTLE_POLL_MS = "10";
process.env.LOOM_REASSERT_SETTLE_MAX_POLLS = "5";
process.env.LOOM_GIVE_UP_CONFIRM_SETTLE_POLL_MS = "10";
process.env.LOOM_GIVE_UP_CONFIRM_SETTLE_MAX_POLLS = "5";
process.env.LOOM_GIVE_UP_HOLD_MS = "30000"; // A's requeued copy must stay held for the whole test
process.env.LOOM_GIVE_UP_REQUEUE_LIMIT = "1";

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const writes = [];
class Host extends createSeamHost(PtyHost) {
  createPty(opts) {
    return { ...super.createPty(opts), write: (d) => writes.push(d) }; // never emits output: a genuine drop
  }
}
const busyLog = [];
const host = new Host({
  onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onBusy(_id, busy) { busyLog.push(busy); },
});

const SID = "sess-composerlen-else";
const TEXT_A = "MESSAGE_A_GIVES_UP_FIRST_AAAAAAAAAAAAAAAAAAAA";
const TEXT_B = "MESSAGE_B_RATE_LIMIT_REPLAY_BBBBBBBBBBBBBBBBB";
const DRAFT = "half typed";

try {
  host.spawn({
    sessionId: SID, cwd: tmpHome,
    permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 }, sessionEnv: {},
  });
  host.deliverHook(SID, { hook_event_name: "SessionStart" });
  const live = host.live.get(SID);

  host.enqueueStdin(SID, TEXT_A);
  await waitUntil(() => busyLog.at(-1) === false, { timeoutMs: 15_000, intervalMs: 20, label: "A gives up" });
  check("setup: A's give-up counted its own length as stranded", host.getComposerDirtyLen(SID) === TEXT_A.length);
  check("setup: A is requeued", host.getPendingEntries(SID).map((e) => e.text).join() === TEXT_A);

  host.writeStdin(SID, DRAFT);
  live.rateLimited = true;
  live.rateLimitKilledTurn = true;
  live.lastPrompt = TEXT_B;
  live.lastPromptRootId = "turn-b"; // submit() records both together: B is its own turn, not A's waiting copy
  const gen = live.submitGeneration;
  const bodyStamp = live.composerBodyWrittenForGen;
  const before = writes.length;

  check("the lift reports a lift", host.resumeAfterRateLimit(SID) === true);
  check("nothing at all is written onto the draft", writes.length === before);
  check("no new generation, no busy, no body stamp",
    live.submitGeneration === gen && live.busy === false && live.composerBodyWrittenForGen === bodyStamp);
  check("A's stranded length and its mark are untouched",
    host.getComposerDirtyLen(SID) === TEXT_A.length
    && live.composerDirtyMarkedGens.size === 1 && live.composerDirtyMarkedGens.get(gen) === TEXT_A.length);
  check("the replay waits ahead of A's requeued copy",
    host.getPendingEntries(SID).map((e) => e.text).join("|") === `${TEXT_B}|${TEXT_A}`);
} finally {
  try { host.stop(SID, "hard"); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS — the replay is held, the older stranded text's accounting untouched." : `\n❌ ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
