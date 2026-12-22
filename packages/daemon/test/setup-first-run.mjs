import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Setup Assistant E1-6 — first-run auto-launch (maybeAutoLaunchSetup) + the app_meta kv marker. On a
// brand-new/empty install the daemon auto-spawns the Setup Assistant session EXACTLY ONCE on boot, stamping
// a one-time daemon-global marker so it never re-fires (not after a daemon_restart, not after the user later
// deletes all their projects). RUN-SHAPED (boot behavior) but driven HERMETICALLY: a REAL Db +
// SessionService against a FAKE pty (createPty seam — no real claude, no network), exactly like
// setup-singleton.mjs. The reserved "Platform" setup home + its Setup Assistant agent are seeded by the
// REAL seedSetupHome (E1-4), so the marker-based resolution (resolveSetupHome, card 5dff8d08) is
// exercised end-to-end.
//
// f437d4e9 C5: on a non-dev install (LOOM_DEV unset — the default this whole file exercises) the home
// operator now seeds + spawns as the full Platform Lead directly (role "platform"), not "setup" — see
// setup/seed.ts's seedSetupHome. LOOM_DEV is explicitly unset below rather than relying on the ambient
// shell having none exported.
//
// Proves the DoD (all 4 cases + the two guard reasons):
//   (1) FRESH/EMPTY install        → maybeAutoLaunchSetup launches ONCE: the Lead (role 'platform') is
//                                     spawned and the marker is stamped (the empty install — only reserved
//                                     homes — reads as zero ordinary projects via listProjects).
//   (2) RESTART (marker set)       → a 2nd call does NOT re-spawn (reason 'marker-set'); no new pty.
//   (3) DELETE-ALL after marker    → user creates then deletes all ordinary projects; with the marker set it
//                                     STILL does not re-spawn even though listProjects() is empty again.
//   (4) MARKER SURVIVES RESTART    → reopening the SAME db file (a daemon restart) still reads the marker.
//   (5) has-projects guard         → marker UNSET but an ordinary project exists → not launched, no marker
//                                     stamped (proves the empty-detection gates the launch, not just the marker).
//   (6) agent-missing guard        → empty + marker unset but NO setup home seeded → not launched, no marker.
//   (8) LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 → fresh install → marker STILL stamped (consumes the one lifetime
//                                     attempt) but NO pty spawned; a 2nd call reads 'marker-set', not
//                                     're-suppressed'.
//   (9) flag unset (default)       → byte-identical to pre-flag behavior: fresh install still auto-launches.
//   (10) card 5dff8d08             → a human rename of the reserved setup home (PATCH /api/projects/:id,
//                                     allowed for `name`) does NOT make a fresh install read as agent-missing
//                                     — resolveSetupHome still finds it by its stable marker.
//
// Run: 1) build (turbo builds shared first), 2) node test/setup-first-run.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- Hermetic LOOM_HOME + a sandboxed HOME. Set BEFORE importing dist (paths.ts reads LOOM_HOME at import
// time). seedSetupHome binds the home's repoPath/vaultPath to LOOM_HOME, which is the fake-pty spawn cwd. ---
const tmpHome = path.join(os.tmpdir(), `loom-setup-first-run-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME
// f437d4e9 C5: seedSetupHome's seeded shape (and so maybeAutoLaunchSetup's resolved role) now depends on
// isLoomDev() — unset it explicitly rather than relying on the ambient shell having no LOOM_DEV exported
// (an interactive dev shell commonly does; a test that silently inherited "1" there would exercise the
// WRONG shape and still pass for the wrong reason).
delete process.env.LOOM_DEV;

import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
requireHermeticEnv(); // confirm LOOM_HOME is the temp dir (no port — this test runs no HTTP daemon)

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { seedDefaultProfiles } = await import("../dist/profiles/seed.js");
const { seedSetupHome, seedSetupAuditorAgent, SETUP_PROJECT_NAME, SETUP_AGENT_NAME, SETUP_AUDITOR_AGENT_NAME } = await import("../dist/setup/seed.js");
const { maybeAutoLaunchSetup, SETUP_FIRST_RUN_KEY } = await import("../dist/setup/first-run.js");

// Card 2365cc22 made scripts/test-daemon.mjs set LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 in EVERY test child's
// env as a central backstop against an accidental real auto-launch. This file is the deliberate
// exception: it exists specifically to exercise the UNSUPPRESSED auto-launch path (cases (1)/(2)/(7) and
// more), so it must clear an inherited flag before any case runs, or those cases would see 'suppressed'
// instead of the real outcome under test. Case (8) still manages the flag itself (set, then delete) to
// test the SUPPRESSED path on its own terms.
delete process.env.LOOM_SUPPRESS_FIRST_RUN_LAUNCH;
// Card 8c87d719: an agent-session marker in the env also suppresses the launch (this test usually runs INSIDE an
// agent session). Clear them so the unsuppressed cases see the real outcome; case (11) sets one back on purpose.
const AGENT_MARKERS = ["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR"];
for (const k of AGENT_MARKERS) delete process.env[k];

const now = new Date().toISOString();

// Fake pty: capture createPty (spawn) calls; no real claude, no real signals. Mirrors setup-singleton.mjs.
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.spawned = []; this.stopped = []; }
  createPty(opts) { this.spawned.push(opts); return super.createPty(opts); }
  stop(id, mode) { this.stopped.push({ id, mode }); }
}
const events = {
  onEngineSessionId(id, eng) {}, onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit() {},
};

const mainDbFile = path.join(tmpHome, "loom.db");
// f437d4e9 C5: on a non-dev install (LOOM_DEV unset, the default this whole file runs under) the home
// operator now spawns as the full Platform Lead (role "platform"), not "setup" — match either, since this
// helper's job is "how many sessions are bound to the operator agent", not "assert which role won".
const setupRows = (db) => {
  const home = db.getReservedProjectByName(SETUP_PROJECT_NAME);
  return home ? db.listSessions(db.listAgents(home.id)[0].id).filter((s) => s.role === "setup" || s.role === "platform") : [];
};

try {
  // ===== MAIN SEQUENCE on one db file (the marker is daemon-GLOBAL, so it persists across these calls) =====
  let db = new Db(mainDbFile);
  seedDefaultProfiles(db);                 // so the bundled "Setup Assistant" profile exists to assign
  const seeded = seedSetupHome(db);        // the reserved "Platform" setup home + its Setup Assistant agent
  check("(pre) seedSetupHome created the reserved home + agent + checklist", seeded.length === 3
    && seeded.some((s) => s.startsWith("project:")) && seeded.some((s) => s.startsWith("agent:")) && seeded.some((s) => s.startsWith("checklist:")));
  check("(pre) a fresh install reads as ZERO ordinary projects (reserved homes excluded)", db.listProjects().length === 0);
  check("(pre) the first-run marker is unset on a fresh install", db.getMeta(SETUP_FIRST_RUN_KEY) === undefined);

  const host = new SeamHost(events);
  const svc = new SessionService(db, host, new OrchestrationControl());

  // ---- (1) FRESH/EMPTY → auto-launch ONCE, marker stamped ----
  const r1 = maybeAutoLaunchSetup(db, svc);
  check("(1) fresh install → launched", r1.launched === true && typeof r1.sessionId === "string");
  // f437d4e9 C5: a non-dev install's operator now seeds + spawns as the full Platform Lead directly.
  check("(1) fresh install → exactly ONE pty spawned, role 'platform' (the Lead), fresh (no resumeId)",
    host.spawned.length === 1 && host.spawned.at(-1).role === "platform" && host.spawned.at(-1).resumeId === undefined);
  check("(1) fresh install → exactly ONE operator session row, live", setupRows(db).length === 1 && db.getSession(r1.sessionId)?.processState === "live");
  check("(1) fresh install → marker now stamped (at launch, not completion)", typeof db.getMeta(SETUP_FIRST_RUN_KEY) === "string");

  // ---- (2) RESTART (marker set) → no re-spawn ----
  const spawnedAfter1 = host.spawned.length;
  const r2 = maybeAutoLaunchSetup(db, svc);
  check("(2) restart with marker set → NOT launched (reason 'marker-set')", r2.launched === false && r2.reason === "marker-set");
  check("(2) restart → NO new pty spawned, still ONE setup row", host.spawned.length === spawnedAfter1 && setupRows(db).length === 1);

  // ---- (3) DELETE-ALL after marker → still no re-spawn (the marker outlives the empty-project state) ----
  const ordinary = { id: "ord-1", name: "MyProject", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null, reserved: false };
  db.insertProject(ordinary);
  check("(3-pre) the user now has one ordinary project", db.listProjects().length === 1);
  db.deleteProject("ord-1");
  check("(3-pre) user deleted all ordinary projects → listProjects empty again", db.listProjects().length === 0);
  const spawnedAfter2 = host.spawned.length;
  const r3 = maybeAutoLaunchSetup(db, svc);
  check("(3) delete-all after marker → STILL not launched (marker-set, never re-triggers)", r3.launched === false && r3.reason === "marker-set");
  check("(3) delete-all → NO new pty spawned", host.spawned.length === spawnedAfter2);

  // ---- (4) MARKER SURVIVES RESTART → reopen the SAME db file ----
  const markerBefore = db.getMeta(SETUP_FIRST_RUN_KEY);
  db.close();
  db = new Db(mainDbFile); // a daemon restart: brand-new connection on the same on-disk db
  check("(4) marker survives a daemon restart (reopened db still has it)", db.getMeta(SETUP_FIRST_RUN_KEY) === markerBefore);
  const r4 = maybeAutoLaunchSetup(db, new SessionService(db, host, new OrchestrationControl()));
  check("(4) post-restart → still not launched (marker-set)", r4.launched === false && r4.reason === "marker-set");
  db.close();

  // ===== (5) has-projects guard — marker UNSET but an ordinary project exists → not launched =====
  const dbProj = new Db(path.join(tmpHome, "with-projects.db"));
  seedDefaultProfiles(dbProj);
  seedSetupHome(dbProj);
  dbProj.insertProject({ id: "p1", name: "Existing", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null, reserved: false });
  const spawnedBefore5 = host.spawned.length;
  const r5 = maybeAutoLaunchSetup(dbProj, svc);
  check("(5) has-projects → NOT launched (reason 'has-projects')", r5.launched === false && r5.reason === "has-projects");
  check("(5) has-projects → marker NOT stamped (launch gated by emptiness, not just the marker)", dbProj.getMeta(SETUP_FIRST_RUN_KEY) === undefined);
  check("(5) has-projects → no pty spawned", host.spawned.length === spawnedBefore5);
  dbProj.close();

  // ===== (6) agent-missing guard — empty + marker unset but NO setup home seeded → not launched =====
  const dbBare = new Db(path.join(tmpHome, "bare.db"));
  const spawnedBefore6 = host.spawned.length;
  const r6 = maybeAutoLaunchSetup(dbBare, svc);
  check("(6) no setup home seeded → NOT launched (reason 'agent-missing')", r6.launched === false && r6.reason === "agent-missing");
  check("(6) agent-missing → marker NOT stamped (a later boot can still auto-launch once seeded)", dbBare.getMeta(SETUP_FIRST_RUN_KEY) === undefined);
  check("(6) agent-missing → no pty spawned", host.spawned.length === spawnedBefore6);
  dbBare.close();

  // ===== (7) B4 — first-run resolves the OPERATOR with TWO agents in the home (auditor must not be mistaken
  //        for the operator). The home now holds 'Platform' (operator) + 'Workspace Auditor'; maybeAutoLaunchSetup
  //        resolves the operator by exact SETUP_AGENT_NAME, so it still launches the operator, not the auditor. =====
  const dbTwo = new Db(path.join(tmpHome, "two-agents.db"));
  seedDefaultProfiles(dbTwo);
  seedSetupHome(dbTwo);
  const seededAud = seedSetupAuditorAgent(dbTwo); // the 2nd agent in the same reserved home
  const homeTwo = dbTwo.getReservedProjectByName(SETUP_PROJECT_NAME);
  check("(7-pre) the home holds BOTH the operator and the auditor agent",
    seededAud === SETUP_AUDITOR_AGENT_NAME && dbTwo.listAgents(homeTwo.id).length === 2);
  const hostTwo = new SeamHost(events);
  const r7 = maybeAutoLaunchSetup(dbTwo, new SessionService(dbTwo, hostTwo, new OrchestrationControl()));
  const launchedAgentId = r7.launched ? dbTwo.getSession(r7.sessionId)?.agentId : undefined;
  const operatorTwo = dbTwo.listAgents(homeTwo.id).find((a) => a.name === SETUP_AGENT_NAME);
  const auditorTwo = dbTwo.listAgents(homeTwo.id).find((a) => a.name === SETUP_AUDITOR_AGENT_NAME);
  check("(7) two agents present → first-run STILL launches the OPERATOR ('Platform'), not the auditor",
    r7.launched === true && launchedAgentId === operatorTwo.id && launchedAgentId !== auditorTwo.id);
  check("(7) the auto-launched session is role 'platform' (the Lead operator, not the auditor)",
    hostTwo.spawned.length === 1 && hostTwo.spawned.at(-1).role === "platform");
  dbTwo.close();

  // ===== (8) LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 — fresh/empty install, marker unset → the marker is STILL
  //        stamped (this attempt still counts as the one lifetime auto-launch) but NO pty is spawned. Read
  //        at CALL time (paths.ts › isFirstRunLaunchSuppressed), so toggling the env var mid-process is
  //        honored by the very next call — no re-import needed. =====
  const dbSuppressed = new Db(path.join(tmpHome, "suppressed.db"));
  seedDefaultProfiles(dbSuppressed);
  seedSetupHome(dbSuppressed);
  const hostSuppressed = new SeamHost(events);
  const svcSuppressed = new SessionService(dbSuppressed, hostSuppressed, new OrchestrationControl());
  process.env.LOOM_SUPPRESS_FIRST_RUN_LAUNCH = "1";
  const r8 = maybeAutoLaunchSetup(dbSuppressed, svcSuppressed);
  check("(8) flag ON, fresh install → NOT launched (reason 'suppressed')", r8.launched === false && r8.reason === "suppressed");
  check("(8) flag ON → marker IS stamped despite the spawn being skipped (consumes the one attempt)", typeof dbSuppressed.getMeta(SETUP_FIRST_RUN_KEY) === "string");
  check("(8) flag ON → NO pty spawned", hostSuppressed.spawned.length === 0);
  const r8b = maybeAutoLaunchSetup(dbSuppressed, svcSuppressed);
  check("(8) a 2nd call after suppression → still not launched (reason 'marker-set', not 're-suppressed')", r8b.launched === false && r8b.reason === "marker-set");
  delete process.env.LOOM_SUPPRESS_FIRST_RUN_LAUNCH;
  dbSuppressed.close();

  // ===== (9) flag OFF (default/unset) → byte-identical to pre-flag behavior: fresh install still launches =====
  const dbUnsuppressed = new Db(path.join(tmpHome, "unsuppressed.db"));
  seedDefaultProfiles(dbUnsuppressed);
  seedSetupHome(dbUnsuppressed);
  const hostUnsuppressed = new SeamHost(events);
  const r9 = maybeAutoLaunchSetup(dbUnsuppressed, new SessionService(dbUnsuppressed, hostUnsuppressed, new OrchestrationControl()));
  check("(9) flag unset → fresh install still auto-launches (default OFF, additive)", r9.launched === true && typeof r9.sessionId === "string");
  check("(9) flag unset → ONE pty spawned", hostUnsuppressed.spawned.length === 1);
  dbUnsuppressed.close();

  // ===== (11) card 8c87d719 — an agent-session marker in the env suppresses the spawn (marker still stamped) =====
  const dbMarker = new Db(path.join(tmpHome, "marker.db"));
  seedDefaultProfiles(dbMarker);
  seedSetupHome(dbMarker);
  const hostMarker = new SeamHost(events);
  process.env.LOOM_PROJECT_WORK_DIR = tmpHome;
  const r11 = maybeAutoLaunchSetup(dbMarker, new SessionService(dbMarker, hostMarker, new OrchestrationControl()));
  delete process.env.LOOM_PROJECT_WORK_DIR;
  check("(11) agent-session marker set, flag unset → NOT launched (reason 'suppressed')", r11.launched === false && r11.reason === "suppressed");
  check("(11) one-time marker NOT stamped (a later unmarked boot can still launch), NO pty spawned", !dbMarker.getMeta(SETUP_FIRST_RUN_KEY) && hostMarker.spawned.length === 0);
  // Control: the explicit var, even WITH a marker present, still stamps (case 8's behaviour is unchanged).
  process.env.LOOM_PROJECT_WORK_DIR = tmpHome;
  process.env.LOOM_SUPPRESS_FIRST_RUN_LAUNCH = "1";
  const r11b = maybeAutoLaunchSetup(dbMarker, new SessionService(dbMarker, hostMarker, new OrchestrationControl()));
  delete process.env.LOOM_PROJECT_WORK_DIR;
  delete process.env.LOOM_SUPPRESS_FIRST_RUN_LAUNCH;
  check("(11) explicit var + marker → suppressed AND stamped", r11b.reason === "suppressed" && typeof dbMarker.getMeta(SETUP_FIRST_RUN_KEY) === "string");
  dbMarker.close();

  // ===== (10) card 5dff8d08 — a human rename of the reserved home does not break first-run resolution =====
  const dbRenamed = new Db(path.join(tmpHome, "renamed.db"));
  seedDefaultProfiles(dbRenamed);
  seedSetupHome(dbRenamed); // seeds + backfills the stable marker (mirrors boot order)
  const homeRenamed = dbRenamed.getReservedProjectByName(SETUP_PROJECT_NAME);
  dbRenamed.updateProject(homeRenamed.id, { name: "My Renamed Onboarding Home" }); // the human rename
  check("(10-pre) the home is genuinely renamed", dbRenamed.getProject(homeRenamed.id)?.name === "My Renamed Onboarding Home");
  check("(10-pre) the OLD raw name lookup now goes blind (the bug this card fixes)",
    dbRenamed.getReservedProjectByName(SETUP_PROJECT_NAME) === undefined);
  const hostRenamed = new SeamHost(events);
  const r10 = maybeAutoLaunchSetup(dbRenamed, new SessionService(dbRenamed, hostRenamed, new OrchestrationControl()));
  check("(10) fresh install with a RENAMED home → STILL launches (not 'agent-missing')", r10.launched === true && typeof r10.sessionId === "string");
  check("(10) the launched session is bound to the SAME (renamed) home's operator agent",
    dbRenamed.getSession(r10.sessionId)?.agentId === dbRenamed.listAgents(homeRenamed.id).find((a) => a.name === SETUP_AGENT_NAME)?.id);
  dbRenamed.close();
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — first-run auto-launch fires EXACTLY once on an empty install, stamps a daemon-global app_meta marker at launch, and never re-triggers (restart or later project-deletion); guarded by emptiness + the marker; and (card 5dff8d08) a human rename of the reserved setup home never breaks the operator-agent resolution it depends on."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
