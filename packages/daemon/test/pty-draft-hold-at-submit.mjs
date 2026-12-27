import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 543f1fb9: Loom never writes a turn, or its Enter, onto a person's terminal draft.
//
// A fake pty records every write; the rows look at those bytes. No engine is started, and no `!` text goes
// anywhere but into the fake. A "negative" here is read right after a synchronous call, or after an observed
// event (the held entry appearing, busy falling), never after a sleep.
//
// RUN: from packages/daemon, `pnpm build`, then `node test/pty-draft-hold-at-submit.mjs`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-dh-"));
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_SUBMIT_ENTER_DELAY_MS = "20";
process.env.LOOM_SUBMIT_VERIFY_TIMEOUT_MS = "300";
process.env.LOOM_SUBMIT_MAX_ATTEMPTS = "3";
process.env.LOOM_REASSERT_SETTLE_POLL_MS = "5";
process.env.LOOM_REASSERT_SETTLE_MAX_POLLS = "3";
process.env.LOOM_GIVE_UP_CONFIRM_SETTLE_POLL_MS = "5";
process.env.LOOM_GIVE_UP_CONFIRM_SETTLE_MAX_POLLS = "3";
process.env.LOOM_GIVE_UP_HOLD_MS = "50";
process.env.LOOM_GIVE_UP_REQUEUE_LIMIT = "1";
process.env.LOOM_RESUME_MODE_POLL_MS = "5";
process.env.LOOM_MCP_READY_TIMEOUT_MS = "20";
process.env.LOOM_READY_FALLBACK_MS = "60000";
process.env.LOOM_MODAL_DISMISS_SETTLE_MS = "150";

const {
  PtyHost, nextComposerLen, nextRawDraftState, nextRawDraftInexact, terminalReplyLength,
} = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { REAL_FIRST_SCREEN_RAW } = await import("./_fixture-teach-auto-mode-modal.mjs");

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const ENTER = "\r";
const BACKSPACE = "\x7f";

const fakes = new Map();
const feeds = new Map(); // screen output into the fake, per session
class Host extends createSeamHost(PtyHost) {
  createPty(opts) {
    const writes = [];
    fakes.set(opts.sessionId, writes);
    let onData = null;
    feeds.set(opts.sessionId, (s) => onData?.(s));
    return { ...super.createPty(opts), write: (d) => writes.push(d), onData: (cb) => { onData = cb; return { dispose() {} }; } };
  }
}
const busy = {};
const firstPrompt = {};
const stalled = []; // session ids the host has said a held turn about
const host = new Host({
  onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onBusy(id, b) { (busy[id] ??= []).push(b); },
  onHeldTurnStalled(id) { stalled.push(id); },
  onFirstPrompt(id, e) { (firstPrompt[id] ??= []).push(e); },
});
/** Ids the host told the first-prompt bookkeeping were confirmed, per session. */
const credited = (id) => (firstPrompt[id] ?? []).filter((e) => e.type === "confirmed").flatMap((e) => e.logicalIds);

const ids = [];
function spawn(id, extra = {}) {
  ids.push(id);
  host.spawn({
    sessionId: id, cwd: tmpHome,
    permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 }, sessionEnv: {}, ...extra,
  });
  return { writes: fakes.get(id), live: host.live.get(id) };
}
const hook = (id, name, extra = {}) => host.deliverHook(id, { hook_event_name: name, ...extra });
function spawnReady(id, extra) { const s = spawn(id, extra); hook(id, "SessionStart"); return s; }
const type = (id, keys) => { for (const k of keys) host.writeStdin(id, k); };
/** Paste bodies Loom wrote that carry `text` (the human's own keys are single characters here). */
const bodies = (writes, text) => writes.filter((w) => w.includes(text)).length;
const enters = (writes) => writes.filter((w) => w === ENTER).length;
const until = (fn, label) => waitUntil(fn, { timeoutMs: 15_000, intervalMs: 5, label });
/** Wait for the Enter of a turn written now on another session. It is timed like every first Enter and was
 *  scheduled later, so an Enter still owed to an earlier turn has been written by the time it shows. */
let sentinels = 0;
async function laterEnter() {
  const { writes } = spawnReady(`later-${++sentinels}`);
  host.enqueueStdin(`later-${sentinels}`, "LATER");
  await until(() => enters(writes) === 1, "a later Enter");
  confirm(`later-${sentinels}`, "LATER");
}
/** A session parked on a usage cap that killed `text`. */
function park(live, text) { live.rateLimited = true; live.rateLimitKilledTurn = true; live.lastPrompt = text; }
/** Confirm whatever turn is outstanding, so no retry timer outlives a row. */
function confirm(id, prompt) { hook(id, "UserPromptSubmit", prompt === undefined ? {} : { prompt }); }

/** Each row runs on its own, so one that times out does not hide the rows after it. */
async function row(name, fn) {
  try { await fn(); } catch (err) { check(`(${name}) threw: ${err?.message ?? err}`, false); }
}

try {
  await row("1", async () => { // (1) a usage-limit replay over a half-typed `!git ` draft
    const id = "replay", { writes, live } = spawnReady(id);
    park(live, "REPLAY-ONE");
    type(id, "!git ");
    const gen = live.submitGeneration;
    check("(1) the lift still reports a lift", host.resumeAfterRateLimit(id) === true);
    check("(1) nothing of the replay is written, and no Enter", bodies(writes, "REPLAY-ONE") === 0 && enters(writes) === 0);
    check("(1) a held turn leaves no generation behind and no busy", live.submitGeneration === gen && live.busy === false);
    check("(1) the replay waits in the queue", host.getPendingEntries(id).map((e) => e.text).join() === "REPLAY-ONE");
    check("(1) the owner sees why", host.getDrainBlock(id) === "human-draft");
    type(id, BACKSPACE.repeat(5));
    check("(1) deleting the draft writes the replay once, at once", bodies(writes, "REPLAY-ONE") === 1);
    await until(() => enters(writes) === 1, "(1) the replay's Enter");
    confirm(id);
  });

  await row("2", async () => { // (2) a held replay goes out alone and first, in both drain branches
    for (const kind of ["agent", "warning"]) {
      const id = `alone-${kind}`, { writes, live } = spawnReady(id);
      park(live, "REPLAY-ALONE");
      live.lastPromptKind = kind;
      live.lastPromptSenderId = "sender-1";
      host.enqueueStdin(id, "QUEUED-DURING-PARK", "system", undefined, undefined, kind, undefined, undefined, undefined, "sender-1");
      type(id, "a");
      host.resumeAfterRateLimit(id);
      type(id, BACKSPACE);
      check(`(2/${kind}) the replay is written`, bodies(writes, "REPLAY-ALONE") === 1);
      check(`(2/${kind}) alone: what queued during the park is not joined to it`, bodies(writes, "QUEUED-DURING-PARK") === 0);
      check(`(2/${kind}) and that one still waits`, host.getPendingEntries(id).map((e) => e.text).join() === "QUEUED-DURING-PARK");
      confirm(id);
    }
  });

  await row("3", async () => { // (3) a kickoff with a draft already typed
    const id = "kickoff", { writes, live } = spawn(id, { startupPrompt: "KICKOFF-TEXT", role: "worker" });
    type(id, "!git ");
    hook(id, "SessionStart");
    await until(() => host.getPendingEntries(id).length === 1, "(3) the kickoff is queued");
    check("(3) nothing of the kickoff is written", bodies(writes, "KICKOFF-TEXT") === 0 && enters(writes) === 0);
    check("(3) the spawn's busy is cleared at once, so the block reads as the draft", live.busy === false && host.getDrainBlock(id) === "human-draft");
    park(live, "KICKOFF-TEXT");
    host.resumeAfterRateLimit(id);
    check("(3) a lift while it waits adds no second copy", host.getPendingEntries(id).length === 1);
    host.enqueueStdin(id, "LATER-REPORT");
    type(id, BACKSPACE.repeat(5));
    check("(3) the kickoff goes out first, without the later report", bodies(writes, "KICKOFF-TEXT") === 1 && bodies(writes, "LATER-REPORT") === 0);
    await until(() => enters(writes) === 1, "(3) the kickoff's Enter");
    confirm(id);
  });

  await row("4", async () => { // (4) the draft is SENT, not deleted
    const id = "sent", { writes, live } = spawnReady(id);
    park(live, "REPLAY-SENT");
    type(id, "hello");
    host.resumeAfterRateLimit(id);
    type(id, ENTER);
    check("(4) the person's Enter alone releases nothing", bodies(writes, "REPLAY-SENT") === 0);
    confirm(id, "hello");
    check("(4) nothing while their turn runs", bodies(writes, "REPLAY-SENT") === 0);
    hook(id, "Stop");
    await until(() => bodies(writes, "REPLAY-SENT") === 1, "(4) the replay after their turn");
    confirm(id);
    // Looked at again once no copy is left anywhere, the give-up hold included: a second one can no longer come.
    host.reconcile();
    check("(4) once", bodies(writes, "REPLAY-SENT") === 1 && host.getPendingEntries(id).length === 0);
  });

  await row("5", async () => { // (5) Enter just pressed, not yet confirmed by the engine: composer empty, still not ours to write
    const id = "submit-hold", { writes, live } = spawnReady(id);
    type(id, "typed");
    type(id, ENTER);
    check("(5) setup: the composer reads empty and the submit hold is on", live.composerLen === 0 && live.humanSubmitHeldUntil !== null);
    park(live, "REPLAY-SUBMIT-HOLD");
    host.resumeAfterRateLimit(id);
    check("(5) the replay waits out the submit hold", bodies(writes, "REPLAY-SUBMIT-HOLD") === 0 && host.getPendingEntries(id).length === 1);
    confirm(id, "typed");
    hook(id, "Stop");
    await until(() => bodies(writes, "REPLAY-SUBMIT-HOLD") === 1, "(5) the replay after the hooks");
    confirm(id);
  });

  await row("6", async () => { // (6) a second usage limit while the replay is still held
    const id = "second-cap", { writes, live } = spawnReady(id);
    park(live, "REPLAY-TWICE");
    type(id, "a");
    host.resumeAfterRateLimit(id);
    live.rateLimited = true;
    live.rateLimitKilledTurn = true;
    host.resumeAfterRateLimit(id);
    check("(6) still exactly one copy waits", host.getPendingEntries(id).length === 1);
    type(id, BACKSPACE);
    check("(6) and it is written once", bodies(writes, "REPLAY-TWICE") === 1);
    confirm(id);
  });

  await row("7", async () => { // (7) typed after our paste, before the first Enter
    const id = "after-paste", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-AFTER-PASTE");
    check("(7) setup: the body is in the composer", bodies(writes, "TURN-AFTER-PASTE") === 1 && writes.includes(PASTE_END));
    type(id, "!git ");
    await until(() => host.getPendingEntries(id).length === 1, "(7) the ladder gives the text back");
    await laterEnter();
    check("(7) no Enter was ever written", enters(writes) === 0);
    check("(7) it costs no requeue budget and leaves no owner mark",
      (live.pending[0].giveUpRequeues ?? 0) === 0 && live.composerOwnerLineage === null && live.giveUpLineages.size === 0);
    check("(7) with no Enter written it has no place in the positional confirm queue", live.giveUpConfirmQueue.length === 0);
    // The person presses Enter on the composer holding our text AND theirs: the engine reports both.
    type(id, ENTER);
    confirm(id, "TURN-AFTER-PASTE!git ");
    check("(7) a prompt that is not exactly ours does not remove our copy",
      host.getPendingEntries(id).some((e) => e.text === "TURN-AFTER-PASTE"));
    hook(id, "Stop");
    await until(() => { host.reconcile(); return bodies(writes, "TURN-AFTER-PASTE") === 2; }, "(7) delivered again, in full");
    check("(7) the second delivery says it may be a duplicate", writes.some((w) => w.includes("possible-duplicate")));
    confirm(id);
  });

  await row("7b", async () => { // (7b) the same, but the person clears with Ctrl-U and sends nothing
    const id = "cleared", { writes } = spawnReady(id);
    host.enqueueStdin(id, "TURN-CLEARED");
    type(id, "abc");
    await until(() => host.getPendingEntries(id).length === 1, "(7b) the ladder gives the text back");
    type(id, "\x15");
    await until(() => { host.reconcile(); return bodies(writes, "TURN-CLEARED") === 2; }, "(7b) redelivery after the hold");
    await until(() => enters(writes) === 1, "(7b) its Enter, once the composer is free");
    confirm(id);
  });

  await row("7c", async () => { // (7c) a turn that DID start: a late hook reporting exactly our text removes the copy
    const id = "late-hook", { live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-LATE");
    type(id, "a");
    await until(() => host.getPendingEntries(id).length === 1, "(7c) requeued");
    confirm(id, "TURN-LATE");
    check("(7c) the copy is gone", live.pending.length === 0);
  });

  await row("8", async () => { // (8) typed before a RETRY Enter
    const id = "retry", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-RETRY");
    await until(() => enters(writes) === 1, "(8) the first Enter");
    type(id, "!git push");
    await until(() => live.busy === false, "(8) the ladder ends");
    check("(8) no retry Enter lands on the draft", enters(writes) === 1);
    check("(8) the text is kept", host.getPendingEntries(id).length === 1);
    check("(8) a withheld turn takes no positional place, though an Enter was written", live.giveUpConfirmQueue.length === 0);
  });

  await row("9", async () => { // (9) worker_flush on a pane with a draft
    const id = "flush", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-FLUSH");
    type(id, "a");
    const before = writes.length;
    const res = await host.flushComposer(id);
    check("(9) it answers human-draft", res.ok === false && res.reason === "human-draft");
    check("(9) and writes nothing", writes.length === before);
    await until(() => live.busy === false, "(9) the ladder ends");
  });

  await row("10", async () => { // (10) Ctrl-U behind `!` keeps the hold; plain text is freed
    const id = "ctrl-u", { live } = spawnReady(id);
    type(id, "!ls");
    type(id, "\x15");
    check("(10) `!ls` then Ctrl-U: still held", live.composerLen === 1 && live.rawDraftText === "!");
    type(id, BACKSPACE);
    check("(10) one backspace frees it", live.composerLen === 0);
    type(id, "ls");
    type(id, "\x15");
    check("(10, control) plain text then Ctrl-U: freed", live.composerLen === 0);
    check("(10) the same in one chunk", nextComposerLen(0, "!ls\x15") === 1 && nextComposerLen(0, "ls\x15") === 0);
  });

  await row("11", async () => { // (11) what the terminal sends by itself is not typing
    const replies = {
      "OSC colour reply, BEL": "\x1b]11;rgb:0000/0000/0000\x07",
      "OSC colour reply, ST": "\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
      "DCS version reply": "\x1bP>|xterm.js(5.5.0)\x1b\\",
      "APC string": "\x1b_Gi=1;OK\x1b\\",
      "old mouse report": "\x1b[M #!",
      "focus in": "\x1b[I",
      "focus out": "\x1b[O",
      "device attributes": "\x1b[?1;2c",
      "cursor position": "\x1b[12;40R",
      "mode report": "\x1b[?2004;1$y",
      "SGR mouse press": "\x1b[<0;12;40M",
      "SGR mouse release": "\x1b[<0;12;40m",
    };
    for (const [name, reply] of Object.entries(replies)) {
      check(`(11) ${name}: no draft in any tracker`,
        terminalReplyLength(reply, 0) === reply.length
        && nextComposerLen(0, reply) === 0
        && nextRawDraftState("", reply).text === ""
        && nextRawDraftInexact(false, reply) === false);
    }
    check("(11, control) the same letters typed are a draft", nextComposerLen(0, "]11") === 3);
    check("(11, control) an unterminated ESC ] chunk is not swallowed", nextComposerLen(0, "\x1b]hello") > 0);
    check("(11, control) typing after a reply in one chunk still counts", nextComposerLen(0, "\x1b[Ix") === 1);
    const id = "replies", { writes, live } = spawn(id, { startupPrompt: "KICKOFF-REPLIES", role: "worker" });
    for (const reply of Object.values(replies)) host.writeStdin(id, reply);
    check("(11) a viewer's replies leave the composer clean", live.composerLen === 0 && live.rawDraftInexact === false);
    check("(11) and they still reach the terminal", writes.join("").includes(replies["OSC colour reply, BEL"]));
    hook(id, "SessionStart");
    await until(() => bodies(writes, "KICKOFF-REPLIES") === 1, "(11) the kickoff is not held");
    confirm(id);
  });

  await row("12", async () => { // (12) a session nobody looks at: the bytes are as they were
    for (const role of ["worker", "manager"]) {
      const id = `unwatched-${role}`, { writes } = spawn(id, { startupPrompt: `KICKOFF-${role}`, role });
      hook(id, "SessionStart");
      await until(() => enters(writes) === 1, `(12/${role}) kickoff delivered`);
      check(`(12/${role}) paste, body, paste end, Enter and nothing else`,
        JSON.stringify(writes) === JSON.stringify([PASTE_START, `KICKOFF-${role}`, PASTE_END, ENTER]));
      confirm(id);
    }
    const id = "unwatched-resume", { writes } = spawnReady(id, { resumeId: "11111111-2222-3333-4444-555555555555" });
    check("(12/resume) a resume writes nothing of its own", writes.length === 0);
    host.enqueueStdin(id, "CONTINUE-NOTE");
    await until(() => enters(writes) === 1, "(12/resume) note delivered");
    check("(12/resume) its note: paste, body, paste end, Enter and nothing else",
      JSON.stringify(writes) === JSON.stringify([PASTE_START, "CONTINUE-NOTE", PASTE_END, ENTER]));
    confirm(id);
  });

  await row("13", async () => { // (13) a turn with no origin whose body a modal refuses: kept once, not twice
    // A dialog that was just dismissed and is still settling: the chokepoint drops the paste of a submit made now.
    const settling = "\x1b[2J\x1b[H\n" + "─".repeat(120) + "\n❯ \n" + "─".repeat(120) + "\n  [Opus 5.5] 📁 loom | 🌿 main";
    for (const withheld of [true, false]) {
      const tag = withheld ? "13/withheld" : "13/control";
      const text = withheld ? "NO-ORIGIN-HELD" : "NO-ORIGIN-SENT";
      const id = `modal-${withheld ? "draft" : "free"}`, { writes, live } = spawnReady(id, { role: "manager" }); // only a role'd session is watched for modals
      feeds.get(id)(REAL_FIRST_SCREEN_RAW);
      feeds.get(id)(settling);
      host.submit(id, text); // no origin, as a replay whose turn kept none
      check(`(${tag}) setup: the body is refused`, bodies(writes, text) === 0 && live.modalBodyRefusedGen === live.submitGeneration);
      if (withheld) {
        // One chunk that sends a line: no draft is left, the submit hold withholds the first Enter, and the ladder
        // runs on to the refused-body branch.
        host.writeStdin(id, "a\r");
        await until(() => live.pending.length > 0, `(${tag}) the text is kept`);
        check(`(${tag}) one copy waits`, host.getPendingEntries(id).filter((e) => e.text === text).length === 1);
        confirm(id); // no prompt: reporting "a" here would raise a mismatch notice that is delivered first
        hook(id, "Stop");
      }
      await until(() => { host.reconcile(); return bodies(writes, text) === 1; }, `(${tag}) delivered`);
      confirm(id);
      hook(id, "Stop");
      host.reconcile();
      check(`(${tag}) delivered exactly once, nothing left over`, bodies(writes, text) === 1 && live.pending.length === 0);
    }
  });
  await row("14", async () => { // (14) an origin-less withheld turn comes back framed and held, and a late hook removes it
    for (const late of [false, true]) {
      const tag = late ? "14/late-hook" : "14/redelivered";
      const id = `noorigin-${late ? "late" : "plain"}`, { writes, live } = spawnReady(id);
      host.submit(id, "NO-ORIGIN-FRAMED");
      type(id, "a");
      await until(() => live.pending.length === 1, `(${tag}) the text is kept`);
      const [kept] = live.pending;
      check(`(${tag}) it is a give-up copy, held`, kept.giveUpGen !== undefined && kept.giveUpHeldUntil > 0);
      if (late) {
        confirm(id, "NO-ORIGIN-FRAMED");
        check(`(${tag}) the hook that reports it removes the copy`, live.pending.length === 0);
        continue;
      }
      type(id, BACKSPACE);
      await until(() => { host.reconcile(); return bodies(writes, "NO-ORIGIN-FRAMED") === 2; }, `(${tag}) delivered again`);
      check(`(${tag}) framed`, writes.filter((w) => w.includes("NO-ORIGIN-FRAMED"))[1].includes("possible-duplicate"));
      confirm(id);
    }
  });

  await row("15", async () => { // (15) a second limit after the held replay was redelivered framed and withheld again
    const id = "framed-cap", { writes, live } = spawnReady(id);
    park(live, "REPLAY-FRAMED");
    type(id, "a");
    host.resumeAfterRateLimit(id);
    type(id, BACKSPACE);
    check("(15) setup: the replay is written", bodies(writes, "REPLAY-FRAMED") === 1);
    type(id, "a"); // before its Enter: withheld, given back
    await until(() => live.pending.length === 1 && live.busy === false, "(15) given back");
    type(id, BACKSPACE);
    await until(() => { host.reconcile(); return bodies(writes, "REPLAY-FRAMED") === 2; }, "(15) redelivered framed");
    type(id, "a");
    await until(() => live.pending.length === 1 && live.busy === false, "(15) given back again");
    live.rateLimited = true;
    live.rateLimitKilledTurn = true;
    host.resumeAfterRateLimit(id);
    check("(15) still exactly one copy waits", host.getPendingEntries(id).length === 1);
    type(id, BACKSPACE);
    await until(() => { host.reconcile(); return bodies(writes, "REPLAY-FRAMED") === 3; }, "(15) the third write");
    confirm(id);
  });

  await row("16", async () => { // (16) a kickoff held by one key pressed before SessionStart is said once per hold
    const MIN = 60_000;
    const id = "stalled", { live } = spawn(id, { startupPrompt: "KICKOFF-STALLED", role: "worker" });
    const said = () => stalled.filter((s) => s === id).length;
    type(id, "1");
    hook(id, "SessionStart");
    await until(() => host.getPendingEntries(id).length === 1, "(16) held");
    live.humanDraftBlockedSince = Date.now() - 4 * MIN;
    host.reconcile();
    check("(16) not before the limit", said() === 0);
    live.humanDraftBlockedSince = Date.now() - 6 * MIN;
    host.reconcile();
    check("(16) told after the limit", said() === 1);
    host.reconcile();
    check("(16) not twice for one hold", said() === 1);
    type(id, BACKSPACE);
    await until(() => live.enterConfirmed === false && live.submitGeneration === 1, "(16) written once the draft is gone");
    // Each confirm here reports the text, as the engine does: one that reports nothing before our Enter leaves the
    // turn unsent in the host's eyes, and the next key would give it back.
    confirm(id, live.lastPrompt);
    hook(id, "Stop");

    park(live, "REPLAY-STALLED"); // a new hold, a limit replay this time
    type(id, "1");
    host.resumeAfterRateLimit(id);
    live.humanDraftBlockedSince = Date.now() - 7 * MIN;
    host.reconcile();
    check("(16) a new hold is told anew", said() === 2);
    type(id, BACKSPACE);
    confirm(id, live.lastPrompt);
    hook(id, "Stop");

    host.enqueueStdin(id, "PLAIN-REPORT"); // a held worker_message is not told
    confirm(id, live.lastPrompt);
    hook(id, "Stop");
    type(id, "1");
    host.enqueueStdin(id, "HELD-REPORT");
    host.reconcile();
    live.humanDraftBlockedSince = Date.now() - 8 * MIN;
    host.reconcile();
    check("(16) a held ordinary message is not told", said() === 2);
    type(id, BACKSPACE);
    confirm(id);

    const other = "stalled-cleared", o = spawn(other, { startupPrompt: "KICKOFF-CLEARED", role: "worker" });
    type(other, "1");
    hook(other, "SessionStart");
    await until(() => host.getPendingEntries(other).length === 1, "(16) held");
    o.live.humanDraftBlockedSince = Date.now() - 4 * MIN;
    type(other, BACKSPACE);
    host.reconcile();
    check("(16) cleared in time: never told", stalled.filter((s) => s === other).length === 0);
    confirm(other);
  });
  await row("17", async () => { // (17) before the first Enter: Ctrl-U, an own line, Enter, its hook
    for (const kickoff of [false, true]) {
      const tag = kickoff ? "17/kickoff" : "17/turn", text = kickoff ? "KICKOFF-OWNLINE" : "TURN-OWNLINE";
      const id = kickoff ? "own-kickoff" : "own-turn";
      let s;
      if (kickoff) {
        s = spawn(id, { startupPrompt: text, role: "worker" });
        hook(id, "SessionStart");
        await until(() => bodies(s.writes, text) === 1, `(${tag}) pasted`);
      } else {
        s = spawnReady(id);
        host.enqueueStdin(id, text);
      }
      const { writes, live } = s;
      type(id, "abc");
      type(id, "\x15");
      type(id, "own line");
      type(id, ENTER);
      confirm(id, "own line");
      check(`(${tag}) our text is kept, once`, host.getPendingEntries(id).filter((e) => e.text === text).length === 1);
      check(`(${tag}) not booked as taken`, credited(id).length === 0);
      check(`(${tag}) no place in the positional queue, no Enter but the person's`, live.giveUpConfirmQueue.length === 0 && enters(writes) === 1);
      check(`(${tag}) the person's line is theirs`, host.getActiveTurnOwnerText(id) === "own line");
      hook(id, "Stop");
      await until(() => { host.reconcile(); return bodies(writes, text) === 2; }, `(${tag}) delivered again`);
      check(`(${tag}) framed`, writes.filter((w) => w.includes(text))[1].includes("possible-duplicate"));
      confirm(id);
    }
  });

  await row("18", async () => { // (18) a task notification between the paste and the first Enter
    const id = "notify", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-NOTIFY");
    type(id, "a");
    confirm(id, "<task-notification>done</task-notification>");
    check("(18) kept, not booked", host.getPendingEntries(id).length === 1 && credited(id).length === 0);
    await laterEnter();
    check("(18) no Enter", enters(writes) === 0);
  });

  await row("19", async () => { // (19) the body is still being written in chunks when the draft appears
    const id = "chunked", { writes, live } = spawnReady(id);
    const text = "L".repeat(5000);
    host.enqueueStdin(id, text);
    check("(19) setup: the paste is still being written", !writes.includes(PASTE_END));
    type(id, "a");
    host.enqueueStdin(id, "SECOND-BODY");
    type(id, BACKSPACE);
    host.reconcile();
    check("(19) nothing else starts between its chunks", bodies(writes, "SECOND-BODY") === 0 && writes.filter((w) => w === PASTE_START).length === 1);
    await until(() => writes.includes(PASTE_END), "(19) the paste is closed");
    await laterEnter();
    check("(19) whole body written, and no Enter", writes.join("").replaceAll("a", "").replaceAll(BACKSPACE, "").includes(text) && enters(writes) === 0);
    await until(() => live.busy === false || writes.filter((w) => w === PASTE_START).length === 2, "(19) released");
    check("(19) the second body came after the first one's end", writes.indexOf(PASTE_START, 1) === -1 || writes.indexOf(PASTE_START, 1) > writes.indexOf(PASTE_END));
  });

  await row("20", async () => { // (20) typed and deleted again while the paste settles: our Enter does not follow
    const id = "gone", { writes } = spawnReady(id);
    host.enqueueStdin(id, "TURN-GONE");
    type(id, "a");
    type(id, BACKSPACE);
    check("(20) not written again before its give-up hold", bodies(writes, "TURN-GONE") === 1);
    await until(() => { host.reconcile(); return bodies(writes, "TURN-GONE") === 2; }, "(20) redelivered");
    await until(() => enters(writes) === 1, "(20) its Enter");
    check("(20) the only Enter is the redelivery's", writes.indexOf(ENTER) > writes.findLastIndex((w) => w.includes("TURN-GONE")));
    confirm(id);
  });

  await row("21", async () => { // (21) the draft appears during the clearing burst: no body is pasted onto it
    const id = "burst", { writes, live } = spawnReady(id);
    live.composerDirtyLen = 5000;
    host.enqueueStdin(id, "TURN-BURST");
    type(id, "a");
    await until(() => live.busy === false, "(21) the burst ends");
    check("(21) the body is not written, the burst stopped short", bodies(writes, "TURN-BURST") === 0
      && writes.filter((w) => w.startsWith(BACKSPACE)).join("").length < 5000);
    check("(21) kept", host.getPendingEntries(id).length === 1);
  });

  await row("22", async () => { // (22) Enter alone before our first Enter: our text goes once
    const id = "bare-enter", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-BARE");
    type(id, ENTER);
    confirm(id, "TURN-BARE");
    check("(22) once, nothing kept", bodies(writes, "TURN-BARE") === 1 && live.pending.length === 0);
  });

  await row("23", async () => { // (23) two keys, then a flush or a stop: given back once, and nothing returns
    for (const how of ["flush", "stop"]) {
      const id = `once-${how}`, { writes, live } = spawnReady(id);
      host.enqueueStdin(id, "TURN-ONCE");
      type(id, "a");
      type(id, "b");
      check(`(23/${how}) one copy, no budget used`, live.pending.length === 1 && (live.pending[0].giveUpRequeues ?? 0) === 0);
      if (how === "flush") {
        host.flushPending(id);
        type(id, "\x15");
        host.reconcile();
        check("(23/flush) a redirect's flush is final", live.pending.length === 0 && bodies(writes, "TURN-ONCE") === 1);
      } else {
        host.stop(id, "graceful");
        check("(23/stop) a stop is final", live.pending.length === 0 && bodies(writes, "TURN-ONCE") === 1);
      }
    }
  });
  await row("24", async () => { // (24) a notification's turn starts before our Enter, then a key
    const id = "busy-hook", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-UNDER");
    confirm(id, "<task-notification>done</task-notification>");
    type(id, "a");
    check("(24) our text is kept and the running turn stays busy", host.getPendingEntries(id).length === 1 && live.busy === true);
    host.enqueueStdin(id, "NEXT-UNDER");
    type(id, BACKSPACE);
    host.reconcile();
    check("(24) nothing is written into the running turn", writes.filter((w) => w === PASTE_START).length === 1);
    hook(id, "Stop");
    await until(() => { host.reconcile(); return writes.filter((w) => w === PASTE_START).length === 2; }, "(24) drained");
    host.reconcile();
    check("(24) after its Stop the queue drains once", writes.filter((w) => w === PASTE_START).length === 2 && live.busy === true);
  });

  await row("25", async () => { // (25) the same, the hook landing while a given-back body is still being written
    const id = "busy-burst", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "M".repeat(5000));
    type(id, "a");
    check("(25) setup: the paste is still being written", !writes.includes(PASTE_END));
    confirm(id, "<task-notification>done</task-notification>");
    await until(() => writes.includes(PASTE_END), "(25) the paste is closed");
    check("(25) the hook's turn stays busy past the burst's end", live.busy === true);
    host.enqueueStdin(id, "NEXT-BURST");
    type(id, BACKSPACE);
    host.reconcile();
    check("(25) nothing is written into the running turn", bodies(writes, "NEXT-BURST") === 0);
  });

  await row("26", async () => { // (26) an interrupted turn's body ends inside the next one's
    const id = "two-bursts", { writes, live } = spawnReady(id);
    host.enqueueStdin(id, "A".repeat(3000));
    live.submitGeneration++; // what a redirect's interrupt does to the old chain
    live.busy = false;
    host.enqueueStdin(id, "B".repeat(20000));
    await until(() => writes.includes(PASTE_END), "(26) the first body ends");
    type(id, "a");
    check("(26) setup: the second body is still being written", writes.filter((w) => w === PASTE_END).length === 1);
    check("(26) it stays busy until its own end", live.busy === true);
  });

  await row("27", async () => { // (27) Enter alone sends our text, its hook says so, then a key during that turn
    const id = "own-enter", { live } = spawnReady(id);
    host.enqueueStdin(id, "TURN-SENT");
    type(id, ENTER);
    confirm(id, "TURN-SENT");
    type(id, "a");
    check("(27) nothing is given back and the turn stays busy", live.pending.length === 0 && live.busy === true);
  });
  /** A turn whose first Enter is written and swallowed, and whose retry is withheld for a key. */
  async function withheldRetry(id, text, { kickoff = false, noOrigin = false, before } = {}) {
    let s;
    if (kickoff) { s = spawn(id, { startupPrompt: text, role: "worker" }); hook(id, "SessionStart"); }
    else { s = spawnReady(id); before?.(); if (noOrigin) host.submit(id, text); else host.enqueueStdin(id, text); }
    await until(() => enters(s.writes) === 1, `${id}: the first Enter`);
    type(id, "abc");
    await until(() => s.live.enterWithheldGen === s.live.submitGeneration, `${id}: a retry is withheld`);
    return s;
  }
  const copies = (id, text) => host.getPendingEntries(id).filter((e) => e.text === text).length;
  /** The person empties their line and sends another one. */
  function sendOwn(id, line, { pasted = false } = {}) {
    type(id, "\x15");
    if (pasted) host.writeStdin(id, `${PASTE_START}${line}${PASTE_END}`); else type(id, line);
    type(id, ENTER);
    confirm(id, line);
  }

  await row("28", async () => { // (28) a retry is withheld, then Ctrl-U, an own line, Enter, its hook
    for (const kickoff of [false, true]) {
      const tag = kickoff ? "28/kickoff" : "28/turn", text = kickoff ? "KICKOFF-RETRY-OWN" : "TURN-RETRY-OWN";
      const id = kickoff ? "retry-own-k" : "retry-own-t", { writes, live } = await withheldRetry(id, text, { kickoff });
      sendOwn(id, "own line");
      check(`(${tag}) our text is kept, once`, copies(id, text) === 1);
      check(`(${tag}) not booked as taken`, credited(id).length === 0);
      check(`(${tag}) no place in the positional queue`, live.giveUpConfirmQueue.length === 0);
      check(`(${tag}) the person's line is theirs`, host.getActiveTurnOwnerText(id) === "own line");
      hook(id, "Stop");
      await until(() => { host.reconcile(); return bodies(writes, text) === 2; }, `(${tag}) delivered again`);
      check(`(${tag}) framed`, writes.filter((w) => w.includes(text))[1].includes("possible-duplicate"));
      confirm(id);
    }
  });

  await row("29", async () => { // (29) the same, the own line pasted: there is nothing to reconstruct it from
    const id = "retry-pasted", text = "TURN-RETRY-PASTED", { live } = await withheldRetry(id, text);
    sendOwn(id, "pasted own", { pasted: true });
    check("(29) our text is kept, once, and not booked", copies(id, text) === 1 && credited(id).length === 0 && live.giveUpConfirmQueue.length === 0);
  });

  await row("30", async () => { // (30) a task notification during the withheld ladder, then Ctrl-U
    const id = "retry-notify", text = "TURN-RETRY-NOTIFY", { live } = await withheldRetry(id, text);
    confirm(id, "<task-notification>done</task-notification>");
    check("(30) kept, not booked, the notification's turn is busy", copies(id, text) === 1 && credited(id).length === 0 && live.busy === true);
    type(id, "\x15");
    check("(30) still there once the box is empty", copies(id, text) === 1);
  });

  await row("31", async () => { // (31) the ladder ends first, then a pasted own line
    const id = "retry-ended", text = "TURN-RETRY-ENDED", { live } = await withheldRetry(id, text);
    await until(() => host.getPendingEntries(id).length === 1, "(31) the ladder gives the text back");
    check("(31) no place in the positional queue, also after a written Enter", live.giveUpConfirmQueue.length === 0);
    sendOwn(id, "pasted own", { pasted: true });
    check("(31) the own line removes nothing and queues no second copy", host.getPendingEntries(id).length === 1 && copies(id, text) === 1);
  });

  await row("32", async () => { // (32, controls) our own hook, late; and Enter on both texts at once
    const late = "retry-late", { live } = await withheldRetry(late, "TURN-RETRY-LATE");
    confirm(late, "TURN-RETRY-LATE");
    check("(32/late) confirmed, not queued again", live.pending.length === 0 && credited(late).length === 1);
    const both = "retry-both", long = `TURN-RETRY-BOTH ${"x".repeat(70)}`, b = await withheldRetry(both, long);
    type(both, ENTER);
    confirm(both, `${long}abc`);
    check("(32/both) a long text reported with their keys behind it is ours, no copy", b.live.pending.length === 0 && credited(both).length === 1);
  });

  await row("33", async () => { // (33) a short text found inside the person's line by chance
    const id = "retry-short", { live } = await withheldRetry(id, "continue");
    sendOwn(id, "please continue");
    check("(33) kept and not booked", copies(id, "continue") === 1 && credited(id).length === 0 && live.giveUpConfirmQueue.length === 0);
  });

  await row("34", async () => { // (34) a Stop with no prompt hook, the retry withheld
    for (const [name, extra] of [["Stop", {}], ["StopFailure", { error: "server_error" }]]) {
      const id = `retry-${name}`, text = `TURN-RETRY-${name}`;
      let ticked = 0;
      const { writes, live } = await withheldRetry(id, text, { before: () => host.enqueueStdin(id, `FYI-${name}`, "system", () => ticked++, undefined, "warning", "fyi", undefined, undefined, undefined, { fyi: true }) });
      check(`(34/${name}) setup: the FYI rides the turn`, writes.some((w) => w.includes(`FYI-${name}`)) && ticked === 0);
      hook(id, name, extra);
      check(`(34/${name}) our text is kept, once, and the FYI not ticked`, copies(id, text) === 1 && ticked === 0 && live.busy === false);
      type(id, "\x15");
      await until(() => { host.reconcile(); return bodies(writes, text) === 2; }, `(34/${name}) delivered again`);
      confirm(id);
    }
  });

  await row("35", async () => { // (35) the Stop is a usage limit: the copy is queued AND the text is lastPrompt
    for (const noOrigin of [false, true]) {
      const tag = noOrigin ? "35/no-origin" : "35/turn", text = `TURN-CAP-${noOrigin ? "BARE" : "QUEUED"}`;
      const id = `retry-cap-${noOrigin ? "b" : "q"}`, { writes, live } = await withheldRetry(id, text, { noOrigin });
      hook(id, "StopFailure", { error: "rate_limit", error_details: "cooldown" });
      check(`(${tag}) parked, one copy`, live.rateLimited === true && copies(id, text) === 1);
      host.resumeAfterRateLimit(id);
      check(`(${tag}) the lift adds none`, copies(id, text) === 1);
      type(id, "\x15");
      await until(() => { host.reconcile(); return bodies(writes, text) === 2; }, `(${tag}) delivered again`);
      confirm(id);
      host.reconcile();
      check(`(${tag}) written once more, nothing left`, bodies(writes, text) === 2 && live.pending.length === 0);
    }
  });

  await row("36", async () => { // (36) a usage limit on a withheld retry of a JOINED turn: the head cannot drain while parked
    const id = "retry-cap-joined", { writes, live } = spawnReady(id);
    host.submit(id, "TURN-BEFORE");
    await until(() => enters(writes) === 1, "(36) the first turn's Enter");
    confirm(id, "TURN-BEFORE");
    host.enqueueStdin(id, "JOIN-HEAD");
    host.enqueueStdin(id, "JOIN-TAIL");
    hook(id, "Stop");
    await until(() => enters(writes) === 2, "(36) the joined turn's first Enter");
    check("(36) setup: one write carries both", writes.some((w) => w.includes("JOIN-HEAD") && w.includes("JOIN-TAIL")));
    type(id, "abc");
    await until(() => live.enterWithheldGen === live.submitGeneration, "(36) a retry is withheld");
    hook(id, "StopFailure", { error: "rate_limit", error_details: "cooldown" });
    type(id, "\x15");
    host.reconcile();
    check("(36) parked with the box empty: both still queued", live.rateLimited === true && copies(id, "JOIN-HEAD") === 1 && copies(id, "JOIN-TAIL") === 1);
    host.resumeAfterRateLimit(id);
    for (const text of ["JOIN-HEAD", "JOIN-TAIL"]) {
      await until(() => { host.reconcile(); return bodies(writes, text) === 2; }, `(36) ${text} delivered again`);
      confirm(id);
      hook(id, "Stop");
    }
    host.reconcile();
    check("(36) each written once more, nothing left", bodies(writes, "JOIN-HEAD") === 2 && bodies(writes, "JOIN-TAIL") === 2 && live.pending.length === 0);
  });

  await row("37", async () => { // (37) a task notification that QUOTES a long text is not that turn
    const id = "retry-quoted", text = `TURN-RETRY-QUOTED ${"q".repeat(70)}`, { live } = await withheldRetry(id, text);
    confirm(id, `<task-notification>the agent was told: ${text}</task-notification>`);
    check("(37) kept and not booked, though the notification quotes it", copies(id, text) === 1 && credited(id).length === 0);
    type(id, "\x15");
    check("(37) still there once the box is empty", copies(id, text) === 1);
  });

  await row("38", async () => { // (38) a take-back with no draft there starts no "held behind a draft" clock
    const id = "retry-clock", { live } = await withheldRetry(id, "KICKOFF-RETRY-CLOCK", { kickoff: true });
    sendOwn(id, "own line");
    check("(38) setup: taken back, their turn runs", copies(id, "KICKOFF-RETRY-CLOCK") === 1 && live.busy === true);
    check("(38) the box is empty: no clock", live.humanDraftBlockedSince == null);
    type(id, "n");
    if (live.humanDraftBlockedSince != null) live.humanDraftBlockedSince = Date.now() - 6 * 60_000;
    host.reconcile();
    check("(38) a key during their turn says nothing yet", stalled.filter((s) => s === id).length === 0);
  });
} finally {
  for (const id of ids) { try { host.stop(id, "hard"); } catch { /* ignore */ } }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS — no turn and no Enter is written onto a person's terminal draft." : `\n❌ ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
