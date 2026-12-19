import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 76a99ceb — the Platform Lead releases ANY session's mid-session modal hold through the ONE shared
// `PtyHost.releaseModalHold` path (the same one the manager's own-worker tool and the human REST route use).
//   (1) REAL PtyHost (fake pty seam): platform-lead provenance on the log line (reasonLen only) and on
//       `onModalHoldReleased`; soft refusal while the footer is still on screen; force releases and the queued
//       directive is delivered with NO Enter/Esc written by the release.
//   (2) SessionService.handleModalHoldReleased files the durable `modal_hold_released` event with that provenance
//       for a PARENTLESS session (a manager), the case the Lead actually releases.
//   (3) The REAL `session_release_modal_hold` tool (platform router, real service method over a stub pty): a session
//       in ANOTHER project is released (cross-project), by full id and by id-prefix; reason REQUIRED on every call;
//       stillOnScreen soft-refused without force; unknown session refused with the pty untouched.
//   (4) The tool is listed on the platform surface (non-dev: LOOM_DEV unset) and ABSENT from the manager, worker,
//       assistant, auditor, workspace-auditor, setup, run and core-tasks surfaces.
// Dialog-footer fixture text is built from escaped fragments and never printed raw.
// RUN: pnpm build, then `node test/claude-mid-session-modal-platform-release.mjs` from packages/daemon.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { waitUntil as sharedWaitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const waitUntil = async (pred, timeoutMs) => {
  try {
    return await sharedWaitUntil(pred, { timeoutMs, intervalMs: 10, label: "modal-platform-release" });
  } catch (err) {
    if (err?.exhaustedOnThrow !== false) throw err;
    return false;
  }
};

const tmpHome = path.join(os.tmpdir(), `loom-msplr-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
delete process.env.LOOM_DEV; // the tool ships ungated: it must be present on a NON-dev install
process.env.LOOM_READY_FALLBACK_MS = "60000";
process.env.LOOM_CLAUDE_BOOT_DIALOG_STUCK_TIMEOUT_MS = "60000";
process.env.LOOM_MODAL_HOLD_ESCALATE_MS = "600000";
process.env.LOOM_MODAL_DISMISS_SETTLE_MS = "600000";

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
const { SetupMcpRouter } = await import("../dist/mcp/setup.js");
const { AuditMcpRouter } = await import("../dist/mcp/audit.js");
const { WorkspaceAuditMcpRouter } = await import("../dist/mcp/user-audit.js");
const { RunMcpRouter } = await import("../dist/mcp/run.js");
const { TaskMcpRouter } = await import("../dist/mcp/server.js");

const TOOL = "session_release_modal_hold";
// Escaped fragments, joined at runtime: no raw dialog-footer line is ever written to this file or the terminal.
const MODAL = ["Some brand-new Claude Code prompt", "❯ 1. Yes", "  2. No", ["Enter to con", "firm · Esc to ", "cancel"].join("")].join("\n");

// ---------- (1) REAL PtyHost ----------
const fakes = new Map();
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    const writes = [];
    let dataCb = null;
    const fake = { ...base, write: (d) => writes.push(d), onData: (cb) => { dataCb = cb; return { dispose() {} }; }, feed: (s) => dataCb?.(s), writes };
    fakes.set(opts.sessionId, fake);
    return fake;
  }
}
const released = [];
const host = new TestPtyHost({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onClaudeBootDialogStuck() {}, onClaudeBootDialogResolved() {},
  onModalHoldReleased(id, info) { released.push({ id, info }); },
});
const spawnOne = (id, role) => {
  host.spawn({
    sessionId: id, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role,
  });
  host.deliverHook(id, { hook_event_name: "SessionStart", session_id: `eng-${id}` });
  return fakes.get(id);
};
const heldNow = (id) => host.live.get(id)?.midSessionModal != null;
const logs = [];
const origLog = console.log;
const captureLogs = (fn) => { console.log = (...a) => { logs.push(a.join(" ")); }; try { return fn(); } finally { console.log = origLog; } };
const REASON = "transcript shows no unanswered dialog";

try {
  const M = "sess-held-manager";
  const fm = spawnOne(M, "manager");
  fm.feed(MODAL);
  const DIRECTIVE = "DIRECTIVE-AFTER-LEAD-RELEASE";
  host.enqueueStdin(M, DIRECTIVE, "system", undefined, undefined, "agent");
  check("(1) the directive queued while the modal was up engaged a hold and wrote nothing", heldNow(M) && fm.writes.length === 0);

  const soft = captureLogs(() => host.releaseModalHold(M, { by: { kind: "platform-lead", sessionId: "lead-1", reason: REASON } }));
  check("(1) a non-forced Lead release is SOFT-refused while the footer is still tracked on screen, nothing released",
    soft.released === false && soft.stillOnScreen === true && heldNow(M) && released.length === 0);

  const rel = captureLogs(() => host.releaseModalHold(M, { force: true, by: { kind: "platform-lead", sessionId: "lead-1", reason: REASON } }));
  check("(1) the forced Lead release releases the hold", rel.released === true && rel.held === true && !heldNow(M));
  check("(1) the release logged platform-lead provenance, the Lead session id and the reason LENGTH only",
    logs.some((l) => l.includes(`[claude-modal-hold] ${M} released (platform-lead: explicit release by session lead-1 reasonLen=${REASON.length} (force))`)));
  check("(1) no log line carries the reason text (message-content rule)",
    logs.filter((l) => /\[claude-modal-hold\]/.test(l)).length >= 1 && !logs.some((l) => l.includes("unanswered dialog") || l.includes("transcript shows")));
  check("(1) onModalHoldReleased carried releasedBy:'platform-lead' + the Lead session id + the reason + force",
    released.length === 1 && released[0].id === M && released[0].info.releasedBy === "platform-lead" && released[0].info.bySessionId === "lead-1"
    && released[0].info.reason === REASON && released[0].info.force === true && released[0].info.held === true);
  check("(1) the queued directive is DELIVERED after the release", await waitUntil(() => fm.writes.join("").includes(DIRECTIVE), 3000));
  check("(1) the release answered no dialog: no Esc and no Enter was written before the directive paste",
    !fm.writes.slice(0, fm.writes.findIndex((w) => w.includes(DIRECTIVE))).some((w) => w === "\x1b" || w === "\r"));
} finally {
  console.log = origLog;
}

// ---------- shared Db fixtures ----------
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const db = new Db();
const mkProject = (id) => db.insertProject({ id, name: id, repoPath: os.tmpdir(), vaultPath: os.tmpdir(), config: {}, createdAt: now, archivedAt: null });
const PROJ_HOME = `msplr-home-${sfx}`, PROJ_OTHER = `msplr-other-${sfx}`;
mkProject(PROJ_HOME); mkProject(PROJ_OTHER);
const agentHome = `msplr-agh-${sfx}`, agentOther = `msplr-ago-${sfx}`;
db.insertAgent({ id: agentHome, projectId: PROJ_HOME, name: "lead", startupPrompt: "", position: 0 });
db.insertAgent({ id: agentOther, projectId: PROJ_OTHER, name: "t", startupPrompt: "", position: 0 });
const mkSession = (o) => db.insertSession({
  id: o.id, projectId: o.projectId, agentId: o.agentId, engineSessionId: `eng-${o.id}`, title: null, cwd: os.tmpdir(),
  processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role: o.role, parentSessionId: null, taskId: null, worktreePath: null, branch: null, recycledFrom: null,
});
const LEAD = `msplr-lead-${sfx}`, FOREIGN_MGR = `msplr-fmgr-${sfx}`, FOREIGN_MGR2 = `msplr-fmg2-${sfx}`;
mkSession({ id: LEAD, projectId: PROJ_HOME, agentId: agentHome, role: "platform" });
mkSession({ id: FOREIGN_MGR, projectId: PROJ_OTHER, agentId: agentOther, role: "manager" });
mkSession({ id: FOREIGN_MGR2, projectId: PROJ_OTHER, agentId: agentOther, role: "manager" });

// ---------- (2) the durable provenance event, for a parentless manager ----------
{
  const svc = new SessionService(db, {}, new OrchestrationControl());
  svc.handleModalHoldReleased(FOREIGN_MGR, { releasedBy: "platform-lead", bySessionId: LEAD, reason: "why", force: true, held: true, candidate: false });
  const ev = db.listEventsForWorker(FOREIGN_MGR).filter((e) => e.kind === "modal_hold_released");
  check("(2) handleModalHoldReleased files ONE modal_hold_released event for the held (parentless) session", ev.length === 1 && ev[0].workerSessionId === FOREIGN_MGR);
  check("(2) its detail carries releasedBy:'platform-lead' + the Lead session id + reason + force",
    ev[0].detail.releasedBy === "platform-lead" && ev[0].detail.bySessionId === LEAD && ev[0].detail.reason === "why" && ev[0].detail.force === true && ev[0].detail.held === true && ev[0].detail.candidate === false);
}

// ---------- (3) the real tool over a stub pty ----------
const ptyCalls = [];
let ptyResult = { released: true, held: true, candidate: false };
const ptyStub = { releaseModalHold(id, opts) { ptyCalls.push({ id, opts }); return ptyResult; } };
const sessionsStub = {
  // the REAL service method, bound to a minimal {db, pty}
  releaseSessionModalHold(leadId, targetId, opts) {
    return SessionService.prototype.releaseSessionModalHold.call({ db, pty: ptyStub }, leadId, targetId, opts);
  },
};
const platform = new PlatformMcpRouter(db, /** @type {any} */ (sessionsStub));
const listOf = async (server, label) => {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: `msplr-${label}`, version: "0" });
  await client.connect(c);
  return client;
};
const leadClient = await listOf(platform.buildServer(LEAD), "lead");
const callRaw = async (args) => {
  try {
    const res = await leadClient.callTool({ name: TOOL, arguments: args });
    return { isError: res.isError === true, body: (() => { try { return JSON.parse(res.content[0].text); } catch { return { error: res.content?.[0]?.text }; } })() };
  } catch (e) { return { isError: true, body: { error: String(e?.message ?? e) } }; }
};
const leadTools = (await leadClient.listTools()).tools;
check("(3) the tool is listed on the PLATFORM surface of a non-dev install (ungated)", leadTools.some((t) => t.name === TOOL));
const desc = leadTools.find((t) => t.name === TOOL)?.description ?? "";
check("(3) its description tells the Lead to read the transcript/screen first, names the quoted-text force case, and says it answers no dialog",
  /session_transcript/.test(desc) && /screen/.test(desc) && /QUOTING/.test(desc) && /force/.test(desc) && /NEVER answers a dialog/.test(desc));
check("(3) its description carries no dialog footer text, no card id and no Loom-dev path",
  !/Esc to cancel/.test(desc) && !/Enter to confirm/.test(desc) && !/\b[0-9a-f]{8}\b/.test(desc) && !/packages\/|\.loom|LOOM_DEV/.test(desc));

// a session in ANOTHER project, by full id, with provenance + trimmed reason
const own = await callRaw({ sessionId: FOREIGN_MGR, reason: "  transcript shows no dialog  " });
check("(3) cross-project: a held manager in another project is released", own.body.released === true && own.body.held === true && own.body.candidate === false && !own.body.error);
check("(3) the pty release ran ONCE with platform-lead provenance, the Lead's own session id, the trimmed reason and NO force",
  ptyCalls.length === 1 && ptyCalls[0].id === FOREIGN_MGR && ptyCalls[0].opts.force === false && ptyCalls[0].opts.by.kind === "platform-lead"
  && ptyCalls[0].opts.by.sessionId === LEAD && ptyCalls[0].opts.by.reason === "transcript shows no dialog");

// by unambiguous id-prefix
ptyCalls.length = 0;
const viaAmbiguous = await callRaw({ sessionId: "msplr-fmg", reason: "by ambiguous prefix" });
check("(3) an id-prefix that matches BOTH foreign managers is refused (ambiguous) and the pty is never touched",
  /ambiguous/.test(viaAmbiguous.body.error ?? "") && ptyCalls.length === 0);
const viaUnique = await callRaw({ sessionId: LEAD.slice(0, 18), reason: "by unique prefix" });
check("(3) a unique id-prefix resolves to the full id for the pty call", viaUnique.body.released === true && ptyCalls.at(-1)?.id === LEAD);

// a non-exact ref SHORTER than the minimum id-prefix length is refused, pty untouched (positive control: the same
// 7-char ref's own 8-char extension, just above, resolved)
ptyCalls.length = 0;
const shortRef = await callRaw({ sessionId: LEAD.slice(0, 7), reason: "too short a prefix" });
check("(3) a non-exact ref under 8 characters is refused with an error and the pty is never touched",
  !!shortRef.body.error && shortRef.body.released === undefined && ptyCalls.length === 0 && LEAD.slice(0, 7).length === 7);

// stillOnScreen soft refusal without force; force + reason releases and passes force through
ptyCalls.length = 0;
ptyResult = { released: false, held: true, candidate: true, stillOnScreen: true };
const still = await callRaw({ sessionId: FOREIGN_MGR, reason: "check" });
check("(3) stillOnScreen is soft-refused without force: released:false, stillOnScreen:true and a hint (not an error)",
  still.isError === false && still.body.released === false && still.body.stillOnScreen === true && typeof still.body.hint === "string" && !still.body.error);
ptyResult = { released: true, held: true, candidate: true };
const forced = await callRaw({ sessionId: FOREIGN_MGR, force: true, reason: "false hold from quoted output" });
check("(3) force:true with a reason releases and passes force through to the pty",
  forced.body.released === true && ptyCalls.length === 2 && ptyCalls[1].opts.force === true && ptyCalls[1].opts.by.reason === "false hold from quoted output");

// reason REQUIRED on every call, before any pty work
ptyCalls.length = 0;
const noReason = await callRaw({ sessionId: FOREIGN_MGR });
const blank = await callRaw({ sessionId: FOREIGN_MGR, reason: "   " });
const forceNoReason = await callRaw({ sessionId: FOREIGN_MGR, force: true });
const tooLong = await callRaw({ sessionId: FOREIGN_MGR, reason: "x".repeat(301) });
check("(3) a missing reason is refused", noReason.isError || !!noReason.body.error);
check("(3) a blank reason is refused with a readable error", /non-empty reason/.test(blank.body.error ?? ""));
check("(3) force without a reason is refused", forceNoReason.isError || !!forceNoReason.body.error);
check("(3) an over-long reason is refused", /too long/.test(tooLong.body.error ?? ""));
check("(3) none of the refused calls reached the pty", ptyCalls.length === 0);

// unknown session
const unknown = await callRaw({ sessionId: "no-such-session-anywhere", reason: "x" });
check("(3) an unknown session is refused with an error and the pty is never touched", !!unknown.body.error && ptyCalls.length === 0);
let svcThrew = null;
try { sessionsStub.releaseSessionModalHold(LEAD, "no-such-session-anywhere", { force: true, reason: "direct" }); } catch (e) { svcThrew = e.message; }
check("(3) the service method itself refuses an unknown session with the pty untouched (router bypassed)", svcThrew === "session not found" && ptyCalls.length === 0);

// nothing to release (no live pty)
ptyResult = { released: false, held: false, candidate: false };
const none = (await callRaw({ sessionId: FOREIGN_MGR, reason: "already exited" })).body;
check("(3) a session with no live pty returns {released:false, held:false, candidate:false}, not an error", none.released === false && none.held === false && none.candidate === false && !none.error);
await leadClient.close();

// ---------- (4) the tool is absent from every other surface ----------
const noTool = async (label, server) => {
  let names = null;
  try { const c = await listOf(server, label); names = (await c.listTools()).tools.map((t) => t.name); await c.close(); } catch (e) { console.log(`  (could not build the ${label} surface: ${e?.message})`); }
  check(`(4) the ${label} surface does NOT list the tool (and the surface was really built: it lists other tools)`, Array.isArray(names) && names.length > 0 && !names.includes(TOOL));
};
const orch = new OrchestrationMcpRouter(db, /** @type {any} */ ({ gateQueueForManager: () => ({}) }));
for (const role of ["manager", "worker", "assistant"]) await noTool(`orchestration/${role}`, orch.buildServer(`msplr-${role}-${sfx}`, role));
await noTool("auditor", new AuditMcpRouter(db, /** @type {any} */ ({})).buildServer("s-auditor"));
await noTool("workspace-auditor", new WorkspaceAuditMcpRouter(db, /** @type {any} */ ({})).buildServer("s-workspace-auditor"));
await noTool("setup", new SetupMcpRouter(db, /** @type {any} */ ({})).buildServer());
await noTool("run", new RunMcpRouter(db, /** @type {any} */ ({})).buildServer("s-run"));
await noTool("core-tasks", new TaskMcpRouter(db, /** @type {any} */ ({}), async () => { throw new Error("no fetch"); }).buildServer(PROJ_HOME, "s-tasks"));
check("(4) control: the sweep can see the tool where it IS registered", leadTools.map((t) => t.name).includes(TOOL));

try { db.close(); } catch { /* ignore */ }
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
