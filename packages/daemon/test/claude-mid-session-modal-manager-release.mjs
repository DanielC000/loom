import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 78e64401 — a MANAGER releases its OWN worker's mid-session modal hold through the ONE shared
// `PtyHost.releaseModalHold` path (the human REST route's `releaseModalHoldByHuman` is a thin wrapper over it).
//   (1) REAL PtyHost (fake pty seam): a held session with a queued directive is released by a manager — the directive is
//       delivered, NO Enter/Esc is written, the log line + `onModalHoldReleased` carry releasedBy/session id/reason;
//       a non-forced release is soft-refused while the footer is still tracked on screen (positive control: force releases);
//       the human wrapper reports releasedBy:"human"; a candidate-only hold (nothing engaged) is releasable too.
//   (2) SessionService.handleModalHoldReleased files the durable `modal_hold_released` event with that provenance.
//   (3) The REAL `worker_release_modal_hold` tool (orchestration router, real service method over a stub pty): own worker
//       released with manager provenance; another manager's worker refused with the pty never touched; stillOnScreen is
//       soft-refused without force; reason is REQUIRED on every call (blank/missing refused; force without it too);
//       the tool is listed on the manager surface and absent from the worker and assistant surfaces.
// RUN: pnpm build, then `node test/claude-mid-session-modal-manager-release.mjs` from packages/daemon.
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
    return await sharedWaitUntil(pred, { timeoutMs, intervalMs: 10, label: "modal-manager-release" });
  } catch (err) {
    if (err?.exhaustedOnThrow !== false) throw err;
    return false;
  }
};

const tmpHome = path.join(os.tmpdir(), `loom-msmr-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_DEV = "1";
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

const MODAL = "Some brand-new Claude Code prompt\n❯ 1. Yes\n  2. No\n" + ["Enter to con", "firm · Esc to ", "cancel"].join("");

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

try {
  // A worker held with a queued directive: modal on screen first, then a directive arrives and is parked behind the hold.
  const W = "sess-held-worker";
  const fw = spawnOne(W, "worker");
  fw.feed(MODAL);
  const DIRECTIVE = "DIRECTIVE-AFTER-RELEASE";
  host.enqueueStdin(W, DIRECTIVE, "system", undefined, undefined, "agent");
  check("(1) the directive queued while the modal was up engaged a hold and wrote nothing", heldNow(W) && fw.writes.length === 0);

  const soft = captureLogs(() => host.releaseModalHold(W, { by: { kind: "manager", sessionId: "mgr-1", reason: "transcript shows no dialog" } }));
  check("(1) a non-forced release is SOFT-refused while the footer is still tracked on screen (stillOnScreen), nothing released",
    soft.released === false && soft.stillOnScreen === true && heldNow(W) && released.length === 0);

  const rel = captureLogs(() => host.releaseModalHold(W, { force: true, by: { kind: "manager", sessionId: "mgr-1", reason: "quoted text, no dialog" } }));
  check("(1) the forced manager release releases the hold", rel.released === true && rel.held === true && !heldNow(W));
  check("(1) the release logged its provenance: the REAL releaser kind (manager, not 'human'), the manager session id and the reason LENGTH only",
    logs.some((l) => l.includes(`[claude-modal-hold] sess-held-worker released (manager: explicit release by session mgr-1 reasonLen=${"quoted text, no dialog".length} (force))`)));
  check("(1) the release log lines carry NO reason text (card 16c93a50: no agent-supplied content in the shared daemon log)",
    logs.filter((l) => /\[claude-modal-hold\]/.test(l)).length >= 1 && !logs.some((l) => /quoted text|no dialog|transcript shows/.test(l)));
  check("(1) onModalHoldReleased carried releasedBy:'manager' + the manager session id + the reason + force",
    released.length === 1 && released[0].id === W && released[0].info.releasedBy === "manager" && released[0].info.bySessionId === "mgr-1"
    && released[0].info.reason === "quoted text, no dialog" && released[0].info.force === true && released[0].info.held === true);
  check("(1) the queued directive is DELIVERED after the release", await waitUntil(() => fw.writes.join("").includes(DIRECTIVE), 3000));
  check("(1) the release answered no dialog: no Esc and no Enter was written by it before the directive paste",
    !fw.writes.slice(0, fw.writes.findIndex((w) => w.includes(DIRECTIVE))).some((w) => w === "\x1b" || w === "\r"));

  // Positive control for "nothing to release": the SAME call on an unheld session releases nothing and files no event.
  const none = host.releaseModalHold(W, { force: true, by: { kind: "manager", sessionId: "mgr-1", reason: "again" } });
  check("(1) control: releasing an unheld, candidate-free session is released:false and files no second event", none.released === false && released.length === 1);
  const gone = host.releaseModalHold("sess-never-spawned", { force: true, by: { kind: "manager", sessionId: "mgr-1", reason: "no such live session" } });
  check("(1) a session with no live pty (exited / never spawned) has nothing to release: {released:false,held:false,candidate:false}, no event",
    gone.released === false && gone.held === false && gone.candidate === false && released.length === 1);

  // The human wrapper goes through the same path with human provenance.
  const H = "sess-held-human";
  const fh = spawnOne(H, "worker");
  fh.feed(MODAL);
  host.enqueueStdin(H, "HUMAN-DIRECTIVE", "system", undefined, undefined, "agent");
  const relH = host.releaseModalHoldByHuman(H, { force: true });
  check("(1) releaseModalHoldByHuman releases through the shared path and reports releasedBy:'human' with no session id",
    relH.released === true && released.length === 2 && released[1].info.releasedBy === "human" && released[1].info.bySessionId === null && released[1].info.reason === null);

  // A candidate-only hold (nothing engaged): still blocks writes, and the same helper releases it.
  const C = "sess-candidate-only";
  const fc = spawnOne(C, "worker");
  fc.feed(MODAL);
  check("(1) precondition: a candidate exists but no hold is engaged", host.live.get(C).modalCandidate != null && !heldNow(C));
  const relC = host.releaseModalHold(C, { force: true, by: { kind: "manager", sessionId: "mgr-1", reason: "candidate only" } });
  check("(1) a candidate-only hold is released too (held:false, candidate:true) and its event says so",
    relC.released === true && relC.held === false && relC.candidate === true && released[2]?.info.candidate === true && released[2]?.info.held === false && host.live.get(C).modalCandidate == null);
} finally {
  console.log = origLog;
}

// ---------- shared Db fixtures for (2) + (3) ----------
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const db = new Db();
const proj = `msmr-proj-${sfx}`, agent = `msmr-ag-${sfx}`;
db.insertProject({ id: proj, name: proj, repoPath: os.tmpdir(), vaultPath: os.tmpdir(), config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agent, projectId: proj, name: "t", startupPrompt: "", position: 0 });
const mkSession = (o) => db.insertSession({
  id: o.id, projectId: proj, agentId: agent, engineSessionId: `eng-${o.id}`, title: null, cwd: os.tmpdir(),
  processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role: o.role, parentSessionId: o.parentSessionId ?? null, taskId: o.taskId ?? null, worktreePath: null, branch: null,
  recycledFrom: o.recycledFrom ?? null,
});
const MGR = `msmr-mgr-${sfx}`, OTHER = `msmr-other-${sfx}`, WK = `msmr-wk-${sfx}`, WK_OTHER = `msmr-wko-${sfx}`;
mkSession({ id: MGR, role: "manager" }); mkSession({ id: OTHER, role: "manager" });
mkSession({ id: WK, role: "worker", parentSessionId: MGR }); mkSession({ id: WK_OTHER, role: "worker", parentSessionId: OTHER });
// A recycle lineage: PRED (retired) -> SUCC (live). A worker spawned by PRED (exited long ago) still points at PRED.
const PRED = `msmr-pred-${sfx}`, SUCC = `msmr-succ-${sfx}`, WK_PRED = `msmr-wkp-${sfx}`;
mkSession({ id: PRED, role: "manager" }); mkSession({ id: SUCC, role: "manager", recycledFrom: PRED });
mkSession({ id: WK_PRED, role: "worker", parentSessionId: PRED });

// ---------- (2) the durable provenance event ----------
{
  const svc = new SessionService(db, {}, new OrchestrationControl());
  svc.handleModalHoldReleased(WK, { releasedBy: "manager", bySessionId: MGR, reason: "why", force: true, held: true, candidate: true });
  const ev = db.listEventsForWorker(WK).filter((e) => e.kind === "modal_hold_released");
  check("(2) handleModalHoldReleased files ONE modal_hold_released event under the worker's manager",
    ev.length === 1 && ev[0].managerSessionId === MGR && ev[0].workerSessionId === WK);
  // `projectId` is stamped by Db.appendEvent on every durable audit kind (it must outlive the session), so it is expected here.
  check("(2) its detail is exactly {releasedBy, bySessionId, reason, force, held, candidate} + the durable projectId stamp",
    JSON.stringify(Object.keys(ev[0].detail).sort()) === JSON.stringify(["bySessionId", "candidate", "force", "held", "projectId", "reason", "releasedBy"])
    && ev[0].detail.projectId === proj
    && ev[0].detail.releasedBy === "manager" && ev[0].detail.bySessionId === MGR && ev[0].detail.reason === "why");
}

// ---------- (3) the real tool ----------
const ptyCalls = [];
let ptyResult = { released: true, held: true, candidate: true };
const ptyStub = { releaseModalHold(id, opts) { ptyCalls.push({ id, opts }); return ptyResult; } };
const sessionsStub = {
  // the REAL service method, bound to a minimal {db, pty}: exact-parent write guard + manager provenance
  releaseWorkerModalHold(managerSessionId, workerSessionId, opts) {
    return SessionService.prototype.releaseWorkerModalHold.call({ db, pty: ptyStub }, managerSessionId, workerSessionId, opts);
  },
  peekPendingMerge() { return undefined; }, listPendingSpawns() { return []; }, listCapQueuedSpawns() { return []; },
  isArchivedWithoutReport() { return false; }, async getDanglingWorkers() { return []; },
};
const router = new OrchestrationMcpRouter(db, /** @type {any} */ (sessionsStub));
const connect = async (sessionId, role) => {
  const server = router.buildServer(sessionId, role);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: `msmr-${role}`, version: "0" });
  await client.connect(clientT);
  return client;
};
const callRaw = async (client, args) => {
  try { const res = await client.callTool({ name: "worker_release_modal_hold", arguments: args }); return { isError: res.isError === true, body: (() => { try { return JSON.parse(res.content[0].text); } catch { return { error: res.content?.[0]?.text }; } })() }; }
  catch (e) { return { isError: true, body: { error: String(e?.message ?? e) } }; }
};

const mgrClient = await connect(MGR, "manager");
const toolNames = async (client) => (await client.listTools()).tools.map((t) => t.name);
check("(3) the tool is listed on the MANAGER surface", (await toolNames(mgrClient)).includes("worker_release_modal_hold"));
const desc = (await mgrClient.listTools()).tools.find((t) => t.name === "worker_release_modal_hold")?.description ?? "";
check("(3) its description tells the manager to read the transcript and names the false-hold (quoted text) force case, and never says it presses a key",
  /worker_transcript/.test(desc) && /QUOTING/.test(desc) && /force/.test(desc) && /NEVER answers a dialog/.test(desc));
check("(3) its description carries no dialog footer text", !/Esc to cancel/.test(desc) && !/Enter to confirm/.test(desc));
for (const role of ["worker", "assistant"]) {
  let names = null;
  try { const c = await connect(role === "worker" ? WK : MGR, role); names = await toolNames(c); await c.close(); } catch (e) { console.log(`  (could not build the ${role} surface: ${e?.message})`); }
  check(`(3) the ${role} surface does NOT list the tool (and the surface was really built: it lists other tools)`, Array.isArray(names) && names.length > 0 && !names.includes("worker_release_modal_hold"));
}

// own worker released, with manager provenance
ptyCalls.length = 0;
const own = await callRaw(mgrClient, { workerSessionId: WK, reason: "  transcript shows no dialog  " });
check("(3) own worker: released, with the held/candidate flags", own.body.released === true && own.body.held === true && own.body.candidate === true);
check("(3) the pty release was called ONCE with manager provenance + the trimmed reason and NO force",
  ptyCalls.length === 1 && ptyCalls[0].id === WK && ptyCalls[0].opts.force === false && ptyCalls[0].opts.by.kind === "manager"
  && ptyCalls[0].opts.by.sessionId === MGR && ptyCalls[0].opts.by.reason === "transcript shows no dialog");

// another manager's worker refused, pty untouched
ptyCalls.length = 0;
const foreign = await callRaw(mgrClient, { workerSessionId: WK_OTHER, reason: "not mine" });
check("(3) another manager's worker is REFUSED ('not your worker') and the pty is never touched", foreign.body.error === "not your worker" && ptyCalls.length === 0);
// The service method is its own (exact-parent) guard behind the router's lineage check: prove it independently, router bypassed.
let svcThrew = null;
try { sessionsStub.releaseWorkerModalHold(MGR, WK_OTHER, { force: true, reason: "direct" }); } catch (e) { svcThrew = e.message; }
check("(3) the service method itself refuses a non-child worker with the pty untouched (router bypassed)", svcThrew === "not your worker" && ptyCalls.length === 0);

// stillOnScreen soft refusal without force; force+reason releases
ptyCalls.length = 0;
ptyResult = { released: false, held: true, candidate: true, stillOnScreen: true };
const still = await callRaw(mgrClient, { workerSessionId: WK, reason: "check" });
check("(3) stillOnScreen is soft-refused without force: released:false, stillOnScreen:true and a hint (not an error)",
  still.isError === false && still.body.released === false && still.body.stillOnScreen === true && typeof still.body.hint === "string" && !still.body.error);
ptyResult = { released: true, held: true, candidate: true };
const forced = await callRaw(mgrClient, { workerSessionId: WK, force: true, reason: "false hold from quoted output" });
check("(3) force:true with a reason releases and passes force through to the pty",
  forced.body.released === true && ptyCalls.length === 2 && ptyCalls[1].opts.force === true && ptyCalls[1].opts.by.reason === "false hold from quoted output");

// reason is REQUIRED on every call
ptyCalls.length = 0;
const noReason = await callRaw(mgrClient, { workerSessionId: WK });
const blank = await callRaw(mgrClient, { workerSessionId: WK, reason: "   " });
const forceNoReason = await callRaw(mgrClient, { workerSessionId: WK, force: true });
const tooLong = await callRaw(mgrClient, { workerSessionId: WK, reason: "x".repeat(301) });
check("(3) a missing reason is refused (unforced)", noReason.isError || !!noReason.body.error);
check("(3) a blank reason is refused with a readable error", /non-empty reason/.test(blank.body.error ?? ""));
check("(3) force without a reason is refused", forceNoReason.isError || !!forceNoReason.body.error);
check("(3) an over-long reason is refused", /too long/.test(tooLong.body.error ?? ""));
check("(3) none of the refused calls reached the pty", ptyCalls.length === 0);

// an exited worker (no live pty): the tool reports nothing to release, never an error
ptyResult = { released: false, held: false, candidate: false };
const exitedBody = (await callRaw(mgrClient, { workerSessionId: WK, reason: "worker already exited" })).body;
check("(3) a worker with no live pty returns {released:false, held:false, candidate:false} (nothing to release), not an error",
  exitedBody.released === false && exitedBody.held === false && exitedBody.candidate === false && !exitedBody.error);
ptyResult = { released: true, held: true, candidate: true };
await mgrClient.close();

// (3b) lineage: the successor's own call self-heals the stale link and the predecessor's worker becomes releasable;
//      the RETIRED predecessor is refused outright (it no longer owns the fleet).
{
  ptyCalls.length = 0;
  const succ = await connect(SUCC, "manager");
  const viaSucc = await callRaw(succ, { workerSessionId: WK_PRED, reason: "predecessor's worker, held" });
  check("(3b) a successor manager releases a PREDECESSOR-lineage worker (selfHealWorkerLink relinks it first)",
    viaSucc.body.released === true && ptyCalls.length === 1 && ptyCalls[0].opts.by.sessionId === SUCC && db.getSession(WK_PRED).parentSessionId === SUCC);
  await succ.close();

  ptyCalls.length = 0;
  const pred = await connect(PRED, "manager");
  const viaPred = await callRaw(pred, { workerSessionId: WK_PRED, reason: "from the retired manager" });
  check("(3b) a superseded (recycled) caller is REFUSED outright and the pty is never touched",
    /being retired/.test(viaPred.body.error ?? "") && ptyCalls.length === 0);
  await pred.close();
}

// (4) the ONE shared reason validator + the manager-worded refusal (the owner's wording is untouched)
{
  const { validateModalReleaseReason, MODAL_RELEASE_REASON_MAX, MODAL_RESOLVE_STEPS } = await import("../dist/pty/modal-hold-text.js");
  const { MODAL_HOLD_REFUSAL, MODAL_HOLD_REFUSAL_MANAGER } = await import("../dist/pty/host.js");
  check("(4) validator: trims, accepts a normal reason", (() => { const r = validateModalReleaseReason("  ok  "); return r.ok && r.reason === "ok"; })());
  check("(4) validator: refuses missing / blank / non-string / over-long", !validateModalReleaseReason(undefined).ok && !validateModalReleaseReason("   ").ok && !validateModalReleaseReason(5).ok && !validateModalReleaseReason("x".repeat(MODAL_RELEASE_REASON_MAX + 1)).ok && validateModalReleaseReason("x".repeat(MODAL_RELEASE_REASON_MAX)).ok);
  check("(4) the MANAGER refusal names worker_release_modal_hold; the OWNER composer 409 text stays exactly the owner-worded one",
    /worker_release_modal_hold/.test(MODAL_HOLD_REFUSAL_MANAGER) && MODAL_HOLD_REFUSAL_MANAGER.includes(MODAL_RESOLVE_STEPS)
    && MODAL_HOLD_REFUSAL === `session is held on an unrecognized on-screen prompt; ${MODAL_RESOLVE_STEPS}` && !/worker_release_modal_hold/.test(MODAL_HOLD_REFUSAL));
  check("(4) host: modalHoldRefusal (owner) vs modalHoldRefusalForManager (manager) on a held session",
    host.modalHoldRefusal("sess-candidate-only") === null && host.modalHoldRefusalForManager("sess-candidate-only") === null); // released above: control = both null when not blocked
  const fb = spawnOne("sess-refusal-wording", "worker");
  fb.feed(MODAL);
  check("(4) host: while blocked, the owner variant is MODAL_HOLD_REFUSAL and the manager variant is MODAL_HOLD_REFUSAL_MANAGER",
    host.modalHoldRefusal("sess-refusal-wording") === MODAL_HOLD_REFUSAL && host.modalHoldRefusalForManager("sess-refusal-wording") === MODAL_HOLD_REFUSAL_MANAGER);
}

try { db.close(); } catch { /* ignore */ }
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
