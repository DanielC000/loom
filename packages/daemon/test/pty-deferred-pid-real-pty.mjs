// REAL-pty smoke (win32 only) for node-pty >= 1.2's deferred ConPTY connect (`pty.pid` is 0 right after
// spawn()). A real node-pty + real OS child (the fake-claude-cli fixture substituted via LOOM_CLAUDE_BIN — NO
// real claude/codex engine is ever launched) driven through the real, unsubclassed PtyHost:
//   R1 start: getPid() is undefined at once (never 0), a real pid appears once the child boots, and that
//      pid is a live process
//   R2 type: bytes written through writeStdin reach the child (the fixture records them in a file)
//   R3 graceful stop: the child exits, intended, and its pid is gone
//   R4 resume (same session id respawned) then HARD stop: exits, pid gone
//   R5 stop BEFORE the pid is known (hard stop in the same tick as spawn): the exit still arrives and the
//      pid (if the deferred kill ever launched one) is gone — no orphan
//   R6 a launch failure (LOOM_CLAUDE_BIN names a file that does not exist) is observed — synchronously or as
//      an async exit flagged spawnFailed — never a silent live entry
//
// SAFETY: hermetic LOOM_HOME + sandbox HOME; only the pids this file's own host spawned are probed (signal 0,
// never a kill from this file). Windows-only: the `.cmd` wrapper mechanism is the same one
// kickoff-real-spawn.mjs uses.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (process.platform !== "win32") {
  console.log("WARN  SKIP  pty-deferred-pid-real-pty.mjs — the deferred ConPTY connect and the .cmd-wrapper fixture are Windows-only (process.platform !== 'win32' here).");
  process.exit(0);
}

const FIXTURE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude-cli.mjs");
const tmpHome = mkdtempManaged("loom-dpid-real-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
const wrapperPath = path.join(tmpHome, "fake-claude.cmd");
fs.writeFileSync(wrapperPath, `@"${process.execPath}" "${FIXTURE_PATH}" %*\r\n`);
process.env.LOOM_CLAUDE_BIN = wrapperPath;
process.env.FIXTURE_DEBOUNCE_MS = "250";

const { PtyHost } = await import("../dist/pty/host.js");
const { ensureDirs } = await import("../dist/paths.js");
ensureDirs(); // the daemon's own boot creates LOOM_HOME/tmp/settings etc.; a bare PtyHost needs them too

const exits = new Map(); // sessionId -> info
const events = {
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit(sessionId, code, info) { exits.set(sessionId, { code, info }); },
};
const host = new PtyHost(events);
const buffers = new Map();
const attach = (sid) => { let b = ""; host.subscribe(sid, { onData: (c) => { b += c.toString("utf8"); }, onControl: () => {} }); buffers.set(sid, () => b); };
const text = (sid) => buffers.get(sid)?.() ?? "";
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const spawnOpts = (sessionId, extra = {}) => ({
  sessionId, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
  geometry: { cols: 120, rows: 40 }, sessionEnv: {}, ...extra,
});
const TIMEOUT = 30000;

try {
  // ===== R1/R2/R3: start -> type -> graceful stop
  {
    const SID = "dpid-real-a";
    process.env.FIXTURE_OUTPUT_FILE = path.join(tmpHome, "received-a");
    host.spawn(spawnOpts(SID, { startupPrompt: "ping-from-smoke" }));
    attach(SID);
    check("R1a getPid() is undefined immediately after spawn() (the deferred connect — never 0)", host.getPid(SID) === undefined);
    await waitUntil(() => /FIXTURE_READY/.test(text(SID)), { timeoutMs: TIMEOUT, label: "fixture boot" });
    const pid = host.getPid(SID);
    check("R1b once the child booted, getPid() is a real positive pid", Number.isInteger(pid) && pid > 1);
    check("R1c that pid is a live process", alive(pid));
    // Type through the real pipeline: SessionStart -> markMcpSeen -> the kickoff (startupPrompt) is submitted
    // over the real pty stdin once the session is ready (same mechanism kickoff-real-spawn.mjs relies on).
    host.markMcpSeen(SID);
    host.deliverHook(SID, { hook_event_name: "SessionStart" });
    const received = (n) => { const f = path.join(tmpHome, `received-a.${n}`); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : ""; };
    await waitUntil(() => received(1).includes("ping-from-smoke") || received(2).includes("ping-from-smoke"), { timeoutMs: TIMEOUT, label: "typed bytes reach the child" });
    check("R2 typed bytes reached the real child over the pty", true);
    host.stop(SID, "graceful");
    await waitUntil(() => exits.has(SID), { timeoutMs: TIMEOUT, label: "graceful stop exit" });
    check("R3a graceful stop: exit reported as intended, not spawnFailed", exits.get(SID).info.intended === true && exits.get(SID).info.spawnFailed === undefined);
    await waitUntil(() => !alive(pid), { timeoutMs: TIMEOUT, label: "graceful: pid gone" });
    check("R3b the root pid is gone after the graceful stop", !alive(pid));

    // ===== R4: resume the same session id, then hard stop
    exits.delete(SID);
    process.env.FIXTURE_OUTPUT_FILE = path.join(tmpHome, "received-a2");
    host.spawn(spawnOpts(SID, { resumeId: "00000000-0000-4000-8000-000000000001" }));
    attach(SID);
    await waitUntil(() => /FIXTURE_READY/.test(text(SID)) && host.getPid(SID) !== undefined, { timeoutMs: TIMEOUT, label: "resumed fixture boot" });
    const pid2 = host.getPid(SID);
    check("R4a the resumed session reports its own real pid", Number.isInteger(pid2) && pid2 > 1 && alive(pid2));
    host.stop(SID, "hard");
    await waitUntil(() => exits.has(SID), { timeoutMs: TIMEOUT, label: "hard stop exit" });
    await waitUntil(() => !alive(pid2), { timeoutMs: TIMEOUT, label: "hard: pid gone" });
    check("R4b hard stop: the resumed root pid is gone", !alive(pid2));
  }

  // ===== R5: hard stop BEFORE the pid is known
  {
    const SID = "dpid-real-b";
    process.env.FIXTURE_OUTPUT_FILE = path.join(tmpHome, "received-b");
    host.spawn(spawnOpts(SID));
    attach(SID);
    const pidAtStop = host.getPid(SID);
    host.stop(SID, "hard"); // same tick: node-pty has not connected yet
    let lastPid = null;
    await waitUntil(() => { const p = host.getPid(SID); if (p) lastPid = p; return exits.has(SID); }, { timeoutMs: TIMEOUT, label: "pre-ready hard stop exit" });
    check("R5a the pid was unknown when the stop was issued", pidAtStop === undefined);
    check("R5b the exit still arrived (the session does not stay live forever)", exits.has(SID) && host.isAlive(SID) === false);
    if (lastPid) await waitUntil(() => !alive(lastPid), { timeoutMs: TIMEOUT, label: "pre-ready stop: pid gone" });
    check(`R5c no orphan: ${lastPid ? `pid ${lastPid} is gone` : "the deferred connect never launched a process"}`, lastPid === null || !alive(lastPid));
  }

  // ===== R6: launch failure
  {
    const SID = "dpid-real-c";
    // A file that EXISTS (so PtyHost's own pre-spawn existence check passes) but is not a valid Win32
    // executable: CreateProcess fails inside node-pty's DEFERRED connect — the async twin of the old
    // synchronous createPty throw (error 193, ERROR_BAD_EXE_FORMAT).
    const badExe = path.join(tmpHome, "not-a-real-exe.exe");
    fs.writeFileSync(badExe, "this is not a PE image\n");
    process.env.LOOM_CLAUDE_BIN = badExe;
    let threw = null;
    try { host.spawn(spawnOpts(SID)); } catch (e) { threw = e; }
    if (!threw) await waitUntil(() => exits.has(SID), { timeoutMs: TIMEOUT, label: "async launch failure exit" });
    const e = exits.get(SID);
    check("R6a a launch failure is observed: a synchronous throw, or an async exit flagged spawnFailed",
      threw !== null || (e !== undefined && e.info.spawnFailed === true));
    check("R6b the failed launch left no live session behind", host.isAlive(SID) === false);
    console.log(`   [R6 observed] ${threw ? `sync throw: ${String(threw.message).slice(0, 120)}` : `async exit code=${e?.code} spawnFailed=${e?.info.spawnFailed} intended=${e?.info.intended}`}`);
  }
} catch (err) {
  console.error(`\n💥 UNCAUGHT — ${err?.stack || err}`);
  failures++;
} finally {
  for (const sid of ["dpid-real-a", "dpid-real-b", "dpid-real-c"]) { if (host.isAlive(sid)) { try { host.stop(sid, "hard"); } catch { /* best-effort */ } } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
await finishAndExit(failures === 0 ? 0 : 1);
