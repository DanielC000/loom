import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 165c2ee4 (fix round) — the SHARED engine-session-id sink and the outbound (argv) side.
//   (1) a codex rollout whose `session_meta.payload.session_id` is `--x` / contains a newline / is 1 MiB is
//       REFUSED at the shared sink: nothing persisted (onEngineSessionId never fires), nothing broadcast,
//       no raw value in any log line; a genuine id on a sibling session still captures (positive control).
//   (2) a stored/planted id never reaches an argv: buildSpawnArgs, buildCodexResumeArgs and host.spawn
//       (claude + codex) refuse it; SessionService.resume refuses + marks the row `dead`, forkSession refuses.
// Hermetic: fake codex pty seam, real PtyHost, real Db/SessionService for (2). No daemon, no real engine.
process.env.LOOM_CODEX_ENGINE_ID_RETRY_MS = "20";
process.env.LOOM_CODEX_ENGINE_ID_MAX_ATTEMPTS = "3";
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpCodexHome = mkdtempManaged("loom-eid-sinks-codexhome-");
process.env.CODEX_HOME = tmpCodexHome;
const loomHome = mkdtempManaged("loom-eid-sinks-loomhome-");
process.env.LOOM_HOME = loomHome;
// Sandbox HOME/USERPROFILE BEFORE any ../dist import: the resume/fork/revive cases below plant real
// `<id>.jsonl` transcripts (named `--x` etc.) so the id guard is the ONLY thing standing in the way.
const sandboxHome = mkdtempManaged("loom-eid-sinks-home-");
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;

const { PtyHost, buildSpawnArgs } = await import("../dist/pty/host.js");
const { buildCodexResumeArgs } = await import("../dist/pty/codex-host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { normalizeResumeOneResult } = await import("../dist/orchestration/resume-nudge.js");
const plantTranscript = (cwd, id) => { const f = engineTranscriptPath(cwd, id); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: "x" } }) + "\n"); return f; };
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const logs = [];
const realLog = console.log, realWarn = console.warn;
console.log = (...a) => { logs.push(a.map(String).join(" ")); realLog(...a); };
console.warn = (...a) => { logs.push(a.map(String).join(" ")); realWarn(...a); };

const READY = "> Ask Codex to do anything";
function makeFakePty() {
  let onDataCb = null, onExitCb = null;
  return {
    pid: 5151, write() {}, onData(cb) { onDataCb = cb; return { dispose() { onDataCb = null; } }; },
    onExit(cb) { onExitCb = cb; return { dispose() { onExitCb = null; } }; },
    kill() { const cb = onExitCb; onExitCb = null; cb?.({ exitCode: 0 }); }, resize() {},
    push(t) { onDataCb?.(t); },
  };
}
const broadcasts = [];
const idEvents = [];
let codexPtysCreated = 0;
class FakeCodexHost extends PtyHost {
  sweepOrphanedDescendants() {} reapExitedDescendants() {}
  async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
  constructor(e) { super(e); this.fakes = new Map(); }
  createCodexPty(opts) { codexPtysCreated++; const f = makeFakePty(); this.fakes.set(opts.sessionId, f); return f; }
  broadcastControl(live, e) { if (e?.type === "sessionId") broadcasts.push(e.id); return super.broadcastControl(live, e); }
}
const host = new FakeCodexHost({
  onEngineSessionId(sessionId, engineId, prev) { idEvents.push({ sessionId, engineId, prev }); },
  onContextStats() {}, onRateLimited() {}, onBusy() {}, onExit() {},
});

// TODAY's UTC day dir: the give-up diagnostic only walks day dirs within DIAG_WINDOW_LEAD_MS of the spawn, so a
// fixed old date would hide the diagnostic line from the "no raw value in any log line" checks.
function plantRollout(fileTag, sessionIdValue, cwd, mtimeOffsetMs = 0) {
  const [y, m, d] = new Date().toISOString().slice(0, 10).split("-");
  const dayDir = path.join(tmpCodexHome, "sessions", y, m, d);
  fs.mkdirSync(dayDir, { recursive: true });
  const file = path.join(dayDir, `rollout-${y}-${m}-${d}T00-00-00-${fileTag}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { session_id: sessionIdValue, cwd, originator: "codex-tui" } }) + "\n");
  if (mtimeOffsetMs) { const t = new Date(Date.now() + mtimeOffsetMs); fs.utimesSync(file, t, t); }
}
const spawnCodex = (sessionId, cwd) => {
  host.spawn({ sessionId, cwd, permission: {}, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker", harness: "codex" });
  return host.fakes.get(sessionId);
};

// ---- (1) codex rollout capture goes through the shared sink ----
const HOSTILE = { "--x": "--x", "newline": "abc\nFAKE-LOG-LINE", "1 MiB": "a".repeat(1024 * 1024), "slash": "../../etc/x" };
let n = 0;
for (const [label, v] of Object.entries(HOSTILE)) {
  const sessionId = `codex-planted-${++n}`;
  const cwd = `/fake/codex/planted-${n}`;
  const fake = spawnCodex(sessionId, cwd);
  plantRollout(`planted${n}`, v, cwd); // lands AFTER spawn (the scan's mtime filter), BEFORE ready
  logs.length = 0;
  fake.push(`codex TUI booted\n${READY}\n`);
  try {
    await waitUntil(() => host.liveCodex.get(sessionId)?.engineSessionIdCaptureEndReason === "exhausted", { label: `(${label}) capture ladder exhausts with the id refused` });
  } catch (e) { console.log(`      ${e.message}`); }
  const snap = logs.slice();
  check(`codex ${label}: onEngineSessionId never fired`, !idEvents.some((e) => e.sessionId === sessionId));
  check(`codex ${label}: live.engineSessionId stays unset`, !host.liveCodex.get(sessionId)?.engineSessionId);
  check(`codex ${label}: nothing broadcast`, broadcasts.length === 0);
  // The matcher itself skips an invalid rollout (candidateVerdict); the give-up diagnostic then reports it by length+hash only.
  check(`codex ${label}: give-up diagnostic shows the candidate as invalid-session-id, by length+hash`, snap.some((l) => l.includes("verdict=invalid-session-id id=<refused len=" + v.length + " hash=")));
  // The value only ever appears inside the planted rollout, never in a log: the refusal line carries `<refused len= hash=>` and
  // nothing else of it. (For "--x" the check is on the exact `session_id=--x`/`-> --x` shapes the old raw logs used.)
  check(`codex ${label}: no raw value in any log line`, !snap.some((l) => l.includes("FAKE-LOG-LINE") || l.includes("aaaaaaaaaaaaaaaa") || l.includes("../../etc/x") || /session_id=--x\b|-> --x\b/.test(l)));
}
// a NEWER invalid rollout beside an OLDER valid one: discovery skips the invalid one and captures the valid id.
{
  const sessionId = "codex-newer-invalid";
  const cwd = "/fake/codex/newer-invalid";
  const VALID = "1c4a7b63-0d2f-4e8b-9a21-3b6f7d8e9ca1";
  const fake = spawnCodex(sessionId, cwd);
  plantRollout("older-valid", VALID, cwd, 1000);
  plantRollout("newer-invalid", "--evil\nflag", cwd, 6000);
  logs.length = 0;
  fake.push(`codex TUI booted\n${READY}\n`);
  await waitUntil(() => idEvents.some((e) => e.sessionId === sessionId), { label: "valid id captured past the newer invalid rollout" });
  check("newer invalid rollout is skipped; the older valid id is captured", idEvents.find((e) => e.sessionId === sessionId)?.engineId === VALID);
  check("no raw invalid id in any log line (newer-invalid case)", !logs.some((l) => l.includes("--evil") || l.includes("flag\"") ));
}
// positive control: a genuine id on a sibling session still captures through the same sink.
{
  const sessionId = "codex-genuine";
  const cwd = "/fake/codex/genuine";
  const fake = spawnCodex(sessionId, cwd);
  plantRollout("genuine", "0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90", cwd);
  fake.push(`codex TUI booted\n${READY}\n`);
  await waitUntil(() => idEvents.some((e) => e.sessionId === sessionId), { label: "genuine id captured" });
  check("codex genuine UUID still captured via the sink", idEvents.find((e) => e.sessionId === sessionId)?.engineId === "0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90");
  check("codex genuine UUID broadcast", broadcasts.includes("0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90"));
}

// ---- (2) outbound: a stored id never reaches argv ----
const BAD_STORED = ["--x", "--add-dir=/", "abc\nx", "a".repeat(129), ""];
const throwsWithoutRaw = (fn, raw) => { try { fn(); return false; } catch (e) { return !String(e.message).includes(raw.slice(0, 40)) || raw.length === 0 || raw === "--x"; } };
for (const bad of BAD_STORED.filter((b) => b !== "")) {
  const base = { settingsPath: "s.json", mode: "acceptEdits", mcpServers: {}, permission: { allow: [], deny: [] } };
  let threw = false, args = null;
  try { args = buildSpawnArgs({ ...base, resumeId: bad }); } catch { threw = true; }
  check(`buildSpawnArgs refuses resumeId ${JSON.stringify(bad.slice(0, 12))}`, threw && args === null);
  check(`buildCodexResumeArgs refuses ${JSON.stringify(bad.slice(0, 12))}`, throwsWithoutRaw(() => buildCodexResumeArgs({ resumeId: bad }), bad));
  check(`buildCodexResumeArgs refuses ${JSON.stringify(bad.slice(0, 12))} even when fork discards it`, throwsWithoutRaw(() => buildCodexResumeArgs({ resumeId: bad, fork: true }), bad));
}
check("buildCodexResumeArgs still builds a genuine resume", JSON.stringify(buildCodexResumeArgs({ resumeId: "0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90" })) === JSON.stringify(["resume", "0b3f6a52-9c1e-4d7a-8f10-2a5e6c7d8b90"]));
{
  const before = codexPtysCreated;
  let threw = false;
  try { host.spawn({ sessionId: "codex-resume-bad", cwd: "/fake/codex/rb", permission: {}, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker", harness: "codex", resumeId: "--x" }); } catch { threw = true; }
  check("host.spawn(codex, resumeId --x) refuses before creating a pty", threw && codexPtysCreated === before);
  const SeamHost = createSeamHost(PtyHost);
  let created = 0;
  const h2 = new (class extends SeamHost { createPty(o) { created++; return super.createPty(o); } })({ onEngineSessionId() {}, onBusy() {}, onRateLimited() {}, onExit() {}, onContextStats() {} });
  let threw2 = false;
  try { h2.spawn({ sessionId: "claude-resume-bad", cwd: loomHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, resumeId: "--add-dir=/" }); } catch { threw2 = true; }
  check("host.spawn(claude, resumeId --add-dir=/) refuses before creating a pty", threw2 && created === 0);
}
// SessionService: planted DB row.
{
  const db = new Db(path.join(loomHome, "sinks.db"));
  const now = new Date().toISOString();
  db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "a", projectId: "p", name: "w", startupPrompt: "x", position: 0 });
  const spawned = [];
  const SeamHost = createSeamHost(PtyHost);
  const h3 = new (class extends SeamHost { spawn(o) { spawned.push(o); } })({ onEngineSessionId() {}, onBusy() {}, onRateLimited() {}, onExit() {}, onContextStats() {} });
  const sessions = new SessionService(db, h3, new OrchestrationControl());
  // Hermetic `--x.jsonl` etc. (under the sandboxed HOME): the transcript-exists backstop passes, so the id guard is the ONLY barrier.
  for (const id of ["--x", "--y", "--z"]) plantTranscript(loomHome, id);
  const warnsBefore = logs.length;
  db.insertSession({ id: "planted",projectId: "p", agentId: "a", engineSessionId: "--x", title: null, cwd: loomHome, processState: "exited", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", ctxInputTokens: null, ctxTurns: null, model: null });
  let err = null;
  try { sessions.resume("planted"); } catch (e) { err = e; }
  check("SessionService.resume refuses a planted '--x' engine id (transcript present, so the guard is the only barrier)", err !== null && /stored engine session id is invalid/.test(String(err.message)));
  check("resume refusal is the STATIC allowlisted message", err?.message === "session is no longer resumable (stored engine session id is invalid)");
  check("resume refusal's length/hash signature goes to the daemon log, not the message", logs.slice(warnsBefore).some((l) => l.includes("stored engine session id refused <refused len=3 hash=")));
  check("fleet-nudge allowlist keeps the refusal verbatim (not 'unexpected error during resume')", normalizeResumeOneResult({ ok: false, reason: err?.message }).reason === err?.message);
  check("negative control: an unlisted dynamic reason IS masked by the allowlist", normalizeResumeOneResult({ ok: false, reason: "session is no longer resumable (stored engine session id is invalid <refused len=3 hash=abcd1234>)" }).reason === "unexpected error during resume");
  check("resume refusal never spawned anything (argv never carries it)", spawned.length === 0);
  check("resume refusal marks the row dead (existing resumability state)", db.getSession("planted")?.resumability === "dead");
  check("resume refusal message carries no raw id value", !String(err?.message).includes("--x"));
  let ferr = null;
  db.insertSession({ id: "planted2", projectId: "p", agentId: "a", engineSessionId: "--y", title: null, cwd: loomHome, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", ctxInputTokens: null, ctxTurns: null, model: null });
  try { sessions.forkSession("planted2"); } catch (e) { ferr = e; }
  check("SessionService.forkSession refuses a planted id and spawns nothing", ferr !== null && /invalid/.test(String(ferr.message)) && spawned.length === 0);
  // worker_revive: the other fork-like path — the source worker's id is handed on as `--resume`.
  db.insertSession({ id: "mgr", projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: loomHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: "revsrc", projectId: "p", agentId: "a", engineSessionId: "--z", title: null, cwd: loomHome, processState: "exited", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: "mgr", taskId: "t-orig" });
  db.appendEvent({ id: "ev-merge", ts: now, managerSessionId: "mgr", workerSessionId: "revsrc", taskId: "t-orig", kind: "merge_done", detail: { branch: "loom/x" } });
  const rowsBefore = db.listSessions("a").length; // agent "a" owns every row here (non-vacuous: the 4 inserted rows are counted)
  let rerr = null;
  try { await sessions.reviveWorker("mgr", { workerSessionId: "revsrc", taskId: "whatever" }); } catch (e) { rerr = e; }
  check("reviveWorker refuses a planted source id (invalid-id message, not a downstream error)", rerr !== null && /stored engine session id is invalid/.test(String(rerr.message)));
  check("reviveWorker refusal carries no raw id and spawns nothing", !String(rerr?.message).includes("--z") && spawned.length === 0);
  check("reviveWorker refusal cut no new session row", rowsBefore >= 4 && db.listSessions("a").length === rowsBefore);
}

console.log = realLog; console.warn = realWarn;
await finishAndExit(failures === 0 ? 0 : 1);
