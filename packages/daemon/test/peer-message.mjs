import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Cross-project MANAGER<->MANAGER channel (board card 2349d90c) — a manager may message a LINKED peer
// project's manager via the new `peer_message` orchestration tool, gated server-side on the owner-declared
// `project_links` table (human-only, no MCP path). DETERMINISTIC + CLAUDE-FREE + NETWORK-FREE, mirrors
// platform-messaging.mjs: a REAL Db + SessionService driven against a FAKE pty (enqueueStdin spied so we
// can assert delivery routing + framing + kind), the REAL OrchestrationMcpRouter (manager surface) and
// PlatformMcpRouter (to prove no project-link MCP tool exists anywhere), each driven over an in-process
// MCP InMemoryTransport (no HTTP, no external daemon).
//
// Proves the DoD:
//   (1) LINK gate: an UNLINKED target project is rejected — a manager can reach ONLY a declared-linked peer.
//   (2) manager<->manager ONLY: delivers to the target project's LIVE manager; a live WORKER in the target
//       project (no live manager there) is never matched — the message boards instead.
//   (3) self/same-project target rejected.
//   (4) nonexistent target project rejected.
//   (5) NOT-LIVE (no live manager at all) target boards a durable card on the target's OWN board instead
//       of being dropped.
//   (4b) a LINKED but ARCHIVED target is rejected outright — NOT dead-lettered as a board card on a
//       board nobody watches (the archived-target gap this test guards against).
//   (6) delivery is framed + kind:"agent" (one-per-turn), via the same enqueueDurableMessage channel as
//       worker_message/session_message — no privilege travels, just a data message.
//   (7) a `cross_project_message` audit event is recorded for both the live-delivery and boarded cases.
//   (8) rate limiting caps a flood from the same origin manager session.
//   (9) the project-link WRITE has NO MCP reachability — no tool on the platform OR manager surface can
//       create/delete a project_links row.
//   (11)/(12) CARD dfc3b014 — findLiveManagerForProject routing: a live, genuinely still-halted
//       predecessor (dead successor, matching halt event) is reachable (11); an ordinary in-flight recycle
//       (successor also live, no halt) still routes to the successor, unaffected (12).
//   (13) CARD dfc3b014 — NEGATIVE CONTROL for the EXCLUSION/BOARDING leg: a predecessor whose successor is
//       NOT live and is NOT a genuinely matching halt (no halt event at all) is excluded — the message
//       boards, it never reaches the stale predecessor. Must go RED if the predicate's final
//       `!!currentHaltedSuccessor(...)` check were ever weakened to an unconditional `true`.
//
// Run: 1) build (turbo builds shared first), 2) node test/peer-message.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- Hermetic LOOM_HOME + a sandboxed HOME (so nothing touches the real ~/.loom or ~/.claude). Set
// BEFORE importing dist (paths.ts reads LOOM_HOME at import time). ---
const tmpHome = path.join(os.tmpdir(), `loom-peer-msg-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME

import { requireHermeticEnv } from "./_guard.mjs";
import { commitAll } from "./_git-commit.mjs";
requireHermeticEnv(); // confirm LOOM_HOME is the temp dir (no port — this test runs no HTTP daemon)

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { __resetPeerMessageRateLimitState, PEER_MESSAGE_RATE_MAX } = await import("../dist/sessions/peer-message-guard.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

// --- a real temp git repo so any spawn has a valid cwd (createPty is faked → no real claude) ---
const repo = path.join(os.tmpdir(), `loom-peer-msg-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# peer_message test repo\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=peer@loom -c user.name=peer");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "pA", name: "Project A", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pB", name: "Project B", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pC", name: "Project C (unlinked)", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pD", name: "Project D (worker-only)", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pE", name: "Project E (archived)", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: now, reserved: false });
db.insertProject({ id: "pF", name: "Project F (halted predecessor)", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pG", name: "Project G (ordinary in-flight recycle)", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pH", name: "Project H (dead successor, NOT a matching halt)", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertAgent({ id: "agentA", projectId: "pA", name: "A", startupPrompt: "A", position: 0, profileId: null });
db.insertAgent({ id: "agentB", projectId: "pB", name: "B", startupPrompt: "B", position: 0, profileId: null });
db.insertAgent({ id: "agentD", projectId: "pD", name: "D", startupPrompt: "D", position: 0, profileId: null });
db.insertAgent({ id: "agentF", projectId: "pF", name: "F", startupPrompt: "F", position: 0, profileId: null });
db.insertAgent({ id: "agentG", projectId: "pG", name: "G", startupPrompt: "G", position: 0, profileId: null });
db.insertAgent({ id: "agentH", projectId: "pH", name: "H", startupPrompt: "H", position: 0, profileId: null });

// A links pB only (NOT pC) — the containment boundary under test.
db.createProjectLink("pA", "pB");
db.createProjectLink("pA", "pF");
db.createProjectLink("pA", "pG");
db.createProjectLink("pA", "pH");

const seedSession = (id, projectId, agentId, role, parent, processState = "live") => db.insertSession({
  id, projectId, agentId, engineSessionId: null, title: null, cwd: repo,
  processState, resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role, parentSessionId: parent ?? null,
});
seedSession("MGR_A", "pA", "agentA", "manager", null);           // the sending manager (pA)
seedSession("MGR_B", "pB", "agentB", "manager", null);           // the linked peer's LIVE manager
seedSession("WKR_D", "pD", "agentD", "worker", null);            // a live WORKER in pD — no live manager there

// Card dfc3b014 — pF: a genuinely still-halted predecessor (live) whose successor has since DIED. Seeded
// with insertSession directly (not the seedSession helper above) so gen/recycledFrom can be set.
db.insertSession({
  id: "MGR_F_OLD", projectId: "pF", agentId: "agentF", engineSessionId: null, title: null, cwd: repo,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null,
});
db.insertSession({
  id: "MGR_F_NEW", projectId: "pF", agentId: "agentF", engineSessionId: null, title: null, cwd: repo,
  processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null, gen: 1, recycledFrom: "MGR_F_OLD",
});
db.appendEvent({
  id: "halt-pf", ts: now, managerSessionId: "MGR_F_NEW", workerSessionId: "MGR_F_OLD", taskId: null,
  kind: "recycle_ownership_transfer_failed", detail: { recycledFrom: "MGR_F_OLD", gen: 1, failedSteps: ["wakes"] },
});

// Card dfc3b014 — pG: the ORDINARY in-flight-recycle shape (negative control) — predecessor live, successor
// ALSO live, no halt event at all. Fresh traffic must still route to the successor, unchanged.
db.insertSession({
  id: "MGR_G_OLD", projectId: "pG", agentId: "agentG", engineSessionId: null, title: null, cwd: repo,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null,
});
db.insertSession({
  id: "MGR_G_NEW", projectId: "pG", agentId: "agentG", engineSessionId: null, title: null, cwd: repo,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null, gen: 1, recycledFrom: "MGR_G_OLD",
});

// Card dfc3b014 — pH: a DEAD successor with NO matching halt event at all (not even a halt event naming a
// DIFFERENT successor — simply none). The exclusion/boarding leg's own negative control: MGR_H_OLD must be
// excluded (hasSuccessor true, successor not live, currentHaltedSuccessor undefined) so the message boards
// instead of reaching either the stale predecessor or the dead successor.
db.insertSession({
  id: "MGR_H_OLD", projectId: "pH", agentId: "agentH", engineSessionId: null, title: null, cwd: repo,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null,
});
db.insertSession({
  id: "MGR_H_NEW", projectId: "pH", agentId: "agentH", engineSessionId: null, title: null, cwd: repo,
  processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "manager", parentSessionId: null, gen: 1, recycledFrom: "MGR_H_OLD",
});

// Fake pty: capture createPty (spawn) + stop, AND spy enqueueStdin (full arg list, so we can assert the
// framing/source/kind the real enqueueDurableMessage channel uses) so we can prove delivery routing
// without a real claude TUI.
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.spawned = []; this.stopped = []; this.enqueued = []; }
  createPty(opts) { this.spawned.push(opts); return super.createPty(opts); }
  stop(id, mode) { this.stopped.push({ id, mode }); }
  // Card 417cea0a: also capture `onGiveUpExhausted` (real enqueueStdin's 12th positional arg) — every
  // existing assertion reads only id/text/source/kind off `enqueued` entries, so this is purely additive.
  // The park-coverage scenario below invokes it directly (mirrors give-up-exhausted-durable.mjs's own
  // `giveUpOn` primitive) to simulate a give-up without modelling the real host's pty/hook lifecycle.
  // Card 3f09f9ce: position 11 also accepts the real enqueueStdin's options-object tail overload
  // (production's `enqueueDurableMessage` migrated to it, bundling `onGiveUpExhausted` INTO that object
  // instead of a separate 12th positional arg) — discriminate by shape, same as the real implementation.
  enqueueStdin(id, text, source, _onDeliver, _opts, kind, _questionId, _ownerText, _proactive, _senderId, tail, onGiveUpExhaustedPositional) {
    const isTailObject = typeof tail === "object" && tail !== null;
    const onGiveUpExhausted = isTailObject ? tail.onGiveUpExhausted : onGiveUpExhaustedPositional;
    this.enqueued.push({ id, text, source, kind, onGiveUpExhausted });
    return { delivered: true };
  }
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new SeamHost(events);
const svc = new SessionService(db, host, new OrchestrationControl());
const platform = new PlatformMcpRouter(db, svc);
const orch = new OrchestrationMcpRouter(db, svc);

const parse = (res) => JSON.parse(res.content[0].text);

async function connect(server) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "peer-message-test", version: "0" });
  await client.connect(clientT);
  return client;
}

try {
  const mgrAClient = await connect(orch.buildServer("MGR_A", "manager"));
  const mCall = async (name, args) => parse(await mgrAClient.callTool({ name, arguments: args }));
  const mgrTools = (await mgrAClient.listTools()).tools.map((t) => t.name);
  check("(0) peer_message is registered on the MANAGER surface", mgrTools.includes("peer_message"));

  // ===================== (1) LINK gate — an unlinked target is rejected =====================
  const unlinked = await mCall("peer_message", { targetProjectId: "pC", text: "hi from pA" });
  check("(1) an UNLINKED target project is rejected (no delivery, no board)",
    !!unlinked.error && /not linked/.test(unlinked.error));

  // ===================== (2) manager<->manager ONLY — a live worker never matches ===============
  // pD has no link to pA either, but even setting that aside: link pA<->pD and prove a live WORKER in pD
  // (no live manager there) is never delivered to — the tool must fall through to boarding.
  db.createProjectLink("pA", "pD");
  // pE is linked too, but soft-archived — the archived-target guard under test.
  db.createProjectLink("pA", "pE");
  const enqBeforeD = host.enqueued.length;
  const tasksDBefore = db.listTasks("pD").length;
  const toWorkerOnly = await mCall("peer_message", { targetProjectId: "pD", text: "is anyone home" });
  check("(2) a target project whose ONLY live session is a WORKER never gets the message delivered to it",
    !host.enqueued.slice(enqBeforeD).some((e) => e.id === "WKR_D"));
  check("(2) instead it BOARDS on the target project's own board (deliveryStatus boarded + taskId)",
    toWorkerOnly.deliveryStatus === "boarded" && !!toWorkerOnly.taskId && !toWorkerOnly.error &&
    db.listTasks("pD").length === tasksDBefore + 1);
  const boardedD = db.getTask(toWorkerOnly.taskId);
  check("(2) the boarded card landed on pD (the target project), not pA", boardedD?.projectId === "pD");

  // ===================== (3) self/same-project target rejected =====================
  const selfTarget = await mCall("peer_message", { targetProjectId: "pA", text: "talking to myself" });
  check("(3) targeting your OWN project is rejected", !!selfTarget.error && /own project/.test(selfTarget.error));

  // ===================== (4) nonexistent target project rejected =====================
  const ghost = await mCall("peer_message", { targetProjectId: "ghost-project", text: "hello?" });
  check("(4) a nonexistent target project is rejected", !!ghost.error && /not linked/.test(ghost.error) && ghost.error === unlinked.error);

  // ============== (4b) a LINKED but ARCHIVED target is rejected, not dead-lettered as a board card ======
  const tasksEBefore = db.listTasks("pE").length;
  const toArchived = await mCall("peer_message", { targetProjectId: "pE", text: "are you still there?" });
  check("(4b) a linked-but-archived target project is rejected", !!toArchived.error && /archived/.test(toArchived.error));
  check("(4b) NO board card was created on the archived target's board", db.listTasks("pE").length === tasksEBefore);

  // ===================== (5)+(6) linked + LIVE manager — delivers framed, kind:"agent" =====================
  const enqBeforeB = host.enqueued.length;
  const delivered = await mCall("peer_message", { targetProjectId: "pB", text: "what's your webhook payload shape?" });
  check("(5) a linked target WITH a live manager delivers live (deliveryStatus delivered-live)",
    delivered.deliveryStatus === "delivered-live" && !delivered.error);
  const lastEnq = host.enqueued[host.enqueued.length - 1];
  check("(6) delivered to MGR_B specifically, framed [loom:from-manager · Project A · projectId:pA · sessionId:MGR_A · last-inbound-this-session:none · last-inbound-project:none], kind:\"agent\" (one-per-turn)",
    host.enqueued.length === enqBeforeB + 1 && lastEnq.id === "MGR_B" && lastEnq.kind === "agent" &&
    lastEnq.text.startsWith("[loom:from-manager · Project A · projectId:pA · sessionId:MGR_A · last-inbound-this-session:none · last-inbound-project:none]\n") &&
    lastEnq.text.includes("what's your webhook payload shape?"));

  // ====== (6b) the stamped id lets the RECIPIENT reply via peer_message with NO human relay ======
  // Prove the round-trip: parse the origin projectId out of the delivered frame (exactly as a recipient
  // manager would read it off its inbound turn) and use it as `targetProjectId` on a peer_message call
  // made AS the recipient (MGR_B) — this is the whole point of the stamp: a reply with no human relay.
  const stampMatch = lastEnq.text.match(/^\[loom:from-manager · .* · projectId:(\S+) · sessionId:(\S+) · last-inbound-this-session:\S+ · last-inbound-project:\S+\]/);
  check("(6b) the delivered frame carries a parseable projectId + sessionId stamp",
    !!stampMatch && stampMatch[1] === "pA" && stampMatch[2] === "MGR_A");
  const mgrBClient = await connect(orch.buildServer("MGR_B", "manager"));
  const bCall = async (name, args) => parse(await mgrBClient.callTool({ name, arguments: args }));
  const enqBeforeReply = host.enqueued.length;
  const reply = await bCall("peer_message", { targetProjectId: stampMatch[1], text: "here's the payload shape" });
  check("(6b) MGR_B replies using ONLY the stamped projectId — delivered live back to MGR_A, no human relay",
    reply.deliveryStatus === "delivered-live" && !reply.error &&
    host.enqueued.length === enqBeforeReply + 1 &&
    host.enqueued[host.enqueued.length - 1].id === "MGR_A" &&
    host.enqueued[host.enqueued.length - 1].text.includes("here's the payload shape"));
  await mgrBClient.close();

  // ===================== (7) audit event recorded (both directions traceable) =====================
  check("(7) a cross_project_message audit event was recorded under the sending manager (origin/target/text)",
    db.listEvents("MGR_A").some((e) => e.kind === "cross_project_message" &&
      e.detail?.originProjectId === "pA" && e.detail?.targetProjectId === "pB" &&
      e.detail?.targetSessionId === "MGR_B" && e.detail?.deliveryStatus === "delivered-live"));
  check("(7) the boarded (2) case was ALSO audited, with no targetSessionId (no live manager)",
    db.listEvents("MGR_A").some((e) => e.kind === "cross_project_message" &&
      e.detail?.targetProjectId === "pD" && e.detail?.deliveryStatus === "boarded" && e.detail?.targetSessionId === null));

  await mgrAClient.close();

  // ===================== (8) rate limiting caps a flood from one origin manager =====================
  __resetPeerMessageRateLimitState();
  const floodClient = await connect(orch.buildServer("MGR_A", "manager"));
  const floodCall = async (i) => parse(await floodClient.callTool({ name: "peer_message", arguments: { targetProjectId: "pB", text: `flood ${i}` } }));
  let sawRateLimitError = false;
  for (let i = 0; i < PEER_MESSAGE_RATE_MAX + 5; i++) {
    const r = await floodCall(i);
    if (r.error && /rate limit/.test(r.error)) { sawRateLimitError = true; break; }
  }
  check(`(8) a flood past the ${PEER_MESSAGE_RATE_MAX}-call window is rejected with a rate-limit error`, sawRateLimitError);
  await floodClient.close();
  __resetPeerMessageRateLimitState(); // leave clean state behind

  // ===================== (9) project-link WRITE has NO MCP reachability =====================
  const platformTools = (await (async () => {
    const c = await connect(platform.buildServer());
    const tools = (await c.listTools()).tools.map((t) => t.name);
    await c.close();
    return tools;
  })());
  const allMcpToolNames = [...mgrTools, ...platformTools];
  check("(9) NO tool on the manager OR platform MCP surface can create/delete a project link",
    !allMcpToolNames.some((n) => /project.?link/i.test(n)));

  // ========= (11)/(12) Card dfc3b014 — findLiveManagerForProject routing (fresh client; mgrAClient is
  // already closed above). =========
  const routingClient = await connect(orch.buildServer("MGR_A", "manager"));
  const routingCall = async (args) => parse(await routingClient.callTool({ name: "peer_message", arguments: args }));

  // (11) a live, still-halted predecessor is reachable — pF's successor (MGR_F_NEW) is exited/dead, so the
  // predecessor (MGR_F_OLD) stays live and must receive fresh peer traffic instead of it boarding.
  const enqBeforeF = host.enqueued.length;
  const tasksFBefore = db.listTasks("pF").length;
  const toHalted = await routingCall({ targetProjectId: "pF", text: "still there?" });
  check("(11) a live, still-halted predecessor (dead successor) delivers LIVE", toHalted.deliveryStatus === "delivered-live" && !toHalted.error);
  check("(11) delivered to the PREDECESSOR (MGR_F_OLD), not boarded, not the dead successor",
    host.enqueued.slice(enqBeforeF).some((e) => e.id === "MGR_F_OLD") && db.listTasks("pF").length === tasksFBefore);

  // (12) NEGATIVE CONTROL: ordinary in-flight recycle is unaffected — pG's successor (MGR_G_NEW) is ALSO
  // live, no halt event at all — fresh traffic must still route to the successor (the pre-existing,
  // unchanged behavior `findLiveManagerForProject` must not regress).
  const enqBeforeG = host.enqueued.length;
  const toInFlight = await routingCall({ targetProjectId: "pG", text: "handoff in progress?" });
  check("(12) an ordinary in-flight recycle (successor also live) still delivers LIVE", toInFlight.deliveryStatus === "delivered-live" && !toInFlight.error);
  check("(12) delivered to the SUCCESSOR (MGR_G_NEW), never the about-to-retire predecessor",
    host.enqueued.slice(enqBeforeG).some((e) => e.id === "MGR_G_NEW") && !host.enqueued.slice(enqBeforeG).some((e) => e.id === "MGR_G_OLD"));

  // (13) NEGATIVE CONTROL for the EXCLUSION/BOARDING leg — pH's successor (MGR_H_NEW) is dead and NO halt
  // event names it at all, so MGR_H_OLD must NOT be treated as a valid live-manager target. This is the
  // check that must go RED if findLiveManagerForProject's final `!!currentHaltedSuccessor(...)` were ever
  // weakened to an unconditional `true`.
  const enqBeforeH = host.enqueued.length;
  const tasksHBefore = db.listTasks("pH").length;
  const toExcluded = await routingCall({ targetProjectId: "pH", text: "anyone home?" });
  check("(13) a dead successor with NO matching halt excludes the predecessor — BOARDS instead of delivering",
    toExcluded.deliveryStatus === "boarded" && !toExcluded.error && db.listTasks("pH").length === tasksHBefore + 1);
  check("(13) neither MGR_H_OLD nor MGR_H_NEW was ever enqueued to",
    !host.enqueued.slice(enqBeforeH).some((e) => e.id === "MGR_H_OLD" || e.id === "MGR_H_NEW"));
  await routingClient.close();

  // ===================== (10) Card 417cea0a — PARK COVERAGE: this file had ZERO park coverage before this =====
  // ===== (negative grep for "park", case-insensitive: 0 hits). A peer_message sender (MGR_A) is NEVER the ===
  // ===== target's parentSessionId, so this used to be exactly the case the [loom:redelivery-parked] notice's =
  // ===== prescribed-action fix (card 417cea0a, DoD item 1) targeted: the honest "no cross-session read" ======
  // ===== clause, never the impossible worker_list/worker_status instruction. Card 0f693dea SUPERSEDES the ====
  // ===== "no read exists" half for exactly this case: a peer_message sender now gets pointed at =============
  // ===== peer_message_status instead (a real, working check), since that's the dead end the card measured. ==
  const parkClient = await connect(orch.buildServer("MGR_A", "manager"));
  const parkCall = async (args) => parse(await parkClient.callTool({ name: "peer_message", arguments: args }));
  const enqBeforePark = host.enqueued.length;
  const parkSend = await parkCall({ targetProjectId: "pB", text: "PEER_PARK_TEST" });
  const firstDispatch = host.enqueued.slice(enqBeforePark).find((e) => e.id === "MGR_B");
  check("(10) setup: the peer dispatch to MGR_B carried a give-up hook", typeof firstDispatch?.onGiveUpExhausted === "function");
  firstDispatch.onGiveUpExhausted(); // chainDepth 0 exhausted, below GIVE_UP_REMINT_LIMIT (default 1) → RE-MINT
  const remint = host.enqueued.slice(enqBeforePark).find((e) => e.id === "MGR_B" && e !== firstDispatch);
  check("(10) setup: the give-up RE-MINTED a fresh dispatch to MGR_B", typeof remint?.onGiveUpExhausted === "function");
  remint.onGiveUpExhausted(); // chainDepth 1 not < GIVE_UP_REMINT_LIMIT(1) → terminal PARK → notice to MGR_A

  const parkedNote = host.enqueued.slice(enqBeforePark).reverse().find((e) => e.id === "MGR_A" && e.text.includes("[loom:redelivery-parked]"));
  check("(10) PARK COVERAGE: the peer sender (MGR_A) got a [loom:redelivery-parked] notice", !!parkedNote);
  check("(10) card 0f693dea: a genuine peer sender now gets pointed at peer_message_status, naming its OWN root msgId — not the old dead-end 'no cross-session read' text",
    !!parkedNote && parkedNote.text.includes("peer_message_status") && parkedNote.text.includes(parkSend.msgId.slice(0, 8))
    && !parkedNote.text.includes("no cross-session") && !parkedNote.text.includes("transcript/state read available"));
  check("(10) PARK COVERAGE: the impossible worker_list/worker_status instruction is NEVER offered to a peer sender",
    !!parkedNote && !parkedNote.text.includes("worker_list"));

  // (10b) card 0f693dea CR Major-1 follow-up: query with THE VALUE THE NOTICE ACTUALLY CONTAINS — an 8-char
  // PREFIX (the notice never prints a full msgId) — not the full id the test happens to have lying around.
  // A full-id query would pass even if the tool rejected prefixes outright, which is exactly the dead-end
  // regression Code Review caught here: the notice handing out a value its own named tool then rejected.
  const notedPrefix = (parkedNote.text.match(/Check (\S+) via peer_message_status/) || [])[1];
  check("(10b) setup: extracted the exact msgId prefix the notice text carries", typeof notedPrefix === "string" && notedPrefix === parkSend.msgId.slice(0, 8));
  const parkStatus = parse(await parkClient.callTool({ name: "peer_message_status", arguments: { msgId: notedPrefix } }));
  check("(10b) the EXACT value the parked notice handed MGR_A (an 8-char prefix) resolves via peer_message_status to state:\"parked\"",
    parkStatus.found === true && parkStatus.state === "parked");
  await parkClient.close();

  // Defense in depth: the service method itself rejects a non-manager caller.
  let svcRejected = false;
  try { svc.messagePeerManager("WKR_D", "pB", "x"); } catch (e) { svcRejected = /manager-only/.test(e.message); }
  check("(defense in depth) svc.messagePeerManager rejects a non-manager caller", svcRejected);
} finally {
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — peer_message is manager-gated, delivers ONLY to a linked peer project's LIVE manager (never a worker/other role there — falls through to a durable board card instead), rejects an unlinked/self/nonexistent/archived target (an archived target never dead-letters a board card), frames + delivers kind:\"agent\" one-per-turn via the shared enqueueDurableMessage channel, records a cross_project_message audit event both live and boarded, rate-limits a flood from one origin manager, and the project_links WRITE has no MCP path on any surface — claude-free, network-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
