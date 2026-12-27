import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Platform Manager P2 — the Lead's cross-project management surface (mcp/platform.ts). DETERMINISTIC +
// CLAUDE-FREE + NETWORK-FREE, hermetic like worker-spawn-agent-gate.mjs / profile-spawn.mjs: a REAL Db +
// SessionService driven against a FAKE pty (PtyHost createPty()/stop() seam), and the REAL
// PlatformMcpRouter driven over an in-process MCP InMemoryTransport (no HTTP, no external daemon). A real
// temp git repo backs the manager/plain spawn cwd; the only thing faked is the claude pty.
//
// Proves the DoD:
//   (a) every P2 tool works for a platform session (visible via the Db) — list_all_*, profile_*,
//       session_spawn (manager|plain), session_stop, project_update/archive, schedule_create/update;
//   (b) the role gate holds — resolveRole() is the exact predicate handle() 404s on: platform → surface,
//       manager/worker/plain → null (no surface). (platform-scope.mjs proves the live-HTTP 404 too.)
//   (c) session_spawn REJECTS role:"platform" AND role:"worker" (and any other) — the single most
//       important invariant — and creates NO session; it SUCCEEDS only for manager|plain;
//   (d) project_archive REFUSES a reserved/system project (the Lead can't archive its own home);
//   (e) profile_delete / agent_delete (task 2c9b2960) mirror the human DELETE /api/profiles/:id and
//       /api/agents/:id EXACTLY: profile_delete has NO in-use guard (an assigned profileId just dangles
//       safely); agent_delete refuses while the agent has a LIVE session; both 404 on an unknown id.
//   (f) template_list/template_apply (onboarding C2) are MIRRORED here (the loom-setup ⊆ loom-platform
//       invariant, surface-subset.mjs) with the SAME implementation: template_list reads the canonical
//       catalog; template_apply stands up a named template's agents + starter card on an EXISTING
//       project, rejecting an unknown templateName/projectId/profileName with nothing written.
//   (h) card ae1e50a7 (parity with the manager surface's no-retype prompt-edit modes): agent_update's
//       `appendToStartupPrompt` concatenates; `replaceInStartupPrompt` REJECTS a 0-occurrence / ambiguous
//       (2+) `old` or one combined with `startupPrompt` in the same call, with NO write in every red case,
//       and APPLIES byte-exactly on a genuine single-occurrence match — proving resolveStartupPromptEdit
//       (the pure algorithm shared with the manager surface, agent-get-append.mjs) fires correctly here too.
//
// Run: 1) build (turbo builds shared first), 2) node test/platform-mgmt-surface.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- Hermetic LOOM_HOME + a sandboxed HOME (so nothing touches the real ~/.loom or ~/.claude). Set
// BEFORE importing dist (paths.ts reads LOOM_HOME at import time). ---
const tmpHome = path.join(os.tmpdir(), `loom-p2-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME

import { requireHermeticEnv } from "./_guard.mjs";
import { commitAll } from "./_git-commit.mjs";
// Card 5eace211 (Code Review, CRITICAL): clear any AMBIENT LOOM_PROJECT_WORK_ROOT (a human may set this
// to point at the REAL shared project-work-dir root — Decision 2) BEFORE importing dist/paths.js below,
// which reads it at module load — the "pArch" project_archive assertions' own ensureProjectWorkDir call
// would otherwise create a real entry under the human's real root instead of this file's own throwaway
// sibling.
delete process.env.LOOM_PROJECT_WORK_ROOT;
requireHermeticEnv(); // confirm LOOM_HOME (and, now, LOOM_PROJECT_WORK_ROOT if still ambient) is isolated

const { Db } = await import("../dist/db.js");
const { seedDefaultProfiles } = await import("../dist/profiles/seed.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
const { ensureProjectWorkDir } = await import("../dist/paths.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

// --- a real temp git repo so a manager/plain spawn has a valid cwd (createPty is faked → no real claude) ---
const repo = path.join(os.tmpdir(), `loom-p2-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# platform P2 test repo\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=p2@loom -c user.name=p2");

const now = new Date().toISOString();
const db = new Db();
// Seed the CORE bundled profiles (Orchestrator/Dev/Bugfix/QA Tester/Web Designer/Code Reviewer) — LOOM_DEV
// is unset, so no elevated Platform-layer profiles seed. template_apply ((f) below) binds a canonical
// template's agents to these EXISTING bundled profiles by name.
seedDefaultProfiles(db);
// The reserved/system "Loom Platform" home (P1) — project_archive must REFUSE it.
db.insertProject({ id: "pHome", name: "Loom Platform", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: true });
// An ordinary project (the spawn/update target) + a throwaway one to archive.
db.insertProject({ id: "pOrd", name: "Ordinary", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pArch", name: "ToArchive", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
// Agents: a Lead in the home; a worker-agent + a manager-agent in the ordinary project.
db.insertAgent({ id: "agentLead", projectId: "pHome", name: "Lead", startupPrompt: "LEAD", position: 0, profileId: null });
db.insertAgent({ id: "agentWork", projectId: "pOrd", name: "Work", startupPrompt: "WORK", position: 0, profileId: null });
db.insertAgent({ id: "agentMgr", projectId: "pOrd", name: "Mgr", startupPrompt: "MGR", position: 1, profileId: null });
// card e6a756ea fixtures: UUID-shaped (>=8-char) ids so an 8-char PREFIX is a real, distinct affordance —
// "pOrd"/"agentMgr" above are themselves too short to prefix-resolve (MIN_ID_PREFIX_LEN=8).
db.insertProject({ id: "c348c3b5-1111-4a1a-8000-000000000001", name: "Prefixable", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertAgent({ id: "7d61ef9c-2222-4a1a-8000-000000000001", projectId: "c348c3b5-1111-4a1a-8000-000000000001", name: "PrefixAgent", startupPrompt: "PFX", position: 0, profileId: null });
// A colliding pair of PROJECT ids sharing the same 8-char prefix, for the ambiguous-prefix case.
db.insertProject({ id: "dddddddd-aaaa-4a1a-8000-000000000001", name: "Dupe A", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "dddddddd-bbbb-4a1a-8000-000000000002", name: "Dupe B", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
// A colliding pair of AGENT ids sharing the same 8-char prefix — inside "Prefixable" (NOT "pOrd": the
// list_all_agents(projectId:"pOrd") check below asserts an EXACT count, so extra pOrd agents would break it).
db.insertAgent({ id: "eeeeeeee-aaaa-4a1a-8000-000000000001", projectId: "c348c3b5-1111-4a1a-8000-000000000001", name: "Dupe Agent A", startupPrompt: "A", position: 1, profileId: null });
db.insertAgent({ id: "eeeeeeee-bbbb-4a1a-8000-000000000002", projectId: "c348c3b5-1111-4a1a-8000-000000000001", name: "Dupe Agent B", startupPrompt: "B", position: 2, profileId: null });
// A human-authored profile (the only kind that exists pre-P2) — profile_assign target.
db.insertProfile({ id: "profQA", name: "QA Tester", role: "worker", description: "qa rig", allowDelta: [], skills: null, model: null, icon: "🧪", browserTesting: true });
// Card a06650d2 fixtures: an elevated-role profile (profile_assign's role check is LIFTED on this
// surface) and a non-elevated profile that carries a human-only field (never lifted, on any surface).
db.insertProfile({ id: "profPlatform", name: "Platform Rig", role: "platform", description: "elevated rig", allowDelta: [], skills: null, model: null, icon: "🛡️" });
db.insertProfile({ id: "profVaultWrite", name: "Vault Rig", role: "worker", description: "vault-write rig", allowDelta: [], skills: null, model: null, icon: "📓", vaultWrite: true });
// Card 1f52bc75: representative coverage for the field axis's 3 newly-checked members (documentConversion
// here — see clone-core-field-check.mjs for exhaustive coverage of all 4 including harness/allowDelta).
db.insertProfile({ id: "profDocConversion", name: "DocConversion Rig", role: "worker", description: "doc-conversion rig", allowDelta: [], skills: null, model: null, icon: "📄", documentConversion: true });
// One session per role (bound to pOrd/agentWork) — the role-gate fixtures.
const seedSession = (id, role, parent) => db.insertSession({
  id, projectId: "pOrd", agentId: "agentWork", engineSessionId: null, title: null, cwd: repo,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role, parentSessionId: parent ?? null,
});
seedSession("PL", "platform", null);
seedSession("M", "manager", null);
seedSession("W", "worker", "M");
seedSession("P", null, null);

// Fake pty: capture createPty (spawn) + stop calls; no real claude, no real signals.
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.spawned = []; this.stopped = []; }
  createPty(opts) { this.spawned.push(opts); return super.createPty(opts); }
  stop(id, mode) { this.stopped.push({ id, mode }); } // capture; don't drive real signal handling
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new SeamHost(events);
const svc = new SessionService(db, host, new OrchestrationControl());
const router = new PlatformMcpRouter(db, svc);

const parse = (res) => JSON.parse(res.content[0].text);

try {
  // ===================== (b) ROLE GATE — resolveRole is the predicate handle() 404s on =====================
  // card f437d4e9 C1: resolveRole() is now a BARE role check — the isLoomDev() gate that used to also be
  // required here (card 280b1e44) was removed on purpose, since the whole point of f437d4e9 is that a
  // role:"platform" session reaches this router on every install, not just a LOOM_DEV one. So this block
  // no longer needs to force LOOM_DEV=1 to see the PL-session assertion pass — confirm it also holds with
  // LOOM_DEV genuinely UNSET (the real end-user shape), restoring the ambient value after.
  const savedLoomDev = process.env.LOOM_DEV;
  delete process.env.LOOM_DEV;
  check("(b) platform session PL HAS the surface with LOOM_DEV unset (resolveRole truthy)", !!router.resolveRole("PL"));
  check("(b) manager session M gets NO surface (resolveRole null)", router.resolveRole("M") === null);
  check("(b) worker session W gets NO surface (resolveRole null)", router.resolveRole("W") === null);
  check("(b) plain session P gets NO surface (resolveRole null)", router.resolveRole("P") === null);
  check("(b) an unknown session gets NO surface", router.resolveRole("ghost") === null);
  if (savedLoomDev === undefined) delete process.env.LOOM_DEV; else process.env.LOOM_DEV = savedLoomDev;

  // --- Connect a REAL MCP client to the router's tool server over an in-memory transport (no HTTP).
  // buildServer() is the same McpServer handle() builds per request; the role gate above guards entry. ---
  const server = router.buildServer();
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "platform-p2-test", version: "0" });
  await client.connect(clientT);
  const call = async (name, args) => parse(await client.callTool({ name, arguments: args }));

  // 0) Surface: every P2 tool is registered (alongside the P1 three).
  const tools = (await client.listTools()).tools.map((t) => t.name);
  const expected = [
    "list_all_projects", "list_all_agents", "list_all_sessions",
    "profile_create", "profile_update", "profile_assign", "profile_delete", "agent_delete",
    "session_spawn", "session_stop", "project_update", "project_archive",
    "schedule_create", "schedule_update", "template_list", "template_apply",
  ];
  check(`(a) surface includes all P2 tools (missing: ${expected.filter((t) => !tools.includes(t)).join(",") || "none"})`,
    expected.every((t) => tools.includes(t)));
  check("(a) P1 tools still present", ["project_create", "agent_create", "project_configure"].every((t) => tools.includes(t)));

  // ===================== (a) CROSS-PROJECT READS =====================
  const projs = await call("list_all_projects", {});
  check("list_all_projects: includes the reserved home AND ordinary projects",
    projs.some((p) => p.id === "pHome") && projs.some((p) => p.id === "pOrd") && projs.some((p) => p.id === "pArch"));
  const allAgents = await call("list_all_agents", {});
  check("list_all_agents (no filter): aggregates across projects (lead + work + mgr)",
    ["agentLead", "agentWork", "agentMgr"].every((id) => allAgents.some((a) => a.id === id)));
  const ordAgents = await call("list_all_agents", { projectId: "pOrd" });
  check("list_all_agents (projectId): narrows to that project only",
    ordAgents.length === 2 && ordAgents.every((a) => a.projectId === "pOrd"));
  const allSess = await call("list_all_sessions", {});
  check("list_all_sessions (no filter): returns the seeded sessions, enriched with names",
    allSess.some((s) => s.id === "PL" && s.projectName === "Ordinary" && s.agentName === "Work"));
  const ordSess = await call("list_all_sessions", { projectId: "pOrd" });
  check("list_all_sessions (projectId): all rows belong to that project", ordSess.length >= 4 && ordSess.every((s) => s.projectId === "pOrd"));

  // ---- scope (card 2fb68e76, DoD-1): live/archived/all — mirrors the auditor's list_sessions axis
  // (transcript-read.ts) exactly. Default (scope omitted) MUST stay byte-identical to the pre-scope
  // behavior (archived excluded) — that back-compat guarantee is what this block RED-proofs first: a
  // regression that flips the default to "all" (or otherwise leaks SARCH into the default read) fails
  // the very next check, before any scope-specific assertion runs.
  db.insertSession({
    id: "SARCH", projectId: "pOrd", agentId: "agentWork", engineSessionId: null, title: null, cwd: repo,
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: null, parentSessionId: null,
  });
  db.archiveSession("SARCH");
  const defaultScopeSess = await call("list_all_sessions", { projectId: "pOrd" });
  check("list_all_sessions (scope omitted, DEFAULT): archived session EXCLUDED — byte-identical to pre-scope behavior",
    !defaultScopeSess.some((s) => s.id === "SARCH"));
  const liveScopeSess = await call("list_all_sessions", { projectId: "pOrd", scope: "live" });
  check("list_all_sessions (scope:\"live\"): archived session EXCLUDED (explicit, same as default)",
    !liveScopeSess.some((s) => s.id === "SARCH"));
  const archScopeSess = await call("list_all_sessions", { projectId: "pOrd", scope: "archived" });
  check("list_all_sessions (scope:\"archived\"): ONLY the archived row, live rows excluded",
    archScopeSess.length > 0 && archScopeSess.every((s) => s.id === "SARCH"));
  const allScopeSess = await call("list_all_sessions", { projectId: "pOrd", scope: "all" });
  check("list_all_sessions (scope:\"all\"): includes BOTH a live row (PL) and the archived row (SARCH)",
    allScopeSess.some((s) => s.id === "PL") && allScopeSess.some((s) => s.id === "SARCH"));
  // Archived rows are ALWAYS kept regardless of `state` — mirrors list_sessions' contract exactly (an
  // archived row is exited-by-construction and IS the intended history; `state` only thins non-archived
  // rows). SARCH's own processState is still "live" (archiving never touches it) — its survival here can
  // ONLY be explained by the archived-exemption, not by coincidentally matching state:"exited".
  const allScopeExitedState = await call("list_all_sessions", { projectId: "pOrd", scope: "all", state: "exited" });
  check("list_all_sessions (scope:\"all\", state:\"exited\"): archived SARCH survives the exited-state filter anyway, live PL does not",
    allScopeExitedState.some((s) => s.id === "SARCH") && !allScopeExitedState.some((s) => s.id === "PL"));

  // ---- 8-char id-PREFIX resolution for list_all_sessions (card 7097f3fb) — mirrors project_get/
  // list_all_tasks: a full id OR an unambiguous 8-char prefix resolves the SAME rows; unknown/ambiguous
  // is an EXPLICIT error, never a silent []. ----
  db.insertProject({ id: "cafe1234-full-uuid-form", name: "Prefixed", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
  db.insertAgent({ id: "agentPfx", projectId: "cafe1234-full-uuid-form", name: "Pfx", startupPrompt: "PFX", position: 0, profileId: null });
  db.insertSession({
    id: "SPFX", projectId: "cafe1234-full-uuid-form", agentId: "agentPfx", engineSessionId: null, title: null, cwd: repo,
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: null, parentSessionId: null,
  });
  const fullIdSess = await call("list_all_sessions", { projectId: "cafe1234-full-uuid-form" });
  const byPrefixSess = await call("list_all_sessions", { projectId: "cafe1234" });
  check("list_all_sessions (8-char prefix): returns the SAME rows as the full id",
    byPrefixSess.some((s) => s.id === "SPFX") && byPrefixSess.length === fullIdSess.length);
  const unknownPfxSess = await call("list_all_sessions", { projectId: "ffffffff" });
  check("list_all_sessions (unknown prefix): explicit error, never a silent []",
    !Array.isArray(unknownPfxSess) && unknownPfxSess.error === "project not found");
  db.insertProject({ id: "beef1234-aaaa-1111-1111-111111111111", name: "AmbigA", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
  db.insertProject({ id: "beef1234-bbbb-2222-2222-222222222222", name: "AmbigB", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
  const ambiguousPfxSess = await call("list_all_sessions", { projectId: "beef1234" });
  check("list_all_sessions (ambiguous prefix): explicit error naming the candidates",
    !Array.isArray(ambiguousPfxSess) && /ambiguous/.test(ambiguousPfxSess.error || "") &&
    ambiguousPfxSess.error.includes("beef1234-aaaa-1111-1111-111111111111") && ambiguousPfxSess.error.includes("beef1234-bbbb-2222-2222-222222222222"));

  // ---- 8-char id-PREFIX resolution for list_all_agents / list_all_schedules (siblings of
  // list_all_sessions's card 7097f3fb / f10093f) — reuses the "cafe1234"/"beef1234" fixtures above. ----
  const fullIdAgents = await call("list_all_agents", { projectId: "cafe1234-full-uuid-form" });
  const byPrefixAgents = await call("list_all_agents", { projectId: "cafe1234" });
  check("list_all_agents (8-char prefix): returns the SAME rows as the full id",
    byPrefixAgents.some((a) => a.id === "agentPfx") && byPrefixAgents.length === fullIdAgents.length);
  const unknownPfxAgents = await call("list_all_agents", { projectId: "ffffffff" });
  check("list_all_agents (unknown prefix): explicit error, never a silent []",
    !Array.isArray(unknownPfxAgents) && unknownPfxAgents.error === "project not found");
  const ambiguousPfxAgents = await call("list_all_agents", { projectId: "beef1234" });
  check("list_all_agents (ambiguous prefix): explicit error naming the candidates",
    !Array.isArray(ambiguousPfxAgents) && /ambiguous/.test(ambiguousPfxAgents.error || "") &&
    ambiguousPfxAgents.error.includes("beef1234-aaaa-1111-1111-111111111111") && ambiguousPfxAgents.error.includes("beef1234-bbbb-2222-2222-222222222222"));

  db.insertSchedule({ id: "schedPfx", agentId: "agentPfx", cron: "0 9 * * *", enabled: true, nextFireAt: now, lastFiredAt: null, createdAt: now, kind: "manager", prompt: null });
  const fullIdSched = await call("list_all_schedules", { projectId: "cafe1234-full-uuid-form" });
  const byPrefixSched = await call("list_all_schedules", { projectId: "cafe1234" });
  check("list_all_schedules (8-char prefix): returns the SAME rows as the full id",
    byPrefixSched.some((s) => s.id === "schedPfx") && byPrefixSched.length === fullIdSched.length);
  const unknownPfxSched = await call("list_all_schedules", { projectId: "ffffffff" });
  check("list_all_schedules (unknown prefix): explicit error, never a silent []",
    !Array.isArray(unknownPfxSched) && unknownPfxSched.error === "project not found");
  const ambiguousPfxSched = await call("list_all_schedules", { projectId: "beef1234" });
  check("list_all_schedules (ambiguous prefix): explicit error naming the candidates",
    !Array.isArray(ambiguousPfxSched) && /ambiguous/.test(ambiguousPfxSched.error || "") &&
    ambiguousPfxSched.error.includes("beef1234-aaaa-1111-1111-111111111111") && ambiguousPfxSched.error.includes("beef1234-bbbb-2222-2222-222222222222"));

  // ===================== (a) PROFILES (the human-equivalent elevation, gated to platform) =====================
  const nProfBefore = db.listProfiles().length;
  const pc = await call("profile_create", { profile: { name: "Reviewer", role: "worker" } });
  check("profile_create: returns a profile with an id", !!pc.id && !pc.error);
  check("profile_create: persists to the Db (role survives)",
    db.getProfile(pc.id)?.role === "worker" && db.listProfiles().length === nProfBefore + 1);
  const pcBad = await call("profile_create", { profile: { name: "Bad", bogusField: 1 } });
  check("profile_create: an unknown field is rejected (strict validator), nothing created",
    typeof pcBad.error === "string" && !pcBad.id && db.listProfiles().length === nProfBefore + 1);
  const pcBadRole = await call("profile_create", { profile: { name: "BadRole", role: "wizard" } });
  check("profile_create: an invalid role is rejected", typeof pcBadRole.error === "string" && !pcBadRole.id);

  // card 8c27ae8e: allowDelta/browserTesting/documentConversion are human-only even on this ELEVATED
  // Platform Lead surface — same posture as connections/capabilities/vaultWrite/harness. Used to persist
  // unchecked (the `allowDelta: ["Bash(git diff:*)"]` create above, pre-fix).
  const pcAllowDelta = await call("profile_create", { profile: { name: "BashRig", role: "worker", allowDelta: ["Bash(*)"] } });
  check("profile_create: REJECTS allowDelta even on the elevated Platform Lead surface (card 8c27ae8e)",
    typeof pcAllowDelta.error === "string" && !pcAllowDelta.id && db.listProfiles().length === nProfBefore + 1);
  const pcBrowser = await call("profile_create", { profile: { name: "BrowserRig", role: "worker", browserTesting: true } });
  check("profile_create: REJECTS browserTesting even on the elevated Platform Lead surface (card 8c27ae8e)",
    typeof pcBrowser.error === "string" && !pcBrowser.id);
  const pcDocConv = await call("profile_create", { profile: { name: "DocRig", role: "worker", documentConversion: true } });
  check("profile_create: REJECTS documentConversion even on the elevated Platform Lead surface (card 8c27ae8e)",
    typeof pcDocConv.error === "string" && !pcDocConv.id);

  // card 2ef54430: codexProvider is a SPEND surface — human-only even on this ELEVATED Platform Lead surface.
  const pcProvider = await call("profile_create", { profile: { name: "ProviderRig", role: "worker", codexProvider: { id: "ollama" } } });
  check("profile_create: REJECTS codexProvider even on the elevated Platform Lead surface (card 2ef54430)",
    typeof pcProvider.error === "string" && /codexProvider/.test(pcProvider.error) && !pcProvider.id && db.listProfiles().length === nProfBefore + 1);

  const pu = await call("profile_update", { profileId: pc.id, patch: { description: "edited", icon: "🔍" } });
  check("profile_update: partial patch merges + persists", pu.description === "edited" && pu.icon === "🔍" && pu.role === "worker" && !pu.error);
  check("profile_update: 404 on an unknown id", (await call("profile_update", { profileId: "ghost", patch: { name: "x" } })).error === "profile not found");
  const puBad = await call("profile_update", { profileId: pc.id, patch: { role: "wizard" } });
  check("profile_update: an invalid merged result is rejected; stored profile unchanged",
    typeof puBad.error === "string" && db.getProfile(pc.id)?.role === "worker");

  const puProvider = await call("profile_update", { profileId: pc.id, patch: { codexProvider: { id: "ollama" } } });
  check("profile_update: REJECTS a patch that INTRODUCES codexProvider even on the elevated surface (card 2ef54430)",
    typeof puProvider.error === "string" && /codexProvider/.test(puProvider.error) && !db.getProfile(pc.id)?.codexProvider);

  // card 8c27ae8e: profile_update may not INTRODUCE browserTesting even on this elevated surface...
  const puIntroduceBrowser = await call("profile_update", { profileId: pc.id, patch: { browserTesting: true } });
  check("profile_update: REJECTS a patch that INTRODUCES browserTesting even on the elevated surface (card 8c27ae8e)",
    typeof puIntroduceBrowser.error === "string" && !db.getProfile(pc.id)?.browserTesting);
  // ...but an unrelated patch to a profile that ALREADY has browserTesting (human-set — profQA, seeded
  // above) must still succeed untouched, same handling as vaultWrite/harness (agentProfileKeyError checks
  // the RAW incoming patch, never the merged object).
  check("(precondition) profQA already carries a human-set browserTesting:true", db.getProfile("profQA")?.browserTesting === true);
  const puUnrelatedQA = await call("profile_update", { profileId: "profQA", patch: { icon: "🔬" } });
  check("profile_update: an unrelated patch on profQA (already browserTesting:true) still succeeds (card 8c27ae8e)",
    !puUnrelatedQA.error && puUnrelatedQA.icon === "🔬");
  check("profile_update: that unrelated patch left profQA's existing browserTesting grant UNCHANGED",
    db.getProfile("profQA")?.browserTesting === true);

  // card 05153988: a role CHANGE must be REFUSED outright when the STORED profile carries a human-set
  // AGENT_FORBIDDEN_PROFILE_KEYS-class capability — carrying browserTesting onto a role nobody reviewed
  // it for (e.g. patching this QA-Tester-shaped rig to "assistant") is the exact escalation closed here.
  const puRoleChangeCarriesBrowser = await call("profile_update", { profileId: "profQA", patch: { role: "assistant", restrictedTools: true } });
  check("profile_update: REFUSES a role change on a profile carrying human-set browserTesting (card 05153988)",
    typeof puRoleChangeCarriesBrowser.error === "string" && /browserTesting/i.test(puRoleChangeCarriesBrowser.error) && /Profiles UI/i.test(puRoleChangeCarriesBrowser.error));
  check("profile_update: the refused role-change left profQA's role UNCHANGED (still worker)",
    db.getProfile("profQA")?.role === "worker");
  // A role change on a CAPABILITY-FREE profile (pc, "Reviewer" — no browserTesting/connections/etc. set)
  // still succeeds — this gate is about carried capability, not about role changes in general.
  const puRoleChangeClean = await call("profile_update", { profileId: pc.id, patch: { role: "manager" } });
  check("profile_update: a role change on a capability-free profile still succeeds (card 05153988)",
    !puRoleChangeClean.error && puRoleChangeClean.role === "manager");

  // Round 3 item 2 (card caca806c): the PROFILE's own fields can be grant-free while a BOUND AGENT still
  // carries its own connections/capabilities — boundAgentCredentialGrantRoleChangeError must refuse the
  // role change too, independently of the profile-level 05153988 check above.
  const pcForBoundAgent = await call("profile_create", { profile: { name: "GrantFreePlatformRig", role: "worker" } });
  db.insertAgent({ id: "agentBoundGrantPlatform", projectId: "pOrd", name: "AgentBoundGrantPlatform", startupPrompt: "x", position: 2, profileId: pcForBoundAgent.id, capabilities: [{ slug: "agent-level-cap-profupd" }] });
  const puBoundAgentGrantFlip = await call("profile_update", { profileId: pcForBoundAgent.id, patch: { role: "manager" } });
  check("profile_update: REFUSES a role change when a BOUND AGENT (not the profile) carries its own capabilities grant (card caca806c round 3 item 2)",
    typeof puBoundAgentGrantFlip.error === "string" && /capabilities/i.test(puBoundAgentGrantFlip.error));
  check("profile_update: the refused role-change left the profile's role UNCHANGED (still worker)", db.getProfile(pcForBoundAgent.id)?.role === "worker");
  const puBoundAgentUnrelated = await call("profile_update", { profileId: pcForBoundAgent.id, patch: { description: "still a worker rig" } });
  check("profile_update: an unrelated patch on the SAME profile (bound agent still carries its grant) still succeeds",
    !puBoundAgentUnrelated.error && puBoundAgentUnrelated.description === "still a worker rig" && puBoundAgentUnrelated.role === "worker");

  const pa = await call("profile_assign", { agentId: "agentWork", profileId: "profQA" });
  check("profile_assign: assigns an existing profile", pa.profileId === "profQA" && !pa.error);
  check("profile_assign: persists to the agent row", db.getAgent("agentWork")?.profileId === "profQA");
  check("profile_assign: 404 on an unknown agent", (await call("profile_assign", { agentId: "ghost", profileId: "profQA" })).error === "agent not found");
  check("profile_assign: 404 on an unknown profile (never mints one)", (await call("profile_assign", { agentId: "agentWork", profileId: "ghost" })).error === "profile not found");

  // Card a06650d2: profile_assign on the Platform Lead surface allows an ELEVATED role directly —
  // administering the Lead's own elevated rigs is this surface's job (allowElevatedRoles:true) — but a
  // profile carrying connections/capabilities/vaultWrite is REJECTED regardless of role. See the
  // 3de74275 decision record's amendment for why this surface differs from manager/setup here. A
  // DEDICATED agent (not agentWork) so this doesn't disturb the profile_delete fixtures below.
  db.insertAgent({ id: "agentAssign", projectId: "pHome", name: "AssignTarget", startupPrompt: "", position: 1, profileId: null });
  const paElevated = await call("profile_assign", { agentId: "agentAssign", profileId: "profPlatform" });
  check("profile_assign: assigns an ELEVATED (platform) role profile directly (role check lifted on this surface)",
    paElevated.profileId === "profPlatform" && !paElevated.error);
  const paVaultWrite = await call("profile_assign", { agentId: "agentAssign", profileId: "profVaultWrite" });
  check("profile_assign: REJECTS a vaultWrite-carrying profile even though the role check is lifted here",
    typeof paVaultWrite.error === "string" && /vaultWrite/i.test(paVaultWrite.error));
  check("profile_assign: the rejected vaultWrite assign left the agent's profile UNCHANGED (still profPlatform)",
    db.getAgent("agentAssign")?.profileId === "profPlatform");
  // Card 1f52bc75: representative coverage for the 3 newly-checked field members (documentConversion).
  const paDocConversion = await call("profile_assign", { agentId: "agentAssign", profileId: "profDocConversion" });
  check("profile_assign: REJECTS a documentConversion-carrying profile even though the role check is lifted here",
    typeof paDocConversion.error === "string" && /documentConversion/i.test(paDocConversion.error));
  check("profile_assign: the rejected documentConversion assign left the agent's profile UNCHANGED (still profPlatform)",
    db.getAgent("agentAssign")?.profileId === "profPlatform");

  // ===================== profile_delete / agent_delete (task 2c9b2960) =====================
  // Unused profile → deletes cleanly (reuses db.deleteProfile, same as the human REST path).
  db.insertProfile({ id: "profUnused", name: "Unused", role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null });
  const pd = await call("profile_delete", { profileId: "profUnused" });
  check("profile_delete: an unused profile deletes cleanly", pd.deleted === true && pd.profileId === "profUnused" && !db.getProfile("profUnused"));
  check("profile_delete: 404 on an unknown id", (await call("profile_delete", { profileId: "ghost" })).error === "profile not found");
  // Mirrors the human DELETE /api/profiles/:id: being in use does not by itself block deletion (only a
  // restricted profile is refused; profQA is not one). agentWork's profileId (assigned above) just dangles
  // and resolves to the plain backstop (resolveProfile), per db.deleteProfile's doc comment.
  const pdInUse = await call("profile_delete", { profileId: "profQA" });
  check("profile_delete: an IN-USE profile still deletes (matches the human path's cascade-to-null, no refuse)",
    pdInUse.deleted === true && !db.getProfile("profQA"));
  check("profile_delete: the assigned agent's profileId is left dangling (safe backstop), not force-cleared",
    db.getAgent("agentWork")?.profileId === "profQA");

  // agent_delete: an agent with no live sessions deletes cleanly (cascades sessions/schedules/runs).
  db.insertAgent({ id: "agentDel", projectId: "pOrd", name: "ToDelete", startupPrompt: "", position: 2, profileId: null });
  const ad = await call("agent_delete", { agentId: "agentDel" });
  check("agent_delete: an agent with no live sessions deletes cleanly", ad.deleted === true && ad.agentId === "agentDel" && !db.getAgent("agentDel"));
  check("agent_delete: 404 on an unknown id", (await call("agent_delete", { agentId: "ghost" })).error === "agent not found");
  // Live-session guard: mirrors the human DELETE /api/agents/:id — refuses while a session is LIVE.
  db.insertAgent({ id: "agentLive", projectId: "pOrd", name: "LiveAgent", startupPrompt: "", position: 3, profileId: null });
  const liveSessId = "sessLive-agentLive";
  db.insertSession({
    id: liveSessId, projectId: "pOrd", agentId: "agentLive", engineSessionId: null, title: null, cwd: repo,
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: null, parentSessionId: null,
  });
  const adLive = await call("agent_delete", { agentId: "agentLive" });
  check("agent_delete: an agent with a LIVE session is REFUSED (stop the fleet first)",
    typeof adLive.error === "string" && /live sessions/.test(adLive.error) && !adLive.deleted);
  check("agent_delete: the refused agent + its live session both survive", !!db.getAgent("agentLive") && !!db.getSession(liveSessId));

  // ===================== (c) session_spawn — the load-bearing invariant =====================
  const nSessBefore = db.listAllSessions().length;
  const spawnPlat = await call("session_spawn", { projectId: "pOrd", agentId: "agentMgr", role: "platform" });
  check("(c) session_spawn REJECTS role:\"platform\" (no self-elevation)", typeof spawnPlat.error === "string" && /platform/i.test(spawnPlat.error) && !spawnPlat.id);
  const spawnWorker = await call("session_spawn", { projectId: "pOrd", agentId: "agentMgr", role: "worker" });
  check("(c) session_spawn REJECTS role:\"worker\" (manager-owned)", typeof spawnWorker.error === "string" && !spawnWorker.id);
  const spawnBogus = await call("session_spawn", { projectId: "pOrd", agentId: "agentMgr", role: "admin" });
  check("(c) session_spawn REJECTS any other role", typeof spawnBogus.error === "string" && !spawnBogus.id);
  check("(c) the three rejected spawns created NO session", db.listAllSessions().length === nSessBefore);

  // SUCCEEDS for manager|plain.
  const spawnMgr = await call("session_spawn", { projectId: "pOrd", agentId: "agentMgr", role: "manager" });
  check("(c) session_spawn SUCCEEDS for role:\"manager\" (returns a live manager session)", !!spawnMgr.id && spawnMgr.role === "manager" && !spawnMgr.error);
  check("(c) the manager session persists with role=manager in the target project", db.getSession(spawnMgr.id)?.role === "manager" && db.getSession(spawnMgr.id)?.projectId === "pOrd");
  check("(c) the manager spawn drove the (fake) pty with role=manager", host.spawned.some((o) => o.sessionId === spawnMgr.id && o.role === "manager"));
  const spawnPlain = await call("session_spawn", { projectId: "pOrd", agentId: "agentWork", role: "plain" });
  check("(c) session_spawn SUCCEEDS for role:\"plain\" (vanilla, role null)", !!spawnPlain.id && (spawnPlain.role === null || spawnPlain.role === undefined) && !spawnPlain.error);
  check("(c) the plain spawn drove the (fake) pty with no role", host.spawned.some((o) => o.sessionId === spawnPlain.id && !o.role));
  // Card caca806c round 4: a plain spawn drops the AGENT ROW's own grants too (role-null + unrestricted).
  db.insertAgent({ id: "agentGrantPlain", projectId: "pOrd", name: "agentGrantPlain", startupPrompt: "", position: 0, profileId: null, connections: ["agent-conn"], capabilities: [{ slug: "agent-cap" }] });
  const spawnGrantPlain = await call("session_spawn", { projectId: "pOrd", agentId: "agentGrantPlain", role: "plain" });
  check("(c) session_spawn(plain) on an agent carrying its OWN grants: spawns, role-null", !!spawnGrantPlain.id && spawnGrantPlain.role == null && !spawnGrantPlain.error);
  check("(c) ...and the session row carries NO connections/capabilities (agent-row grants stripped at the plain chokepoint)",
    (db.getSession(spawnGrantPlain.id)?.connections ?? []).length === 0 && (db.getSession(spawnGrantPlain.id)?.capabilities ?? []).length === 0);
  // guardrails: unknown project / agent / agent-not-in-project.
  check("session_spawn: unknown project rejected", (await call("session_spawn", { projectId: "ghost", agentId: "agentMgr", role: "manager" })).error === "project not found");
  check("session_spawn: unknown agent rejected", (await call("session_spawn", { projectId: "pOrd", agentId: "ghost", role: "manager" })).error === "agent not found");
  check("session_spawn: agent-not-in-the-given-project rejected", /does not belong/.test((await call("session_spawn", { projectId: "pArch", agentId: "agentMgr", role: "manager" })).error));

  // ============== card e6a756ea: projectId/agentId accept a full id OR an 8-char id-prefix ==============
  // THE core regression: an 8-char prefix of a REAL project/agent must NOT return "project not found" —
  // that false-not-found (a real project misreported as missing) is exactly what card e6a756ea filed.
  // Reverting the id-prefix.ts fix in spawnSessionAsPlatform makes this assertion go RED (spawnPfx.error
  // would read "project not found" instead of spawning), so this pins the FIX, not a tautology.
  const spawnPfx = await call("session_spawn", { projectId: "c348c3b5", agentId: "7d61ef9c", role: "plain" });
  check("(e6a756ea) session_spawn: an unambiguous 8-char PROJECT+AGENT prefix SPAWNS (never \"project not found\")",
    !spawnPfx.error && !!spawnPfx.id);
  check("(e6a756ea) the prefix-resolved spawn lands in the FULL-id project",
    db.getSession(spawnPfx.id)?.projectId === "c348c3b5-1111-4a1a-8000-000000000001");
  // An AMBIGUOUS project prefix stays an explicit error naming BOTH candidates — exactly like project_get
  // (getByIdPrefix's own `ambiguous` shape), never a silent pick and never "not found".
  const spawnAmbigProj = await call("session_spawn", { projectId: "dddddddd", agentId: "agentMgr", role: "plain" });
  check("(e6a756ea) an ambiguous PROJECT id-prefix errors (not \"not found\", not a silent pick)",
    typeof spawnAmbigProj.error === "string" && /ambiguous/.test(spawnAmbigProj.error) && !spawnAmbigProj.id);
  check("(e6a756ea) the ambiguous-project error NAMES both candidate ids",
    spawnAmbigProj.error.includes("dddddddd-aaaa-4a1a-8000-000000000001") && spawnAmbigProj.error.includes("dddddddd-bbbb-4a1a-8000-000000000002"));
  // Same for an AMBIGUOUS agent prefix, scoped within a resolved project.
  const spawnAmbigAgent = await call("session_spawn", { projectId: "c348c3b5", agentId: "eeeeeeee", role: "plain" });
  check("(e6a756ea) an ambiguous AGENT id-prefix (within the resolved project) errors, naming both candidates",
    typeof spawnAmbigAgent.error === "string" && /ambiguous/.test(spawnAmbigAgent.error)
      && spawnAmbigAgent.error.includes("eeeeeeee-aaaa-4a1a-8000-000000000001") && spawnAmbigAgent.error.includes("eeeeeeee-bbbb-4a1a-8000-000000000002")
      && !spawnAmbigAgent.id);
  // A too-short (< 8 char) ref never prefix-resolves — stays the honest "not found" (it never claimed to
  // be a full id nor a valid prefix), same as every getByIdPrefix-backed *_get tool.
  check("(e6a756ea) a too-short projectId ref (< 8 chars) is genuinely \"project not found\", not a false ambiguous",
    (await call("session_spawn", { projectId: "c348c", agentId: "agentMgr", role: "plain" })).error === "project not found");

  // ===================== (a) session_stop — cross-project, not parent-scoped =====================
  const stopRes = await call("session_stop", { sessionId: spawnMgr.id, mode: "hard" });
  check("session_stop: stops a session by id (routes to pty.stop hard)", stopRes.stopped === true && host.stopped.some((s) => s.id === spawnMgr.id && s.mode === "hard"));
  const stopGraceful = await call("session_stop", { sessionId: spawnPlain.id });
  check("session_stop: defaults to graceful when mode omitted", stopGraceful.stopped === true && host.stopped.some((s) => s.id === spawnPlain.id && s.mode === "graceful"));
  // Card f2f0fafa: session_stop now accepts an 8-char id-prefix (mirrors session_transcript), so a
  // well-formed-but-unknown id (>=8 chars) is the right fixture for "not found" — a SHORT ref like the
  // old "ghost" fixture now correctly hits the DISTINCT too-short/ambiguous error instead (see
  // platform-session-id-prefix.mjs for that coverage).
  check("session_stop: 404 on an unknown session", (await call("session_stop", { sessionId: "ffffffff-doesnotexist" })).error === "session not found");

  // ===================== (a) PROJECT update + (d) archive (reserved refused) =====================
  const newVaultPath = path.join(os.tmpdir(), "ord2");
  const projUpd = await call("project_update", { projectId: "pOrd", name: "Ordinary-2", vaultPath: newVaultPath });
  check("project_update: updates name + vaultPath", projUpd.name === "Ordinary-2" && projUpd.vaultPath === newVaultPath && !projUpd.error);
  check("project_update: persists to the Db", db.getProject("pOrd")?.name === "Ordinary-2");
  check("project_update: 404 on an unknown project", (await call("project_update", { projectId: "ghost", name: "x" })).error === "project not found");

  // Card 5eace211: give "pArch" a real shared work dir with a real payload BEFORE archiving, so the
  // archive response's workDir size + the dir's on-disk survival are both genuinely provable.
  const pArchWorkDir = ensureProjectWorkDir("pArch", "ToArchive");
  fs.writeFileSync(path.join(pArchWorkDir, "payload.bin"), Buffer.alloc(2048, 5));
  const arch = await call("project_archive", { projectId: "pArch" });
  check("project_archive: archives an ordinary project", arch.archived === true && !arch.error);
  check("project_archive: the archived project leaves the live list", !db.listAllProjects().some((p) => p.id === "pArch"));
  check("project_archive: response carries workDir.bytes (at least the written payload)",
    typeof arch.workDir?.bytes === "number" && arch.workDir.bytes >= 2048);
  check("project_archive: response carries workDir.truncated:false for this small payload", arch.workDir?.truncated === false);
  check("project_archive: the work dir + its payload are STILL on disk after a soft archive (kept, reversible)",
    fs.existsSync(pArchWorkDir) && fs.existsSync(path.join(pArchWorkDir, "payload.bin")));
  const archReserved = await call("project_archive", { projectId: "pHome" });
  check("(d) project_archive REFUSES the reserved/system home", typeof archReserved.error === "string" && /reserved/i.test(archReserved.error));
  check("(d) the reserved home is STILL live (not archived)", db.listAllProjects().some((p) => p.id === "pHome"));
  check("project_archive: 404 on an unknown project", (await call("project_archive", { projectId: "ghost" })).error === "project not found");

  // ===================== (a) SCHEDULES (cross-project; explicit agentId) =====================
  const sc = await call("schedule_create", { agentId: "agentMgr", cron: "0 9 * * *" });
  check("schedule_create: returns a schedule with an id + computed nextFireAt", !!sc.id && !!sc.nextFireAt && !sc.error);
  check("schedule_create: persists to the Db", !!db.getSchedule(sc.id));
  check("schedule_create: invalid cron rejected", (await call("schedule_create", { agentId: "agentMgr", cron: "not a cron" })).error === "invalid cron expression");
  check("schedule_create: unknown agent rejected", (await call("schedule_create", { agentId: "ghost", cron: "0 9 * * *" })).error === "agent not found");
  const su = await call("schedule_update", { scheduleId: sc.id, enabled: false, cron: "30 8 * * *" });
  check("schedule_update: applies enabled=false + new cron", su.enabled === false && su.cron === "30 8 * * *" && !su.error);
  check("schedule_update: invalid cron rejected", (await call("schedule_update", { scheduleId: sc.id, cron: "bogus" })).error === "invalid cron expression");
  check("schedule_update: 404 on an unknown schedule", (await call("schedule_update", { scheduleId: "ghost", enabled: true })).error === "schedule not found");

  // ===================== card b4b246dd defect 3: scheduleId resolves full-id-or-unambiguous-8-char-prefix
  // on the Lead's own (cross-project) schedule_get/update/delete — these used to be exact-db.getSchedule-
  // only, unlike the manager surface's OWN schedule_update/schedule_get (card 52b812c6, mgmt-surface.mjs),
  // so a live, enabled schedule read "schedule not found" for anything but the full id. =====================
  const suPrefix = await call("schedule_update", { scheduleId: sc.id.slice(0, 8), prompt: "via prefix" });
  check("schedule_update: resolves the SAME schedule by an 8-char id-prefix", suPrefix.id === sc.id && suPrefix.prompt === "via prefix" && !suPrefix.error);

  const sgFull = await call("schedule_get", { scheduleId: sc.id });
  check("schedule_get: returns the full record by full id", sgFull.id === sc.id && !sgFull.error);
  const sgPrefix = await call("schedule_get", { scheduleId: sc.id.slice(0, 8) });
  check("schedule_get: resolves the SAME record by an 8-char id-prefix", sgPrefix.id === sc.id && !sgPrefix.error);
  check("schedule_get: 404 on an unknown schedule", (await call("schedule_get", { scheduleId: "ghost" })).error === "schedule not found");

  // Two schedules sharing an 8-char id prefix (crafted ids — a real schedule_create's randomUUID can't be
  // made to collide on demand) — an ambiguous prefix must name BOTH candidates, never silently pick one.
  const ambigSchedA = "99999999-0000-4000-8000-000000000001";
  const ambigSchedB = "99999999-0000-4000-8000-000000000002";
  const futureIso = new Date(Date.now() + 86400000).toISOString();
  db.insertSchedule({ id: ambigSchedA, agentId: "agentMgr", cron: "0 9 * * *", enabled: true, nextFireAt: futureIso, lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "agent" });
  db.insertSchedule({ id: ambigSchedB, agentId: "agentMgr", cron: "0 9 * * *", enabled: true, nextFireAt: futureIso, lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "agent" });
  const ambigPrefix = ambigSchedA.slice(0, 8);
  const ambigGet = await call("schedule_get", { scheduleId: ambigPrefix });
  check("schedule_get: an AMBIGUOUS prefix errors naming BOTH candidate ids, not a silent pick", typeof ambigGet.error === "string" && ambigGet.error.includes("ambiguous") && ambigGet.error.includes(ambigSchedA) && ambigGet.error.includes(ambigSchedB));
  const ambigUpdate = await call("schedule_update", { scheduleId: ambigPrefix, enabled: false });
  check("schedule_update: the SAME ambiguous-prefix rejection applies, never silently updates one of them", typeof ambigUpdate.error === "string" && ambigUpdate.error.includes("ambiguous"));
  check("schedule_update: neither ambiguous candidate was actually touched", db.getSchedule(ambigSchedA)?.enabled === true && db.getSchedule(ambigSchedB)?.enabled === true);

  // schedule_delete: resolves the same way, and returns the RESOLVED full id (never the raw prefix).
  const toDelete = await call("schedule_create", { agentId: "agentMgr", cron: "0 11 * * *" });
  const delResult = await call("schedule_delete", { scheduleId: toDelete.id.slice(0, 8) });
  check("schedule_delete: resolves an 8-char id-prefix and deletes it", delResult.deleted === true && delResult.scheduleId === toDelete.id);
  check("schedule_delete: the schedule is actually gone from the Db", !db.getSchedule(toDelete.id));
  check("schedule_delete: 404 on an unknown schedule (no-op, nothing to delete)", (await call("schedule_delete", { scheduleId: "ghost" })).error === "schedule not found");

  // ===================== card acd3c688 round 2: an agent-originated `kind` change on a HUMAN-created
  // schedule resets createdBy to "agent" (fail-closed) — the Lead's own schedule_update is the one tool
  // that can change `kind` at all; a human-created row must not go on firing under the human bypass for
  // a role the human never chose for that kind. =====================
  db.insertSchedule({ id: "sched-human-kind", agentId: "agentMgr", cron: "0 9 * * *", enabled: true, nextFireAt: new Date(Date.now() + 86400000).toISOString(), lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "human" });
  check("(acd3c688) setup: the seeded schedule is createdBy:human", db.getSchedule("sched-human-kind")?.createdBy === "human");
  const suKind = await call("schedule_update", { scheduleId: "sched-human-kind", kind: "auditor" });
  check("(acd3c688) schedule_update: the kind change itself still applies", suKind.kind === "auditor" && !suKind.error);
  check("(acd3c688) schedule_update: an agent-originated kind change RESETS createdBy to 'agent' (fail-closed)", db.getSchedule("sched-human-kind")?.createdBy === "agent");
  // CONTROL: updating a field OTHER than kind on the same human-created row leaves createdBy untouched.
  db.insertSchedule({ id: "sched-human-nokind", agentId: "agentMgr", cron: "0 9 * * *", enabled: true, nextFireAt: new Date(Date.now() + 86400000).toISOString(), lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "human" });
  await call("schedule_update", { scheduleId: "sched-human-nokind", enabled: false });
  check("(acd3c688) CONTROL: an update that does NOT touch kind leaves a human-created row's createdBy untouched", db.getSchedule("sched-human-nokind")?.createdBy === "human");
  // CONTROL: a kind change on an already agent-created row is a no-op for createdBy (stays "agent").
  const scAgent = await call("schedule_create", { agentId: "agentMgr", cron: "0 10 * * *" });
  await call("schedule_update", { scheduleId: scAgent.id, kind: "workspace-auditor" });
  check("(acd3c688) CONTROL: a kind change on an already agent-created row stays createdBy:agent", db.getSchedule(scAgent.id)?.createdBy === "agent");

  // ===================== card 08b97966 item 3 (LEAD RULING): an AGENT-originated disabled→enabled
  // transition on a HUMAN-created schedule ALSO resets createdBy to "agent" (fail-closed) — the SAME
  // hazard shape as the `kind` reset just above, on a different trigger (re-activating the human bypass
  // for whatever role/grants the schedule now resolves to). A prompt/cron-only edit, an already-enabled
  // no-op, or the reverse (enabled→disabled) direction all leave createdBy untouched. =====================
  db.insertSchedule({ id: "sched-human-enable", agentId: "agentMgr", cron: "0 9 * * *", enabled: false, nextFireAt: new Date(Date.now() + 86400000).toISOString(), lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "human" });
  check("(08b97966) setup: the seeded schedule is createdBy:human, disabled", db.getSchedule("sched-human-enable")?.createdBy === "human" && db.getSchedule("sched-human-enable")?.enabled === false);
  const suEnable = await call("schedule_update", { scheduleId: "sched-human-enable", enabled: true });
  check("(08b97966) schedule_update: the enable itself still applies", suEnable.enabled === true && !suEnable.error);
  check("(08b97966) schedule_update: an agent-originated disabled→enabled transition RESETS createdBy to 'agent' (fail-closed)", db.getSchedule("sched-human-enable")?.createdBy === "agent");

  // CONTROL: a prompt-only edit on a DISABLED human-created row (no enabled flip) leaves createdBy alone.
  db.insertSchedule({ id: "sched-human-noenable", agentId: "agentMgr", cron: "0 9 * * *", enabled: false, nextFireAt: new Date(Date.now() + 86400000).toISOString(), lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "human" });
  await call("schedule_update", { scheduleId: "sched-human-noenable", prompt: "new prompt" });
  check("(08b97966) CONTROL: a prompt-only edit (no enabled flip) leaves a human-created row's createdBy UNTOUCHED", db.getSchedule("sched-human-noenable")?.createdBy === "human");

  // CONTROL: enabled:true on an ALREADY-enabled human row (no real transition) is a no-op for createdBy.
  db.insertSchedule({ id: "sched-human-already-enabled", agentId: "agentMgr", cron: "0 9 * * *", enabled: true, nextFireAt: new Date(Date.now() + 86400000).toISOString(), lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "human" });
  await call("schedule_update", { scheduleId: "sched-human-already-enabled", enabled: true });
  check("(08b97966) CONTROL: enabled:true on an ALREADY-enabled human row (no real transition) leaves createdBy UNTOUCHED", db.getSchedule("sched-human-already-enabled")?.createdBy === "human");

  // CONTROL: disabled→enabled on an already agent-created row stays createdBy:agent.
  const scAgentEnable = await call("schedule_create", { agentId: "agentMgr", cron: "0 11 * * *", enabled: false });
  await call("schedule_update", { scheduleId: scAgentEnable.id, enabled: true });
  check("(08b97966) CONTROL: disabled→enabled on an already agent-created row stays createdBy:agent", db.getSchedule(scAgentEnable.id)?.createdBy === "agent");

  // CONTROL: the reverse direction (enabled→disabled) never resets provenance either.
  db.insertSchedule({ id: "sched-human-disable", agentId: "agentMgr", cron: "0 9 * * *", enabled: true, nextFireAt: new Date(Date.now() + 86400000).toISOString(), lastFiredAt: null, createdAt: new Date().toISOString(), kind: "manager", prompt: null, createdBy: "human" });
  await call("schedule_update", { scheduleId: "sched-human-disable", enabled: false });
  check("(08b97966) CONTROL: enabled→disabled (the reverse direction) leaves a human-created row's createdBy UNTOUCHED", db.getSchedule("sched-human-disable")?.createdBy === "human");

  // ===================== (f) template_list / template_apply (onboarding C2, mirrored onto the Lead) =====
  const templates = await call("template_list", {});
  check("(f) template_list: returns both canonical templates", Array.isArray(templates) && templates.length === 2);
  const soloListed = templates.find((t) => t.name === "Solo builder");
  check("(f) template_list: 'Solo builder' has a description + a roster summary (no startupPrompt)",
    !!soloListed && typeof soloListed.description === "string"
    && soloListed.agents.length === 3
    && soloListed.agents.every((a) => typeof a.name === "string" && typeof a.profileName === "string" && a.startupPrompt === undefined));

  // template_apply: applied to "pOrd" (an ordinary project) — the Lead's broader cross-project reach
  // (any projectId) is BY DESIGN, same as agent_create/project_create above.
  const nAgentsBefore = db.listAgents("pOrd").length;
  const nTasksBefore = db.listTasks("pOrd").length;
  const applied = await call("template_apply", { projectId: "pOrd", templateName: "Solo builder" });
  check("(f) template_apply: stands up one agent per templated agent", !applied.error && applied.agents.length === 3);
  check("(f) template_apply: seeds the starter board card(s)", applied.tasks.length === 1);
  check("(f) template_apply: the new agents are visible via the ordinary listAgents read",
    db.listAgents("pOrd").length === nAgentsBefore + 3);
  check("(f) template_apply: the new tasks are visible via the ordinary listTasks read",
    db.listTasks("pOrd").length === nTasksBefore + 1);
  check("(f) template_apply: every applied agent is bound to an EXISTING profile (never minted)",
    applied.agents.every((a) => a.profileId != null && db.getProfile(a.profileId) != null));

  // Fail-closed: an unknown templateName is rejected, nothing written.
  const nAgentsBeforeUnknown = db.listAgents("pOrd").length;
  const unknownTemplate = await call("template_apply", { projectId: "pOrd", templateName: "Nope, not a real template" });
  check("(f) template_apply: an unknown templateName is rejected", typeof unknownTemplate.error === "string" && !unknownTemplate.agents);
  check("(f) template_apply: the rejected unknown-template apply wrote NO agents", db.listAgents("pOrd").length === nAgentsBeforeUnknown);

  // An unknown projectId is rejected the SAME way project_update/project_archive reject one (404, nothing written).
  const unknownProject = await call("template_apply", { projectId: "ghost", templateName: "Solo builder" });
  check("(f) template_apply: an unknown projectId is rejected (404, matches project_update/project_archive)",
    unknownProject.error === "project not found");

  // Card a06650d2 fix round: template_apply itself (not just applyWorkflowTemplate, which no longer checks
  // this at all) also checks the resolved profile's role/fields (templateAssignableProfileError), even on
  // this elevated surface (never allowElevatedRoles). Force a NAME COLLISION: profiles are resolved by
  // NAME at apply time (profilesByName), so a LATER-inserted profile sharing the "Dev" name the "Solo
  // builder" template binds wins the lookup — if it's elevated, the whole apply must be rejected.
  const nAgentsBeforeElevCollision = db.listAgents("pOrd").length;
  db.insertProfile({ id: "elevDevCollision", name: "Dev", role: "platform", description: "", allowDelta: [], skills: null, model: null, icon: null });
  const elevCollisionApply = await call("template_apply", { projectId: "pOrd", templateName: "Solo builder" });
  check("(f) template_apply REJECTS when a templated profileName now resolves to an elevated-role profile",
    typeof elevCollisionApply.error === "string" && !elevCollisionApply.agents);
  check("(f) template_apply: the rejected elevated-collision apply wrote NO agents",
    db.listAgents("pOrd").length === nAgentsBeforeElevCollision);
  db.deleteProfile("elevDevCollision"); // restore the "Dev" name back to the bundled profile for cleanliness

  // ===================== (g) project_get exposes the board layout READ-ONLY (card bb95a379) =====================
  // Board columns were previously readable on this surface only by inference from other reads (never at
  // all, actually — project_get returned config.kanbanColumns which is only the STORED override, absent
  // for a project inheriting shipped defaults). project_get now also returns `columns`: the RESOLVED
  // layout — the same array the manager-surface board_column_* mutators build. Positive control, BOTH
  // directions: "pOrd" (no kanbanColumns override — inherits shipped defaults) must show
  // excludeFromIdleWatchdog absent/false on every column; a SEPARATE project with an explicit override
  // carrying a flagged "Dropped" lane must show it `true` on that one column and absent on the rest.
  const pOrdGet = await call("project_get", { projectId: "pOrd" });
  check("(g) project_get returns a columns array", Array.isArray(pOrdGet.columns) && pOrdGet.columns.length > 0);
  check("(g) pOrd has NO kanbanColumns override (inherits shipped defaults) — resolved via config.kanbanColumns undefined",
    pOrdGet.config.kanbanColumns === undefined);
  check("(g) pOrd's resolved columns show excludeFromIdleWatchdog absent/false everywhere (shipped defaults set no such flag)",
    pOrdGet.columns.every((c) => c.excludeFromIdleWatchdog === undefined || c.excludeFromIdleWatchdog === false));

  const DROPPED_BOARD = {
    kanbanColumns: [
      { key: "backlog", label: "Backlog", role: "defaultLanding" },
      { key: "todo", label: "Todo", role: "workReady" },
      { key: "dropped", label: "Dropped", excludeFromIdleWatchdog: true },
      { key: "done", label: "Done", role: "terminal" },
    ],
  };
  db.insertProject({ id: "pDropped", name: "Dropped-lane project", repoPath: repo, vaultPath: repo, config: DROPPED_BOARD, createdAt: now, archivedAt: null, reserved: false });
  const pDroppedGet = await call("project_get", { projectId: "pDropped" });
  const droppedCol = pDroppedGet.columns.find((c) => c.key === "dropped");
  const otherCols = pDroppedGet.columns.filter((c) => c.key !== "dropped");
  check("(g) pDropped's project-override kanbanColumns is a STORED override (the pre-existing config field, unaffected)",
    Array.isArray(pDroppedGet.config.kanbanColumns));
  check("(g) pDropped's RESOLVED 'dropped' lane reads excludeFromIdleWatchdog === true", droppedCol?.excludeFromIdleWatchdog === true);
  check("(g) pDropped's OTHER lanes still read it absent/false (the read discriminates, not a constant)",
    otherCols.every((c) => c.excludeFromIdleWatchdog === undefined || c.excludeFromIdleWatchdog === false));

  const unknownProjectGet = await call("project_get", { projectId: "ghost-project-id" });
  check("(g) project_get on an unknown id is still a plain not-found error (columns fold-in doesn't disturb the error path)",
    unknownProjectGet.error === "project not found" && unknownProjectGet.columns === undefined);

  // ===================== (h) agent_update — appendToStartupPrompt / replaceInStartupPrompt parity (card ae1e50a7) =====================
  // resolveStartupPromptEdit (agents/validate.ts) is now the SAME pure algorithm the manager surface's
  // agent_update (agent-get-append.mjs) already exercises — this proves it fires correctly on the
  // platform Lead surface too. This surface has no least-privilege ROLE gate on agent_update's profileId
  // (it's the fully-elevated Lead, administering its own elevated rigs is its job — see the (d)-style
  // elevated-profileId checks in platform-agent-clone.mjs), so there's no role-composition case to prove
  // here, unlike the setup surface's (g3) — but card a06650d2's connections/capabilities/vaultWrite FIELD
  // check still applies even on this surface, proved there too.
  const ID_H = "f4000001-0000-4000-8000-000000000001";
  const BRIEF_H = "ALPHA LINE\nBETA CLAUSE TO EDIT\nGAMMA LINE\nDELTA LINE";
  db.insertAgent({ id: ID_H, projectId: "pOrd", name: "HReplacer", startupPrompt: BRIEF_H, position: 20, profileId: null });

  const hAppend = await call("agent_update", { agentId: ID_H, appendToStartupPrompt: "MORE CONTEXT" });
  check("(h) appendToStartupPrompt CONCATENATES onto the existing prompt (blank-line joined)",
    hAppend.startupPrompt === `${BRIEF_H}\n\nMORE CONTEXT` && !hAppend.error);
  check("(h) append is persisted", db.getAgent(ID_H)?.startupPrompt === `${BRIEF_H}\n\nMORE CONTEXT`);
  db.updateAgent(ID_H, { startupPrompt: BRIEF_H }); // reset for the replaceInStartupPrompt cases below

  const hZero = await call("agent_update", { agentId: ID_H, replaceInStartupPrompt: { old: "NOT PRESENT ANYWHERE", new: "X" } });
  check("(h-red) replaceInStartupPrompt: 0 occurrences REJECTED", typeof hZero.error === "string" && hZero.error.includes("0 occurrences"));
  check("(h-red) 0 occurrences: NO write", db.getAgent(ID_H)?.startupPrompt === BRIEF_H);

  const hAmbiguous = await call("agent_update", { agentId: ID_H, replaceInStartupPrompt: { old: "LINE", new: "X" } });
  check("(h-red) replaceInStartupPrompt: ambiguous (3 occurrences of 'LINE') REJECTED",
    typeof hAmbiguous.error === "string" && hAmbiguous.error.includes("not unique"));
  check("(h-red) ambiguous: NO write", db.getAgent(ID_H)?.startupPrompt === BRIEF_H);

  const hCombined = await call("agent_update", { agentId: ID_H, startupPrompt: "X", replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "Y" } });
  check("(h-red) replaceInStartupPrompt combined with startupPrompt: REJECTED (mutually exclusive)",
    typeof hCombined.error === "string" && hCombined.error.includes("at most ONE"));
  check("(h-red) combined: NO write", db.getAgent(ID_H)?.startupPrompt === BRIEF_H);

  const hApplied = await call("agent_update", { agentId: ID_H, replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "BETA CLAUSE HAS BEEN EDITED" } });
  const hExpected = "ALPHA LINE\nBETA CLAUSE HAS BEEN EDITED\nGAMMA LINE\nDELTA LINE";
  check("(h-green) single-occurrence replace: returned startupPrompt is BYTE-IDENTICAL to expected",
    !hApplied.error && hApplied.startupPrompt === hExpected);
  check("(h-green) single-occurrence replace: the STORED value matches too", db.getAgent(ID_H)?.startupPrompt === hExpected);

  await client.close();
} finally {
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the platform P2 management surface works for a platform session (reads / profiles / session_spawn|stop / project update+archive / schedules / template_list+template_apply mirrored from loom-setup), the role gate holds (manager/worker/plain → no surface), session_spawn NEVER mints a platform or worker session (only manager|plain) and creates nothing on rejection, project_archive refuses the reserved home, template_apply rejects an unknown templateName/projectId OR a resolved profile that's elevated/field-carrying (card a06650d2, templateAssignableProfileError) with nothing written, list_all_sessions' scope axis (card 2fb68e76) defaults to archived-excluded (byte-identical to its pre-scope behavior) while scope:\"archived\"/\"all\" opt archived rows in and exempt them from the state filter, and agent_update's appendToStartupPrompt/replaceInStartupPrompt modes (card ae1e50a7) now work here too, rejecting a 0/2+-occurrence or combined-mode replace with no write while a genuine single-occurrence match applies byte-exactly — claude-free, network-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
