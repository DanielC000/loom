import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Codescape fleet-daemon supervisor (card 894b9b02, epic 369dde3c C1 — FOUNDATION). REAL-SPAWN, hermetic:
// a fixture `codescape` CLI (test/fixtures/fake-codescape-cli.mjs, invoked via node — no shell, no real
// codescape install needed) stands in for the real binary. Claude-free, network-free (the control-plane
// client is exercised against a fake in-process http.Server, never a real Codescape serve).
//
// Proves the DoD:
//   (neg)   LOOM_DEV unset ⇒ the supervisor NEVER spawns anything: getPort()/getPid() stay null, no
//           fake-codescape-calls.jsonl is ever written, boot is behaviorally byte-identical to today.
//   (a)     with LOOM_DEV=1 + a codescape CLI actually resolvable (card 503a30a0: host-CLI-PRESENCE is
//           the gate now, not a hand-set LOOM_CODESCAPE_ENABLED toggle): ingest runs (one call recorded),
//           THEN serve spawns on the loopback port getPort() returns — and BOTH ran from the exact SAME
//           shared cwd (the CWD CONTRACT).
//   (b)     killing the live child triggers a BOUNDED restart: a fresh serve call is recorded (new pid),
//           reusing the SAME port, without the caller doing anything.
//   (c)     stop() disarms restart-on-death and clears getPort()/getPid().
//   (d)     the control-plane client methods (registerWorktree/reingestMain/dropWorktree/overlay) hit the
//           right method+URL+body on a fake HTTP server, resolve `{ok:false}` (never throw) against an
//           unreachable port within their own bound, and short-circuit instantly with no live port at all.
//
// Run: 1) build (turbo builds shared first), 2) node test/codescape-supervisor.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Card bfce0891 CR follow-up: same technique as codescape-health-probe.mjs's identical helper — intercepts
// console.warn for the duration of a scenario so a test can assert on, or the absence of, a specific
// diagnostic line across a real async window (here: proving a plain stop() never logs the "superseded by
// a newer spawn" line, since nothing superseded anything).
function captureWarnings() {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.join(" ")); original(...args); };
  return { lines, restore: () => { console.warn = original; } };
}

// Card df32be98 (7de21027): same shape as captureWarnings above, for stop()'s own escalation log line
// (console.error, not console.warn — matching maybeEscalateStuckKill's own log level for the same class
// of message elsewhere in this file's sibling codescape-health-probe.mjs).
function captureErrors() {
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.join(" ")); original(...args); };
  return { lines, restore: () => { console.error = original; } };
}

// Card 468df031: bounded-retry a real control-plane round trip until it reports genuine liveness, rather
// than trusting a single call or a getPort()/getPid() snapshot. Both matter here: `alive`/`port` flip
// SYNCHRONOUSLY at spawn time (see spawnServeExplicit's own doc), strictly BEFORE the OS-level bind has
// actually resolved — so they can read "up" during an attempt that is still racing, or has already lost,
// one of the supervisor's own documented (deliberately-tolerated) port-reuse TOCTOU windows
// (supervisor.ts's pickLoopbackPort doc at :498-503, and the restart-reuse window at :1050-1069). Measured
// live (scratch repro, not simulated end-state): holding the reused port with a real external listener
// immediately after a kill makes the supervisor's own restart genuinely EADDRINUSE and retry with backoff;
// `registerProject` — an ACTUAL HTTP round trip against the live server — is the only signal that isn't
// fooled by that window, and it recovers once the hold releases, on the SAME schedule production itself
// uses. Bounded (never silently hangs) and never weakens what's asserted: a genuinely broken server still
// exhausts the bound and reports the last (failing) attempt.
async function waitForRecovery(sup, repoPath, timeoutMs = 12_000, intervalMs = 200) {
  const deadline = performance.now() + timeoutMs;
  let last;
  do {
    last = await sup.registerProject(repoPath);
    if (last.ok) return last;
    await sleep(intervalMs);
  } while (performance.now() < deadline);
  return last;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureCli = path.join(__dirname, "fixtures", "fake-codescape-cli.mjs");

// --- Hermetic LOOM_HOME, set BEFORE importing dist (CODESCAPE_HOME_DIR derives from it at import time) ---
const tmpHome = path.join(os.tmpdir(), `loom-cs-${Date.now()}-${process.pid}`);
fs.mkdirSync(tmpHome, { recursive: true });
process.env.LOOM_HOME = tmpHome;
// The isLoomDev()/isCodescapeSupervisorEnabled() checks below need the TRUE default-off state — delete
// any inherited flags (e.g. this test running inside a LOOM_DEV=1 self-hosting shell).
delete process.env.LOOM_DEV;
delete process.env.LOOM_CODESCAPE_ENABLED;
delete process.env.LOOM_CODESCAPE_BIN;

const { CodescapeSupervisor, codescapeBootRepoPaths } = await import("../dist/codescape/supervisor.js");
const { isLoomDev, isCodescapeSupervisorEnabled, resolveCodescapeBin, CODESCAPE_HOME_DIR } = await import("../dist/paths.js");

// ===================== CR fix (blocker 1): codescapeBootRepoPaths — the boot-ingest project filter =====================
// Pure, hermetic, no live db — plain project-shaped objects. Proves the boot-ingest gap fix: a project
// whose RESOLVED codescape.enabled is true contributes its repoPath; everything else is filtered out.
check("(boot-ingest) no projects ⇒ []", JSON.stringify(codescapeBootRepoPaths([])) === "[]");
check("(boot-ingest) a project with no config override (default codescape.enabled=false) is excluded",
  JSON.stringify(codescapeBootRepoPaths([{ repoPath: "/repo/a" }])) === "[]");
check("(boot-ingest) codescape.enabled explicitly false is excluded",
  JSON.stringify(codescapeBootRepoPaths([{ repoPath: "/repo/a", config: { codescape: { enabled: false } } }])) === "[]");
check("(boot-ingest) codescape.enabled true contributes its repoPath",
  JSON.stringify(codescapeBootRepoPaths([{ repoPath: "/repo/a", config: { codescape: { enabled: true } } }])) === JSON.stringify(["/repo/a"]));
check("(boot-ingest) mixed set: only the enabled projects' repoPaths, in list order",
  JSON.stringify(codescapeBootRepoPaths([
    { repoPath: "/repo/a", config: { codescape: { enabled: true } } },
    { repoPath: "/repo/b", config: { codescape: { enabled: false } } },
    { repoPath: "/repo/c" },
    { repoPath: "/repo/d", config: { codescape: { enabled: true } } },
  ])) === JSON.stringify(["/repo/a", "/repo/d"]));

// ===================== paths.ts resolvers (claude-free, pure) =====================
check("(resolver) CODESCAPE_HOME_DIR derives from LOOM_HOME", CODESCAPE_HOME_DIR === path.join(tmpHome, "codescape"));
check("(resolver) resolveCodescapeBin() with no override falls back to the bare 'codescape' command",
  (() => { const r = resolveCodescapeBin(); return r.command !== process.execPath && r.args.length === 0; })());
process.env.LOOM_CODESCAPE_BIN = fixtureCli;
process.env.GIT_OPTIONAL_LOCKS = "1"; // card a799f797: an INHERITED value the spawn pin must override (see (a-git-locks))
const resolvedBin = resolveCodescapeBin();
check("(resolver) a .mjs override resolves to {command: node, args:[fixture]} (node-invocation shape)",
  resolvedBin.command === process.execPath && JSON.stringify(resolvedBin.args) === JSON.stringify([fixtureCli]));

// ===================== (neg) LOOM_DEV unset — the hard negative case =====================
check("(neg) isLoomDev() is FALSE by default", isLoomDev() === false);
check("(neg) isCodescapeSupervisorEnabled() is FALSE by default (even with the fixture CLI resolvable)", isCodescapeSupervisorEnabled() === false);
const negHomeDir = path.join(tmpHome, "neg-home");
const negSup = new CodescapeSupervisor({ homeDir: negHomeDir });
await negSup.start(["/some/repo"]);
check("(neg) start() with LOOM_DEV unset never spawns — getPort() is null", negSup.getPort() === null);
check("(neg) start() with LOOM_DEV unset never spawns — getPid() is null", negSup.getPid() === null);
check("(neg) start() with LOOM_DEV unset never creates the home dir (zero side effects)", !fs.existsSync(negHomeDir));

// ===================== (neg2) LOOM_DEV on but NO codescape CLI resolvable — host-CLI-PRESENCE is the =====
// ===================== actual gate now (card 503a30a0), not a hand-set env toggle =====================
process.env.LOOM_DEV = "1";
{
  const savedBin = process.env.LOOM_CODESCAPE_BIN;
  delete process.env.LOOM_CODESCAPE_BIN;
  check("(neg2) LOOM_DEV=1 but no codescape CLI resolvable at all ⇒ still disabled",
    isCodescapeSupervisorEnabled() === false);
  process.env.LOOM_CODESCAPE_BIN = savedBin;
}

// ===================== (gate) enable: LOOM_DEV=1 + a resolvable codescape CLI (card 503a30a0) =====================
// No separate hand-set toggle needed — the fixture CLI standing in for a real installed binary is enough
// once LOOM_DEV is on. This is the whole point of the fix: on the owner's own dev machine (which actually
// has the CLI), this activates automatically; on a vanilla end-user host (which never does), it stays off.
check("(gate) isCodescapeSupervisorEnabled() is TRUE once LOOM_DEV=1 AND the fixture CLI is resolvable",
  isLoomDev() === true && isCodescapeSupervisorEnabled() === true);

// ===================== (dbPath) card b8de5876: the boot gate must honor a DB-persisted path with NO =====
// ===================== global CLI/env var configured — the exact bug: boot's start() used to call ========
// ===================== isCodescapeSupervisorEnabled()/resolveCodescapeBin() with NO dbPath at all, so a ===
// ===================== host configured ONLY via `integrations.codescape.path` (no LOOM_CODESCAPE_BIN, no ==
// ===================== global install) logged "codescape off" at boot forever, while the per-spawn seam ==
// ===================== (pty/host.ts) — which DID thread the DB path — went on to conclude "enabled", =====
// ===================== disagreeing within the same boot. This section proves dbPath ALONE (env unset) ====
// ===================== both satisfies the gate AND is what start()/spawnServe() actually spawn with. ======
{
  const savedBin = process.env.LOOM_CODESCAPE_BIN;
  delete process.env.LOOM_CODESCAPE_BIN;

  check("(dbPath) with no dbPath and no env var, the gate is FALSE (no global CLI on this host)",
    isCodescapeSupervisorEnabled() === false);
  check("(dbPath) isCodescapeSupervisorEnabled(fixtureCli) is TRUE — a DB path ALONE satisfies the gate, no env var needed",
    isCodescapeSupervisorEnabled(fixtureCli) === true);

  const dbPathHomeDir = path.join(tmpHome, "dbpath-home");
  const dbPathCallsFile = path.join(dbPathHomeDir, "fake-codescape-calls.jsonl");
  const readDbPathCalls = () => fs.existsSync(dbPathCallsFile)
    ? fs.readFileSync(dbPathCallsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const dbPathSup = new CodescapeSupervisor({ homeDir: dbPathHomeDir, ingestTimeoutMs: 15_000 });
  // The regression: `start()` used to take only `repoPaths` — a caller passing a 2nd arg here would have
  // had it silently ignored, `isCodescapeSupervisorEnabled()` would run with NO dbPath, see no env var and
  // no global "codescape" on PATH, and never spawn at all (this exact assertion block fails RED against
  // the pre-fix code — verified by temporarily reverting supervisor.ts's `start`/`ingest`/`spawnServe`).
  await dbPathSup.start(["/fake/repo/dbpath"], fixtureCli);
  for (let i = 0; i < 50 && readDbPathCalls().length < 2; i++) await sleep(50);
  const dbPathCalls = readDbPathCalls();
  check("(dbPath) start(repoPaths, dbPath) with ONLY a dbPath (no env var) actually ingests+spawns serve",
    dbPathCalls.length === 2 && dbPathCalls[0]?.cmd === "ingest" && dbPathCalls[1]?.cmd === "serve");
  check("(dbPath) getPort() is live — the DB-path-only configuration reached spawnServe, not just the gate check",
    typeof dbPathSup.getPort() === "number" && dbPathSup.getPort() > 0);

  // Restart-on-death must ALSO keep using the remembered dbPath (spawnServe runs off a setTimeout, long
  // after start()'s own call stack returned) — kill the child and confirm the respawn still uses the
  // fixture CLI, not a silent fallback to bare "codescape" (which would fail the enablement gate entirely
  // were it re-checked, but spawnServe doesn't re-check — it would just try to spawn the wrong binary).
  const dbPathPidBefore = dbPathSup.getPid();
  process.kill(dbPathPidBefore);
  for (let i = 0; i < 100 && readDbPathCalls().length < 3; i++) await sleep(50);
  check("(dbPath) restart-on-death respawns using the SAME remembered dbPath (a 3rd 'serve' call recorded, new pid)",
    readDbPathCalls().length === 3 && readDbPathCalls()[2]?.cmd === "serve" && dbPathSup.getPid() !== dbPathPidBefore);

  // Card ec57f968: same reasoning as section (b)'s own restart-on-death fix — the getPid() comparison
  // above is a recorded/structural fact, not proof this respawned child is genuinely serving. Confirm with
  // a real control-plane round trip before stopping.
  const dbPathRestartReg = await waitForRecovery(dbPathSup, "/fake/repo/dbpath-restart-direct");
  check("(dbPath) restart-on-death genuinely recovers — a real control-plane call succeeds against the respawned child",
    dbPathRestartReg?.ok === true);

  dbPathSup.stop();
  process.env.LOOM_CODESCAPE_BIN = savedBin;
}

// ===================== (a) REAL-SPAWN: ingest-then-serve, shared cwd =====================
const homeDir = path.join(tmpHome, "codescape-home");
const callsFile = path.join(homeDir, "fake-codescape-calls.jsonl");
const readCalls = () => fs.existsSync(callsFile)
  ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];

const sup = new CodescapeSupervisor({
  homeDir,
  restartBackoffMs: [150, 250, 400], // fast — this test proves restart-on-death without waiting real minutes
  healthyRunMs: 60_000, // never hit "healthy" mid-test — keeps the attempt counter deterministic
  ingestTimeoutMs: 15_000,
});

await sup.start(["/fake/repo/one"]);
// Give the long-lived `serve` fixture a moment to actually spawn + write its call record.
for (let i = 0; i < 50 && readCalls().length < 2; i++) await sleep(50);

const calls1 = readCalls();
check("(a) exactly 2 calls recorded (1 ingest + 1 serve)", calls1.length === 2);
check("(a) call 1 is 'ingest /fake/repo/one'", calls1[0]?.cmd === "ingest" && calls1[0]?.repoPath === "/fake/repo/one");
check("(a) call 2 is 'serve'", calls1[1]?.cmd === "serve");
check("(a) getPort() returns a live numeric port", typeof sup.getPort() === "number" && sup.getPort() > 0);
// Card 4e0df6ce: the FIRST spawn of a fresh instance now takes the self-reporting path — the recorded
// `--port` arg is the LITERAL "0" the daemon requested, never the real bound port (that's the whole
// point: nobody but the child itself ever picks/binds it). `getPort()` reflects the port SELF-REPORTED
// back on stdout instead, confirmed distinct from "0" and matching the real bound port the fixture's own
// HTTP listener answers on (already proven live by the surrounding registerProject/resolveProjectId
// checks below, which round-trip real requests against exactly this port).
check("(a) the serve call requested --port 0 (self-reporting path, capable fixture)", calls1[1]?.port === "0");
check("(a) getPort() is the SELF-REPORTED port, not the literal 0 requested", sup.getPort() !== 0 && sup.getPort() > 0);
check("(a) getPid() returns the live child's pid", typeof sup.getPid() === "number" && sup.getPid() > 0);
check("(a) CWD CONTRACT: ingest ran from the shared homeDir",
  path.resolve(calls1[0]?.cwd || "") === path.resolve(homeDir));
check("(a) CWD CONTRACT: serve ran from the SAME shared homeDir as ingest",
  calls1[0]?.cwd === calls1[1]?.cwd);

// ===================== (a-env) card 194d343d: CODESCAPE_HOME pinned via env on BOTH ingest and serve =====
// Not merely cwd — an upstream resolver walking up from cwd for a `.git` dir can silently re-anchor the
// store outside homeDir (the exact regression this card fixes). Negative control: with no fix, this env
// var would be entirely absent (codescapeHomeEnv === null) — see (neg-env) below for that proven RED case.
check("(a-env) ingest's spawn env carries CODESCAPE_HOME === the resolved homeDir",
  calls1[0]?.codescapeHomeEnv === path.resolve(homeDir));
check("(a-env) serve's spawn env carries CODESCAPE_HOME === the SAME resolved homeDir as ingest",
  calls1[1]?.codescapeHomeEnv === path.resolve(homeDir) && calls1[1]?.codescapeHomeEnv === calls1[0]?.codescapeHomeEnv);

// ===================== (a-git-locks) card a799f797: GIT_OPTIONAL_LOCKS=0 on BOTH ingest and serve ==========
// codescape runs `git status` on worker worktrees; without the pin a stat-stale refresh takes index.lock and a
// timeout kill leaves it stale. The daemon env below carries an INHERITED GIT_OPTIONAL_LOCKS=1 (set at the top
// of this section's setup) so a fill-if-absent pin would fail: the pin must OVERRIDE.
check("(a-git-locks) ingest's spawn env carries GIT_OPTIONAL_LOCKS=0 over an inherited '1'", calls1[0]?.gitOptionalLocksEnv === "0");
check("(a-git-locks) serve's spawn env carries GIT_OPTIONAL_LOCKS=0 over an inherited '1'", calls1[1]?.gitOptionalLocksEnv === "0");

// ===================== (a2) getHomeDir() (P4 wiring, card 088afc94) =====================
// Exposes the shared ingest+serve cwd so a caller resolving codescape's OWN project id (manifest.ts
// `resolveCodescapeProjectId`) reads the manifest from the SAME homeDir this instance actually ingests
// into — a test-only supervisor with a custom homeDir must not silently fall back to the daemon default.
check("(a2) getHomeDir() returns the SAME homeDir this instance was constructed with", sup.getHomeDir() === homeDir);
const otherHomeSup = new CodescapeSupervisor({ homeDir: path.join(tmpHome, "some-other-home") });
check("(a2) getHomeDir() differs across two independently-constructed instances",
  otherHomeSup.getHomeDir() !== sup.getHomeDir() && otherHomeSup.getHomeDir() === path.join(tmpHome, "some-other-home"));

// ===================== (a3) registerProject / resolveProjectId (P4 follow-up, card 088afc94) =====================
// `sup.start(["/fake/repo/one"])` above already ran the NEW boot-time registration loop internally (after
// spawnServe, with a bounded retry for the spawn-race — see registerProjectWithRetry's doc) against the
// fixture's now-REAL minimal HTTP listener (see fake-codescape-cli.mjs). So resolveProjectId for that
// repo should already be CACHED, with no further network call needed.
const bootRegisteredId = sup.resolveProjectId("/fake/repo/one");
check("(a3) resolveProjectId resolves the repo registered at boot (from the in-memory cache, no manifest needed)",
  typeof bootRegisteredId === "string" && bootRegisteredId.length > 0);

// Re-registering the SAME repoRoot the boot loop already registered is idempotent: same id, mode flips
// to "already-registered" (the fixture's own registered-repoRoot tracking).
const reReg = await sup.registerProject("/fake/repo/one");
check("(a3) re-registering an already-boot-registered repo resolves ok:true", reReg.ok === true);
check("(a3) mode is 'already-registered' (idempotent, matches the fixture's own tracking)", reReg.json?.mode === "already-registered");
check("(a3) the id is STABLE across calls", reReg.json?.id === bootRegisteredId);

// A brand-new repo (never passed to start(), never registered before) registers fresh via POST /project
// directly — proves registerProject works standalone, not just via the boot loop.
const freshRepo = "/fake/repo/three";
check("(a3) resolveProjectId for an unregistered repo returns null BEFORE any registerProject call (no cache, no manifest)",
  sup.resolveProjectId(freshRepo) === null);
const freshReg = await sup.registerProject(freshRepo);
check("(a3) registerProject on a brand-new repo resolves ok:true", freshReg.ok === true);
check("(a3) mode is 'ingested' (first time this repoRoot is seen)", freshReg.json?.mode === "ingested");
check("(a3) its id DIFFERS from the boot-registered repo's id (distinct repos, distinct ids)", freshReg.json?.id !== bootRegisteredId);
check("(a3) resolveProjectId now resolves it from the cache (no further network call needed)",
  sup.resolveProjectId(freshRepo) === freshReg.json?.id);

// ===================== (a4) resolveProjectId cache-miss falls back to the cold manifest read =====================
// A FRESH supervisor instance (empty cache) pointed at a homeDir whose manifest already has an entry —
// mirrors a daemon restart: the in-memory cache is gone, but codescape's own manifest file survives.
{
  const fallbackHomeDir = path.join(tmpHome, "fallback-home");
  const manifestDir = path.join(fallbackHomeDir, ".codescape", "projects");
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, "index.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "manifest-only-id-123", name: "x", path: "/fake/repo/four", lastIngested: new Date(0).toISOString(), graphPath: "/x/graph.json" }],
  }));
  const freshSup = new CodescapeSupervisor({ homeDir: fallbackHomeDir }); // no port — never started, empty cache
  check("(a4) a fresh instance's empty cache falls back to the manifest for a repo it never registered itself",
    freshSup.resolveProjectId("/fake/repo/four") === "manifest-only-id-123");
  check("(a4) a repo with NEITHER a cache entry NOR a manifest entry resolves null (honest, not a guess)",
    freshSup.resolveProjectId("/fake/repo/five") === null);
}

// ===================== (a5) registerProject failure paths never throw, never cache a bad result =====================
{
  const neverStartedSup = new CodescapeSupervisor({ homeDir: path.join(tmpHome, "never-started-for-register") });
  const noPortReg = await neverStartedSup.registerProject("/fake/repo/six");
  check("(a5) registerProject with no live port resolves ok:false (never throws)", noPortReg.ok === false);
  check("(a5) nothing gets cached on failure", neverStartedSup.resolveProjectId("/fake/repo/six") === null);
}

// ===================== (a5b) CR fix (item 1): resolveProjectId caches a manifest HIT too, not just a =====
// ===================== registerProject success — the spawn hot path must not re-read the manifest file ===
// ===================== on every single lookup once a repo's id is already known. ==========================
{
  const cacheHomeDir = path.join(tmpHome, "manifest-cache-home");
  const cacheManifestDir = path.join(cacheHomeDir, ".codescape", "projects");
  fs.mkdirSync(cacheManifestDir, { recursive: true });
  fs.writeFileSync(path.join(cacheManifestDir, "index.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "cache-hit-id-789", name: "y", path: "/fake/repo/cache-hit", lastIngested: new Date(0).toISOString(), graphPath: "/x/graph.json" }],
  }));
  const cacheSup = new CodescapeSupervisor({ homeDir: cacheHomeDir });
  check("(a5b) first call resolves via the manifest", cacheSup.resolveProjectId("/fake/repo/cache-hit") === "cache-hit-id-789");
  // Delete the manifest file entirely — if the SECOND call still resolves the id, it can only be serving
  // it from the in-memory cache the first call populated, never re-reading the (now-gone) file.
  fs.rmSync(path.join(cacheManifestDir, "index.json"));
  check("(a5b) a SECOND call still resolves the SAME id after the manifest file is deleted (served from cache, no re-read)",
    cacheSup.resolveProjectId("/fake/repo/cache-hit") === "cache-hit-id-789");
}

// ===================== (a5c) CR fix (item 1): resolveProjectId caches a MISS too, bounded by a TTL (test =
// ===================== seam negativeCacheTtlMs shrinks it so this doesn't wait 30 real seconds) ============
{
  const negCacheHomeDir = path.join(tmpHome, "negative-cache-home");
  const NEG_TTL_MS = 200;
  const negSup2 = new CodescapeSupervisor({ homeDir: negCacheHomeDir, negativeCacheTtlMs: NEG_TTL_MS }); // no manifest at all yet
  check("(a5c) a repo with no manifest at all resolves null (nothing to cache positively)",
    negSup2.resolveProjectId("/fake/repo/late-ingest") === null);
  // Simulate the repo getting ingested WHILE the negative TTL is still live — this proves the miss is
  // genuinely being served from the negative cache (not re-reading the manifest every call): if it were
  // re-reading, this would immediately pick up the new entry instead of staying null.
  const negManifestDir = path.join(negCacheHomeDir, ".codescape", "projects");
  fs.mkdirSync(negManifestDir, { recursive: true });
  fs.writeFileSync(path.join(negManifestDir, "index.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "late-ingest-id", name: "z", path: "/fake/repo/late-ingest", lastIngested: new Date(0).toISOString(), graphPath: "/x/graph.json" }],
  }));
  check("(a5c) immediately after: STILL null — the negative cache is honored, not re-reading every call",
    negSup2.resolveProjectId("/fake/repo/late-ingest") === null);
  // Once the (short, test-only) TTL expires, the NEXT call is allowed to re-read the manifest and pick up
  // the now-real entry — proving the cache is a BOUNDED TTL, not a permanent negative result.
  await sleep(NEG_TTL_MS + 100);
  check("(a5c) after the negative TTL expires, the SAME repo now resolves the newly-ingested id",
    negSup2.resolveProjectId("/fake/repo/late-ingest") === "late-ingest-id");
}

// ===================== (a5d) nitpick fix: the projectIds/unresolvedProjectIds cache key is normalized =====
// ===================== case-insensitively — consistent with manifest.ts's own samePath matching ===========
{
  const caseHomeDir = path.join(tmpHome, "case-cache-home");
  const caseManifestDir = path.join(caseHomeDir, ".codescape", "projects");
  fs.mkdirSync(caseManifestDir, { recursive: true });
  fs.writeFileSync(path.join(caseManifestDir, "index.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "case-id-abc", name: "c", path: "/Fake/Repo/Case-Test", lastIngested: new Date(0).toISOString(), graphPath: "/x/graph.json" }],
  }));
  const caseSup = new CodescapeSupervisor({ homeDir: caseHomeDir });
  check("(a5d) first call (exact case) resolves via the manifest", caseSup.resolveProjectId("/Fake/Repo/Case-Test") === "case-id-abc");
  fs.rmSync(path.join(caseManifestDir, "index.json"));
  check("(a5d) a DIFFERENTLY-CASED lookup of the SAME repo still hits the cache (no re-read of the now-gone manifest)",
    caseSup.resolveProjectId("/fake/repo/case-test") === "case-id-abc");
}

// ===================== (a6b) nitpick fix: registerProjectWithRetry does NOT sleep after the FINAL failed =====
// ===================== attempt — a single-attempt call against a refusing port returns near-instantly, ====
// ===================== not delayMs later (proving the trailing sleep guard actually skips) ==================
{
  const neverListeningSup = new CodescapeSupervisor({ homeDir: path.join(tmpHome, "never-listening-for-retry") });
  const t0b = performance.now(); // MONOTONIC (card c976f009: Date.now() deltas here can be affected by a system clock adjustment)
  const singleAttempt = await neverListeningSup.registerProjectWithRetry("/fake/repo/never-listening", 1, 5_000); // 1 attempt, would-be 5s trailing sleep if not guarded
  const elapsedB = performance.now() - t0b;
  check("(a6b) single-attempt registerProjectWithRetry resolves ok:false (no live port)", singleAttempt.ok === false);
  check(`(a6b) resolves near-instantly (${elapsedB}ms), NOT after the delayMs trailing sleep that would follow a non-final attempt`,
    elapsedB < 2_000);
}

// ===================== (a6) registerProjectWithRetry bounds EACH attempt at the SHORT registerTimeoutMs, =====
// ===================== NOT the much larger ingestTimeoutMs — a hung (not refused) connection can't stack =====
// ===================== retries into a long wait (manager follow-up question on card 088afc94) ==============
// A server that ACCEPTS the connection but never responds — the only way to prove a bound is actually
// enforced (a fast connection-refused would pass even with the wrong, larger timeout wired in by
// mistake — see the (d-hang) section below for the same technique). `ingestTimeoutMs` is set deliberately
// large (30s) so this test would take at least 2×30s if the retry loop ever fell back to using it instead
// of the short `registerTimeoutMs` — this is a FALSIFIABLE proof, not just an assertion.
{
  const hungServer = http.createServer(() => { /* never responds — simulates a hung/wedged codescape serve */ });
  await new Promise((resolve) => hungServer.listen(0, "127.0.0.1", resolve));
  const hungPort = hungServer.address().port;
  const RETRY_TIMEOUT_MS = 300;
  const retrySup = new CodescapeSupervisor({ port: hungPort, registerTimeoutMs: RETRY_TIMEOUT_MS, ingestTimeoutMs: 30_000 });
  const t0 = performance.now(); // MONOTONIC (see the other MONOTONIC notes in this file)
  const result = await retrySup.registerProjectWithRetry("/fake/repo/hung", 2, 50); // 2 attempts, 50ms apart
  const elapsed = performance.now() - t0;
  check("(a6) registerProjectWithRetry resolves ok:false against a hung server (never throws)", result.ok === false);
  check(`(a6) both attempts bounded at registerTimeoutMs (~${RETRY_TIMEOUT_MS}ms each), NOT ingestTimeoutMs (30s) — elapsed ${elapsed}ms for 2 attempts, well under the 30s a single wrongly-bounded attempt would already take`,
    elapsed < 10_000);
  hungServer.closeAllConnections();
  await new Promise((resolve) => hungServer.close(resolve));
}

// ===================== (b) restart-on-death: bounded, same port, new pid =====================
const portBefore = sup.getPort();
const pidBefore = sup.getPid();
process.kill(pidBefore); // simulate a crash — NOT supervisor.stop()

// Wait for the FIXTURE's own respawned process to actually run and append its call record — getPid()
// flips to the new child's pid synchronously on spawn, well before that child's script has executed, so
// poll the call log itself (the actual observable proof of a restart), not just the pid.
for (let i = 0; i < 100 && readCalls().length < 3; i++) await sleep(50);

check("(b) after the kill, a NEW serve call is recorded (a real restart happened)", readCalls().length === 3);
const calls2 = readCalls();
check("(b) the 3rd call is another 'serve'", calls2[2]?.cmd === "serve");
check("(b) restart reused the SAME port", sup.getPort() === portBefore);
check("(b) restart produced a DIFFERENT pid (a genuinely new process)", sup.getPid() !== pidBefore && sup.getPid() !== null);
// Card ec57f968: the two checks above are RECORDED/structural facts, not proof of genuine liveness — the
// calls-file record is written by the fixture BEFORE it ever attempts to bind (see fake-codescape-cli.mjs's
// `record()` call, which precedes `server.listen()`), and spawnServeExplicit flips `this.alive`/`this.child`
// synchronously the instant `spawn()` returns a handle, strictly before the OS-level bind resolves (its own
// doc). So both could read "success" even if THIS specific restart attempt is genuinely losing the
// restart-reuse TOCTOU (supervisor.ts:1050-1069) and about to die again. Prove genuine recovery the same
// way section (f) below does for its own restart-on-death: a real control-plane round trip.
const restartLiveReg = await waitForRecovery(sup, "/fake/repo/one-restart-direct");
check("(b) restart-on-death genuinely recovers — a real control-plane call succeeds against the restarted child",
  restartLiveReg?.ok === true);
check("(b) the restarted serve ran from the SAME shared homeDir", calls2[2]?.cwd === calls2[0]?.cwd);

// ===================== (c) stop() disarms restart + clears state =====================
// Card bfce0891 CR follow-up: a plain stop() must emit NO "superseded by a newer spawn" line when the
// killed child's real, belated exit eventually arrives — this.child is null at that point (nothing
// superseded it, nothing to react to either), not some OTHER, different child. Witnessed on the REAL
// OS exit event itself (a second 'exit' listener on the same child object stop() just killed — Node
// EventEmitters allow multiple listeners), never a blind sleep-then-check: the wait below ends the
// instant that real event fires, so the negative assertion right after it is anchored to an observed
// fact, not to "hasn't happened yet within an arbitrary window."
const childBeforeStop = sup.getChildForTest();
let childReallyExited = false;
childBeforeStop?.once("exit", () => { childReallyExited = true; });
const stopWarnings = captureWarnings();
sup.stop();
check("(c) stop() clears getPort()", sup.getPort() === null);
check("(c) stop() clears getPid()", sup.getPid() === null);
// TIMING-GUARD-SAFE: fully-awaited-completion — this loop's OWN exit condition (`childReallyExited`) is
// set by a SECOND listener on the exact same `'exit'` event the production `onDeath` listener also
// consumes; EventEmitter fires same-event listeners synchronously, in registration order, with no
// macrotask between them — so by the time this flag reads `true`, `onDeath` (registered first, via
// `wireDeathHandling`) has ALREADY run to completion for this exact death, including whatever (or
// nothing) it would have logged. The negative check right after reads that already-settled fact, not an
// incidental, unrelated check the window scan happened to pull in.
for (let i = 0; i < 100 && !childReallyExited; i++) await sleep(50);
check("(c) precondition: the stopped child's own real OS exit was actually observed", childReallyExited === true);
check("(c) a plain stop() never logs 'superseded by a newer spawn' (nothing superseded it)",
  !stopWarnings.lines.some((l) => l.includes("superseded by a newer spawn")));
stopWarnings.restore();
await sleep(600); // longer than the fast backoff schedule — prove NO further restart happens post-stop
const callsAfterStop = readCalls().length;
await sleep(300);
check("(c) no further serve call is recorded after stop() (restart-on-death is disarmed)",
  readCalls().length === callsAfterStop);

// ===================== (bad-bin) CR fix: repeated spawn death must give up, never phantom-alive =========
// The negative spawn-failure case the original test never exercised (the CR-flagged gap): repeated
// restart-on-death must give up (not phantom-alive) once the bounded backoff schedule is exhausted.
// Card 503a30a0 NOTE: this used to point LOOM_CODESCAPE_BIN at a NONEXISTENT path to force an ENOENT
// spawn-level 'error' — that specific trigger is no longer reachable through the public API now that CLI
// PRESENCE is itself the enablement gate (a nonexistent bin now fails the OUTER gate in start()/ingest(),
// so spawnServe is never even reached — arguably better production behavior, since a misconfigured path
// now refuses cleanly instead of attempting and failing). What's still exercised here instead: the SAME
// scheduleRestart give-up-after-N-attempts logic, reached via REPEATED real deaths (the working fixture
// CLI, killed over and over) rather than a single ENOENT — `onDeath` wires BOTH child.on("error",...) and
// child.on("exit",...) to the identical handler (see spawnServe's own doc), so this still proves the give-up
// bound genuinely fires and stays down; only the specific "spawn never even started" flavor of death is
// no longer independently triggerable from outside the class.
//
// Card 5dd77ba5 fix: the rewrite above (a real-kill loop) gated its kills on blind sleep(80) +
// getPort()!==null polling — but getPort()===null is AMBIGUOUS: it reads identically whether the
// supervisor has genuinely given up (this.port cleared, no timer pending — permanent) or is merely
// transiently down BETWEEN a kill and its already-SCHEDULED restart (this.alive false for the ~50ms
// backoff delay — temporary). Instrumented measurement: that transient window runs 50-74ms against the
// old 80ms budget — as little as 6ms of margin — so on a slower/loaded host the outer loop can sample
// mid-transient, conclude "gave up" after too FEW kills to actually exhaust the schedule, and then have
// the trailing sleep(300) catch the still-pending LEGITIMATE restart firing: a real restart misread as a
// "stray" one. Fix: never infer state from getPort() timing — gate every kill on the calls-file record
// (the SAME technique section (b) above already uses to detect a real restart), so each kill always lands
// on the actually-running child and the loop always performs EXACTLY 1 initial + restartBackoffMs.length
// restart kills — no more, no less — deterministically exhausting the schedule regardless of host speed.
// The final "stays down" check is then a genuinely non-racy NEGATIVE assertion: scheduleRestart's give-up
// branch (supervisor.ts) returns before ever reaching its `setTimeout` — so once give-up is reached there
// is structurally no pending timer left that could revive it; the trailing wait only needs to be long
// enough to notice a regression, not to out-race a real one.
const badBinHomeDir = path.join(tmpHome, "bad-bin-home");
const badBinCallsFile = path.join(badBinHomeDir, "fake-codescape-calls.jsonl");
const readBadBinCalls = () => fs.existsSync(badBinCallsFile)
  ? fs.readFileSync(badBinCallsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];
const badBinBackoffMs = [50, 50, 50]; // fast + few — prove the give-up bound without a long wait
const badBinSup = new CodescapeSupervisor({
  homeDir: badBinHomeDir,
  restartBackoffMs: badBinBackoffMs,
  healthyRunMs: 60_000, // never long enough to count a kill-right-after-spawn as "healthy"
});
await badBinSup.start(); // the fixture CLI is enabled (LOOM_CODESCAPE_BIN still fixtureCli) — spawns for real

// Kill exactly 1 (initial) + badBinBackoffMs.length (restarts) times — the precise count that exhausts the
// bounded schedule — gating each kill on the calls-file record actually appearing (never a blind sleep),
// so the pid killed is always the currently-live child and the number of kills always lands exactly on
// the schedule's boundary, regardless of host speed.
const expectedSpawns = 1 + badBinBackoffMs.length;
for (let expected = 1; expected <= expectedSpawns; expected++) {
  for (let i = 0; i < 100 && readBadBinCalls().length < expected; i++) await sleep(50);
  check(`(bad-bin) spawn #${expected} recorded before killing it`, readBadBinCalls().length >= expected);
  const pid = badBinSup.getPid();
  if (pid != null) { try { process.kill(pid); } catch { /* already gone */ } }
}

// The last kill above is the one that exhausts restartAttempts — scheduleRestart's give-up branch runs
// SYNCHRONOUSLY off that death's exit event and never reaches a setTimeout, so this settles quickly and,
// once null, stays null (no pending timer could ever flip it back).
//
// Card 4e0df6ce: wait on BOTH getPort() AND getPid() — under the self-reporting path, `this.port` can
// already read `null` from the very START of this scenario (every spawn attempt here gets killed before
// it ever reports a port, so `this.port` never once left `null`), which would make a `getPort()`-only
// wait vacuously "done" on its very first check — BEFORE the last kill's own exit event has actually been
// delivered/processed (a real, if brief, async gap between `process.kill()` and Node's own `exit` event
// for the target process) — and read a still-live `getPid()` moments too early. `getPid()` only ever
// clears once THAT death is actually processed, so waiting on it too closes the gap regardless of which
// spawn (if any) ever made it to a confirmed port.
for (let i = 0; i < 100 && (badBinSup.getPort() !== null || badBinSup.getPid() !== null); i++) await sleep(50);

check("(bad-bin) after exhausting the bounded restart schedule, getPort() is null (gave up, NOT phantom-alive)",
  badBinSup.getPort() === null);
check("(bad-bin) getPid() is null too (no live child left dangling)", badBinSup.getPid() === null);
check(`(bad-bin) exactly ${expectedSpawns} calls recorded (1 initial + ${badBinBackoffMs.length} restarts) — the schedule was exhausted, not cut short`,
  readBadBinCalls().length === expectedSpawns);

// Give any straggler restart timer a moment to fire (it structurally shouldn't — give-up never schedules
// one) and re-confirm both signals stay put: no new call recorded, port stays null.
const callsAtGiveUp = readBadBinCalls().length;
await sleep(300);
check("(bad-bin) stays down (no stray restart revives it after giving up)",
  badBinSup.getPort() === null && readBadBinCalls().length === callsAtGiveUp);

// ===================== (d) control-plane client: bounded, never throws =====================
const requests = [];
const fakeServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    requests.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise((resolve) => fakeServer.listen(0, "127.0.0.1", resolve));
const fakePort = fakeServer.address().port;

// Test-only seam: pre-seed a live port with NO real spawn, to exercise the HTTP client hermetically.
const client = new CodescapeSupervisor({ port: fakePort });
check("(d) test-seam port pre-seeds getPort()", client.getPort() === fakePort);

const reg = await client.registerWorktree("proj1", { worktreeId: "wt1", path: "/x/y", baseRef: "main" });
check("(d) registerWorktree resolves ok:true against the fake server", reg.ok === true);
check("(d) registerWorktree POSTs /project/<id>/worktree",
  requests.at(-1)?.method === "POST" && requests.at(-1)?.url === "/project/proj1/worktree");
check("(d) registerWorktree body carries worktreeId/path/baseRef",
  (() => { const b = JSON.parse(requests.at(-1)?.body || "{}"); return b.worktreeId === "wt1" && b.path === "/x/y" && b.baseRef === "main"; })());

await client.reingestMain("proj1");
check("(d) reingestMain POSTs /project/<id>/reingest-main",
  requests.at(-1)?.method === "POST" && requests.at(-1)?.url === "/project/proj1/reingest-main");

await client.dropWorktree("proj1", "wt1");
check("(d) dropWorktree DELETEs /project/<id>/worktree/<worktreeId>",
  requests.at(-1)?.method === "DELETE" && requests.at(-1)?.url === "/project/proj1/worktree/wt1");

await client.overlay("proj1", "wt1");
check("(d) overlay POSTs /project/<id>/worktree/<worktreeId>/overlay",
  requests.at(-1)?.method === "POST" && requests.at(-1)?.url === "/project/proj1/worktree/wt1/overlay");

await new Promise((resolve) => fakeServer.close(resolve));

// Bounded against an unreachable (just-closed) port — never throws, resolves within its own timeout.
const deadClient = new CodescapeSupervisor({ port: fakePort, registerTimeoutMs: 500, reingestTimeoutMs: 500 });
const t0 = performance.now(); // MONOTONIC (card c976f009: Date.now() deltas here can be affected by a system clock adjustment)
const deadReg = await deadClient.registerWorktree("p", { worktreeId: "w", path: "/a", baseRef: "main" });
check("(d) an unreachable server resolves ok:false (never throws)", deadReg.ok === false);
check("(d) bounded — resolves quickly, doesn't hang past its own timeout", performance.now() - t0 < 5_000);
// Card daaf7fc9: a real connection-refused is NOT a client-side abort — `timedOut` must stay falsy so a
// caller can't mistake "the server rejected us instantly" for "we gave up waiting".
check("(d) card daaf7fc9: an ECONNREFUSED-shaped failure is NOT flagged timedOut", deadReg.timedOut !== true);

// No live port at all (never started) ⇒ immediate ok:false, no fetch attempted.
const noPortSup = new CodescapeSupervisor({ homeDir: path.join(tmpHome, "never-started") });
const t1 = performance.now(); // MONOTONIC (see the other MONOTONIC notes in this file)
const noPortReg = await noPortSup.registerWorktree("p", { worktreeId: "w", path: "/a", baseRef: "main" });
check("(d) no live port ⇒ ok:false immediately (no fetch attempted)", noPortReg.ok === false && performance.now() - t1 < 200);
check("(d) no live port ⇒ the distinguishable 'codescape not running' error text", noPortReg.error === "codescape not running");
check("(d) card daaf7fc9: 'codescape not running' is NOT flagged timedOut either (a third, distinct outcome)", noPortReg.timedOut !== true);

// ===================== (d-hang) CR fix: prove the AbortController bound actually FIRES =====================
// The dead-port case above proves "never throws" but resolves via a fast connection-refused error, never
// actually exercising the timeout/AbortController path. This server ACCEPTS the connection but never
// responds — the only way to prove the bound itself (not just an OS-level refusal) is what stops the call.
const hungServer = http.createServer(() => { /* never responds — simulates a hung codescape serve */ });
await new Promise((resolve) => hungServer.listen(0, "127.0.0.1", resolve));
const hungPort = hungServer.address().port;
const HUNG_TIMEOUT_MS = 300;
const hungClient = new CodescapeSupervisor({ port: hungPort, registerTimeoutMs: HUNG_TIMEOUT_MS });
// Card c976f009: MONOTONIC — this is a LOWER-bound assertion below (`hungElapsed >= HUNG_TIMEOUT_MS - 50`),
// the exact shape that flaked on a loaded CI runner elsewhere in this suite when measured with Date.now()
// (a wall-clock adjustment can move it backward and false-fail a floor check); performance.now() closes it.
const t2 = performance.now();
const hungReg = await hungClient.registerWorktree("p", { worktreeId: "w", path: "/a", baseRef: "main" });
const hungElapsed = performance.now() - t2;
check("(d-hang) a connected-but-never-responds server resolves ok:false (the AbortController bound fires)", hungReg.ok === false);
check(`(d-hang) the abort fires around its OWN timeout (${hungElapsed}ms), not instantly and not way past it`,
  hungElapsed >= HUNG_TIMEOUT_MS - 50 && hungElapsed < HUNG_TIMEOUT_MS + 4_000);
// Card daaf7fc9: THIS is the one genuine client-side-abort outcome among the three (dead-port, no-port,
// hung) exercised in this section — `timedOut` must be true here and ONLY here, and the error text must
// name our own bound rather than reading as a generic/opaque failure a caller could mistake for the
// server itself having failed.
check("(d-hang) card daaf7fc9: a genuine client-side abort IS flagged timedOut:true", hungReg.timedOut === true);
check(`(d-hang) card daaf7fc9: the error names our own bound (${HUNG_TIMEOUT_MS}ms)`, typeof hungReg.error === "string" && hungReg.error.includes(String(HUNG_TIMEOUT_MS)));
hungServer.closeAllConnections();
await new Promise((resolve) => hungServer.close(resolve));

// ===================== (e) card 4e0df6ce requirement 2: request() targets the REPORTED port =====================
// A fresh instance takes the self-reporting path (default fixture is capable) — the daemon requests
// "--port 0" (never itself a connectable target), so if `request()` ever built its outgoing URL from that
// REQUESTED value instead of the port SELF-REPORTED back on stdout, every control-plane call would target
// port 0 and fail immediately. This proves the opposite with a REAL round trip against the fixture's own
// HTTP listener, which is bound to (and only to) the reported port.
{
  const reqHomeDir = path.join(tmpHome, "request-targets-reported-home");
  const reqSup = new CodescapeSupervisor({ homeDir: reqHomeDir, ingestTimeoutMs: 15_000 });
  await reqSup.start(["/fake/repo/request-target"]);
  // TIMING-GUARD-SAFE: fully-awaited-completion — this loop's OWN exit condition (`getPort() === null`)
  // IS the exact fact the very next check re-observes (`reportedPort = reqSup.getPort()`), read from the
  // SAME live getter, not a separate incidental check the window scan happened to pull in. A timeout exit
  // (never resolved) leaves `reportedPort` `null`, and the check below fails loudly (`typeof null !==
  // "number"`) rather than silently passing — it cannot mistake "hasn't happened yet" for "happened".
  for (let i = 0; i < 100 && reqSup.getPort() === null; i++) await sleep(50);
  const reportedPort = reqSup.getPort();
  check("(e) getPort() resolved to a real, non-zero port (never the literal '0' requested)",
    typeof reportedPort === "number" && reportedPort > 0);
  const reqResult = await reqSup.registerProject("/fake/repo/request-target-direct");
  check("(e) request() (via registerProject) actually reaches the live server on the REPORTED port — a call against port 0 would resolve ok:false immediately (see section (d) above)",
    reqResult.ok === true);
  reqSup.stop();
}

// ===================== (f) card 4e0df6ce blocker 1: capability detection + fallback for an installed =====
// ===================== codescape that hard-exits on --port 0 (REAL SPAWN against a fixture standing in ====
// ===================== for a build predating f7a5684 — never a mocked exec) =================================
{
  const oldBinHomeDir = path.join(tmpHome, "old-bin-home");
  const oldBinCallsFile = path.join(oldBinHomeDir, "fake-codescape-calls.jsonl");
  const readOldBinCalls = () => fs.existsSync(oldBinCallsFile)
    ? fs.readFileSync(oldBinCallsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const readOldBinServeCalls = () => readOldBinCalls().filter((c) => c.cmd === "serve");
  process.env.FAKE_CODESCAPE_PORT_ZERO_UNSUPPORTED = "1"; // fixture stands in for a pre-f7a5684 install
  const oldBinSup = new CodescapeSupervisor({ homeDir: oldBinHomeDir, ingestTimeoutMs: 15_000 });
  await oldBinSup.start(["/fake/repo/old-bin"]);
  // TIMING-GUARD-SAFE: poll-observes-prior-step — this loop waits for BOTH `getPort()` to leave `null` AND
  // the calls-file to actually show the fallback attempt's own record. Card ec57f968: `getPort()` alone is
  // NOT enough — `spawnServeExplicit` flips `this.alive`/`this.port` SYNCHRONOUSLY the instant `spawn()`
  // returns a child handle, strictly BEFORE that child's own OS process has even started running, let
  // alone appended its call record to disk (a real, measured gap: fork/exec + node startup + fs write).
  // The observed failure: `getPort()` had already left `null` (the in-process flip happens first) while
  // `readOldBinServeCalls()[1]` was still `undefined` — `undefined?.port !== "0"` reads `true` (vacuously
  // passing one check), while the SIBLING check comparing `getPort()` against `Number(undefined?.port)`
  // (`NaN`) correctly FAILED loudly instead. Gating on the calls-log too (the same technique section (b)
  // below already uses for its own restart detection) closes this: every fallback attempt reuses the SAME
  // explicit port (spawnServeLegacy picks it ONCE via `pickLoopbackPort`, then every retry — via
  // `spawnServe()`'s `this.port != null` branch — reuses that identical value, success or failure), so
  // `oldBinServeCalls[1]` is a stable, meaningful read once it exists, regardless of whether that SPECIFIC
  // attempt is the one that ultimately binds.
  for (let i = 0; i < 100 && (oldBinSup.getPort() === null || readOldBinServeCalls().length < 2); i++) await sleep(50);

  check("(f) capability detection confirms the installed binary does NOT support --port 0",
    oldBinSup.getPortReportCapable() === false);
  const oldBinServeCalls = readOldBinServeCalls(); // never index the raw calls file — ingest() also records
  check("(f) the FIRST serve attempt requested --port 0 and was genuinely rejected (real spawn, real exit 1 — never mocked)",
    oldBinServeCalls[0]?.port === "0" && oldBinServeCalls[0]?.rejected === "port-zero-unsupported");
  check("(f) the FALLBACK attempt used a real, explicit, non-zero port — never 0",
    oldBinServeCalls[1]?.port !== "0" && Number(oldBinServeCalls[1]?.port) > 0);
  // Card ec57f968: this is a RECORDED-value consistency check (getPort() vs. the port arg the fixture
  // recorded), not a liveness claim — every fallback attempt shares the same constant port value by
  // construction (see the wait loop's own doc above), so this holds regardless of whether the CURRENTLY
  // live child has genuinely bound. The real "is it live and connectable" proof is the waitForRecovery
  // call just below, against a genuine control-plane round trip.
  check("(f) getPort() matches the fallback port recorded in the call log (value consistency)",
    oldBinSup.getPort() === Number(oldBinServeCalls[1]?.port));

  // Card 4e0df6ce's own removal-polarity warning, made concrete: without the fallback this exact scenario
  // is a TOTAL OUTAGE (the --port 0 rejection above is real, not simulated-away) — prove serve genuinely
  // RECOVERED, not just that getPort() reads a number, by exercising a real control-plane call against it.
  // Card 468df031: bounded-retried via waitForRecovery (see its own doc) — this fallback spawn just went
  // through pickLoopbackPort's own real, narrow, deliberately-tolerated TOCTOU (supervisor.ts:498-503); a
  // collision there self-heals on the supervisor's own backoff schedule exactly like the restart-reuse
  // window below, so the test tolerates it the same way instead of asserting on a single racy snapshot.
  const fallbackReg = await waitForRecovery(oldBinSup, "/fake/repo/old-bin-direct");
  check("(f) serve genuinely recovered — a real control-plane call succeeds against the fallback port",
    fallbackReg?.ok === true);

  // Restart-on-death on the fallback path reuses the SAME explicit port, exactly as it always did before
  // this card (blocker 1: the legacy path's deliberately-tolerated narrow TOCTOU is otherwise unchanged) —
  // and never re-attempts the now-confirmed-unsupported --port 0 (portReportCapable is sticky).
  const oldBinPortBefore = oldBinSup.getPort();
  const oldBinPidBefore = oldBinSup.getPid();
  process.kill(oldBinPidBefore);
  // Card 468df031: don't assert on getPort()/getPid() the instant a new child appears — both flip
  // synchronously in spawnServeExplicit BEFORE the OS-level bind has actually resolved (see that method's
  // own doc), so a snapshot taken right then can read "alive" during an attempt that is still racing — or
  // has already lost — the restart-reuse window supervisor.ts documents at :1050-1069 ("the port sits
  // unbound between the dying child's exit and the new child's bind... a KNOWN, ACCEPTED exposure... a
  // DETECTED failure, never silent"). REPRODUCED FOR REAL (scratch repro, not a simulated end-state):
  // holding oldBinPortBefore with an external listener immediately after the kill makes the supervisor's
  // own restart genuinely EADDRINUSE and retry with backoff — confirmed via registerProject never
  // resolving ok:true until the hold releases, while getPort()/getPid() could each still read "up" mid-
  // failure. waitForRecovery's real control-plane round trip is the only signal that isn't fooled by this.
  const restartReg = await waitForRecovery(oldBinSup, "/fake/repo/old-bin-restart-direct");
  check("(f) restart-on-death on the fallback path genuinely recovers — a real control-plane call succeeds again",
    restartReg?.ok === true);
  check("(f) restart-on-death on the fallback path reuses the SAME explicit port",
    oldBinSup.getPort() === oldBinPortBefore);
  check("(f) restart-on-death produced a genuinely new pid",
    oldBinSup.getPid() !== oldBinPidBefore && oldBinSup.getPid() !== null);
  // Card 468df031: don't assert an exact call COUNT — a transient hold on the reused port (the window
  // above) legitimately produces one or more EXTRA failed-bind retries before the eventual success (measured
  // live: up to 5 total serve calls on one repro run), and that's expected, tolerated behavior, not a bug.
  // What must hold regardless of how many retries it took: NONE of them ever fell back to requesting the
  // now-confirmed-unsupported --port 0.
  const oldBinServeCallsAfterRestart = readOldBinServeCalls();
  check("(f) the restart did NOT re-attempt --port 0 (capability stays confirmed-false, sticky, never re-probed)",
    oldBinServeCallsAfterRestart.length > 2 && oldBinServeCallsAfterRestart.slice(2).every((c) => c.port !== "0"));

  oldBinSup.stop();
  delete process.env.FAKE_CODESCAPE_PORT_ZERO_UNSUPPORTED;
}

// ===================== (g) card 44d45f81: the port-report TIMEOUT bound itself — previously zero =========
// ===================== coverage of this branch at all (the fixture always reported instantly) ============
{
  // (g0) the ACTUAL production regression, against the REAL (unoverridden) default constant: a report at
  // 8000ms is slower than the OLD 5_000ms default (would have been wrongly abandoned — this is exactly the
  // shape measured live in production, card 44d45f81) but comfortably inside the NEW 20_000ms default.
  // Deliberately does NOT override portReportTimeoutMs — this is the one check that would go RED again if
  // DEFAULT_PORT_REPORT_TIMEOUT_MS were ever reverted or accidentally shrunk back down; every other check
  // in this section uses the opts test seam and would stay green regardless of the shipped default.
  const defaultTimeoutHomeDir = path.join(tmpHome, "default-timeout-home");
  process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS = "8000";
  const defaultTimeoutSup = new CodescapeSupervisor({ homeDir: defaultTimeoutHomeDir, ingestTimeoutMs: 15_000 });
  await defaultTimeoutSup.start(["/fake/repo/default-timeout"]);
  // TIMING-GUARD-SAFE: fully-awaited-completion — the loop's OWN exit condition (getPort() leaving null)
  // is the exact fact the check below re-observes; up to 15s of polling (well past the 8s delay, well
  // short of the 20s default bound) for the delayed report to actually arrive.
  for (let i = 0; i < 300 && defaultTimeoutSup.getPort() === null; i++) await sleep(50);
  check("(g0) against the REAL shipped default timeout, an 8s report (slower than the OLD 5s default) still succeeds on the first attempt",
    defaultTimeoutSup.getPortReportCapable() === true && defaultTimeoutSup.getPort() !== null);
  defaultTimeoutSup.stop();
  delete process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS;

  // (g1) a report that arrives WITHIN the bound must succeed on the FIRST attempt — never abandoned, never
  // a wasted restart. This is the exact regression: `4e0df6ce`'s original 5_000ms was measured (card
  // 44d45f81) to be shorter than the REAL installed binary's report time under real host contention, so a
  // live, functioning `serve` got killed and retried needlessly. Here the fixture is deliberately SLOWER
  // than instant (delayMs) but still comfortably inside portReportTimeoutMs.
  const slowOkHomeDir = path.join(tmpHome, "slow-ok-home");
  const slowOkCallsFile = path.join(slowOkHomeDir, "fake-codescape-calls.jsonl");
  const readSlowOkServeCalls = () => (fs.existsSync(slowOkCallsFile)
    ? fs.readFileSync(slowOkCallsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : []).filter((c) => c.cmd === "serve");
  process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS = "500";
  const slowOkSup = new CodescapeSupervisor({ homeDir: slowOkHomeDir, ingestTimeoutMs: 15_000, portReportTimeoutMs: 3_000 });
  await slowOkSup.start(["/fake/repo/slow-ok"]);
  // TIMING-GUARD-SAFE: fully-awaited-completion — the loop's OWN exit condition (getPort() leaving null)
  // is the exact fact the checks below re-observe; given portReportTimeoutMs=3000 >> delayMs=500 it can
  // only become true via the delayed report actually arriving, not via a timeout+restart (that would take
  // at least 3000ms of its own before even scheduling a retry).
  for (let i = 0; i < 100 && slowOkSup.getPort() === null; i++) await sleep(50);
  check("(g1) a report slower than instant but well within the bound still succeeds",
    slowOkSup.getPort() !== null && slowOkSup.getPortReportCapable() === true);
  check("(g1) it succeeded on the FIRST attempt — no timeout-triggered restart was ever needed",
    readSlowOkServeCalls().length === 1);
  slowOkSup.stop();
  delete process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS;

  // (g2) a report that NEVER beats the bound must still be abandoned and retried — the timeout/abandon
  // branch itself (previously untested end-to-end: nothing in this file exercised the `setTimeout` path in
  // `spawnServeSelfReporting` before this card). DELAY_ATTEMPTS=1 confines the slow report to attempt #1
  // ONLY — attempt #2 reports instantly — because a later parent-process env mutation could never reach a
  // child that already spawned with the old env baked in (spawn() copies env at call time); this is the
  // fixture's own established idiom (see FAKE_CODESCAPE_VERSION_HANG_ATTEMPTS above), not a new one.
  //
  // Card ec57f968: "instantly" above means "no ARTIFICIAL delay" — it is NOT a promise that a real fork/
  // exec + node-startup + bind + report round trip beats 200ms on a contended host. The gate run this card
  // is the direct successor to observed exactly that: attempts #2 and #3 (both un-delayed by the fixture)
  // each still logged "did not report a bound port within 200ms" — real host-driven overhead exceeding the
  // tight per-attempt bound, unrelated to FAKE_CODESCAPE_PORT_REPORT_DELAY_MS (which the fixture confirms
  // only ever delays the REPORT line, never the actual bind — see fake-codescape-cli.mjs). This test's
  // subject is RECOVERY BEHAVIOR (does the supervisor eventually recover, never left permanently stuck),
  // not the 200ms VALUE itself — raising that would blur this test's deliberate "force attempt #1 to time
  // out" design and hide the class rather than fix it (see (g3) below for the genuinely-permanent-timeout
  // negative control that same reasoning demands). Fix: widen the RETRY BUDGET (more short
  // `restartBackoffMs` entries), not the per-attempt bound, so a multi-attempt burst of ordinary host
  // jitter can't exhaust the give-up threshold before a report finally lands inside it — still comfortably
  // within `maxRestartsPerWindow`'s default (10).
  const slowTimeoutHomeDir = path.join(tmpHome, "slow-timeout-home");
  const slowTimeoutCallsFile = path.join(slowTimeoutHomeDir, "fake-codescape-calls.jsonl");
  const readSlowTimeoutServeCalls = () => (fs.existsSync(slowTimeoutCallsFile)
    ? fs.readFileSync(slowTimeoutCallsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : []).filter((c) => c.cmd === "serve");
  process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS = "5000"; // far past portReportTimeoutMs below
  process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_ATTEMPTS = "1"; // ONLY attempt #1 is deliberately slow
  const slowTimeoutSup = new CodescapeSupervisor({
    homeDir: slowTimeoutHomeDir, ingestTimeoutMs: 15_000, portReportTimeoutMs: 200,
    restartBackoffMs: [100, 100, 100, 100, 100, 100], // 6 short attempts of margin against host jitter
  });
  await slowTimeoutSup.start(["/fake/repo/slow-timeout"]);
  // TIMING-GUARD-SAFE: fully-awaited-completion — the loop's OWN condition (getPort() non-null) is the
  // fact the checks below re-observe; widened from the original 5s to comfortably cover the widened
  // backoff schedule's own worst case (7 attempts x (200ms timeout + 100ms backoff) ~= 2.1s) with margin.
  for (let i = 0; i < 150 && slowTimeoutSup.getPort() === null; i++) await sleep(50);
  check("(g2) a report slower than the bound is abandoned — a second serve attempt was scheduled",
    readSlowTimeoutServeCalls().length >= 2);
  check("(g2) it recovers once a later attempt's report arrives inside the bound — never left permanently stuck",
    slowTimeoutSup.getPort() !== null && slowTimeoutSup.getPortReportCapable() === true);
  slowTimeoutSup.stop();
  delete process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS;
  delete process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_ATTEMPTS;

  // ===================== (g3) card ec57f968 DoD-4: positive control for (g2)'s "recovers" claim — a report
  // ===================== that NEVER beats the bound (every attempt, not just the first) must genuinely ====
  // ===================== give up, never be mistaken for the transient recovery (g2) proves. ================
  // Same mechanism as (g2) (the timeout/abandon path in spawnServeSelfReporting), but
  // FAKE_CODESCAPE_PORT_REPORT_DELAY_ATTEMPTS is left UNSET so the fixture delays EVERY invocation, not
  // just the first — a permanently-slow-to-report install, never a transient one. Proves the give-up
  // branch this file already exercises via real process death ((bad-bin) above) is reached the SAME way
  // via repeated timeout-abandon: getPort() stays null once the (short, test-only) backoff schedule is
  // exhausted, and stays null — never a stray recovery a wider schedule would eventually have found.
  const stuckTimeoutHomeDir = path.join(tmpHome, "stuck-timeout-home");
  process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS = "5000"; // far past portReportTimeoutMs below, EVERY attempt
  const stuckTimeoutSup = new CodescapeSupervisor({
    homeDir: stuckTimeoutHomeDir, ingestTimeoutMs: 15_000, portReportTimeoutMs: 200, restartBackoffMs: [100, 100],
  });
  await stuckTimeoutSup.start(["/fake/repo/stuck-timeout"]);
  // TIMING-GUARD-SAFE: fully-awaited-completion — this loop's OWN exit condition (`getPort() === null`) IS
  // the exact fact the check below re-observes, read from the SAME live getter. Two exits are possible:
  // (1) the (structurally impossible, in this permanently-slow scenario) case of a report landing inside
  // the bound, leaving `getPort()` non-null and the check below correctly failing loudly; or (2) the loop
  // exhausts its own 50-iteration bound, which — given 1 initial + 2 restarts each costing ~200ms timeout
  // + a short backoff exhausts the give-up threshold in well under 1s — only happens well after give-up
  // has already fired (scheduleRestart's give-up branch nulls `this.port` synchronously, before ever
  // reaching a `setTimeout`, so there is no pending timer left that could flip this later). Either way the
  // check re-observes a fact this SAME loop iteration already settled, not a race against it.
  for (let i = 0; i < 50 && stuckTimeoutSup.getPort() === null; i++) await sleep(50);
  check("(g3) a report that NEVER beats the bound (every attempt, not just the first) genuinely gives up — getPort() stays null",
    stuckTimeoutSup.getPort() === null);
  stuckTimeoutSup.stop();
  delete process.env.FAKE_CODESCAPE_PORT_REPORT_DELAY_MS;
}

// ===================== (bfce0891-1) onDeath identity guard: a superseded child's belated death must not
// ===================== clobber a newer, already-live child =========================================
// Repro from the card: stop() kills child A but does not detach A's listeners; start() then spawns child
// B before A's real, async 'exit'/'error' is ever observed by Node. The manual trigger via the read-only
// getChildForTest() seam (A's own already-registered 'exit' listener, fired directly, well after B is
// already live and tracked) is meant to force this deterministically — but on a fast host, A's OWN real
// async exit can independently race ahead of it and land during the second start()'s own awaits, which
// (pre-fix) reproduces the IDENTICAL defect on its own: measured on THIS host, the pre-fix RED run below
// failed on "exactly 2 real spawns"/"no bogus third child" via that real race, before the manual trigger
// even ran — not a weaker proof, the same bug via either path. Not as airtight a repro as a fully
// synthetic one, same caveat as scenario (19) in codescape-health-probe.mjs.
{
  const identityHomeDir = path.join(tmpHome, "stale-child-identity-home");
  const identitySup = new CodescapeSupervisor({
    homeDir: identityHomeDir,
    restartBackoffMs: [50, 100, 150],
    healthyRunMs: 60_000,
    ingestTimeoutMs: 15_000,
  });
  await identitySup.start(["/fake/repo/stale-identity"]);
  for (let i = 0; i < 100 && identitySup.getPort() === null; i++) await sleep(50);
  check("(bfce0891-1) precondition: child A's port was observed before the wait above gave up", identitySup.getPort() !== null);
  const childA = identitySup.getChildForTest();
  const pidA = identitySup.getPid();
  check("(bfce0891-1) child A spawned for real", childA !== null && typeof pidA === "number");

  identitySup.stop();
  check("(bfce0891-1) stop() clears tracked state", identitySup.getPort() === null && identitySup.getPid() === null);

  await identitySup.start(["/fake/repo/stale-identity"]); // spawns child B
  for (let i = 0; i < 100 && identitySup.getPort() === null; i++) await sleep(50);
  check("(bfce0891-1) precondition: child B's port was observed before the wait above gave up", identitySup.getPort() !== null);
  const pidB = identitySup.getPid();
  const portB = identitySup.getPort();
  check("(bfce0891-1) start() after stop() spawns a genuinely new child B", pidB !== null && pidB !== pidA);
  // THE PRIMARY DISCRIMINATOR: on buggy code this can already read 3 here (a bogus respawn triggered by
  // A's real exit racing ahead, during the awaits inside the start() call just above) — see the header
  // comment. This is the fact the card itself names ("B is left running UNTRACKED, child C spawned").
  check("(bfce0891-1) exactly 2 real spawns so far (A, B) — no bogus respawn snuck in already", identitySup.getSpawnCount() === 2);

  // THE MANUAL TRIGGER: fire A's own already-registered 'exit' listener directly — simulating its real,
  // belated death arriving now, after B is already live and tracked. A no-op on already-broken state
  // (see header comment); the decisive assertions are the ones right below, read AFTER this line either way.
  childA.emit("exit", 0, null);

  check("(bfce0891-1) the live child's tracked pid is still B's", identitySup.getPid() === pidB);
  check("(bfce0891-1) the live child's tracked port is still B's", identitySup.getPort() === portB);
  check("(bfce0891-1) still exactly 2 real spawns — never a bogus third child", identitySup.getSpawnCount() === 2);

  // Regression check: B's OWN real death must still restart normally — the identity guard must not break
  // the ordinary death path.
  const spawnCountBeforeRealKill = identitySup.getSpawnCount();
  process.kill(pidB);
  for (let i = 0; i < 100 && identitySup.getSpawnCount() === spawnCountBeforeRealKill; i++) await sleep(50);
  check("(bfce0891-1) precondition: the spawn count actually advanced before the wait above gave up", identitySup.getSpawnCount() !== spawnCountBeforeRealKill);
  check("(bfce0891-1) B's own real death still triggers a normal restart",
    identitySup.getSpawnCount() === spawnCountBeforeRealKill + 1 && identitySup.getPid() !== pidB && identitySup.getPid() !== null);

  identitySup.stop();
}

// ===================== (df32be98-stop) stop()'s own bounded SIGTERM→SIGKILL escalation — PLATFORM-
// ===================== INDEPENDENT, via a fake EventEmitter-shaped child (never a real spawn). Card
// ===================== 7de21027: the real-spawn POSIX scenario below this one can only ever run on a
// ===================== POSIX CI runner; this one exercises the SAME escalation logic (terminateKilledChild)
// ===================== deterministically on ANY host, including this dev machine, via the
// ===================== stopKillEscalationMs test seam (tiny bound) in place of the real 3s default.
{
  class FakeKillRecordingChild extends EventEmitter {
    constructor(pid) { super(); this.pid = pid; this.killCalls = []; }
    kill(signal) { this.killCalls.push(signal ?? "SIGTERM"); return true; } // "delivered", never actually exits on its own
  }

  // --- (df32be98-stop-timeout) the child never exits ⇒ exactly ONE SIGKILL after the bound, logged once,
  // and stop() resolves promptly once SIGKILL is ISSUED (never waits a second time for a confirmation). ---
  {
    const fakeChild = new FakeKillRecordingChild(900001);
    const sup = new CodescapeSupervisor({
      homeDir: path.join(tmpHome, "stop-escalation-timeout-home"),
      stopKillEscalationMs: 60,
      stopKillEscalationSupported: true, // test seam: exercise the SIGKILL branch regardless of this host's real platform
    });
    sup.child = fakeChild; // test-only direct assignment, same technique (22-zombie) uses in codescape-health-probe.mjs
    sup.alive = true;
    const errs = captureErrors();
    const t0 = performance.now();
    await sup.stop();
    const elapsed = performance.now() - t0;
    errs.restore();
    check("(df32be98-stop-timeout) SIGTERM sent first", fakeChild.killCalls[0] === "SIGTERM");
    check("(df32be98-stop-timeout) exactly ONE SIGKILL (the child never exits)",
      fakeChild.killCalls.filter((s) => s === "SIGKILL").length === 1);
    check("(df32be98-stop-timeout) exactly 2 kill calls total — nothing beyond SIGTERM then SIGKILL",
      fakeChild.killCalls.length === 2);
    check("(df32be98-stop-timeout) the escalation is logged exactly once",
      errs.lines.filter((l) => l.includes("escalating to SIGKILL")).length === 1);
    // stop() genuinely WAITED for the bound (not an instant no-op pass-through) — falsifiable: a
    // regression that drops the wait entirely would resolve near-0ms and fail this floor. Slack below
    // the configured 60ms bound (CR b05bf612): libuv timer deadlines are checked against a cached loop
    // time, not re-sampled per comparison, so a real fire can land a few ms early on a loaded host.
    check("(df32be98-stop-timeout) stop() did not resolve before the escalation bound elapsed", elapsed >= 50);
    // Generous ceiling — proves stop() resolves PROMPTLY once SIGKILL is issued, never waiting again for a
    // second confirmation (host-jitter margin, never anywhere near a multi-second hang).
    check("(df32be98-stop-timeout) stop() resolved promptly after issuing SIGKILL (no second wait)", elapsed < 60 + 3_000);
  }

  // --- (df32be98-stop-reentrant) CR b05bf612, item 2: a SECOND stop() call arriving while the first
  // one's own termination wait is still pending (e.g. a repeated shutdown signal re-entering
  // gracefulShutdown during stop()'s ≤stopKillEscalationMs wait) must AWAIT THE SAME in-flight
  // escalation, so the second caller's own subsequent exit() can never fire before it — rather than
  // finding this.child already null and resolving near-instantly, racing a caller's exit() ahead of the
  // FIRST call's still-pending SIGKILL timer (the exact bug this card's CR found). Only ONE SIGTERM +
  // ONE SIGKILL may ever be issued for the one real child, regardless of how many callers awaited it.
  {
    const fakeChild = new FakeKillRecordingChild(900003);
    const sup = new CodescapeSupervisor({
      homeDir: path.join(tmpHome, "stop-escalation-reentrant-home"),
      stopKillEscalationMs: 60,
      stopKillEscalationSupported: true,
    });
    sup.child = fakeChild;
    sup.alive = true;
    const errs = captureErrors();
    // The FIRST call is NOT awaited here — it simulates gracefulShutdown's first invocation, off doing
    // its own thing (its caller will eventually await/exit on its own). It runs synchronously up to its
    // own `await termination` (stop() only ever suspends there) before returning control here.
    const p1 = sup.stop();
    const t0 = performance.now();
    // The SECOND call's own, INDEPENDENT await — this is the one the bug actually hits: a second
    // shutdown signal re-entering the path and awaiting stop() directly, whose own subsequent exit()
    // must not fire before the FIRST call's escalation has genuinely finished. Pre-fix, this used to
    // find `this.child` already null (nulled by the first call) and resolve near-instantly — racing
    // the second caller's exit() ahead of the first call's still-pending SIGKILL timer.
    await sup.stop();
    const elapsed = performance.now() - t0;
    await p1; // the first call must also settle — never leave it dangling past the end of this scenario
    errs.restore();
    check("(df32be98-stop-reentrant) exactly ONE SIGTERM was sent (the re-entrant call didn't re-send it)",
      fakeChild.killCalls.filter((s) => s === "SIGTERM").length === 1);
    check("(df32be98-stop-reentrant) exactly ONE SIGKILL went out (not two, one per caller)",
      fakeChild.killCalls.filter((s) => s === "SIGKILL").length === 1);
    check("(df32be98-stop-reentrant) exactly 2 kill calls total across BOTH concurrent callers",
      fakeChild.killCalls.length === 2);
    check("(df32be98-stop-reentrant) the escalation is logged exactly once, not once per caller",
      errs.lines.filter((l) => l.includes("escalating to SIGKILL")).length === 1);
    // Slack below the configured 60ms bound — same libuv cached-loop-time reasoning as its sibling above.
    check("(df32be98-stop-reentrant) both callers' promises settled only once the shared escalation bound elapsed",
      elapsed >= 50);
    check("(df32be98-stop-reentrant) both callers settled promptly after the shared SIGKILL (no second wait)",
      elapsed < 60 + 3_000);
  }

  // --- (df32be98-stop-identity-guard) CR b05bf612 follow-up (manager review): the `pendingTermination`
  // clear in stop()'s own finally must be IDENTITY-guarded, not unconditional. Sequence: stop() on A
  // starts a short-bound termination T_A; a simulated start() spawns B (clearing pendingTermination,
  // exactly as spawnServeExplicit/spawnServeSelfReporting do); stop() on B starts a LONG-bound
  // termination T_B, tracked as pendingTermination (B's own stop() call already nulled `this.child`
  // back to null as part of ITS OWN synchronous resets — same as any stop() call). T_A then settles —
  // an unconditional clear in its finally would wrongly null pendingTermination even though it now
  // holds T_B. A THIRD stop() call made right then finds BOTH `pendingTermination` AND `this.child`
  // null (the bug), so it takes the `if (!killed) return;` early-out and resolves near-INSTANTLY —
  // exactly the original re-entrancy bug's shape, just reached via a different clobbering path: the
  // caller believes the shutdown is done while B's real termination is still genuinely in flight.
  {
    const fakeA = new FakeKillRecordingChild(900006);
    const fakeB = new FakeKillRecordingChild(900007);
    const sup = new CodescapeSupervisor({
      homeDir: path.join(tmpHome, "stop-identity-guard-home"),
      stopKillEscalationMs: 30, // A's short bound — settles first
      stopKillEscalationSupported: true,
    });
    sup.child = fakeA;
    sup.alive = true;
    const pA = sup.stop(); // T_A pending (~30ms bound)

    // Simulate start() spawning B — mirrors exactly what spawnServeExplicit/spawnServeSelfReporting do
    // (assign the new live child, clear any stale pendingTermination) via direct field manipulation,
    // same technique other scenarios in this file/its sibling use for a private field or method —
    // bypasses a real process spawn deliberately, since only the pendingTermination bookkeeping matters
    // here.
    sup.child = fakeB;
    sup.alive = true;
    sup.pendingTermination = null;
    sup.stopKillEscalationMs = 1_000; // B's LONG bound — still pending when A settles below
    const pB = sup.stop(); // T_B pending, tracked as sup.pendingTermination

    await pA; // A's shorter bound elapses first, settling T_A and running A's own finally
    // `pB` is stop()'s own OUTER wrapper promise, not the inner escalation promise tracked as
    // `pendingTermination` (a local the method never exposes) — so this can only assert non-null, not
    // reference equality to a value this test has no way to name. Non-null is still the exact fact that
    // matters: pre-fix, A's finally cleared this unconditionally, to null, regardless of what it held.
    check("(df32be98-stop-identity-guard) B's termination is still tracked after A's finally ran (not wrongly cleared to null)",
      sup.pendingTermination !== null);

    // THE HAZARD PROOF: `this.child` is ALREADY null at this point (B's own stop() call nulled it as
    // part of its own synchronous resets, like every stop() call does) — so pre-fix, a third stop()
    // call here finds BOTH pendingTermination AND this.child null and takes the `if (!killed) return;`
    // early-out, resolving near-INSTANTLY instead of genuinely waiting for B's still-pending
    // termination. Measure exactly that: the third call must NOT resolve until B's own (long) bound
    // has elapsed, same as if it had awaited pendingTermination directly.
    const t0 = performance.now();
    const pC = sup.stop();
    await pC;
    const elapsedC = performance.now() - t0;
    await pB; // tidy up — B's own call must also settle before the scenario ends
    check("(df32be98-stop-identity-guard) the third stop() call did NOT resolve instantly — it genuinely waited for B's still-pending termination",
      elapsedC >= 500); // B's bound is 1000ms minus whatever already elapsed waiting on A — comfortably short of an instant resolve
    check("(df32be98-stop-identity-guard) B received exactly ONE SIGTERM despite the third stop() call",
      fakeB.killCalls.filter((s) => s === "SIGTERM").length === 1);
    check("(df32be98-stop-identity-guard) B received exactly ONE SIGKILL (its own escalation, never duplicated)",
      fakeB.killCalls.filter((s) => s === "SIGKILL").length === 1);
  }

  // --- (df32be98-stop-exit) the child's real 'exit' fires BEFORE the bound ⇒ NO SIGKILL ever arrives,
  // including after the full bound has since elapsed. NOTE on scope (CR b05bf612): this proves the
  // BEHAVIORAL guarantee (no stray SIGKILL/log, ever, past this point) via the `settled` flag — it does
  // NOT distinguish whether the underlying `setTimeout` handle was actually `clearTimeout`'d versus left
  // pending-but-harmlessly-no-op'd, since both produce byte-identical observable behavior from outside
  // the method. Do not read "no SIGKILL after waiting past the bound" as proof the timer handle itself
  // was cleared — only that nothing it could still fire has any effect. ---------------------------------
  {
    const fakeChild = new FakeKillRecordingChild(900002);
    const stopKillEscalationMs = 150;
    const sup = new CodescapeSupervisor({
      homeDir: path.join(tmpHome, "stop-escalation-exit-home"),
      stopKillEscalationMs,
      stopKillEscalationSupported: true, // irrelevant here (exit beats the timer) — set for parity with its sibling scenario
    });
    sup.child = fakeChild;
    sup.alive = true;
    // Scheduled before stop() is even called — safe because stop()'s own listener attaches synchronously,
    // well before this timer's 30ms can fire (single-threaded JS, no await in between).
    setTimeout(() => fakeChild.emit("exit", 0, null), 30);
    const errs = captureErrors();
    const t0 = performance.now();
    await sup.stop();
    const elapsed = performance.now() - t0;
    check("(df32be98-stop-exit) SIGTERM sent", fakeChild.killCalls[0] === "SIGTERM");
    check("(df32be98-stop-exit) NO SIGKILL — the real exit beat the timer", fakeChild.killCalls.length === 1);
    check("(df32be98-stop-exit) no escalation line logged (yet)", errs.lines.filter((l) => l.includes("escalating to SIGKILL")).length === 0);
    // TIMING-GUARD-SAFE: fully-awaited-completion — `elapsed` is measured against the REAL settlement of
    // the `stop()` promise (not a blind sleep); stop() resolves promptly once the real 'exit' fires,
    // never waiting out the full escalation bound regardless of what the underlying timer later does.
    check("(df32be98-stop-exit) stop() resolved promptly once the real exit fired, without waiting for the bound",
      elapsed < stopKillEscalationMs);
    // Wait PAST the full bound (the OLD version of this scenario never looked at this window at all) and
    // re-check — strengthens the behavioral guarantee ("no stray SIGKILL/log ever lands") versus only
    // checking the instant stop() resolves. ⚠️ Still does NOT independently verify clearTimeout itself:
    // the `settled` flag guards the timer callback's own body regardless of whether the handle was ever
    // cleared, so removing just the `clearTimeout(timer)` call stays behaviorally silent here too — that
    // specific property has no test-visible seam in this codebase and is not asserted by this scenario.
    // TIMING-GUARD-SAFE: sync-early-return — "no belated SIGKILL" is not a timing race: the pending
    // timer's own callback checks `if (settled) return;` SYNCHRONOUSLY, before anything else, the instant
    // it fires — and `settled` was already set true (by the real 'exit' event, well before this sleep)
    // — so no later firing of that timer can ever send a SIGKILL, deterministically, regardless of how
    // long this sleep runs.
    await sleep(stopKillEscalationMs + 200);
    check("(df32be98-stop-exit) still exactly one kill call after the full bound has elapsed (no belated SIGKILL)",
      fakeChild.killCalls.length === 1);
    check("(df32be98-stop-exit) still no escalation line logged after the full bound has elapsed",
      errs.lines.filter((l) => l.includes("escalating to SIGKILL")).length === 0);
    errs.restore();
  }
}

// ===================== (df32be98-stop-posix) real-spawn POSIX escalation: the already-existing
// ===================== FAKE_CODESCAPE_IGNORE_SIGTERM fixture (test/fixtures/fake-codescape-cli.mjs, built
// ===================== for card bfce0891's own (22-posix) scenario) traps and swallows SIGTERM for real —
// ===================== SKIPPED on win32 (this dev host): POSIX-only by construction (Windows
// ===================== `child.kill()` is unconditionally TerminateProcess, untrappable — see
// ===================== terminateKilledChild's own doc). UNVERIFIED on this host; CI's ubuntu runner is the
// ===================== only place this scenario actually executes — the platform-independent fake-child
// ===================== scenario above is what proves the escalation LOGIC on every host, including this one.
if (process.platform === "win32") {
  console.log("SKIP  (df32be98-stop-posix) SIGTERM-survives-then-SIGKILL via a real spawn is POSIX-only; this host is 'win32'. Covered instead by the platform-independent (df32be98-stop-*) fake-child scenarios above. UNVERIFIED here — CI's ubuntu runner is this scenario's only runner.");
} else {
  const posixStopHomeDir = path.join(tmpHome, "stop-escalation-posix-home");
  process.env.FAKE_CODESCAPE_IGNORE_SIGTERM = "1";
  const posixStopSup = new CodescapeSupervisor({ homeDir: posixStopHomeDir, ingestTimeoutMs: 15_000, stopKillEscalationMs: 400 });
  await posixStopSup.start(["/fake/repo/stop-escalation-posix"]);
  for (let i = 0; i < 100 && posixStopSup.getPort() === null; i++) await sleep(50);
  check("(df32be98-stop-posix) precondition: the real SIGTERM-trapping child spawned", posixStopSup.getPort() !== null);

  // Witness the child's REAL OS exit via its own 'exit' event (never an immediate process.kill(pid,0)
  // probe right after `await stop()` — signal delivery/reaping is async, and an immediate probe would
  // flake exactly as the manager's amendment warned). A second listener on the SAME real child object
  // `stop()` itself kills — EventEmitters allow multiple listeners, same technique section (c) above uses.
  const childBeforeStop = posixStopSup.getChildForTest();
  let childReallyExited = false;
  childBeforeStop?.once("exit", () => { childReallyExited = true; });

  const errs = captureErrors();
  const t0 = performance.now();
  await posixStopSup.stop();
  const elapsed = performance.now() - t0;
  check("(df32be98-stop-posix) the escalation fired exactly once", errs.lines.filter((l) => l.includes("escalating to SIGKILL")).length === 1);
  errs.restore();
  // Slack below the configured 400ms bound (CR b05bf612): libuv timer deadlines are checked against a
  // cached loop time, not re-sampled per comparison, so a real fire can land a few ms early under load.
  check("(df32be98-stop-posix) stop() waited for the real escalation bound before resolving", elapsed >= 380);
  check("(df32be98-stop-posix) stop() resolved promptly, not hung", elapsed < 400 + 5_000);

  // TIMING-GUARD-SAFE: fully-awaited-completion — this loop's own exit condition (`childReallyExited`) is
  // set by the real OS 'exit' event on the real killed child, mirroring section (c)'s identical pattern;
  // the check right after reads an already-observed fact, never an unbounded-vs-arbitrary-window guess.
  for (let i = 0; i < 100 && !childReallyExited; i++) await sleep(50);
  check("(df32be98-stop-posix) the real OS process was genuinely terminated by the escalating SIGKILL",
    childReallyExited === true);
  check("(df32be98-stop-posix) the supervisor's own tracked state is cleared regardless", posixStopSup.getPort() === null && posixStopSup.getPid() === null);

  delete process.env.FAKE_CODESCAPE_IGNORE_SIGTERM;
}

// ===================== cleanup =====================
delete process.env.LOOM_CODESCAPE_BIN;
delete process.env.LOOM_CODESCAPE_ENABLED;
delete process.env.LOOM_DEV;
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — Codescape supervisor (C1, + P4 wiring 088afc94 + its dynamic-registration follow-up): codescapeBootRepoPaths filters projects to only those with codescape.enabled resolved true; LOOM_DEV unset never spawns anything (getPort/getPid null, zero side effects); enabled ingest-then-serve run from the SAME shared cwd (CWD CONTRACT) on a real loopback port, and start()'s own boot loop registers each project via a REAL POST /project round-trip against the fixture's minimal HTTP listener, caching the resolved id; registerProject/resolveProjectId are idempotent (re-registering an already-known repo returns the SAME id, mode 'already-registered'), a brand-new repo registers fresh ('ingested', a distinct id), a fresh instance's empty cache falls back to the cold manifest read for a repo it never registered itself, and a repo in neither cache nor manifest resolves an honest null; registerProject with no live port resolves ok:false and caches nothing; registerProjectWithRetry bounds EACH attempt at the SHORT registerTimeoutMs (falsifiably proven against a hung, never-responding server — the retry never stacks into the much larger ingestTimeoutMs); getHomeDir() exposes that same shared cwd per-instance; killing the child triggers a bounded restart (same port, new pid); stop() disarms restart-on-death; the control-plane client (register/reingest/drop/overlay) hits the right method+URL+body, is bounded, and NEVER throws — claude-free, network-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
