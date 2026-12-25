import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A manager's (or Platform Lead's) lost kickoff never goes silent for good because its transcript could not be
// read at the check after the confirm window (card 7080d68c): it is recorded as `deferred` and asked again,
// and dropped only on a transcript that WAS read and holds no turn. "Cannot be read" is a folder in the
// transcript's place; the timers are mocked.
//
// Run: 1) build (shared + daemon), 2) node packages/daemon/test/manager-kickoff-unread-transcript.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

useOwnLoomHome("kickoff-unread-home-");
// @decision a92a0913 — `claudeConfigHome()` reads this ahead of the home folder: never the owner's transcripts.
const configDir = mkdtempManaged("kickoff-unread-claude-");
process.env.HOME = configDir;
process.env.USERPROFILE = configDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { withinKickoffConfirmWindow } = await import("../dist/pty/host.js");

let failed = 0;
async function scenario(name, fn) {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  let problem;
  try { await fn(); } catch (e) { problem = e; }
  finally { mock.timers.reset(); Object.assign(console, { log, warn, error }); }
  if (!problem) return console.log(`ok   ${name}`);
  failed++;
  console.log(`FAIL ${name}\n     ${String(problem?.stack ?? problem).split("\n").slice(0, 6).join("\n     ")}`);
}

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p", name: "p", repoPath: os.tmpdir(), vaultPath: os.tmpdir(), config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "t", startupPrompt: "", position: 0 });
const cwd = mkdtempManaged("kickoff-unread-cwd-");
const HOUR = 3_600_000;

/** A manager-like session whose transcript is a folder: there, and unreadable. */
function setup(id, { role = "manager", withinWindow = false } = {}) {
  const eng = `eng-${id}`;
  db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId: eng, title: null, cwd, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role, parentSessionId: null, taskId: null, worktreePath: null, branch: null });
  const file = engineTranscriptPath(cwd, eng);
  assert.ok(file.startsWith(configDir), file);
  fs.mkdirSync(file, { recursive: true });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const liveStartedAt = withinWindow ? Date.now() - 1_000 : null;
  const pty = { hasFirstTurnStarted: () => false, liveStartedAt: () => liveStartedAt, getComposerDirtyLen: () => undefined, isAlive: () => true, isLiveAndPreBoot: () => false, enqueueStdin: () => ({ delivered: true }), getPendingEntries: () => [], stop() {} };
  const sessions = new SessionService(db, pty, new OrchestrationControl());
  assert.equal(withinKickoffConfirmWindow(pty, id, 0) !== null, withinWindow);
  const of = (kind) => db.listEventsForWorker(id).filter((e) => e.kind === kind);
  return {
    exhaust: () => sessions.handleKickoffGiveUpExhausted(id, `msg-${id}`, `root-${id}`, "kickoff"),
    dropped: () => of("manager_kickoff_dropped").length,
    deferred: () => of("session_message_gave_up").filter((e) => e.detail?.outcome === "deferred").length,
    becomesReadable: (content) => { fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, content); },
  };
}
const turn = JSON.stringify({ type: "user", message: { content: "the kickoff" } }) + "\n";

for (const [role, withinWindow] of [["manager", false], ["platform", false], ["manager", true]]) {
  const when = withinWindow ? "at the window's end" : "with the window already over";
  await scenario(`${role}, unread ${when}: deferred, asked again, dropped once it reads empty`, () => {
    const s = setup(`${role}-${withinWindow}-lost`, { role, withinWindow });
    s.exhaust();
    assert.deepEqual([s.deferred(), s.dropped()], [1, 0]);
    for (let i = 0; i < 5; i++) mock.timers.tick(HOUR); // still unreadable: never announced, never given up
    assert.deepEqual([s.deferred(), s.dropped()], [1, 0]);
    s.becomesReadable("");
    mock.timers.tick(HOUR);
    mock.timers.tick(HOUR);
    assert.deepEqual([s.deferred(), s.dropped()], [1, 1]);
  });
  await scenario(`${role}, unread ${when}: a kickoff that did arrive is never announced`, () => {
    const s = setup(`${role}-${withinWindow}-arrived`, { role, withinWindow });
    s.exhaust();
    mock.timers.tick(HOUR);
    s.becomesReadable(turn);
    mock.timers.tick(HOUR);
    s.becomesReadable(""); // nothing is left asking
    mock.timers.tick(HOUR);
    assert.equal(s.dropped(), 0);
  });
}

// The re-check runs in a timer: a throw there that nothing catches ends the daemon. A busy database is asked
// again later. The mocked `tick` throws what a timer's callback throws, so an uncaught one fails the row.
for (const call of ["getSession", "appendEvent"]) {
  await scenario(`a busy database in ${call} at the re-check: logged, asked again, announced once`, () => {
    const s = setup(`busy-${call}`);
    s.exhaust();
    s.becomesReadable("");
    const real = db[call];
    let thrown = 0;
    db[call] = (...a) => { if (thrown++ === 0) throw new Error("SQLITE_BUSY"); return real.apply(db, a); };
    try {
      mock.timers.tick(HOUR);
      assert.equal(thrown > 0, true);
      mock.timers.tick(HOUR);
      mock.timers.tick(HOUR);
    } finally { db[call] = real; }
    assert.equal(s.dropped(), 1);
  });
}

db.close();
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
await finishAndExit(failed === 0 ? 0 : 1);
