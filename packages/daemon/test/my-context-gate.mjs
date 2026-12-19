import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// `my_context` now folds in the project's RESOLVED gateCommand, READ-ONLY (PL Auditor finding #9, PL
// signed off on option (b)). HERMETIC like idle-report.mjs / inbox-pull.mjs: isolated temp DB, imports
// dist/* + @loom/shared, NO daemon, NO real claude, NO pty. Covers:
//   (G) The myContext projection resolves gateCommand via resolveConfig (the ONE config mechanism):
//        - project WITH a per-project gateCommand override → {configured:true, command:<resolved>}
//        - project with NO gate (empty default) → {configured:false, command:null, note:<ask-owner>}
//        - available to BOTH a manager and a worker session (it's project-derived, any role)
//        - resolves LIVE: a human setProjectConfig is reflected with no restart
//        - a session whose project is gone resolves gracefully to the "none configured" sentinel
//        - the unmeasured-context branch (ctxInputTokens null) ALSO carries gateCommand
//   (T) Card 89257222: gateCommand ALSO carries the resolved `timeoutMs`, via the SAME
//       resolveConfig(...).orchestration.gateCommandTimeoutMs path the gate itself enforces:
//        - a project OVERRIDING the timeout reports the OVERRIDE, not the 600000 platform default
//          (card bc74fcaf, raised from 120000 — the case that matters: a broken implementation silently
//          reporting the default would look authoritative and be wrong for every project that overrides)
//        - a project with NO override still reports the (600000) default
//        - timeoutMs is present even when NO gateCommand is configured (the timeout still governs
//          whatever gate the project later sets)
//        - no elevated-only field (anything platform.ts-only) leaks onto this ordinary surface
//   (S) SURFACE — my_context stays READ-ONLY: NO set/propose/confirm gate tool is registered on the
//       manager or worker surface (the trust boundary is untouched), and the worker surface is still
//       exactly { gate_queue, gate_status, my_context, run_gate, worker_report }.
//   (W) Pre-first-turn contextWindow/model reflect the session's CONFIGURED profile model (not the
//       misleading DEFAULT_CONTEXT_WINDOW/null), with an explicit measured:false marker either way.
//   (I) Card 7fcb586a: my_context returns `loomSessionId` (the daemon's OWN, Loom-namespaced session row
//       id — never a bare `sessionId`) alongside `engineSessionId` (the SEPARATE engine-namespaced id) —
//       asserted by EQUALITY against the real row id, not merely "looks like a uuid" (a shape check can't
//       discriminate the two namespaces, which is the entire bug this card reports), PLUS a same-router
//       distinctness check that the two fields aren't wired to the same source. VERIFIED RED FOR REAL:
//       reverting the myContext() src change and rebuilding made these equality checks fail (6 failures
//       in this file, re-measured after a later test-set change — see the (I) section comment below for
//       the current count) before the fix was restored — a manual revert-rebuild cycle, not a check against a
//       hand-constructed object literal (an earlier draft's "positive control" compared literals it built
//       itself, which passes by construction regardless of what the router does — deleted). engineSessionId
//       is explicit null (never an absent key) before the SessionStart hook captures it. Both fields
//       present in BOTH the measured and pre-first-turn (unmeasured) return branches.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

function tmpDbFile(tag) {
  return path.join(os.tmpdir(), `loom-myctxgate-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
}
function rmDb(file) { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(file + ext, { force: true }); } catch { /* ignore */ } } }

const { Db } = await import("../dist/db.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");

// ============================ (G) gateCommand projection ============================
{
  const file = tmpDbFile("gate");
  const db = new Db(file);
  const now = new Date().toISOString();

  // Project G: a per-project gateCommand override (resolveConfig must surface THIS, not the default "").
  const GATE = "pnpm build && pnpm --filter @loom/daemon test:daemon";
  db.insertProject({
    id: "pG", name: "Gated", repoPath: "/x", vaultPath: "/x",
    config: { orchestration: { gateCommand: GATE } }, createdAt: now, archivedAt: null,
  });
  // Project N: NO gate configured (empty override → resolveConfig yields the "" default).
  db.insertProject({
    id: "pN", name: "NoGate", repoPath: "/y", vaultPath: "/y",
    config: {}, createdAt: now, archivedAt: null,
  });
  db.insertAgent({ id: "aG", projectId: "pG", name: "g", startupPrompt: "x", position: 0 });
  db.insertAgent({ id: "aN", projectId: "pN", name: "n", startupPrompt: "x", position: 0 });

  const mkSession = (id, projectId, agentId, role, measured) => db.insertSession({
    id, projectId, agentId, engineSessionId: null, title: null, cwd: "/x",
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role,
    ...(measured ? { ctxInputTokens: 120_000, ctxUpdatedAt: now, model: "claude-opus-4-8" } : {}),
  });

  // A MANAGER in the gated project (measured), a WORKER in the gated project (unmeasured), and a
  // manager in the un-gated project — so we exercise both roles AND both measured/unmeasured branches.
  mkSession("mgrG", "pG", "aG", "manager", true);
  mkSession("wkrG", "pG", "aG", "worker", false);
  mkSession("mgrN", "pN", "aN", "manager", true);

  const router = new OrchestrationMcpRouter(db, {});
  // TS `private` is not enforced at runtime (dist is plain JS) — idle-report.mjs already calls the
  // private buildServer the same way. So we read the projection directly off the method under test.
  const ctx = (id) => router.myContext(id);

  // Gated manager → configured:true with the RESOLVED command (the override, not the "" default).
  {
    const c = ctx("mgrG");
    check("(G) gated manager → gateCommand.configured true", c.gateCommand?.configured === true);
    check("(G) gated manager → gateCommand.command === the resolved override", c.gateCommand?.command === GATE);
    check("(G) gated manager → no spurious note when configured", c.gateCommand?.note === undefined);
    // The occupancy fields are unchanged (additive — measured session still reports its pct).
    check("(G) gated manager → measured occupancy preserved alongside gateCommand",
      c.ctxInputTokens === 120_000 && c.pct === 12 && c.model === "claude-opus-4-8");
  }

  // Gated WORKER (unmeasured) → still carries the gateCommand AND the unmeasured pct:null+note branch.
  {
    const c = ctx("wkrG");
    check("(G) gated worker → gateCommand.configured true + command (any role gets it)",
      c.gateCommand?.configured === true && c.gateCommand?.command === GATE);
    check("(G) gated worker → unmeasured branch still returns pct null + occupancy note",
      c.ctxInputTokens === null && c.pct === null && typeof c.note === "string" && c.note.length > 0);
  }

  // Un-gated manager → explicit "none configured" sentinel: configured:false, command:null, a note.
  {
    const c = ctx("mgrN");
    check("(G) un-gated manager → gateCommand.configured false", c.gateCommand?.configured === false);
    check("(G) un-gated manager → gateCommand.command null", c.gateCommand?.command === null);
    check("(G) un-gated manager → an explicit 'none configured' note that points at the OWNER",
      typeof c.gateCommand?.note === "string" && /none configured/i.test(c.gateCommand.note) &&
      /owner/i.test(c.gateCommand.note));
  }

  // RESOLVE-LIVE: a human config PATCH is reflected with no restart (resolveConfig is called per-read).
  {
    db.setProjectConfig("pN", { orchestration: { gateCommand: "make check" } });
    const c = ctx("mgrN");
    check("(G) live PATCH → previously un-gated project now reports the new gate, no restart",
      c.gateCommand?.configured === true && c.gateCommand?.command === "make check");
    // And clearing it back to "" returns the sentinel again.
    db.setProjectConfig("pN", { orchestration: { gateCommand: "" } });
    check("(G) clearing the gate back to '' → 'none configured' sentinel again",
      ctx("mgrN").gateCommand?.configured === false);
  }

  // Defense: an UNKNOWN session (getSession → undefined → projectId undefined) resolves gracefully —
  // resolveConfig(undefined) → "" → the "none configured" sentinel — never throwing.
  {
    let threw = false; let c;
    try { c = ctx("does-not-exist"); } catch { threw = true; }
    check("(G) unknown session → resolves to 'none configured', does not throw",
      !threw && c?.gateCommand?.configured === false && c?.gateCommand?.command === null);
  }

  db.close();
  rmDb(file);
}

// ============================ (T) gateCommandTimeoutMs projection ============================
{
  const file = tmpDbFile("timeout");
  const db = new Db(file);
  const now = new Date().toISOString();

  const GATE = "pnpm build && pnpm --filter @loom/daemon test:daemon";
  // Card bc74fcaf raised the platform default 120000 -> 600000; kept deliberately far from it either way.
  const OVERRIDE_MS = 1_500_000; // Loom's own real override — deliberately far from the 600000 default.
  const DEFAULT_MS = 600_000;

  // Project pO: gated + an EXPLICIT timeout override (the case that matters — must NOT silently
  // report the platform default instead).
  db.insertProject({
    id: "pO", name: "Overridden", repoPath: "/o", vaultPath: "/o",
    config: { orchestration: { gateCommand: GATE, gateCommandTimeoutMs: OVERRIDE_MS } },
    createdAt: now, archivedAt: null,
  });
  // Project pD: gated, NO timeout override → resolves to the 600000 platform default.
  db.insertProject({
    id: "pD", name: "DefaultTimeout", repoPath: "/d", vaultPath: "/d",
    config: { orchestration: { gateCommand: GATE } }, createdAt: now, archivedAt: null,
  });
  // Project pU: NO gateCommand configured at all — timeoutMs must still be reported (it governs
  // whatever gate the project sets later), with an override present to prove it's not just echoing 0.
  db.insertProject({
    id: "pU", name: "Ungated", repoPath: "/u", vaultPath: "/u",
    config: { orchestration: { gateCommandTimeoutMs: 900_000 } }, createdAt: now, archivedAt: null,
  });
  db.insertAgent({ id: "aO", projectId: "pO", name: "o", startupPrompt: "x", position: 0 });
  db.insertAgent({ id: "aD", projectId: "pD", name: "d", startupPrompt: "x", position: 0 });
  db.insertAgent({ id: "aU", projectId: "pU", name: "u", startupPrompt: "x", position: 0 });

  const mk = (id, projectId, agentId) => db.insertSession({
    id, projectId, agentId, engineSessionId: null, title: null, cwd: "/x",
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: "manager",
  });
  mk("mgrO", "pO", "aO");
  mk("mgrD", "pD", "aD");
  mk("mgrU", "pU", "aU");

  const router = new OrchestrationMcpRouter(db, {});
  const ctx = (id) => router.myContext(id);

  check("(T) project with a timeout OVERRIDE → reports the override, not the 600000 default",
    ctx("mgrO").gateCommand?.timeoutMs === OVERRIDE_MS);
  check("(T) project with NO timeout override → reports the (600000) platform default",
    ctx("mgrD").gateCommand?.timeoutMs === DEFAULT_MS);
  check("(T) ungated project → timeoutMs still reported (governs whatever gate is set later)",
    ctx("mgrU").gateCommand?.configured === false && ctx("mgrU").gateCommand?.timeoutMs === 900_000);

  // Negative control: an implementation that silently reported the default for EVERY project would
  // pass a naive "timeoutMs is a number" check — it must NOT pass the override-tracks-config assertion.
  check("(T) negative control — override really does differ from the default in this fixture",
    OVERRIDE_MS !== DEFAULT_MS);

  // No elevated-only field (platform.ts's project_get picked-field surface) leaks onto this ordinary
  // projection alongside timeoutMs — the ordinary gateCommand object is exactly the known key set.
  {
    const keys = Object.keys(ctx("mgrO").gateCommand).sort();
    check("(T) gateCommand object carries ONLY the ordinary keys (no elevated field alongside timeoutMs)",
      keys.join(",") === "command,configured,timeoutMs");
  }

  db.close();
  rmDb(file);
}

// ================ (W) pre-first-turn contextWindow reflects the CONFIGURED model ================
// Board bug: before any measured turn, my_context used to return the DEFAULT_CONTEXT_WINDOW (200k) +
// model:null even for a session whose Profile pins a genuine 1M-window model — a manager reading that
// pre-turn could misjudge headroom or recycle prematurely. The CONFIGURED model is knowable at spawn
// (session.agentId → agent.profileId → profile.model), so the unmeasured branch must reuse it instead
// of guessing, and must mark `measured:false` so a genuine 200k (no profile) is never confused for one.
{
  const file = tmpDbFile("premeasure");
  const db = new Db(file);
  const now = new Date().toISOString();

  db.insertProject({
    id: "pW", name: "Windowed", repoPath: "/w", vaultPath: "/w", config: {}, createdAt: now, archivedAt: null,
  });
  // A Profile pinned to a genuine 1M-window model (Claude 5 flagship family).
  db.insertProfile({
    id: "profBig", name: "Big Window", role: "worker", description: "", allowDelta: [], skills: null,
    model: "claude-opus-4-8", icon: null,
  });
  // A Profile with NO model set (null = engine default — genuinely unknown pre-turn).
  db.insertProfile({
    id: "profNoModel", name: "No Model", role: "worker", description: "", allowDelta: [], skills: null,
    model: null, icon: null,
  });
  db.insertAgent({ id: "aBig", projectId: "pW", name: "big", startupPrompt: "x", position: 0, profileId: "profBig" });
  db.insertAgent({ id: "aNoModel", projectId: "pW", name: "nm", startupPrompt: "x", position: 0, profileId: "profNoModel" });
  db.insertAgent({ id: "aNoProfile", projectId: "pW", name: "np", startupPrompt: "x", position: 0, profileId: null });

  const mkUnmeasured = (id, agentId) => db.insertSession({
    id, projectId: "pW", agentId, engineSessionId: null, title: null, cwd: "/w",
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: "worker",
  });
  mkUnmeasured("wkrBig", "aBig");
  mkUnmeasured("wkrNoModel", "aNoModel");
  mkUnmeasured("wkrNoProfile", "aNoProfile");

  const router = new OrchestrationMcpRouter(db, {});
  const ctx = (id) => router.myContext(id);

  // A 1M-model Profile's window is surfaced BEFORE any measured turn (the fix).
  {
    const c = ctx("wkrBig");
    check("(W) unmeasured 1M-profile session → contextWindow reflects the CONFIGURED model, not 200k",
      c.contextWindow === 1_000_000);
    check("(W) unmeasured 1M-profile session → model is the CONFIGURED model id (not null)",
      c.model === "claude-opus-4-8");
    check("(W) unmeasured session → measured:false explicitly marks the unmeasured reading",
      c.measured === false);
    check("(W) unmeasured session → pct stays null (never a fake occupancy)", c.pct === null);
  }

  // A Profile with no model set (engine default) → genuinely unknown pre-turn: falls back to the
  // DEFAULT_CONTEXT_WINDOW, but still explicit measured:false (never mistaken for a real 200k reading).
  {
    const c = ctx("wkrNoModel");
    check("(W) unmeasured no-model-profile session → falls back to DEFAULT_CONTEXT_WINDOW (200k)",
      c.contextWindow === 200_000);
    check("(W) unmeasured no-model-profile session → measured:false", c.measured === false);
  }

  // No profile at all (plain agent) → same graceful fallback, never throws.
  {
    let threw = false; let c;
    try { c = ctx("wkrNoProfile"); } catch { threw = true; }
    check("(W) unmeasured no-profile session → resolves gracefully, no throw",
      !threw && c?.contextWindow === 200_000 && c?.measured === false);
  }

  db.close();
  rmDb(file);
}

// ==================== (I) session identity — loomSessionId vs engineSessionId ====================
{
  const file = tmpDbFile("identity");
  const db = new Db(file);
  const now = new Date().toISOString();

  db.insertProject({
    id: "pI", name: "Identity", repoPath: "/i", vaultPath: "/i", config: {}, createdAt: now, archivedAt: null,
  });
  db.insertAgent({ id: "aI", projectId: "pI", name: "i", startupPrompt: "x", position: 0 });

  const LOOM_ID = "mgrIdent-3f9c1e2a-daemon-row-id";
  const ENGINE_ID = "9c2e1f4a-engine-claude-code-id";
  db.insertSession({
    id: LOOM_ID, projectId: "pI", agentId: "aI", engineSessionId: ENGINE_ID, title: null, cwd: "/i",
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: "manager",
  });

  const router = new OrchestrationMcpRouter(db, {});
  const c = router.myContext(LOOM_ID);

  // The core assertion the DoD requires: loomSessionId EQUALS the daemon's own session row id — not
  // merely "is a uuid" (a shape check can't discriminate the bug this card is about, since both ids are
  // well-formed uuids that look identical by shape). VERIFIED RED (not merely asserted, and RE-MEASURED
  // after the check set below changed — see this section's own header comment near the top of this
  // file): reverting the src change to myContext() and rebuilding makes ALL SIX checks in this (I)
  // section fail for real (measured directly, not copied from a review) before the fix is restored.
  check("(I) loomSessionId equals the daemon's own session row id", c.loomSessionId === LOOM_ID);
  check("(I) engineSessionId equals the engine id captured on the row", c.engineSessionId === ENGINE_ID);

  // A regression that wired both fields to the SAME source (e.g. both returning sessionId, or both
  // returning s.engineSessionId) would pass the two equality checks above only by accident of THIS
  // fixture's values — this checks the router's REAL output directly, so it also catches that shape even
  // if a future fixture happened to pick colliding ids.
  check("(I) the two ids are distinct values from the router — not the same id under two names",
    c.loomSessionId !== c.engineSessionId);

  // engineSessionId is explicit `null` (never an absent key) before the SessionStart hook captures it —
  // a null that means "not captured yet" is decidable, an absent key is not.
  const LOOM_ID2 = "wkrIdent-no-engine-yet";
  db.insertSession({
    id: LOOM_ID2, projectId: "pI", agentId: "aI", engineSessionId: null, title: null, cwd: "/i",
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: "worker",
  });
  const c2 = router.myContext(LOOM_ID2);
  check("(I) engineSessionId is explicit null (not an absent key) before the SessionStart hook captures it",
    "engineSessionId" in c2 && c2.engineSessionId === null);
  check("(I) loomSessionId is still correctly returned even with no engine id captured yet",
    c2.loomSessionId === LOOM_ID2);

  // Both fields present in the UNMEASURED (pre-first-turn) branch too — not just the measured branch.
  check("(I) unmeasured branch also carries loomSessionId/engineSessionId (both return branches, not one)",
    c2.measured === false && c2.loomSessionId === LOOM_ID2 && c2.engineSessionId === null);

  db.close();
  rmDb(file);
}

// ============================ (S) SURFACE: still READ-ONLY ============================
{
  const file = tmpDbFile("surface");
  const db = new Db(file);
  const router = new OrchestrationMcpRouter(db, {});
  const toolNames = (role) => Object.keys(router.buildServer("sid", role)._registeredTools);

  const managerTools = toolNames("manager");
  const workerTools = toolNames("worker");

  // READ-ONLY: folding the gate into my_context must add NO set/propose/confirm gate surface anywhere.
  // `run_gate` (card 7f96aa09), `gate_status` (card edc1ec12, now on BOTH surfaces per card fc243a43 —
  // the worker's own call is scoped to its own ops), `gate_queue` (card fa359824, now on BOTH surfaces
  // per card d04f9c76 — same project-scoped redaction either way, see registerGateQueue's doc),
  // `gate_cancel` (card 8d585277, now on BOTH surfaces per card a0d912f5 — the worker's own call is
  // pre-scoped to its own gateType:"worker" op only, see SessionService.cancelGateOp's
  // `params.scope`/`GateCancelScope` doc), `gate_history` (card 753d9911, MANAGER-ONLY), and
  // `gate_intent_declare`/`gate_intent_withdraw` (card a5d1ae04, MANAGER-ONLY) are DELIBERATE, reviewed
  // exceptions to the /gate/i sweep below: `run_gate` only EXECUTES the project's EXISTING gateCommand
  // (daemon-mediated, through the GateSemaphore), `gate_status` only READS the live GateSemaphore registry
  // by opId, `gate_queue` only READS the same live registry's whole running/queued snapshot (cap/depth/
  // holder), `gate_cancel` only CANCELS a live gate OP already admitted/queued through that same registry
  // (project-scoped, refuses cross-project — and, on the worker surface, additionally scoped to the
  // caller's OWN op), `gate_history` only READS the durable settled-gate-run
  // history (a thin wrapper over `db.listGateEvents`, project-scoped server-side, no `projectId`
  // argument), and `gate_intent_declare`/`gate_intent_withdraw` — despite the mutating verb — set NOTHING
  // on `gateCommand`/`GateSemaphore` at all: they only write into the SEPARATE, structurally-decoupled
  // `GateIntentRegistry` (see that class's own file-level doc) an advisory "I intend to fire at ~T" fact
  // that can never block, delay, or gate an actual run (DoD-4; asserted mechanically, with a positive
  // control, by `test/gate-intent-no-firing-coupling.mjs` — neither `gate-runner.ts` nor
  // `gate-semaphore.ts` references this feature at all). None of the seven ever sets/configures
  // `gateCommand` itself, so the trust boundary this check protects (no agent-writable gateCommand
  // surface) is untouched by any of them.
  const gateSetTool = (names) => names.find((n) => /gate/i.test(n) && n !== "run_gate" && n !== "gate_status" && n !== "gate_queue" && n !== "gate_cancel" && n !== "gate_history" && n !== "gate_intent_declare" && n !== "gate_intent_withdraw");
  check("(S) NO gate-setting tool on the manager surface (read-only — trust boundary intact)",
    gateSetTool(managerTools) === undefined);
  check("(S) NO gate-setting tool on the worker surface (run_gate EXECUTES, never SETS, the gate)",
    gateSetTool(workerTools) === undefined);
  // POSITIVE CONTROL (required alongside the exception above): prove the allowlist edit above did NOT
  // defang the matcher itself — a genuine setter-shaped name (never registered for real; this is a
  // synthetic probe of the `gateSetTool` function, not the live surface) must still be caught.
  check("(S) gateSetTool positive control: a genuine setter-shaped name is STILL caught, not swallowed by the allowlist",
    gateSetTool(["gate_configure", "my_context"]) === "gate_configure");
  // The worker surface is exactly { directive_status, gate_cancel, gate_queue, gate_status, my_context,
  // run_gate, worker_report } — run_gate (card 7f96aa09), gate_status (card fc243a43, read-only +
  // own-op-scoped), gate_queue (card d04f9c76, read-only + project-scoped), directive_status (card
  // 35c96aa6, read-only + own-lineage-scoped), and gate_cancel (card a0d912f5, a WRITE but scoped to the
  // caller's own gateType:"worker" op only) are the deliberate additions since this assertion was first
  // written; anything else would be a surface leak.
  check("(S) worker surface is exactly { directive_status, gate_cancel, gate_queue, gate_status, job_cancel, job_list, job_result, job_run, my_context, park_me, run_gate, worker_report }",
    workerTools.slice().sort().join(",") === "directive_status,gate_cancel,gate_queue,gate_status,job_cancel,job_list,job_result,job_run,my_context,park_me,run_gate,worker_report");
  // my_context is present on BOTH role branches (it's the tool the gate is folded into).
  check("(S) my_context registered on both manager + worker surfaces",
    managerTools.includes("my_context") && workerTools.includes("my_context"));

  db.close();
  rmDb(file);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — my_context folds in the RESOLVED project gateCommand (resolveConfig) READ-ONLY: {configured:true,command,timeoutMs} when set, an explicit 'none configured' sentinel (still carrying timeoutMs) when absent, for any role and across measured/unmeasured + live-PATCH; timeoutMs tracks a per-project OVERRIDE (not the 600000 default, card bc74fcaf) and no elevated-only field leaks in; NO set/propose gate surface was added."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
