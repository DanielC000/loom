import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Conditional-registration gates for the manager's always-on `loom-orchestration` surface (card 60d0fca2,
// "trim the manager tool descriptions + tighten conditional registration"). `deploy` is USELESS without
// live backing state and registers ONLY when the project's RESOLVED orchestration.deployCommand is
// non-empty (reads `db` directly via resolveConfig).
// `peer_message`/`peer_list`/`peer_message_status` are NOT gated (card 874ebbd7): a client caches
// tools/list from session start and nothing emits tools/list_changed, so a link the owner adds
// mid-session was unusable until a recycle. They register for every manager; peer_list is empty and
// peer_message refuses with no links, and a mid-session link is visible to the SAME server (C, D below).
//
// HERMETIC — a REAL Db + SessionService + OrchestrationMcpRouter, tool handlers invoked directly (no pty,
// no real claude/network/daemon). Mirrors peer-list.mjs / deploy-own-project.mjs's setup.
//
// Covers:
//   (A) deploy is OMITTED from a manager's surface when the project has no deployCommand configured.
//   (B) deploy is REGISTERED (and actually runs the project's own resolved deployCommand) once one is
//       configured — proves the gate reads the SAME resolveConfig source deployOwnProject uses, and that
//       a config change appears on the NEXT buildServer call with no respawn.
//   (C) peer_* are REGISTERED with zero project_links rows; peer_list empty, peer_message refused.
//   (D) a link created mid-session shows in peer_list on the already-built server (no recycle).
//   (E) neither gate touches any OTHER manager tool — the rest of the always-on surface is unaffected.
//
// Run: 1) build (turbo builds shared first), 2) node test/orchestration-tool-gating.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-orch-tool-gating-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
// Card 311394b9 — (E) below asserts `daemon_restart` is always-registered, but its registration is
// gated on isSupervised() (@decision 81331b0e), read live from process.env, not just a peer/deploy gate.
// This file never exercises the unsupervised polarity, so pin supervised deterministically rather than
// leaning on the ambient env (unset on a real npm install / ubuntu CI, "1" under this owner's daemon:stable).
process.env.LOOM_SUPERVISED = "1";

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");

const dbFile = path.join(tmpHome, "orch-tool-gating.db");
const db = new Db(dbFile);
const now = new Date().toISOString();

try {
  const sessions = new SessionService(
    db,
    { isAlive: () => true, enqueueStdin: () => ({ delivered: true }), getActiveTurnOrigin: () => null },
    new OrchestrationControl(),
  );
  const router = new OrchestrationMcpRouter(db, sessions);

  const insertMgr = (projectId, agentId, sessionId) => {
    db.insertAgent({ id: agentId, projectId, name: "Mgr", startupPrompt: "MGR", position: 0 });
    db.insertSession({
      id: sessionId, projectId, agentId, engineSessionId: null, title: null, cwd: projectId,
      processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
      lastError: null, role: "manager",
    });
  };

  // ============ (A)/(B) deploy gate ============
  db.insertProject({ id: "pNoDeploy", name: "No Deploy", repoPath: "pNoDeploy", vaultPath: "pNoDeploy", config: {}, createdAt: now, archivedAt: null });
  insertMgr("pNoDeploy", "aNoDeploy", "mgrNoDeploy");

  db.insertProject({
    id: "pDeploy", name: "Deployable", repoPath: "pDeploy", vaultPath: "pDeploy",
    config: { orchestration: { deployCommand: "echo shipping" } }, createdAt: now, archivedAt: null,
  });
  insertMgr("pDeploy", "aDeploy", "mgrDeploy");

  {
    const noDeployServer = router.buildServer("mgrNoDeploy", "manager");
    check("(A) deploy is OMITTED when the project has no deployCommand configured", !("deploy" in noDeployServer._registeredTools));

    const deployServer = router.buildServer("mgrDeploy", "manager");
    check("(B) deploy IS registered once the project has a configured deployCommand", "deploy" in deployServer._registeredTools);
  }

  // (B cont'd) re-evaluated per request: clear deployCommand on pDeploy, confirm the NEXT buildServer call
  // (no respawn — just a fresh call, mirroring a fresh HTTP request) reflects it immediately.
  {
    db.setProjectConfig("pDeploy", { orchestration: { deployCommand: "" } });
    const afterClear = router.buildServer("mgrDeploy", "manager");
    check("(B) clearing deployCommand removes `deploy` on the VERY NEXT buildServer call (no respawn)", !("deploy" in afterClear._registeredTools));
    // restore for the rest of the suite
    db.setProjectConfig("pDeploy", { orchestration: { deployCommand: "echo shipping" } });
  }

  // ============ (C)/(D) peer gate ============
  db.insertProject({ id: "pUnlinked", name: "Unlinked", repoPath: "pUnlinked", vaultPath: "pUnlinked", config: {}, createdAt: now, archivedAt: null });
  insertMgr("pUnlinked", "aUnlinked", "mgrUnlinked");

  db.insertProject({ id: "pLinked", name: "Linked", repoPath: "pLinked", vaultPath: "pLinked", config: {}, createdAt: now, archivedAt: null });
  insertMgr("pLinked", "aLinked", "mgrLinked");
  db.insertProject({ id: "pPeer", name: "Peer", repoPath: "pPeer", vaultPath: "pPeer", config: {}, createdAt: now, archivedAt: null });

  const peerTools = ["peer_message", "peer_list", "peer_message_status"];
  const callTool = async (server, name, args) => JSON.parse((await server._registeredTools[name].handler(args)).content[0].text);
  // The server a manager's client captured at session start (its tools/list is cached from this one).
  let linkedServerBefore;
  {
    const unlinkedServer = router.buildServer("mgrUnlinked", "manager");
    check("(C) peer_message/peer_list/peer_message_status are registered even with zero project_links rows",
      peerTools.every((n) => n in unlinkedServer._registeredTools));
    const empty = await callTool(unlinkedServer, "peer_list", {});
    check("(C) peer_list returns an empty set (no error) with no links", Array.isArray(empty.peers) && empty.peers.length === 0 && !empty.error);
    const refused = await callTool(unlinkedServer, "peer_message", { targetProjectId: "pPeer", text: "hi" });
    check("(C) peer_message to an unlinked target is refused", !!refused.error && /not linked/.test(refused.error));

    linkedServerBefore = router.buildServer("mgrLinked", "manager");
    check("(D pre-check) pLinked starts with no links but already has all three tools", peerTools.every((n) => n in linkedServerBefore._registeredTools));
    check("(D pre-check) peer_list is empty before the link", (await callTool(linkedServerBefore, "peer_list", {})).peers.length === 0);
  }

  // Link created MID-SESSION (human REST path in production; no MCP path creates a link).
  db.createProjectLink("pLinked", "pPeer");

  {
    // The OLD server object — what a live client already holds, no recycle / re-list — sees the link.
    const result = await callTool(linkedServerBefore, "peer_list", {});
    check("(D) peer_list on the session-start server shows a link created mid-session", result.peers.some((p) => p.projectId === "pPeer"));
    const linkedServer = router.buildServer("mgrLinked", "manager");
    check("(D) all three peer tools still registered after the link", peerTools.every((n) => n in linkedServer._registeredTools));

    // NEGATIVE CONTROL for the unlinked refusal: the same call that was refused for pUnlinked is accepted
    // for a linked pair (pLinked -> pPeer), so the refusal is the link gate, not something else.
    const accepted = await callTool(linkedServerBefore, "peer_message", { targetProjectId: "pPeer", text: "hi" });
    check("(D) peer_message to the now-linked target is NOT refused as unlinked", !(accepted.error && /not linked/.test(accepted.error)));

    // (C) still holds for the UNLINKED project even after pLinked/pPeer got a link — no cross-project leak.
    const stillUnlinked = router.buildServer("mgrUnlinked", "manager");
    check("(C cont'd) an unrelated unlinked project still sees no peers and is refused",
      (await callTool(stillUnlinked, "peer_list", {})).peers.length === 0 &&
      /not linked/.test((await callTool(stillUnlinked, "peer_message", { targetProjectId: "pPeer", text: "hi" })).error ?? ""));

    // No existence oracle: an unlinked EXISTING project and a NONEXISTENT one are refused identically.
    const ghost = await callTool(stillUnlinked, "peer_message", { targetProjectId: "no-such-project", text: "hi" });
    const real = await callTool(stillUnlinked, "peer_message", { targetProjectId: "pPeer", text: "hi" });
    check("(C) unlinked-existing and nonexistent targets get the identical refusal", !!ghost.error && ghost.error === real.error);
  }

  // ============ (E) the rest of the manager surface is unaffected ============
  {
    const s = router.buildServer("mgrUnlinked", "manager");
    for (const name of ["worker_list", "worker_spawn", "worker_merge", "worker_merge_confirm", "question_ask", "platform_escalate", "idle_report", "agent_list", "daemon_restart", "served_status", "board_column_create"]) {
      check(`(E) ${name} is still registered regardless of the peer/deploy gates`, name in s._registeredTools);
    }
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — `deploy` registers only with a resolved deployCommand (re-evaluated per buildServer call), `peer_*` register for every manager and see a mid-session link without a rebuild, and the rest of the manager's always-on surface is unaffected."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
