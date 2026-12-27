import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolveConfig, resolveCodescapeIntegrationPath, resolveCodescapeMemoryCeilingMb } from "@loom/shared";
import { ensureDirs, PORT, LOOM_HOME, LOOM_HOME_RAW, LOGS_DIR, LOOPBACK_SECRET_PATH, isUsagePollerSuppressed } from "./paths.js";
import { runEarlyBootPrechecks, recheckHomeAfterLock, pinHome } from "./boot-precheck.js";
import { installCrashHandlers, installEpipeTolerantStdio, hadCrashLogAtBoot as computeHadCrashLogAtBoot } from "./crashlog.js";
import { writeShutdownMarker, readAndClearShutdownMarker } from "./shutdown-marker.js";
import { HANDLED_SIGNALS, makeBootShutdownStub, makeGuardedShutdownMarkerWriter } from "./boot-shutdown-stub.js";
import { Db, declareDaemonProcess } from "./db.js";
import { registerCommondirTrustPinLookup, registerWorktreeIdentityStore, type WorktreeIdentityStore } from "./git/bounded.js";
import { trustedMainRootForSession } from "./projects/resolve-repo.js";
import { backfillWorktreeIdentities } from "./git/worktree-identity-backfill.js";
import { worktreeIdentityKey } from "./git/worktrees.js";
import { startGatewayListeners, type RemoteEndpointRef } from "./gateway/remote-listener.js";
import { getOrCreateLoopbackSecret } from "./gateway/loopback-secret.js";
import { sweepDeadSessions, watchClaudeProjects, watchCodexSessions } from "./sessions/liveness.js";
import { snapshotTranscript } from "./sessions/transcript.js";
import { composePromptStaleBanner } from "./sessions/prompt-stale-banner.js";
import { runBootRecoveryPrefix } from "./sessions/boot-backstop.js";
import { startLoopLagWarning } from "./orchestration/loop-lag.js";
import { kickProjectsWorkRootUsageRefresh } from "./sessions/project-work-dir-usage.js";
import { seedGlobalSkills } from "./skills/seed.js";
import { seedDefaultProfiles, seedProfileBaseSnapshots } from "./profiles/seed.js";
import { seedDefaultCapabilities, migrateGithubCapabilityToBinary, migrateImageGenCapabilityToNpmPinned, migrateImageGenNpmPinnedVersionBump } from "./capabilities/seed.js";
import { prewarmNpmPinnedForProfilesAtBoot } from "./capabilities/prewarm.js";
import { seedPlatformHome, migratePlatformPrompts, refreshPlatformPromptsPristine, getPlatformHomePaths } from "./platform/seed.js";
import { refreshSetupHomePromptsPristine, seedSetupHome,seedSetupProjectRename, seedSetupAgentRename, seedSetupAuditorAgent, seedCompanionAgent, migrateSetupHomeToLead, fileLeadRestrictionNoticeOnce, fileCredentialGrantFanoutNoticeOnce } from "./setup/seed.js";
import { retireOperatorRole } from "./setup/retire-operator.js";
import { maybeAutoLaunchSetup } from "./setup/first-run.js";
import { backfillColumnRoles, migrateHumanHoldToHeld } from "./tasks/columns.js";
import { prewarmMarkitdownForProfilesAtBoot, resolvePrewarmInterpreterPath, shouldPrewarmCompanionVoice } from "./python/prewarm.js";
import { createFasterWhisperTranscriber, prewarmStt } from "./companion/stt.js";
import { createKokoroSynthesizer, prewarmTts } from "./companion/tts.js";
import { checkCompanionReplyHealth } from "./companion/reply-watch.js";
import { PtyHost } from "./pty/host.js";
import { archiveOldCodexRollouts } from "./pty/codex-rollout-archive.js";
import { sweepStaleGateOnlyFiles } from "./orchestration/gate-spill.js";
import { SessionService } from "./sessions/service.js";
import { CodescapeSupervisor, codescapeBootRepoPaths } from "./codescape/supervisor.js";
import { runBootClaudeSettingsRoutingScan } from "./pty/claude-settings-routing-scan.js";
import { UsageSampler } from "./sessions/usage-sampler.js";
import { MidTurnContextSampler } from "./sessions/mid-turn-context-sampler.js";
import { TaskMcpRouter } from "./mcp/server.js";
import { startMcpCallRecorder, stopMcpCallRecorder, MCP_CALL_PER_SESSION_CAP, MCP_CALL_MAX_AGE_MS } from "./mcp/call-record.js"; // card 8ef582d0
import { OrchestrationMcpRouter } from "./mcp/orchestration.js";
import { PlatformMcpRouter } from "./mcp/platform.js";
import { AuditMcpRouter } from "./mcp/audit.js";
import { WorkspaceAuditMcpRouter } from "./mcp/user-audit.js";
import { SetupMcpRouter } from "./mcp/setup.js";
import { RunMcpRouter } from "./mcp/run.js";
import { MailMcpRouter } from "./mcp/mail.js";
import { MailSendService } from "./mail/send.js";
import { MailService } from "./mail/access.js";
import { findProfileDir as findThunderbirdProfileDir } from "./mail/thunderbird.js";
import { OrchestrationControl } from "./orchestration/control.js";
import { Scheduler } from "./orchestration/scheduler.js";
import { RateLimitWatcher } from "./orchestration/rate-limit-watcher.js";
import { UsageStatusPoller, prewarmClaudeVersionAsync } from "./orchestration/usage-status.js";
import { prewarmCodexVersionAsync, pruneStaleCodexDoctrineExcludesAtBoot } from "./pty/codex-doctrine.js";
import { WakeService } from "./orchestration/wake.js";
import { PollService } from "./orchestration/poll.js";
import { EventTriggerService } from "./orchestration/event-triggers.js";
import { performAuthenticatedRequest } from "./connections/request.js";
import { resolveScopedConnectionSecret } from "./connections/store.js";
import { resolveCredentialSessionEnv } from "./keys/credentialSessionEnv.js";
import { observeSecretKeyHealth } from "./keys/secretKeyHealth.js";
import { ContextWatcher } from "./orchestration/context-watcher.js";
import { IdleWatcher } from "./orchestration/idle-watcher.js";
import { BusyWorkerWatcher } from "./orchestration/busy-worker-watcher.js";
import { WorktreeVanishedWatcher } from "./orchestration/worktree-vanished-watcher.js";
import { ResumeDocWatcher } from "./orchestration/resume-doc-watcher.js";
import { snapshotAllResumeDocsAtBoot } from "./orchestration/resume-doc-snapshot.js";
import { CrashRecoveryWatcher, recordUnexpectedExit, listCrashRecoveryEligibleSessionIds } from "./orchestration/crash-recovery-watcher.js";
import { DbBackupWatcher, resolveBackupConfig, takeBackup } from "./orchestration/db-backup.js";
import { MemoryDedupWatcher } from "./orchestration/memory-dedup-watcher.js";
import { AlertWebhookEmitter } from "./orchestration/alert-webhook.js";
import { handleRateLimitedCap } from "./orchestration/rate-limit-cap.js";
import { firstPromptHostEvents } from "./sessions/first-prompt.js";
import { readRestartIntent, clearRestartIntent, protectedIdsFromIntent, supervisorIterationAtBoot } from "./orchestration/restart.js";
import { startVaultVersioners, logVaultPushStatus, VaultPushStatusWatcher, setCodeRepoGuardProvider, type VaultVersioner, type CodeRepoGuardEntry } from "./vault/versioner.js";
import { buildServer } from "./gateway/server.js";
import { resolveAllCompanionConfigs } from "./companion/store.js";
import { CompanionController, type CompanionReplyHooks } from "./companion/controller.js";
import { InAppChannel, IN_APP_CHANNEL } from "./companion/in-app.js";
import { reviveCompanionSessionAtBoot, withCompanionSelfHeal, withCompanionTransitionHeldReinject } from "./companion/revive.js";
import { loomVersion, umbrellaRootDir, isPackagedInstall } from "./version.js";
import { UpdateCheckWatcher, readUpdateChannel } from "./update/check.js";
import { scanCanonicalReposForMergeResidue } from "./git/worktrees.js";
import { startNulFilledScan, recoverCrashOrphanedWorkersWithNulScan } from "./orchestration/nul-scan-boot.js";
import { readAndClearMergeDangerLatches, describeMergeDangerLatchAtBoot } from "./git/merge-danger-latch.js";
import { reenterMergeQuarantinesAtBoot, partitionQuarantinesByRegistration, setRegisteredRepoPathsProvider } from "./git/merge-quarantine.js";
import { seedSharedVaultRootsOnce } from "./vault/shared-roots-seed.js";
import { computeCanonicalRepoPaths } from "./projects/canonical-repo-paths.js";
import { loomHomeUnsafeDenyRootBootLine, claudeConfigDirUnsafeDenyRootBootLine } from "./pty/loom-home-deny.js";
import { acquireHomeLock, type HomeLock } from "./home-lock.js";
import { runGracefulTeardown, computeFlushVaultsStepBudgetMs, reportAndConsumeHardShutdownWatchdogRecord } from "./graceful-teardown.js";

async function main(): Promise<void> {
  // Held for the process lifetime (the OS releases it on death); referenced so it is never collected.
  let homeLock: HomeLock | null = null;
  void homeLock;
  // @decision dcc09144 — the first thing main() does: refuse BEFORE anything can write into LOOM_HOME, and
  // BEFORE the home lock below (a refused boot must not even claim the home).
  // The RAW env spelling, never the normalised LOOM_HOME: the ambiguity check inspects the `..`/symlink
  // spelling that the normalisation in paths.ts folds away.
  await runEarlyBootPrechecks(LOOM_HOME_RAW);
  // Card 572dd777 DoD-3: this boot's own start time, captured as the very first statement of main() so
  // it's as close as possible to the first line this process ever writes to daemon-output.log — a
  // recipient of the crash-recovered/daemon-restarted nudge can correlate against that log without
  // guessing which boot's lines they're looking at.
  const bootStartedAt = new Date();
  // Card 572dd777 DoD-4: which supervisor loop iteration this boot ran under, if any — see
  // supervisorIterationAtBoot's own doc. Read here (not deeper in boot) purely to keep it alongside the
  // other boot-classification signals captured up front on this same line of reasoning.
  const supervisorIteration = supervisorIterationAtBoot();
  // Card 2f146782: capture whether the PRECEDING run actually wrote a JS-level fatal crash record BEFORE
  // installCrashHandlers() rotates crash.log to .prev below — this is the only point in boot where
  // that's still checkable directly. See crashlog.ts's hadCrashLogAtBoot for why this also needs
  // LOOM_PRIOR_CRASHLOG (Code Review finding #2: under `daemon:stable`, the supervisor's OWN rotation
  // already ran before this process ever started, so a plain fs.existsSync here is silently always false
  // on that path — the env var carries the answer across that gap). Threaded into
  // recoverCrashOrphanedWorkers so the crash-recovered nudge can tell "the prior process wrote a JS-level
  // fatal record" (a real crash) apart from "it was killed from outside mid-execution with no chance to
  // run any handler" (an OS-level kill / sleep / reboot / a crashed hosting terminal) — the missing
  // shutdown marker in EITHER case is already correct behavior; only the wording changes.
  const hadCrashLogAtBoot = computeHadCrashLogAtBoot();
  // Card 3fba0cd2: before EVERYTHING else, including installCrashHandlers() below — a write to a
  // destroyed stdout/stderr pipe throws EPIPE synchronously and would otherwise reach uncaughtException
  // and kill the daemon (it has, twice). See installEpipeTolerantStdio's own doc for what this does and
  // does not cover.
  installEpipeTolerantStdio();
  // @decision 0fc40bfd — claim LOOM_HOME before ANY write (crash.log rotation, backup, DB, recovery, resume);
  // never move a boot write above this, and never write anything on the refusal path.
  try {
    homeLock = await acquireHomeLock(LOOM_HOME);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
  // @decision b731a933 — re-run the real-home refusal now the claim is held; keep it synchronous and ahead of every write.
  //
  // Residuals: the claim writes nothing into the home; a swapped boot holds the REAL home's endpoint key until this
  // releases it. Not a sandbox.
  recheckHomeAfterLock(homeLock, LOOM_HOME_RAW, LOOM_HOME);
  // @decision 36d9306f — pin the home's identity here and assert it before every boot write stage below and right after
  // the DB / backup source is opened; never close a handle on refusal, never put an await between the re-check and the pin.
  const assertHome = pinHome(homeLock, LOOM_HOME_RAW, LOOM_HOME);
  assertHome("the crash handlers");
  // Top-level fatal-exit crash handler FIRST — so an uncaught exception / unhandled rejection / stray
  // non-zero exit at any point past here leaves a diagnosable crashlog under .loom (a real crash once
  // left no log signature at all). Idempotent + fail-safe; never throws.
  installCrashHandlers();
  // Card 347b3584 round 2: report (then consume) any hard-exit-watchdog record a PRIOR run's graceful
  // teardown left behind — the one-time, loud operator surface for a firing whose own stderr line may
  // never have been seen (worker stderr is relayed through what was, by definition, a blocked main loop).
  // Best-effort; never gates boot.
  try { reportAndConsumeHardShutdownWatchdogRecord(); } catch { /* best-effort; never block boot */ }
  // @decision f1366911 — gracefulShutdown is registered as a boot-safe STUB here, before any boot
  // await, and reassigned in place (further down) to the full teardown once every subsystem it closes
  // over actually exists — never re-declared, and the signal loop below must never be duplicated later.
  let gracefulShutdown: ((reason: string) => void) | null = null;
  // Set below, once `new Db()` runs — the stub's `closeDb` dependency reads this reference at CALL time
  // (not at stub-creation time), so it correctly no-ops if a stop arrives before the DB even opens.
  let dbForShutdown: Db | null = null;
  // @decision 6fbb1736 — every shutdown-marker write (this stub AND the full teardown below) goes through this guard.
  const writeShutdownMarkerPinned = makeGuardedShutdownMarkerWriter(writeShutdownMarker, assertHome.refusal, (m) => console.error(m));
  gracefulShutdown = makeBootShutdownStub({
    writeShutdownMarker: writeShutdownMarkerPinned,
    closeDb: () => dbForShutdown?.close(),
    exit: (code) => process.exit(code),
    log: (message) => console.log(message),
  });
  for (const sig of HANDLED_SIGNALS) {
    process.on(sig, () => gracefulShutdown!(sig));
  }
  assertHome("ensureDirs");
  ensureDirs();
  // Card 4719181f: tell the human at start (not only on the first refused spawn) when LOOM_HOME's own path
  // would make the deny rules fail open. Best-effort; never gates boot.
  try {
    const unsafeHomeLine = loomHomeUnsafeDenyRootBootLine();
    if (unsafeHomeLine) console.warn(unsafeHomeLine);
    const unsafeConfigDirLine = claudeConfigDirUnsafeDenyRootBootLine();
    if (unsafeConfigDirLine) console.warn(unsafeConfigDirLine);
  } catch { /* best-effort; never block boot */ }
  assertHome("seedGlobalSkills");
  const seeded = seedGlobalSkills();
  if (seeded.length) console.log(`[boot] seeded global skill(s): ${seeded.join(", ")}`);
  // Pre-migration safety snapshot: back up the EXISTING DB before we open it (migrations run in the Db
  // constructor) and before boot-reconcile, so a bad migration/reconcile is recoverable to the pre-boot
  // state. Best-effort — takeBackup never throws and skips a fresh install (no DB yet); awaited so the
  // snapshot completes before the migrating connection opens. Gated on `enabled` (interval-0 only mutes
  // the periodic ticker). NO platform override here by construction: `Db` (which stores it) isn't open
  // yet — env-or-default only (see resolveBackupConfig's doc). The periodic ticker below, constructed
  // AFTER `db`/`platformOverride` are available, uses the fully-resolved `resolved.backup` instead.
  const bootBackupCfg = resolveBackupConfig();
  assertHome("takeBackup");
  if (bootBackupCfg.enabled) await takeBackup({ reason: "boot", keep: bootBackupCfg.keep, guard: (opened) => assertHome("the backup", opened) });
  assertHome("the DB open");
  // @decision 0a03059e — this is the ONE legitimate call site; never add a second one, and never
  // replace it with an env var the daemon sets on itself.
  declareDaemonProcess();
  const db = new Db(undefined, { afterOpen: (opened) => assertHome("loom.db migrations", opened) });
  dbForShutdown = db; // lets the boot-safe shutdown stub registered above best-effort close it
  // Card 832463ae: a host restored from a DB backup boots without secret.key; raise the shell banner's
  // missing-key episode now, not at the first spawn. Best-effort: never blocks boot.
  try { observeSecretKeyHealth(db); } catch (err) { console.error(`[boot] secret-key health check failed: ${(err as Error).message}`); }
  // Card 8ef582d0: per-call MCP latency/outcome recorder — batched off the call path, pruned at boot + hourly.
  startMcpCallRecorder(
    (rows) => db.insertMcpCalls(rows, MCP_CALL_PER_SESSION_CAP),
    () => { db.pruneMcpCalls(Date.now() - MCP_CALL_MAX_AGE_MS); },
  );
  // @decision 3a5c5d4a (round 5) — register BEFORE the backfill right below and before anything else
  // that could issue a canonical git call (boot-reconcile included); an unregistered resolver fails
  // closed for a subdir-bound repo, so ordering here only ever widens protection, never narrows it.
  registerCommondirTrustPinLookup((repoPath) => db.getCommondirTrustPin(repoPath));
  // @decision 65d35189 — the worktree identity store, registered right after the pin lookup for the same reason
  // (before anything can issue a canonical git call); the TOFU backfill below records only worktrees whose
  // full trust walk passes. Never gates boot.
  {
    const store: WorktreeIdentityStore = {
      get: (p) => db.getWorktreeIdentity(worktreeIdentityKey(p)),
      put: (p, rec) => db.putWorktreeIdentity(worktreeIdentityKey(p), rec),
      forget: (p) => db.deleteWorktreeIdentity(worktreeIdentityKey(p)),
    };
    registerWorktreeIdentityStore(store);
    try {
      const r = backfillWorktreeIdentities({
        rows: db.listSessionWorktreePaths(),
        repoPathFor: (projectId, repoKey) => {
          const project = db.getProject(projectId);
          if (!project) return undefined;
          if (!repoKey || repoKey === "primary") return project.repoPath;
          return project.repos?.find((x) => x.key === repoKey)?.path;
        },
        store,
      });
      if (r.recorded > 0 || r.refused > 0) console.log(`[boot] worktree-identity: recorded ${r.recorded}, refused ${r.refused}, kept ${r.kept}, skipped ${r.skipped}`);
    } catch (err) { console.error(`[boot] worktree-identity backfill failed: ${(err as Error).message}`); }
  }
  {
    // `Db.backfillCommondirTrustPins` files its own `commondir_trust_pinned` durable event when it
    // backfills anything — this is only the console echo of that same fact.
    const backfill = db.backfillCommondirTrustPins();
    if (backfill.backfilled > 0) console.log(`[boot] commondir-trust: backfilled ${backfill.backfilled} pre-existing (project, repoKey) binding(s)`);
  }
  // Card 5eace211: warm the PROJECTS_WORK_ROOT usage cache in the background at boot, so the FIRST
  // served_status read of the fleet's life is less likely to see the all-zero initial value.
  kickProjectsWorkRootUsageRefresh(db);
  // Card a09b81a0 (round 2): wire the code-repo-collision guard HERE, immediately after `db` opens and
  // well before `startGatewayListeners`/`companionController.startInitial` below — the old position
  // (just before `startVaultVersioners`) left commitVault/vault_write fail-open for the whole window
  // the gateway was already accepting REST/MCP vault writes. A PROVIDER (re-queried live on every check,
  // never cached) so a later runtime repoPath rebind is seen without a restart — see versioner.ts's
  // setCodeRepoGuardProvider doc. INCLUDES archived projects (fail closed: an archived project's checkout
  // is still a real code repo on disk) via listArchivedProjects() alongside listAllProjects() (which
  // excludes them).
  setCodeRepoGuardProvider({
    snapshot: (): CodeRepoGuardEntry[] =>
      [...db.listAllProjects(), ...db.listArchivedProjects()].map((p) => ({
        id: p.id, repoPath: p.repoPath, repos: p.repos, vaultOnly: p.vaultOnly, vaultPath: p.vaultPath,
      })),
    // Card 7c1d6dbf: the human-only shared-notes-vault list, read LIVE (a Settings edit applies to the next
    // commit with no restart). `resolveConfig`'s resolver, not an ad-hoc read, per the one-mechanism rule.
    sharedVaultRoots: () => resolveConfig(undefined, db.getPlatformConfig()).platform.sharedVaultRoots,
    recordEvent: (detail) => db.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "",
      kind: "vault_autocommit_refused_code_repo", detail,
    }),
  });
  // Card 7c1d6dbf: one-shot seed of the human-only shared-notes-vault list, BEFORE any versioner starts so
  // the install's existing shared vault stays exempt across the switch from layout inference to the list.
  // Best-effort: never gates boot. A TRUE one-shot: the marker is stamped after the first evaluation of ANY
  // outcome (only a corrupt config row skips unstamped and retries). none/ambiguous also file a durable event
  // so the owner sees why a vault under an unlisted repo is refused (card f098fbd9).
  try {
    const seeded = seedSharedVaultRootsOnce(db);
    if (seeded.outcome === "none" || seeded.outcome === "ambiguous") {
      db.appendEvent({
        id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "vault_autocommit_refused_code_repo",
        detail: { reason: seeded.outcome === "none" ? "shared-roots-seed-none" : "shared-roots-seed-ambiguous", ...(seeded.outcome === "ambiguous" ? { candidates: seeded.candidates } : {}) },
      });
    }
    if (seeded.outcome === "seeded") console.log(`[boot] seeded sharedVaultRoots with ${seeded.root} (${seeded.vouchers} distinct project vault paths live there) — review it under Settings → Platform; recorded in the platform-config history`);
    else if (seeded.outcome === "ambiguous") console.warn(`[boot] sharedVaultRoots NOT seeded: ${seeded.candidates.length} candidate roots (${seeded.candidates.join(", ")}) — the seed is one-shot and will not run again; add the right one under Settings`);
    else if (seeded.outcome === "none") console.warn("[boot] sharedVaultRoots NOT seeded: no shared notes-vault root found — the seed is one-shot and will not run again; add one under Settings if you use a shared vault");
    else if (seeded.outcome === "config-corrupt") console.warn("[boot] sharedVaultRoots seed SKIPPED: the stored platform config is unreadable — nothing was written; it will retry on a later boot once the config is fixed");
  } catch (err) {
    console.warn(`[boot] sharedVaultRoots seed failed (continuing boot): ${(err as Error).message}`);
  }
  // Card 14f14d92: snapshot every project's resume doc BEFORE anything below can spawn/resume an agent
  // that might touch it — the resume doc is load-bearing (injected into every manager spawn) and had no
  // backup at all; `rotation-check.ts` only ever VERIFIED an archive a caller claimed to have written, it
  // never wrote one. Best-effort + non-blocking (see resume-doc-snapshot.ts's own doc): a failure here
  // must never gate boot.
  try {
    const resumeSnap = snapshotAllResumeDocsAtBoot(db);
    if (resumeSnap.snapshotted > 0) {
      console.log(`[boot] snapshotted ${resumeSnap.snapshotted} resume doc(s) (${resumeSnap.skipped} skipped, ${resumeSnap.errors} error(s))`);
    } else if (resumeSnap.errors > 0) {
      console.warn(`[boot] resume-doc snapshot: 0 snapshotted, ${resumeSnap.errors} error(s) across ${resumeSnap.projectsChecked} project(s)`);
    }
  } catch (err) {
    console.warn(`[boot] resume-doc snapshot sweep failed (continuing boot): ${(err as Error).message}`);
  }
  // Seed Loom's bundled Profiles (platform-level rig) into the profiles table, seed-if-absent
  // like the skills seed — additive, idempotent, preserves user edits. The two Platform-layer profiles
  // (Platform-lead/Platform-audit) seed only under LOOM_DEV; the core profiles always seed.
  const seededProfiles = seedDefaultProfiles(db);
  if (seededProfiles.length) console.log(`[boot] seeded default profile(s): ${seededProfiles.join(", ")}`);
  // Backfill the per-bundled-profile `base` snapshot (seed-if-absent, AFTER seedDefaultProfiles so freshly
  // seeded rows are covered) so the profile list/get can derive precise customized / updateAvailable state
  // and the field-level adopt-update merge has a common ancestor — the profiles analog of seedBaseSnapshots.
  const seededBases = seedProfileBaseSnapshots(db);
  if (seededBases.length) console.log(`[boot] seeded profile base snapshot(s): ${seededBases.join(", ")}`);
  // Agent-tooling P4 follow-on (3b0c4aef): seed Loom's bundled registry-capability catalog rows
  // (currently just "github", the first real credential-tied capability) into `capability_defs`,
  // seed-if-absent by slug — additive, idempotent, CORE product (ungated). Best-effort: a throw here
  // (e.g. an unexpected DB error) must never gate boot — the catalog just stays without it this boot.
  try {
    const seededCapabilities = seedDefaultCapabilities(db);
    if (seededCapabilities.length) console.log(`[boot] seeded capability catalog row(s): ${seededCapabilities.join(", ")}`);
  } catch (err) {
    console.warn(`[boot] capability catalog seed failed (continuing boot): ${(err as Error).message}`);
  }
  // Agent-tooling P4 follow-on: rewrite an EXISTING install's "github" capability row off the archived
  // npx/@modelcontextprotocol/server-github shape onto the new Loom-managed github-binary provisioning
  // (a fresh install's seed above already lands the new shape directly — this only touches a pre-migration
  // row, and it's a no-op once migrated). Narrow + idempotent (see migrateGithubCapabilityToBinary's doc).
  // Best-effort: a throw here must never gate boot — the row just stays on its old (still-working) shape.
  try {
    if (migrateGithubCapabilityToBinary(db)) console.log("[boot] migrated the 'github' capability off the archived npx package to the Loom-managed github-mcp-server binary");
  } catch (err) {
    console.warn(`[boot] github capability provisioning migration failed (continuing boot): ${(err as Error).message}`);
  }
  // Card e7d6e43b: the "image-gen" analog of the github migration above — rewrite an EXISTING install's
  // old bundled/npx-mcp-imagenate row onto the new npm-pinned provisioning (a fresh install's seed above
  // already lands the new shape directly). Narrow + idempotent (see migrateImageGenCapabilityToNpmPinned's
  // doc). Best-effort: a throw here must never gate boot — the row just stays on its old (still-working) shape.
  try {
    if (migrateImageGenCapabilityToNpmPinned(db)) console.log("[boot] migrated the 'image-gen' capability off the npx-resolved mcp-imagenate package to a Loom-managed npm-pinned install");
  } catch (err) {
    console.warn(`[boot] image-gen capability provisioning migration failed (continuing boot): ${(err as Error).message}`);
  }
  // Card b7d6b7f3: bump an EXISTING install's "image-gen" row off the pre-bump mcp-imagenate pin (2 HIGH
  // zod audit findings) onto the current one (a fresh install's seed above already lands the current pin
  // directly). Narrow + idempotent (see migrateImageGenNpmPinnedVersionBump's doc). Best-effort: a throw
  // here must never gate boot — the row just stays on its old (still-working, still-locked) pin.
  try {
    if (migrateImageGenNpmPinnedVersionBump(db)) console.log("[boot] bumped the 'image-gen' capability's pinned mcp-imagenate version to the current pin");
  } catch (err) {
    console.warn(`[boot] image-gen npm-pinned version bump migration failed (continuing boot): ${(err as Error).message}`);
  }
  // Card e7d6e43b, Code Review Minor: pre-warm every "npm-pinned" capability row at least one profile
  // grants, same posture as prewarmMarkitdownForProfilesAtBoot — so the first session that grants it
  // usually finds the install already warm instead of hitting the provision-on-first-spawn cold-skip
  // window. Fully async/best-effort (delegates to resolveCapabilityServer's own background kick); a
  // throw here must never gate boot.
  try {
    const prewarmed = prewarmNpmPinnedForProfilesAtBoot(db);
    if (prewarmed.length) console.log(`[boot] pre-warming npm-pinned capability install(s): ${prewarmed.join(", ")}`);
  } catch (err) {
    console.warn(`[boot] npm-pinned capability prewarm failed (continuing boot): ${(err as Error).message}`);
  }
  // "Getting Started" → "Platform" home rename backfill — rename an EXISTING install's reserved setup-home
  // ROW before seedSetupHome runs. seedSetupHome is seed-if-absent keyed on the NEW name, so if it ran first
  // on a pre-rename install it would mint a SECOND, empty "Platform" home beside the old "Getting Started"
  // one (orphaning the user's home + boards); renaming the existing row in place first avoids that. Guarded +
  // idempotent (name-scoped, reserved-only, collision-refusing); no-op on fresh installs / user-renamed
  // homes. Best-effort: a throw in this one-shot migration must NEVER gate boot.
  try {
    const renamedSetupHome = seedSetupProjectRename(db);
    if (renamedSetupHome) console.log(`[boot] rename: renamed legacy setup home → ${renamedSetupHome}`);
  } catch (err) {
    console.warn(`[boot] setup-home rename failed (continuing boot): ${(err as Error).message}`);
  }
  // Setup Assistant E1: seed the reserved "Platform" onboarding home + its Setup Assistant agent,
  // seed-if-absent by name (idempotent; runs AFTER seedDefaultProfiles so the bundled Setup Assistant
  // profile exists to assign, and AFTER the rename above so an existing home is renamed not duplicated).
  // UNGATED — unlike the platform home below, this ships to EVERY loomctl user (no LOOM_DEV gate). Hidden
  // from the project picker; surfaced via the always-available Setup page.
  const seededSetup = seedSetupHome(db);
  if (seededSetup.length) console.log(`[boot] seeded setup home: ${seededSetup.join(", ")}`);
  // A2 rebrand backfill: seedSetupHome no-ops once the home exists, so installs seeded BEFORE the
  // Setup Assistant → "Platform" rebrand keep the old operator agent name while first-run now resolves the
  // new one. Run the guarded one-shot rename AFTER the seed — it renames ONLY the single reserved-home
  // operator agent (exact old literal + setup-role profile), idempotent by name-match, never a user-renamed
  // or non-reserved agent. No-ops on fresh installs (the seed already created "Platform").
  const renamedSetupAgent = seedSetupAgentRename(db);
  if (renamedSetupAgent) console.log(`[boot] rebrand: renamed legacy setup agent → ${renamedSetupAgent}`);
  // f437d4e9 C5: one-time upgrade of an EXISTING non-dev install's pristine home operator agent from
  // Setup Assistant to the full Platform Lead (a fresh install already seeded the Lead shape directly,
  // above). Marker-guarded one-shot; a dev install's Getting-Started agent is never touched (§1c).
  // Best-effort: a throw here must never gate boot (the marker is stamped only at the end, on success).
  try {
    const leadUpgrade = migrateSetupHomeToLead(db);
    if (leadUpgrade.migrated) console.log("[boot] upgraded the Platform home operator agent to a full Platform Lead");
    else if (leadUpgrade.offered) console.log("[boot] filed the one-time Platform Lead upgrade-available card");
  } catch (err) {
    console.warn(`[boot] setup-home Lead upgrade migration failed (continuing boot): ${(err as Error).message}`);
  }
  // Card bc00728b: tell the owner once when an earlier upgrade dropped the Setup profile's tool restriction.
  try {
    if (fileLeadRestrictionNoticeOnce(db)) console.log("[boot] filed the one-time Platform Lead restriction notice");
  } catch (err) {
    console.warn(`[boot] Platform Lead restriction notice failed (continuing boot): ${(err as Error).message}`);
  }
  // Card afe1bc90: the one-time notice about the credential-grant fan-out (the fan-out itself already ran
  // in the Db constructor chain, so reach is correct whether or not this finds a home to file on yet).
  try {
    const notice = fileCredentialGrantFanoutNoticeOnce(db);
    if (notice.filed) console.log("[boot] filed the one-time credential-grant fan-out notice card");
  } catch (err) {
    console.warn(`[boot] credential-grant fan-out notice failed (continuing boot): ${(err as Error).message}`);
  }
  // End-User Platform tier B4: seed the bundled Workspace Auditor agent into the SAME reserved "Platform"
  // setup home as the operator (one home, two agents). A SEPARATE boot-time backfill — NOT folded into
  // seedSetupHome, which no-ops the whole seed once the home exists (gotcha #2) and so would never give an
  // EXISTING install the auditor. seed-if-absent BY ID MARKER within the reserved home (a one-shot boot
  // name migration pins a pre-marker install's existing agent): backfills upgrades AND covers fresh
  // installs (operator from seedSetupHome above + auditor here, same boot), idempotent, never clobbers or
  // duplicates a user-renamed agent. The operator still resolves by SETUP_AGENT_NAME (distinct name).
  const seededAuditor = seedSetupAuditorAgent(db);
  if (seededAuditor) console.log(`[boot] seeded workspace auditor agent: ${seededAuditor}`);
  // Loom Companion: seed the bundled Companion RIG (the assistant-role Companion profile + a Companion agent
  // bound to it) into the SAME reserved "Platform" setup home — the default spawn TARGET for the
  // human-triggered "New companion" flow. Its OWN seed-if-absent-by-id-marker backfill (like the auditor above),
  // so it covers both existing installs (seedSetupHome already no-ops) and fresh ones. TEMPLATE ONLY — it
  // spawns NO session and writes NO companion_config; the rig stays invisible until a human provisions it.
  const seededCompanion = seedCompanionAgent(db);
  if (seededCompanion) console.log(`[boot] seeded companion agent: ${seededCompanion}`);
  // Card 7f6c1cbb: the Operator role was retired — migrate what an older install left behind (stored
  // operatorEnabled key, seeded agent/profile, operator-role rows). Idempotent; a throw must NEVER gate boot.
  // Runs BEFORE the pristine-prompt refresh and before any reconcile that reads session/profile roles.
  try {
    const retired = retireOperatorRole(db);
    if (retired.changed) console.log(`[boot] retired the Operator role: ${JSON.stringify(retired)}`);
  } catch (e) {
    console.warn(`[boot] retireOperatorRole failed (non-fatal): ${(e as Error).message}`);
  }
  // Pristine-only prompt refresh for the reserved setup home's bundled agents: a stored prompt byte-identical
  // to a PRIOR shipped value moves to the current text; a customized prompt is never touched. Marker-less and
  // idempotent (each future edit adds a prior entry). Best-effort: a throw must NEVER gate boot.
  try {
    const refreshed = refreshSetupHomePromptsPristine(db);
    if (refreshed.length) console.log(`[boot] refreshed pristine setup-home prompt(s): ${refreshed.join(", ")}`);
  } catch (err) {
    console.warn(`[boot] setup-home prompt refresh failed (continuing boot): ${(err as Error).message}`);
  }
  // Platform Manager P1: seed the reserved "Loom Platform" home + its Platform Lead / Platform Auditor
  // agents, seed-if-absent (idempotent; runs AFTER seedDefaultProfiles so the bundled platform profiles
  // exist to assign). Hidden from the project picker (db.listProjects), still Mission-Control visible.
  // The Lead is NOT spawned here (human REST action) and the Auditor is NOT scheduled here (P5).
  // DEV-ONLY: the whole Platform layer is gated behind LOOM_DEV — this no-ops for regular loomctl users.
  const seededPlatform = seedPlatformHome(db);
  if (seededPlatform.length) console.log(`[boot] seeded platform home: ${seededPlatform.join(", ")}`);
  // One-time migration: refresh an ALREADY-seeded platform agent's stored startupPrompt to the new clean
  // text when it is byte-identical to the prior (phase-NOTE-bearing) seeded text — the seeder is
  // seed-if-absent, so editing the prompt constants alone never updates a live row. Marker-guarded one-shot,
  // never clobbers a user edit. Best-effort: a throw must NEVER gate boot (the marker stamps only on success).
  try {
    const promptMig = migratePlatformPrompts(db);
    if (promptMig.migrated) console.log(`[boot] refreshed ${promptMig.migrated} platform agent prompt(s) (stripped phase-gated NOTE)`);
  } catch (err) {
    console.warn(`[boot] platform-prompt migration failed (continuing boot): ${(err as Error).message}`);
  }
  // Pristine-only refresh of the platform home's agents to the current prompt text (see the setup-home twin
  // above). Runs AFTER the one-shot phase-note migration so a note-bearing row is cleaned first. The platform
  // home exists only under LOOM_DEV, so this is a no-op elsewhere. Best-effort: never gates boot.
  try {
    const refreshed = refreshPlatformPromptsPristine(db);
    if (refreshed.length) console.log(`[boot] refreshed pristine platform prompt(s): ${refreshed.join(", ")}`);
  } catch (err) {
    console.warn(`[boot] platform-prompt refresh failed (continuing boot): ${(err as Error).message}`);
  }
  // Task B: one-time backfill of `role` onto legacy stored project configs (pre-role boards). Triple-
  // guarded one-shot (app_meta marker + explicit-columns-only + assign-if-absent), so it fires exactly
  // once per LOOM_HOME and moves NO cards — an override-less project already inherits role-annotated
  // defaults. Runs AFTER the home seeds so reserved homes with custom boards are covered too.
  // Best-effort: a throw in this one-shot migration must NEVER gate boot. The app_meta marker is only
  // stamped on success inside backfillColumnRoles, so a pre-stamp throw simply retries next boot.
  try {
    const columnRoles = backfillColumnRoles(db);
    if (columnRoles.migrated) console.log(`[boot] backfilled column roles on ${columnRoles.migrated} project config(s)`);
  } catch (err) {
    console.warn(`[boot] column-role backfill failed (continuing boot): ${(err as Error).message}`);
  }
  // Board Hold Model redesign: the `blocked` column / `humanHold` role is retired — `held` is now the SOLE
  // human brake (checked in ANY column by spawnWorker/idle-watcher/hasPendingBoardWork below). One-shot,
  // MUST run in the same deploy as that engine brake flip (a migrated card must never sit in an actionable
  // lane while dispatch still ignored `held`). Runs AFTER backfillColumnRoles (above) so a legacy override's
  // `blocked` key already carries role:"humanHold" by the time this reads it. Best-effort: never gate boot.
  try {
    const humanHoldMig = migrateHumanHoldToHeld(db);
    if (humanHoldMig.projectsMigrated) {
      console.log(`[boot] migrated humanHold → held on ${humanHoldMig.projectsMigrated} project(s) (${humanHoldMig.cardsMigrated} card(s) promoted)`);
    }
  } catch (err) {
    console.warn(`[boot] humanHold→held migration failed (continuing boot): ${(err as Error).message}`);
  }
  // Resolve the daemon-global platform tuning ONCE at boot (SQLite singleton override ?? LOOM_* env ??
  // defaults). Every BOOT-BOUND consumer below — PtyHost busy-stale, SessionService git timeouts, the
  // watcher cadences — reads from this. A PATCH to platform.watchers/timeouts therefore takes effect on
  // the NEXT daemon restart (the resolve-live values — gate/webhook/rate-limit — re-resolve per call).
  const platformOverride = db.getPlatformConfig();
  const resolved = resolveConfig(undefined, platformOverride);
  const { watchers, timeouts } = resolved.platform;
  // Card 424ed9a8: the resolved gate-semaphore cap directly determines whether the concurrent-squash-
  // merge corruption trigger is even reachable (cap 1 makes it structurally impossible) and is the
  // single biggest lever on host load — yet it was never logged anywhere, at boot or on change, making
  // an incident question about "was cap >= 2 during this window" permanently unanswerable. One line, so
  // the value in force at least at boot is never again unrecoverable.
  console.log(`[boot] gate semaphore cap=${resolved.orchestration.maxConcurrentGates}`);
  // Pre-warm the shared markitdown venv if any profile opts into documentConversion, so the FIRST such
  // session usually finds the MCP already warm instead of hitting the provision-on-first-spawn cold-skip
  // window. Best-effort + fully off the event loop (delegates to the async background kick) — must NEVER
  // gate boot, so it's wrapped like the other one-shot boot side-effects above.
  try {
    if (prewarmMarkitdownForProfilesAtBoot(db)) console.log("[boot] pre-warming the markitdown venv (a profile opts into documentConversion)");
  } catch (err) {
    console.warn(`[boot] markitdown pre-warm kick failed (continuing boot): ${(err as Error).message}`);
  }
  // One-time backfill: sessions that EXITED before auto-archive-on-exit (card b37750a4) shipped never got
  // archived_at stamped, so they're invisible in BOTH the live rail (exited) and the Archive tab (filters
  // NOT NULL). Stamp archived_at = COALESCE(last_activity, created_at) on every such legacy row so the
  // manager→worker trees appear in Archive. One-shot (app_meta marker); idempotent. Placed BEFORE
  // recoverStaleSessions so it only ever touches already-'exited' rows — a crashed session about to be
  // recovered+resumed is still 'live'/'starting' here, so it's not matched; and resumeFleetOnBoot's
  // restoreSession un-archives anything it resumes regardless. Best-effort: never gate boot.
  try {
    const backfilled = db.backfillArchivedAtOnce();
    if (backfilled > 0) console.log(`[boot] backfilled archived_at on ${backfilled} pre-feature exited session(s)`);
  } catch (err) {
    console.warn(`[boot] archived_at backfill failed (continuing boot): ${(err as Error).message}`);
  }
  // One-time backfill: before the structured Task.held flag (card 788274a9), the idle watchdog discounted
  // owner-gated cards by matching uppercase HOLD/CONFIRM in the title — a brittle path now removed. Seed
  // `held` on every card that heuristic WOULD have discounted so intentionally-parked cards keep their
  // discount instead of suddenly nagging the manager. One-shot (app_meta marker); idempotent. Best-effort.
  try {
    const heldBackfilled = db.backfillHeldFromTitlesOnce();
    if (heldBackfilled > 0) console.log(`[boot] backfilled held=true on ${heldBackfilled} legacy HOLD/CONFIRM-titled card(s)`);
  } catch (err) {
    console.warn(`[boot] held backfill failed (continuing boot): ${(err as Error).message}`);
  }
  // @decision 86102d1e — one-time clamp of already-pinned mail grants to each agent's current profile. Keep it
  // ABOVE `new PtyHost`: every resume path (fleet/crash recovery, wakes, companion revive, REST) comes after that.
  try {
    const healed = db.healMailPinsOnce();
    if (healed.changed > 0 || healed.failed > 0) console.log(`[boot] mail pins: clamped ${healed.changed}, failed ${healed.failed}`);
  } catch (err) {
    console.warn(`[boot] mail pin clamp failed (continuing boot): ${(err as Error).name}`);
  }
  // @decision 08c81809 — the EARLY, DB-only half of the recycle-settle boot reconcile, THEN
  // recoverStaleSessions(), THEN the crash-orphaned-worker candidate derivation (card 9fc41af5), THEN the
  // crash-path archive backstop (card b37750a4) — in that exact order, because both later steps depend on
  // seeing the CORRECTED lineage (reparented workers) the early reconcile is what produces, not the stale
  // one. Code Review round 3 finding 6: this exact sequence is now ONE shared, exported function
  // (`runBootRecoveryPrefix`, sessions/boot-backstop.ts) that both this file and
  // test/recycle-settle-lost-to-restart.mjs's own `runRealBootSequenceUpToResume` call, so the two can
  // never silently drift apart on ordering again — see that function's own doc for the full reasoning.
  // The LATER half (sessions.finishReconcilingRecycleSettles) runs further below, once SessionService/
  // PtyHost exist, consuming `recycleSettleEarly`.
  const { early: recycleSettleEarly, haltedEarly: haltedRecycleSettleEarly, recovered, crashOrphanedWorkers, crashOrphanedManagers } = runBootRecoveryPrefix(db);
  if (recovered.length > 0) console.log(`[boot] reconciled ${recovered.length} stale session(s) -> exited`);
  try { db.sweepStaleBoardReadSnapshots(new Date(Date.now() - 30 * 86_400_000).toISOString()); } catch { /* best-effort — never gate boot */ } // @decision 53d7f982
  const dead = await sweepDeadSessions(db);
  if (dead > 0) console.log(`[boot] marked ${dead} session(s) dead (engine transcript gone)`);
  // Keep dead-ID state fresh as Claude's transcripts come and go.
  watchClaudeProjects(db, (n) => console.log(`[watch] marked ${n} session(s) dead`));
  // Code Review M6 (card 353f6dc4): the codex sibling — see watchCodexSessions's own doc for why this is
  // currently a near-no-op (nothing populates a codex session's engineSessionId yet) but costs nothing.
  watchCodexSessions(db, (n) => console.log(`[watch] marked ${n} codex session(s) dead`));

  // PtyHost callbacks persist runtime state into the registry (engine id on receipt; exit).
  // onExit references orchMcp (declared below) — only invoked at runtime, after init.
  const pty = new PtyHost({
    // Card 932f13d4: `previousEngineId` is non-null only on a genuine mid-session ROTATION (not a
    // session's first capture) — `sessions` (forward reference, same pattern as onBusy/onGiveUpConfirmed
    // below) persists a durable audit row for it. The old id is already safe by the time it reaches HERE:
    // host.ts captured it into this `previousEngineId` PARAMETER before ever invoking this callback, so
    // the DB overwrite on the line below cannot destroy it regardless of which order these two calls run
    // in — this callback is simply where the id arrives, not a race against `setEngineSessionId`. See
    // SessionService.handleEngineSessionRotated's own doc.
    onEngineSessionId: (sessionId, engineId, previousEngineId) => {
      db.setEngineSessionId(sessionId, engineId);
      if (previousEngineId) sessions.handleEngineSessionRotated(sessionId, previousEngineId, engineId);
    },
    // @decision 081a51d2 — refuse an engine id another row holds; the refusal is audited durably (len+hash only).
    isEngineIdHeldByOtherSession: (engineId, sessionId) => db.isEngineSessionIdHeldByOther(engineId, sessionId),
    onEngineSessionIdRefused: (sessionId, info) => sessions.handleEngineSessionIdRefused(sessionId, info),
    onEngineSessionIdCollision: (sessionId, info) => sessions.handleEngineSessionIdCollision(sessionId, info),
    // @decision 08c81809 — durable counterpart to hasReachedReady; see PtyHostEvents.onReady's own doc.
    onReady: (sessionId) => db.setReachedReady(sessionId),
    // Persist busy, and on the falling edge nudge the manager if a worker went idle without
    // reporting (stranded-worker guard; no-op for non-workers). On the RISING edge, purge any
    // still-queued idle-worker nudge for this worker from its manager's FIFO — it re-engaged, so a
    // nudge computed back when it was idle would otherwise drain stale into a later manager turn
    // (auditor finding 2e3a8e6f). `sessions` is assigned below but this closure only runs at
    // runtime — same forward-reference pattern as onExit→orchMcp.
    // Card f18a2201: delegates to SessionService.handleBusyEdge (the ONE place this body lives) rather
    // than inlining db.setBusy + the two notify/purge calls here — see that method's own doc for why
    // the DB write is isolated from the notify, and so a test can drive the REAL logic instead of a
    // hand-copied mirror of this wiring.
    onBusy: (sessionId, busy) => sessions.handleBusyEdge(sessionId, busy),
    // Card 9249904c: reconcile()'s heal re-asserts the column through this write-only path.
    onBusyRepersist: (sessionId, busy) => sessions.repersistBusyColumn(sessionId, busy),
    onContextStats: (sessionId, s) => db.setContextCounters(sessionId, { ctxInputTokens: s.inputTokens, ctxTurns: s.turns, model: s.model }),
    onContextWindowReported: (sessionId, raw) => { db.setContextWindowTokens(sessionId, raw); },
    // Card 343441bd: persist the completed-turn counter — see PtyHostEvents.onTurnCompleted's doc for scope.
    // Card 48e8d289: the zero-reply detector's check, scoped to companion sessions (a no-op for every
    // other session — see checkCompanionReplyHealth's own doc). Runs AFTER incrementTurnSeq so it reads
    // this turn's own bumped turnSeq. `onTurnCompleted` is invoked from inside pty/host.ts's turn-
    // completion chokepoint inside a `try { ... } finally { this.finalizingSessions.delete(sessionId); }` with NO
    // `catch` — the `finally` only resets that flag (the session does not wedge), but a throw still
    // propagates PAST the very next line, `drainPending(sessionId)`, skipping that session's queued-
    // message drain (a manager/owner message would never land). `incrementTurnSeq` is a single UPDATE that
    // genuinely SHOULD be fatal if it fails, so it stays unguarded; `checkCompanionReplyHealth`
    // additionally does a write (`markCompanionZeroReplyAlert`/`appendEvent`) on its alert path that can
    // throw on e.g. SQLITE_BUSY — a diagnostic must never be able to suppress the very drain it sits in
    // front of, so it's isolated.
    onTurnCompleted: (sessionId) => {
      db.incrementTurnSeq(sessionId);
      sessions.retireAssistantExhaustionNoticeOnRecovery(sessionId); // card da0e3fee — never throws
      try {
        checkCompanionReplyHealth(db, sessionId);
      } catch (err) {
        console.error(`[companion] zero-reply health check threw for session ${sessionId} (swallowed — must never block the turn's message drain):`, err);
      }
    },
    // Card 417cea0a: a give-up-tracked message was confirmed by content match — `sessions` (forward
    // reference, same pattern as onBusy/onExit above) decides whether it was ever actually PARKED and, if
    // so, retracts that notice to the original sender; card 5c2f8108 (round 2) widened this to ALSO be
    // the sole trigger for `manager_kickoff_dropped`'s resolve half — see PtyHostEvents.onGiveUpConfirmed's
    // own doc and SessionService.handleGiveUpConfirmed's.
    onGiveUpConfirmed: (sessionId, logicalId, latencyMs) => sessions.handleGiveUpConfirmed(sessionId, logicalId, latencyMs),
    // Card a8f8a8f2: the turn-1 kickoff's synthetic give-up origin exhausted its requeue budget — `sessions`
    // (forward reference, same pattern as onBusy/onGiveUpConfirmed above) decides who spawned this and
    // parks + notifies them instead of the bare drop that used to happen here. See
    // PtyHostEvents.onKickoffGiveUpExhausted's own doc / SessionService.handleKickoffGiveUpExhausted's doc.
    // Card 7772176d: `kickoffText` now rides the event too, and `chainDepth` is omitted here (defaults to 0)
    // — every REAL exhaustion starts its own chain fresh; only handleKickoffGiveUpExhausted's own re-mint
    // recursion ever calls itself with chainDepth > 0.
    onKickoffGiveUpExhausted: (sessionId, msgId, rootMsgId, kickoffText) => sessions.handleKickoffGiveUpExhausted(sessionId, msgId, rootMsgId, kickoffText),
    // Card c00231e2: a manager/platform-lead's own GIVE-UP RECOVERY crossed the alarm threshold — `sessions`
    // (forward reference, same pattern as onBusy/onGiveUpConfirmed above) is the DB-holding implementer
    // that appends the durable event. See PtyHostEvents.onGiveUpRecoveryAlarm's own doc /
    // SessionService.handleGiveUpRecoveryAlarm's doc.
    onGiveUpRecoveryAlarm: (sessionId, info) => sessions.handleGiveUpRecoveryAlarm(sessionId, info),
    // Card b68d1f5b DoD-1/DoD-2: an UNEXPLAINED paste-length-loss candidate — `sessions` (forward
    // reference, same pattern as onBusy/onGiveUpConfirmed above) decides how to fail loud to the
    // recipient AND the sender. See PtyHostEvents.onPasteLengthLoss's own doc / SessionService.
    // handlePasteLengthLoss's own doc.
    onPasteLengthLoss: (sessionId, candidate) => sessions.handlePasteLengthLoss(sessionId, candidate),
    // Card 47c11741: the tripwire's own one-shot RECOVERY re-injection ALSO collapsed — `sessions` (forward
    // reference, same pattern as onPasteLengthLoss above) decides how to fail loud to the recipient AND the
    // sender, reusing handlePasteLengthLoss's shape. See PtyHostEvents.onPasteTripwireGiveUp's own doc /
    // SessionService.handlePasteTripwireGiveUp's own doc.
    onPasteTripwireGiveUp: (sessionId, info) => sessions.handlePasteTripwireGiveUp(sessionId, info),
    // Card f9b1ea00: a "recognized replay" prompt-mismatch never resolved within Loom's own wait window —
    // `sessions` (forward reference, same pattern as onPasteLengthLoss/onPasteTripwireGiveUp above) decides
    // how to fail loud to the recipient AND the sender. See PtyHostEvents.onPromptMismatchUnresolved's own
    // doc / SessionService.handlePromptMismatchUnresolved's own doc.
    onPromptMismatchUnresolved: (sessionId, info) => sessions.handlePromptMismatchUnresolved(sessionId, info),
    // Card 38d68b8d: the UNMATCHABLE-mismatch twin of `onPromptMismatchUnresolved` just above — `sessions`
    // (forward reference, same pattern) decides who the sender/parent is and applies the opt-in content
    // gate. See PtyHostEvents.onPromptMismatchUnmatched's own doc / SessionService.
    // handlePromptMismatchUnmatched's own doc.
    onPromptMismatchUnmatched: (sessionId, info) => sessions.handlePromptMismatchUnmatched(sessionId, info),
    // Card 2d8d2e42: a repeated-identical-call streak just reached the Nth repeat (or a subsequent
    // multiple) — `sessions` (forward reference, same pattern as onPasteLengthLoss above) decides how to
    // record the durable event + fail loud to the recipient AND the sender. See
    // PtyHostEvents.onRepeatedToolCall's own doc / SessionService.handleRepeatedToolCall's own doc.
    onRepeatedToolCall: (sessionId, info) => sessions.handleRepeatedToolCall(sessionId, info),
    // Card 2897acc4: a session's OS process survived a kill/exit Loom believed would end it — `sessions`
    // (forward reference, same pattern as its siblings above) records the durable `process_survived_kill`
    // event. See PtyHostEvents.onProcessSurvivedKill's own doc / SessionService.handleProcessSurvivedKill's
    // own doc.
    onProcessSurvivedKill: (sessionId, info) => sessions.handleProcessSurvivedKill(sessionId, info),
    // Card 5b97da80: ensureTrusted degraded to writing the ~/.claude.json trust flags without the
    // cross-process lock — `sessions` (same no-DB-in-PtyHost layering as onProcessSurvivedKill above)
    // records the durable event. See PtyHostEvents.onTrustLockDegraded's own doc /
    // SessionService.handleTrustLockDegraded's own doc.
    onTrustLockDegraded: (sessionId, info) => sessions.handleTrustLockDegraded(sessionId, info),
    // Card fedef6a0: a codex submit's confirm-or-retry ladder exhausted its retries with no busy-marker
    // sighting since the last Enter write — `sessions` (forward reference, same pattern as
    // onRepeatedToolCall above) decides how to record the durable event + fail loud to the recipient AND
    // the sender/manager. See PtyHostEvents.onCodexSubmitUnconfirmed's own doc /
    // SessionService.handleCodexSubmitUnconfirmed's own doc.
    onCodexSubmitUnconfirmed: (sessionId, info) => sessions.handleCodexSubmitUnconfirmed(sessionId, info),
    // Card 8eb004fb: the verify step of a screen-verified draft discard finished: its OWN audit row, sizes/cause only.
    onHumanDraftDiscardOutcome: (sessionId, info) => {
      try {
        db.appendEvent({
          id: randomUUID(), ts: new Date().toISOString(), managerSessionId: sessionId, kind: "human_draft_discarded",
          detail: { actor: "loom_verify", mode: "screen-verify", outcome: info.outcome, ...(info.cause ? { cause: info.cause } : {}) },
        });
      } catch { /* best-effort audit trail */ }
    },
    // Card 448f1b4a: a codex session's `live.bootReady` latch never fired within its bounded ceiling —
    // `sessions` (forward reference, same pattern as onCodexSubmitUnconfirmed above) decides how to record
    // the durable event + fail loud to the recipient AND the sender/manager. See
    // PtyHostEvents.onCodexBootStuck's own doc / SessionService.handleCodexBootStuck's own doc.
    onCodexBootStuck: (sessionId, info) => sessions.handleCodexBootStuck(sessionId, info),
    // Card 01160ae3: claude's analog of onCodexBootStuck above — dialogStuckTimer's one-shot fail-loud
    // ceiling, fired for an unattended-role spawn that never observed SessionStart. `sessions` decides
    // how to record the durable event + nudge the recipient AND its manager, mirroring the SAME two-
    // recipient shape as handleCodexBootStuck rather than inventing a new one. See
    // PtyHostEvents.onClaudeBootDialogStuck's own doc / SessionService.handleClaudeBootDialogStuck's own doc.
    onClaudeBootDialogStuck: (sessionId, info) => sessions.handleClaudeBootDialogStuck(sessionId, info),
    onHeldTurnStalled: (sessionId) => sessions.handleHeldTurnStalled(sessionId),
    onOwnerMessageAccepted: (sessionId) => sessions.handleOwnerMessageAccepted(sessionId),
    // Card b1da256d: the RESOLVE half — fired on the first hook of every Live incarnation (see
    // PtyHostEvents.onClaudeBootDialogResolved's own doc). `sessions` decides whether there's an unpaired
    // claude_boot_dialog_stuck to pair against; see SessionService.handleClaudeBootDialogResolved's own doc.
    onClaudeBootDialogResolved: (sessionId) => sessions.handleClaudeBootDialogResolved(sessionId),
    // An EXPLICIT modal-hold release (human REST / manager tool / Lead tool): `sessions` files the provenance event.
    onModalHoldReleased: (sessionId, info) => sessions.handleModalHoldReleased(sessionId, info),
    // Card 8c70e33c: an instruction file actually loaded — `sessions` (forward reference, same pattern as
    // onClaudeBootDialogResolved above) is the DB-holding implementer that appends the durable
    // `instructions_loaded` event. See PtyHostEvents.onInstructionsLoaded's own doc / docs/decisions/
    // 8c70e33c-instructions-loaded-audit-event.md / SessionService.handleInstructionsLoaded's own doc.
    onInstructionsLoaded: (sessionId, info) => sessions.handleInstructionsLoaded(sessionId, info),
    // Card b3412074: PermissionDenied/Notification/PreCompact/PostCompact/Interrupt hook records.
    onEngineHookEvent: (sessionId, info) => sessions.handleEngineHookEvent(sessionId, info),
    ...firstPromptHostEvents((): SessionService => sessions),
    // Card 015fdb23: a non-Loom-owned cwd skill carries allowed-tools/hooks frontmatter — `sessions`
    // records the durable event and, for role "assistant", pushes the louder owner-visible nudge. See
    // PtyHostEvents.onSkillPermissionFrontmatterWarning's own doc / SessionService.handleSkillPermissionFrontmatterWarning's own doc.
    onSkillPermissionFrontmatterWarning: (sessionId, info) => sessions.handleSkillPermissionFrontmatterWarning(sessionId, info),
    // Card b987f086: a codex spawn declared a capability (a stdio MCP server, or codescape) this harness
    // structurally cannot mount — `sessions` (forward reference, same pattern as onCodexBootStuck above)
    // decides how to record the durable event + fail loud to the recipient AND the sender/manager. See
    // PtyHostEvents.onCodexUnsupportedCapability's own doc / SessionService.handleCodexUnsupportedCapability's own doc.
    onCodexUnsupportedCapability: (sessionId, info) => sessions.handleCodexUnsupportedCapability(sessionId, info),
    // Card 7955458e, Code Review MAJOR fix: a SEPARATE signal from onCodexUnsupportedCapability above —
    // see PtyHostEvents.onCodexIsolationGapDisclosed's own doc for why these must never share a handler.
    onCodexIsolationGapDisclosed: (sessionId, info) => sessions.handleCodexIsolationGapDisclosed(sessionId, info),
    // §19c: persist the per-session park (resume-at + human lastError), arm the episode give-up
    // deadline (first cap sets it; re-caps keep it via COALESCE), AND record GLOBAL awareness (so
    // the Scheduler / worker_spawn won't fire into a known-limited account).
    //
    // Card dfef375f: the 2026-11-03 incident — 5 sessions cycling resume→StopFailure→park→resume on a
    // ~61-minute period for ~7.5h because a short hook-reported reset was trusted every time.
    // `handleRateLimitedCap` (orchestration/rate-limit-cap.ts) is the extracted, exported core — composes
    // the hook/poller cross-check, the loop breaker (CONSECUTIVE "quick" re-caps — those landing shortly
    // after this session's own last resume — escalate backoff and eventually bail, regardless of what
    // reset any source reports), the tripped-backoff-never-shortens-a-known-reset clamp, and GLOBAL
    // awareness. See docs/decisions/dfef375f-rate-limit-loop-breaker.md (round 2 for the current
    // mechanism; round 3 item 3 for why this is an exported function rather than an inline closure).
    onRateLimited: (sessionId, _until, detail) => {
      // RESOLVE-LIVE: re-derive the authoritative park (resume-at) + episode give-up deadline from the
      // daemon-global rate-limit knobs HERE, where db is in scope — so a PATCH to platform.rateLimit
      // takes effect with no restart. PtyHost is db-unaware by design (layering boundary); the `_until`
      // it passes is a module-default fallback we deliberately re-derive with the resolved config.
      const rl = resolveConfig(undefined, db.getPlatformConfig()).platform.rateLimit;
      handleRateLimitedCap({ db, pty, usageStatus }, sessionId, detail, rl);
    },
    // Card dfef375f round 4 item 2: fires once, synchronously, for EVERY fresh claude Live (spawn/resume/
    // fork/recycle) — see PtyHostEvents.onFreshLive's own doc for why this must clear the durable
    // "needs a human" bail marker here rather than relying on onExit's own clear (below) alone: a daemon
    // restart means the predecessor pty's onExit never ran at all.
    onFreshLive: (sessionId) => {
      db.setRateLimitBailedAt(sessionId, null);
    },
    // @decision ae410650 — seeds the fresh Live's hold from the durable park; a throwing read refuses the spawn.
    isRateLimitParkedAtStart: (sessionId) => db.isRateLimitParked(sessionId),
    // A hard stop fires no Stop hook, so clear busy on exit too — an exited pty is never busy.
    onExit: (sessionId, code, info) => {
      // Card cd390610: setProcessState/setBusy + clearing this recipient's own redrive-in-flight marks are
      // grouped into ONE SessionService entry point (onPtyExit) — see that method's own doc — so a test can
      // drive the real onExit-facing call rather than reaching into clearRedriveInFlightForExit directly.
      // node-pty's win32 ConPTY connect is deferred, so a launch failure (CreateProcess error, bad binary
      // path) arrives HERE as an exit with no pid ever reported (`info.spawnFailed`) instead of as a
      // synchronous createPty throw; onPtyExit records the same last-error and runs the same compensation
      // (e.g. the companion in-place recycle's restore) the synchronous reconcile path does.
      sessions.onPtyExit(sessionId, { spawnFailed: info.spawnFailed, code, spawnFailure: info.spawnFailure });
      // Read the exited row ONCE (null for non-DB shell terminals) — reused by the auto-archive
      // decision AND the transcript snapshot below. Best-effort: never disturb the exit path.
      let exited;
      try { exited = db.getSession(sessionId); } catch { /* never disturb the exit path */ }
      // Card 176bdb0c DoD-3 (fail-loud, diagnostic-only): a codex graceful stop is `intended` regardless
      // of its raw exit code (see PtyHost's own onExit — every consumer below branches on `intended`
      // alone), so a non-zero exit here was previously invisible past a console.log inside pty/host.ts.
      // This does NOT change archival/cleanup/success semantics (still governed by `intended` alone,
      // untouched) — it only surfaces a signal that a human/manager can actually see. Scoped to codex —
      // claude's own graceful stop discards its exit code identically and is deliberately NOT touched
      // here (out of scope for this card; a separate card if it's worth one).
      if (info.intended && code !== null && code !== 0 && exited?.harness === "codex") {
        console.warn(
          `[pty] codex ${sessionId} graceful stop exited non-zero (code=${code}, signal=${info.signal}, ` +
          `secondSigintSent=${info.codexStopDiag?.secondSigintSent}, msSinceSecondSigint=${info.codexStopDiag?.msSinceSecondSigint}) ` +
          `— see card 176bdb0c`,
        );
      }
      // Auto-archive on exit (card b37750a4): every STOPPED session leaves the live rail and surfaces
      // in Archive automatically — reuses the existing archived_at field (stamp = now); resume() clears
      // it to bring the session back. Per-session, no cascade (each worker auto-archives as it exits).
      // Recycled predecessors archive too: nothing requires a predecessor on the live rail (lineage
      // renders from the successor's gen; resume(allowSuperseded) / reparentWakes / Run-Replay all use
      // UNFILTERED getSession; crash-recovery + message-routing gate on hasSuccessor, not rail membership)
      // — so archiving them is consistent with "ALL stopped sessions in Archive". EXCEPTION: role==='run'
      // — Agent Run sessions are ephemeral (finalized + GC'd via onRunSessionExit) and must never clutter
      // the project Archive tab; a null row (non-DB shell terminal) is skipped too.
      // ORPHANED-FLEET GUARD (card 6cd3ce9e): routed through SessionService.archiveOnExit rather than a
      // bare db.archiveSession — a manager/platform that still owns ≥1 LIVE worker/child session at exit
      // is NOT archived (it would silently strand that fleet off every rail/god's-eye list); every other
      // case archives exactly as before. See that method's doc for the full reasoning.
      if (exited && exited.role !== "run") sessions.archiveOnExit(exited);
      // @decision f349f5cb — unlink a recycle successor's stray `recycled_from` on an async post-spawn
      // death too (the synchronous pre-spawn-throw catches never observe this); see the method's own doc.
      try { if (exited) sessions.reconcileNeverStartedRecycleSuccessor(exited.id, info.intended); } catch { /* never disturb the exit path */ }
      // AUTO-DRAIN the cap-queue (card 81b7e346): the DEFAULT slot-free trigger — covers manual
      // worker_stop, confirmWorkerMerge's own hard-stop of the merged worker, and a crash/kill. The
      // no-commit auto-retire, sibling-retirement, and finalizeMerge paths retire a worker's DB row
      // SYNCHRONOUSLY ahead of their own (possibly deferred) pty.stop, so they each call
      // maybeDrainCapQueue directly rather than waiting for this hook; a redundant second call from here
      // once their pty actually exits is harmless (idempotent — the queue is either already drained or
      // still genuinely has room). Held automatically while a worker's slot swap is in progress under this
      // worker's manager (see capDrainHolds' doc) — the swap drains it itself once settled.
      // Best-effort + never blocks the exit path: fire-and-forget.
      if (exited && exited.role === "worker" && exited.parentSessionId) void sessions.maybeDrainCapQueue(exited.parentSessionId);
      // Disarm a leaked companion heartbeat/reminder timer on exit (fix 9227335b): an enabled companion's
      // config row survives the pty death (see companion/revive.ts), so a plain reconcile() would no-op —
      // onSessionExit bypasses that diff and tears down THIS session's live gateway/heartbeat/reminders
      // directly, same as index.ts→orchMcp's forward-reference pattern below (companionController is
      // constructed later in this function, but only ever invoked here at runtime). A no-op for any
      // non-companion session (nothing live to tear down). Best-effort: never disturb the exit path.
      try { void companionController.onSessionExit(sessionId); } catch { /* never disturb the exit path */ }
      // Clear any rate-limit park on EXIT: an exited session can never auto-resume, so a lingering
      // rate_limited_until (whose timestamp is still in the future) would keep showing RATE-LIMITED in
      // the Attention queue for hours after the session is gone. Clears ONLY the two park columns
      // (lastError is preserved — a crash-loop banner etc. must survive). Idempotent + cheap.
      db.clearRateLimit(sessionId);
      // Card dfef375f round 2: also clear the loop-breaker's own counters on exit — a RESUME on this
      // SAME session id (a crash-recovery resume, or `resume()` on an exited row) must start a fresh
      // episode, never inherit a stale, already-elevated re-cap streak from the episode that just ended.
      db.clearRateLimitLoopBreakerState(sessionId);
      // Card dfef375f round 3 item 1: also clear the durable bailed marker on exit — mirrors the
      // rate_limited_until rationale above: an exited session can never auto-resume, so a lingering
      // rate_limit_bailed_at would keep this (now-dead) row's Clear-and-retry affordance showing forever.
      db.setRateLimitBailedAt(sessionId, null);
      // Crash-recovery trigger: record a durable `session_died` event IFF this was an UNEXPECTED death
      // (`intended === false` — no pty.stop() was issued) of a resumable coordination/work session, so the
      // CrashRecoveryWatcher can bounded-auto-resume it. An intended stop records nothing (untouched); a
      // whole-daemon restart/crash never reaches here at all. Best-effort: never disturb the exit path.
      try { recordUnexpectedExit(db, sessionId, info.intended); } catch { /* never disturb the exit path */ }
      // Auto-snapshot the engine transcript on exit, while the JSONL still exists — so an archived
      // session keeps a readable transcript even after Claude later prunes the original (a session
      // goes 'dead' BECAUSE its JSONL was deleted). Best-effort: snapshotTranscript never throws.
      // The return value used to be discarded outright — a failed snapshot then stamped archivedAt
      // (below, via archiveOnExit) with NO signal anywhere that it happened, which is why nobody could
      // ever measure how often it occurs (card 0138c09b). Readers now fall back to the raw JSONL when
      // the snapshot is missing, so this log is purely OBSERVABILITY, not a correctness fix on its own.
      try {
        if (exited?.engineSessionId) {
          const snapshotted = snapshotTranscript(exited.cwd, exited.engineSessionId, exited.projectId, exited.id, exited.harness);
          if (!snapshotted) console.warn(`[transcript] on-exit snapshot failed for session ${exited.id} (project ${exited.projectId}) — falling back to the raw engine transcript on read`);
        }
      } catch { /* never disturb the exit path */ }
      // Agent Runs R2: finalize the run row + GC its disposable snapshot cwd (the pty is now gone, so
      // its handles are released). Runs the SAME teardown whether the run completed via submit_result or
      // the session died first (→ failed). Best-effort: a throw here must not disturb the exit path.
      try { if (exited?.role === "run") sessions.onRunSessionExit(sessionId); } catch { /* never disturb the exit path */ }
      // Exited-without-report guard (board card 84151b99): a worker that UNEXPECTEDLY exited (intended
      // === false) before ever calling worker_report leaves its task in_progress with no signal up — the
      // idle nudge only fires on a busy→false edge, which a fast exit can outrun. Surface a DISTINCT
      // worker_exited_without_report event + nudge to the manager so it isn't left with a silent idle.
      // Best-effort: never disturb the exit path.
      try { if (exited?.role === "worker") sessions.notifyManagerOfExitedWorker(sessionId, info.intended); } catch { /* never disturb the exit path */ }
      // Session usage telemetry (epic c9924bcd, card B): take a FINAL delta sample on exit so the tail of
      // this session's billed usage isn't lost (the periodic tick may have missed the last segment). The
      // sampler skips run / no-transcript sessions itself. Best-effort: never disturb the exit path.
      try { if (exited) void usageSampler.onSessionExit(exited).catch(() => { /* async best-effort */ }); } catch { /* never disturb the exit path */ }
      // Mid-turn context sampler (card c5b234aa): drop this session's incremental-reader cache — it never
      // ticks again once exited. Forward ref, same pattern as `usageSampler` above (and `sessions`/`orchMcp`).
      try { midTurnContextSampler.onSessionExit(sessionId); } catch { /* never disturb the exit path */ }
      mcp.dispose(sessionId); orchMcp.dispose(sessionId); platformMcp.dispose(sessionId); userAuditMcp.dispose(sessionId); setupMcp.dispose(sessionId); runMcp.dispose(sessionId);
    },
  }, {
    busyStaleMs: timeouts.busyStaleMs, coalesceAgentMessages: resolved.platform.coalesceAgentMessages, // BOOT-BOUND: from resolved platform config
    // Agent-tooling P4: give PtyHost READ access to the owner-added capability catalog + the P1 secret
    // store WITHOUT handing it a live db reference (layering boundary — PtyHost stays db-unaware, like
    // the rate-limit callback above). A failed decrypt (corrupt/wrong key) degrades to "no secret" rather
    // than throwing into the spawn hot path — the capability just spawns without its credential.
    getCapabilityCatalog: () => db.listCapabilityDefs(),
    getSessionMailAccess: (sid) => db.getSession(sid)?.mailAccess ?? null,
    getSessionRestrictedTools: (sid) => db.getSession(sid)?.restrictedTools === true,
    getSessionRemoteControl: (sid) => db.getSession(sid)?.remoteControl ?? null,
    // Card f2abce7e: fail-closed project scope check BEFORE decrypting — a project-scoped connection
    // resolves ONLY when this spawn's own projectId matches (null on the connection = global, unchanged
    // from today). A cross-project grant (a reused Profile, an owner misconfiguration) silently gets no
    // secret, exactly like an unresolvable/revoked connection. Card 34ea225d: the composition itself is
    // `connections/store.ts`'s `resolveScopedConnectionSecret` — a single tested owner shared with the test.
    resolveConnectionSecret: (connectionId: string, projectId?: string) => resolveScopedConnectionSecret(db, connectionId, projectId),
    // Card 8dc5ebb9: DB-first host-tool integration paths — read LIVE per-spawn (like the capability
    // catalog above), never boot-bound, so a Settings change reaches the very next new session.
    getIntegrationPaths: () => ({ codescape: resolveCodescapeIntegrationPath(db.getPlatformConfig()) }),
    // Card 088afc94 (P4 wiring): read access to the codescape supervisor's live port + its bound
    // resolveProjectId (cache-then-manifest), for buildMcpServers to resolve a per-session
    // streamable-HTTP MCP mount. `codescapeSupervisor` is declared BELOW this constructor call — safe
    // because this closure only runs at spawn time (well after boot has finished assigning it), the SAME
    // forward-reference pattern `onExit`/`orchMcp` already use just above. Defaults (no opt) to
    // `{port:null, resolveProjectId:()=>null}` — every existing hermetic PtyHost test that doesn't wire
    // this stays byte-identical (a null port clean-skips the mount).
    getCodescapeSupervisorState: () => ({ port: codescapeSupervisor.getPort(), resolveProjectId: (repoPath: string) => codescapeSupervisor.resolveProjectId(repoPath) }),
    // Card d78f8217: read access to every OTHER live project's {id, repoPath}, for a worker spawn's
    // PROJECT-SCOPED transcript-root deny (see withTranscriptRootDenyForSpawn's own doc). Read LIVE
    // per-spawn (like getIntegrationPaths above), never boot-bound — a project created/archived after
    // boot is reflected on the very next worker spawn. `listAllProjects()` (not `listProjects()`) so the
    // reserved Platform/Setup homes are denied too, same inclusive posture as `mcp/tasks.ts`'s own
    // other-projects lookup.
    getOtherProjects: (projectId: string) => db.listAllProjects().filter((p) => p.id !== projectId).map((p) => ({ id: p.id, repoPath: p.repoPath })),
    // Card 00a999e8 (round 3, Code Review): read LIVE per-spawn (like getOtherProjects above) access to
    // the reserved "Loom Platform" project's CURRENT bound roots, so LOOM_HOME_INSTRUCTION_WRITE_DENY_
    // REGISTRY also covers a REBOUND home, at each entry's own real root (loom-home-deny.ts picks
    // per-entry via `platformRoot`). `repoPaths` is a SET, not one path: `project.repoPath` (what a FRESH
    // spawn will use) UNIONED with the `cwd` of every non-archived, non-dead platform-role session of the
    // project (`db.listSessionCwdsForProjectRole`) — a Lead session's `cwd` is pinned at spawn/recycle and
    // never re-derived from the project row, so an in-flight lineage can keep reading an OLDER repoPath
    // after a rebind moves the project's own repoPath forward; both readers must stay denied. `vaultPath`
    // stays single-valued (the resume doc is always resolved fresh against the project's CURRENT
    // vaultPath). When the Platform project was never seeded (LOOM_DEV off), resolves to `{repoPaths: [],
    // vaultPath: null}`, which loom-home-deny.ts treats as a no-op for every entry — unchanged from before
    // this field existed.
    getPlatformHomePaths: () => getPlatformHomePaths(db),
    // Card c8f855e1: advisory [loom:prompt-stale] banner on a fresh kickoff that claims "new project / empty board".
    decorateStartupPrompt: ({ projectId, role, prompt }) =>
      composePromptStaleBanner(prompt, { role, countBoardCards: () => db.countTasks(projectId) }),
    // Card 82b22817: read-and-decrypt access to this project's answered `type:"credential"` secrets,
    // for merging into a spawn's env — read LIVE per-spawn (like every callback above), never boot-bound,
    // so a freshly-answered credential reaches the very next spawn/resume with no daemon restart.
    resolveCredentialSessionEnv: (projectId: string) => resolveCredentialSessionEnv(db, projectId),
    // Card 5eace211: read LIVE per-spawn (like every callback above) so a project rename reaches the
    // project work dir's marker file on the very next spawn, with no daemon restart.
    resolveProjectName: (projectId: string) => db.getProject(projectId)?.name,
    // Card 2ef54430: the codex model-provider endpoint pinned on the session ROW (a connection reference,
    // never a secret), read LIVE per-spawn so resume/recycle successors see the row's pin.
    getCodexProvider: (sessionId: string) => db.getSession(sessionId)?.codexProvider,
    // @decision 84337c29 — the session's OWN repo (per repoKey), resolved to the daemon-known main root; unresolvable => undefined => a worktree cwd fails closed.
    getTrustedMainRoot: (sessionId: string) => trustedMainRootForSession(db, sessionId),
    // Card 2ef54430: spawn-time re-check of the URL-host == Connection-host rule (see PtyHost.applyCodexProvider).
    getConnectionForBinding: (connectionId: string) => db.getConnection(connectionId),
    // @decision 9d73e537 — keyed on CURRENT processState (live/starting), never resumability: the
    // resumability-keyed version under-pruned the common exited-but-resumable case, and DB process_state
    // (not PtyHost's own live/liveCodex maps) is the reliable source for a sibling mid-spawn.
    isSessionLive: (sessionId: string) => {
      const row = db.getSession(sessionId);
      return row != null && (row.processState === "live" || row.processState === "starting");
    },
  });

  const control = new OrchestrationControl(); // §17a safety rails (pause/kill); SessionService loads the stored pauses
  // Codescape fleet-daemon wiring (epic `369dde3c`), card C1 — FOUNDATION. Constructed unconditionally
  // (byte-identical-when-disabled: the constructor spawns nothing) so SessionService always has a handle
  // to inject for C2/C3; `.start()` below is the only call that actually does anything, and it no-ops
  // under isCodescapeSupervisorEnabled() === false (the default for every loomctl user).
  // Card ba22005b: `getMemoryCeilingMb` is a closure, not a frozen number — it re-reads the live platform
  // config on every sample tick, so a human's `PATCH /api/platform/config` takes effect without a daemon
  // restart. `onMemoryCeilingRecycle` files the durable `code_graph_memory_recycled` audit event (named
  // without "codescape" — see that kind's own doc in shared/src/types.ts for why) — never throws past
  // the supervisor (a logging/DB fault must not prevent the kill it's reporting on).
  const codescapeSupervisor = new CodescapeSupervisor({
    getMemoryCeilingMb: () => resolveCodescapeMemoryCeilingMb(db.getPlatformConfig(), os.totalmem()),
    onMemoryCeilingRecycle: (detail) => {
      try {
        db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "code_graph_memory_recycled", detail });
      } catch (err) {
        console.error(`[codescape] failed to file code_graph_memory_recycled event — swallowed: ${(err as Error)?.message ?? String(err)}`);
      }
    },
    // Card ba22005b CR follow-up: the paired "backstop tripped" audit event — see that kind's own doc.
    onMemoryRecycleSuspended: (detail) => {
      try {
        db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "", kind: "code_graph_memory_recycle_suspended", detail });
      } catch (err) {
        console.error(`[codescape] failed to file code_graph_memory_recycle_suspended event — swallowed: ${(err as Error)?.message ?? String(err)}`);
      }
    },
  });
  // BOOT-BOUND: thread the resolved git-op / provision timeouts into the bounded-git + provision seams
  // at SessionService's call-sites (worktree create/remove/branch-delete/merge-detect during boot-reconcile).
  const sessions = new SessionService(db, pty, control, { gitOpMs: timeouts.gitOpMs, provisionMs: timeouts.provisionMs, runTimeoutMs: timeouts.runMs, codescape: codescapeSupervisor });
  for (const p of control.standingPauses()) {
    console.log(`[boot] ORCHESTRATION PAUSED (${p.scope === "global" ? "every project" : `manager ${p.scope}`}, since ${p.since ?? "an unknown time"}${p.unreadable ? ", the stored pause was unreadable" : ""}): no worker is started. Lift it ${p.scope === "global" ? "with Resume in the web app" : `the way it was set: POST /api/orchestration/resume {"scope":"${p.scope}"}, which needs the daemon's own secret`}.`);
  }
  // Self-host restart recovery: a manager's `daemon_restart` left an intent naming the sessions to
  // bring back. Read it BEFORE the reconcile so the WHOLE fleet's worktrees are PROTECTED from pass-B GC
  // (recoverStaleSessions just marked every prior-run session 'exited', which would otherwise prune a
  // worktree we need to resume into). protectedIdsFromIntent spans the entire captured fleet across all
  // projects (P1 17df54c5) and tolerates an OLD-format intent (degrades to the requester + its workers).
  // The actual resume happens after the server is listening (its ptys need the MCP endpoints up). null
  // on a normal boot.
  const restartIntent = readRestartIntent();
  // Card 96c8bd32: before anything can resume (a companion revive, REST, a tick), so no carried kickoff reads as lost.
  if (restartIntent) sessions.adoptRestartIntent(restartIntent);
  // Consume-on-read, ONCE per boot, unconditionally (card be79aea2) — regardless of which branch below
  // ends up using it, so a clean-stop marker can never survive past the boot it was written for and get
  // misread as "clean" by a LATER, genuine crash that happens to leave no marker of its own.
  const shutdownMarker = readAndClearShutdownMarker();
  const protectedSessionIds = restartIntent ? protectedIdsFromIntent(restartIntent) : new Set<string>();
  // Card 5643ce01: kick off the crash-recovery NUL-filled-file scan NOW — the earliest point both
  // `restartIntent` and `shutdownMarker` (which decide whether a crash-shaped recovery will run at all) are
  // known, and after `crashOrphanedWorkers` was derived — so it overlaps the remaining boot instead of
  // adding to it. Never rejects, hard-bounded (nul-scan-boot.ts); awaited at the recovery call below.
  const nulScanPromise = !restartIntent && !shutdownMarker && crashOrphanedWorkers.length > 0
    ? startNulFilledScan(crashOrphanedWorkers, { getWorktreePath: (id) => db.getSession(id)?.worktreePath })
    : undefined;
  // Crash-orphaned-worker recovery (card 9fc41af5): fold the derived candidates' worker + manager ids
  // into the SAME protected set, for the SAME reason (pass-B GC must not reclaim a worktree we're about
  // to resume into). Harmless no-op overlap on the exit-75 path (those ids are already covered by
  // protectedIdsFromIntent above); the only NEW behavior is on a genuine crash, where restartIntent is
  // null and this is the ONLY protection these workers get.
  for (const c of crashOrphanedWorkers) { protectedSessionIds.add(c.workerSessionId); protectedSessionIds.add(c.managerSessionId); }
  // @decision 35564f3c — before listen: a kill-all can arrive before the boot resume below runs.
  sessions.expectBootResume(protectedSessionIds);
  // Card 5439b7d2: ALSO fold in every session fleet-wide that's currently crash-recovery ELIGIBLE per the
  // ONGOING watchdog's own predicate — not just this boot's own crash victims (crashOrphanedWorkers above).
  // A session whose pty died unexpectedly on a PRIOR, otherwise-healthy daemon instance (already `exited`,
  // an unresolved `session_died`/`worker_report_undelivered` trigger) is invisible to
  // `deriveCrashOrphanedWorkers` (scoped to rows THIS boot's `recoverStaleSessions()` just flipped), yet
  // the watchdog (armed below, `crashRecoveryWatcher.start()`) will still try to resume it on its own next
  // tick — see docs/decisions/5439b7d2-*.md. Read-only; never resumes/mutates anything itself. Best-effort:
  // a throw here must never abort boot reconcile — fall back to the protected set as derived above.
  // A standing pause only delays the watchdog, so it does not drop a worktree from the protected set.
  try {
    for (const id of listCrashRecoveryEligibleSessionIds(db, control, { ignorePause: true })) protectedSessionIds.add(id);
  } catch (err) {
    console.warn(`[boot] crash-recovery-eligible worktree protection scan failed (continuing with today's protected set): ${(err as Error).message}`);
  }
  // Agent Runs R2: fail any run interrupted by a crash/restart (runs are ephemeral and do NOT resume) and
  // sweep orphaned run-snapshot dirs. Pure DB + fs, best-effort — never gate boot. recoverStaleSessions
  // already marked each interrupted run's `run` session exited, so this only finalizes the run rows.
  try {
    const runs = sessions.reconcileRunsOnBoot();
    if (runs.failed > 0) console.log(`[boot] failed ${runs.failed} interrupted run(s) (ephemeral — no resume) + swept run snapshots`);
  } catch (err) {
    console.warn(`[boot] run reconcile failed (continuing boot): ${(err as Error).message}`);
  }
  // Card 92be634e: no merge/batch gate op survives a restart, so any reduced-gate --only-file= overflow
  // selection still on disk at boot (owning op's onSettle cleanup never ran — a crash mid-gate) is
  // unconditionally stale. Its OWN try block, independent of the run-reconcile try immediately above —
  // a throw there must never skip this unrelated sweep (same reasoning as every other sweep in this file
  // having its own try, e.g. the codex-rollout-archive sweep right below).
  try {
    const onlyFilesSwept = sweepStaleGateOnlyFiles();
    if (onlyFilesSwept > 0) console.log(`[boot] gate-only-file sweep: removed ${onlyFilesSwept} stale .only.txt file(s)`);
  } catch (err) {
    console.warn(`[boot] gate-only-file sweep failed: ${(err as Error).message}`);
  }
  // Card b8124a1f: bound the otherwise-unbounded ~/.codex/sessions corpus — archive-not-delete, best-
  // effort, boot-only (mirrors sweepUnresumableScratchDirs's own posture). Pure fs stat/rename over a
  // bounded YYYY/MM/DD tree walk, never a hot path. See pty/codex-rollout-archive.ts's own header doc
  // for why this never needs a DB/resumability check before moving a file.
  try {
    const archived = archiveOldCodexRollouts();
    if (archived.archived.length > 0) console.log(`[boot] archived ${archived.archived.length} old codex rollout(s) out of ~/.codex/sessions`);
    if (archived.failed.length > 0) console.warn(`[boot] failed to archive ${archived.failed.length} codex rollout(s) (left in place)`);
  } catch (err) {
    console.warn(`[boot] codex rollout archive sweep failed (continuing boot): ${(err as Error).message}`);
  }
  // WakeService (the `wake_me` primitive) needs SessionService.resume (auto-resume on fire), so it
  // comes after sessions. Always on — recovery/continuation, not autonomy-gated (like the rate-limit
  // watcher). BOOT-BOUND cadence from the resolved platform config (LOOM_WAKE_INTERVAL_MS env is read,
  // floor-clamped, inside resolveConfig; default 60s).
  const wakeIntervalMs = watchers.wakeMs;
  const wakes = new WakeService({
    db, pty, resume: (id) => sessions.resumeForWake(id), intervalMs: wakeIntervalMs,
    // Card 61a012ce: durable fire dispatch — see WakeServiceDeps.enqueueDurable's own doc.
    enqueueDurable: (id, text, ctx) => sessions.enqueueSystemNudge(id, text, ctx),
    // Card 90b9e904: MCP-seen-gated dispatch — see WakeServiceDeps.enqueueDurableNudge's own doc.
    enqueueDurableNudge: (id, role, text, taskId, opts) => sessions.enqueueDurableNudge(id, role, text, taskId, opts),
  });
  // The task MCP hosts the universal wake tools, so it takes the WakeService.
  const mcp = new TaskMcpRouter(db, wakes);
  // PollService (local poll-job triggers, agent-tooling epic P3) — ALWAYS ON like WakeService: with zero
  // poll_jobs rows every tick is a no-op, so this is byte-identical to today until a human creates one
  // over the (human-only) REST surface. `request` calls the EXISTING P2 authenticated_request path
  // directly (server-side, never through the MCP layer — there is no agent turn here); the guard is the
  // SAME resolved connections config the MCP tool itself reads. `spawn` reuses `startNew`'s existing
  // profile-resolution — the poll job's target agent's OWN profile decides its role, nothing hardcoded.
  const pollIntervalMs = watchers.pollMs;
  const polls = new PollService({
    db, pty, control,
    request: (job) => performAuthenticatedRequest(
      { db },
      [job.connectionId],
      resolveConfig(undefined, db.getPlatformConfig()).platform.connections,
      { connection: job.connectionId, path: job.path, method: job.method },
    ),
    resume: (id) => sessions.resume(id),
    // Card af165ec7: resolve/redirect a stale wake target to its live superseding manager — see
    // PollServiceDeps.resolveWakeTarget's own doc.
    resolveWakeTarget: (id) => sessions.resolveWakeDeliveryTarget(id),
    // Card bba7a8ec: the awaiting caller lets us pre-read deploy staleness (manager-profile agents only) off the loop.
    spawn: (agentId, kickoffPrompt, opts) => sessions.startNewWithPrefetch(agentId, { kickoffPrompt, beforeStart: opts?.beforeStart }),
    intervalMs: pollIntervalMs,
    // Card 61a012ce: durable fire dispatch — see PollServiceDeps.enqueueDurable's own doc.
    enqueueDurable: (id, text, ctx) => sessions.enqueueSystemNudge(id, text, ctx),
    // Card 90b9e904: MCP-seen-gated dispatch — see PollServiceDeps.enqueueDurableNudge's own doc.
    enqueueDurableNudge: (id, role, text, taskId, opts) => sessions.enqueueDurableNudge(id, role, text, taskId, opts),
  });
  // EventTriggerService (local event triggers, Loom Event Triggers subsystem T2) — ALWAYS ON like
  // PollService: with zero event_triggers rows every tick is a no-op, byte-identical to today until a
  // human creates one over the (human-only) REST surface. Reacts to the INTERNAL orchestration_events bus
  // (never an outbound fetch) via each trigger's own watermark cursor; `spawn` reuses the SAME
  // startNew-based profile resolution as PollService's spawn path.
  const eventTriggers = new EventTriggerService({
    db, pty, control,
    resume: (id) => sessions.resume(id),
    // Card af165ec7: resolve/redirect a stale wake target to its live superseding manager — see
    // EventTriggerServiceDeps.resolveWakeTarget's own doc.
    resolveWakeTarget: (id) => sessions.resolveWakeDeliveryTarget(id),
    // Card bba7a8ec: the awaiting caller lets us pre-read deploy staleness (manager-profile agents only) off the loop.
    spawn: (agentId, kickoffPrompt, opts) => sessions.startNewWithPrefetch(agentId, { kickoffPrompt, beforeStart: opts?.beforeStart }),
    // Card 90b9e904: MCP-seen-gated + durable dispatch — see EventTriggerServiceDeps.enqueueDurableNudge's own doc.
    enqueueDurableNudge: (id, role, text, taskId, opts) => sessions.enqueueDurableNudge(id, role, text, taskId, opts),
  });
  // Loom Companion (multi-companion runtime): ONE OR MORE chat-native companions, each a live `claude` PTY
  // session, served by the ChatGateway subsystem (registry of channel adapters + inbound routing + outbound
  // deliverReply) — one gateway per enabled companion config. OFF by default — no gateway is constructed
  // unless at least one companion config is enabled (LOOM_COMPANION_BOT_TOKEN + the allowlisted chat id +
  // the bound session id, or a REST-provisioned row), so a normal daemon is byte-identical. Built here (so
  // orchMcp can route each companion's chat_reply through deliverReply); the long-poll adapters are started
  // after `listen` below. INBOUND submits a turn via the EXISTING pty.enqueueStdin primitive (busy-gating /
  // composer-defer / FIFO coalesce / rate-limit park all reused) as a 'system' source.
  // The FULL enabled-config SET is built from the DURABLE companion_config DB rows (token decrypted via the
  // envelope helper), with LOOM_COMPANION_* env as the BOOTSTRAP/override: env, when set, seeds/overrides
  // its DB row (token encrypted) AND lays the app_meta home target if unset, BEFORE this resolve returns —
  // so env wins for its own session, a REST-configured companion with no env still boots, and no env + no
  // enabled row ⇒ [] ⇒ every path below is byte-identical to an unconfigured daemon (default-OFF).
  const companionCfgs = resolveAllCompanionConfigs(db, process.env);
  // The mutable chat_reply gate the OrchestrationMcpRouter reads per MCP request. companionSessionIds is
  // SEEDED from the boot set (so every configured companion's bound session gets chat_reply immediately) and
  // then kept in sync live by the controller as each companion starts/stops (a REST enable/disable takes
  // effect with no restart, and never touches any OTHER companion's membership). deliverReply routes THROUGH
  // the controller so it always dispatches to THAT session's own CURRENT gateway (stable across a
  // token-change adapter rebuild — never a stale closure, never cross-wired to a different companion).
  const companionHooks: CompanionReplyHooks = {
    companionSessionIds: new Set(companionCfgs.map((c) => c.sessionId)),
    deliverReply: (sid, text, voice) => companionController.deliverReply(sid, text, voice),
    deliverMedia: (sid, filePath) => companionController.deliverMedia(sid, filePath),
    // reminder_create's route capture (mirrors wake_me's schedule-time getActiveTurnOrigin read).
    getActiveTurnOrigin: (sid) => pty.getActiveTurnOrigin(sid),
    // ARM-ON-CREATE: reminder_create/cancel drive a reconcile SCOPED to the reminder's own bound session, so
    // a reminder CRUD write's rearmReminders (controller.ts) picks up the new/removed row with no restart —
    // and without perturbing any OTHER live companion's reminder watcher.
    rearmReminders: (sid) => companionController.reconcile(sid),
  };
  // The IN-APP channel (default companion transport): a STABLE transport hub, constructed ALWAYS (even when
  // the companion is OFF at boot) so the /ws/companion route + every built gateway share ONE client registry
  // that survives a gateway rebuild. Default-OFF byte-identical: with no in-app binding + no attached web
  // client it is inert (its adapter is registered but never hit; the WS route accepts but delivers nothing).
  // The injected recorder (bug 0f01f234) persists every OUTBOUND in-app reply to the durable chat-history
  // store, symmetric with the inbound record in companion/controller.ts's handleInAppInbound.
  const inAppChannel = new InAppChannel({
    record: (sessionId, author, text, proactive, viaVoice) => {
      db.insertCompanionMessage({
        id: randomUUID(), sessionId, channel: IN_APP_CHANNEL, chatId: sessionId, author, text,
        createdAt: new Date().toISOString(), proactive, viaVoice,
      });
    },
  });
  // Local STT transcriber (Companion Voice epic, VOICE-P2) — built ALWAYS (even when the companion is OFF
  // at boot), stable across a gateway rebuild, exactly like inAppChannel/originResolver below. Constructing
  // it does NO provisioning work itself (lazy, memoized — see companion/stt.ts); pre-warm it now IFF the
  // companion is configured at boot, so a real deployment's first voice note usually finds the venv warm.
  const sttInterpreterPath = resolvePrewarmInterpreterPath(db.listAllProjects());
  // Opt-in gate (owner-directed 2026-07-06, default OFF): companion voice provisioning (faster-whisper +
  // kokoro-onnx, ~700MB combined) no longer fires automatically just because a companion is configured —
  // the owner flips `platform.companionVoiceEnabled` on in Settings. Read ONCE here off the ALREADY-resolved
  // boot config (line ~171 above), like `coalesceAgentMessages` — a toggle takes effect on the next restart.
  const companionVoiceEnabled = resolved.platform.companionVoiceEnabled;
  const sttTranscriber = createFasterWhisperTranscriber(sttInterpreterPath, companionVoiceEnabled);
  // Local TTS synthesizer (Companion Voice epic, VOICE-P3) — same shape as sttTranscriber above: built
  // ALWAYS, stable across a gateway rebuild, no provisioning work at construction time (lazy, memoized —
  // see companion/tts.ts). The shared venv is ONE per machine, so the SAME interpreter path applies.
  const ttsSynthesizer = createKokoroSynthesizer(sttInterpreterPath, companionVoiceEnabled);
  if (shouldPrewarmCompanionVoice(companionCfgs.length > 0, companionVoiceEnabled)) {
    console.log("[boot] pre-warming the faster-whisper venv (the companion is configured + voice is enabled)");
    prewarmStt(sttInterpreterPath);
    console.log("[boot] pre-warming the kokoro-onnx venv (the companion is configured + voice is enabled)");
    prewarmTts(sttInterpreterPath);
  }
  // The hot-lifecycle controller (multi-companion runtime): owns ONE live ChatGateway (Telegram long-poll) +
  // ONE proactive heartbeat + ONE reminder watcher PER ENABLED companion config, and drives ALL of them from
  // the human-only REST config writes with NO daemon restart. Constructed ALWAYS — even when no companion is
  // enabled at boot — so a REST enable can start one live. Default-OFF stays byte-identical: with
  // companionCfgs empty it builds no gateway, arms no heartbeat, and leaves companionSessionIds empty
  // (chat_reply never registers for anyone) — every path below is unchanged.
  const companionController = new CompanionController({
    db,
    // INBOUND submit carries the originating {channel, chatId} route as the pty turn's route (5th arg), so
    // the agent's chat_reply resolves back to that exact chat (multi-channel reply routing). kind:"agent" —
    // a companion inbound is a human's own chat message; it must land as its own turn.
    // Wrapped with the self-heal in companion/revive.ts (bug 4cc7826d): one auto-resume-then-retry when the
    // bound session died AFTER boot, strictly after chat-gateway's allowlist + sender-authz gates run.
    submitTurn: withCompanionSelfHeal(
      (sid, text, route, ownerText, senderId) => pty.enqueueStdin(sid, text, "system", undefined, route, "agent", undefined, ownerText, undefined, senderId),
      { resume: (sid) => { sessions.resume(sid); }, transition: { holdIfInFlight: (sid, replay) => sessions.holdInboundDuringCompanionTransition(sid, replay) } },
    ),
    pty,
    hooks: companionHooks,
    env: process.env,
    inApp: inAppChannel,
    // Per-turn ORIGIN resolver: chat_reply delivers to the in-flight turn's originating route (pinned in the
    // pty when the turn was formed). The SOLE reply-target source — no binding/home guessing, no cross-wire.
    originResolver: (sid) => pty.getActiveTurnOrigin(sid),
    // Per-turn PROACTIVE resolver (proactive event-line producer): whether the in-flight turn was a
    // daemon-driven heartbeat/reminder/attention-push submit — mirrors originResolver exactly. deliverReply
    // reads this to tag the outbound frame + persisted history row for the web chat's amber event line.
    proactiveResolver: (sid) => pty.getActiveTurnIsProactive(sid),
    // Companion Trust Window close hook (Framework Card 0): a re-pair (dm-bind / group-sender) or "/lock"
    // revokes every window the session holds. orchMcp is constructed below this block, so this closes over
    // the `let` it's assigned to — safe: neither fires until a real inbound/command lands, well after boot.
    closeTrustWindow: (sid) => orchMcp.closeCompanionTrustWindow(sid),
    transcribe: sttTranscriber,
    synthesize: ttsSynthesizer,
    // PERSONA reinject (companion-persona-after-clear card, generalized by the standalone "/refresh" command
    // to a live, non-destructive upgrade path): composes THIS session's fresh-spawn-equivalent startup prompt
    // (base brief + name + memory recall — re-read from the agent's CURRENT row, so an edited persona/prompt
    // is picked up) and enqueues it via a RAW pty.enqueueStdin — deliberately bypassing submitTurn/
    // handleInbound so it is never recorded to chat history and never pushed to a live web viewer
    // (source:"system", kind defaults "warning" — mirrors the resume-half memory-recall reinject at
    // sessions/service.ts). No prompt (session gone / no longer assistant) ⇒ no enqueue. Returns whether a
    // prompt was actually composed+enqueued, so "/new" and "/refresh" can both report an accurate outcome.
    reinjectPersona: withCompanionTransitionHeldReinject((sid) => {
      const prompt = sessions.composeCompanionReinjectPrompt(sid);
      // Card 78a16dc5: `kind` defaults "warning", and enqueueStdin's shape guard now requires a
      // "warning"-kind entry to start with its own `[loom:*]` tag — the composed prompt itself starts
      // with the persona brief text, not a tag, so it must be prefixed here or the guard would drop
      // every real reinject as malformed.
      if (prompt) pty.enqueueStdin(sid, `[loom:persona-reinject] ${prompt}`, "system");
      return !!prompt;
    }, { holdIfInFlight: (sid, replay) => sessions.holdInboundDuringCompanionTransition(sid, replay) }),
    // CONVERSATION-PRESERVING respawn (Companion Capability & Permission-Lever Framework §6): re-resolve +
    // re-pin the companion's CURRENT profile-driven capability surface, then stop+`--resume` the OS process
    // so a newly-granted tool-bearing lever reaches an already-running companion without losing its
    // conversation thread. Human/REST-triggered only (POST /api/companion/:sessionId/upgrade) — see
    // sessions/service.ts's upgradeCompanionCapabilities for the full mechanism.
    upgradeCompanionSession: (sid) => sessions.upgradeCompanionCapabilities(sid),
    // FRESH-engine recycle (card 79e030d9): human/REST-only POST /api/companion/:sessionId/recycle.
    recycleCompanionSession: (sid, hooks) => sessions.recycleCompanion(sid, hooks),
    // AUTO-UPGRADE-ON-ENABLE signal (card dbba993f) — see CompanionControllerDeps.wasSessionAlreadyLive's
    // own doc for why this is injected rather than the controller reaching into `db` itself.
    wasSessionAlreadyLive: (sid) => db.getSession(sid)?.engineSessionId != null,
  });

  // OrchestrationMcpRouter needs SessionService (worker_spawn/worker_stop), so it comes after. The
  // companion hooks gate chat_reply to the single bound session (additive; every other spawn unchanged).
  // `pty` is threaded directly (not via SessionService) so worker_list/worker_status can read the live
  // in-memory `lastOutputAt` intra-turn liveness signal (pty/host.ts) without adding a passthrough to
  // SessionService. It's the constructor's optional trailing param (added after companion) so every
  // other (non-index.ts) call site stays byte-identical. `gitWriteTimeouts` (card a3c3ade8, the
  // companion `git-push` lever) mirrors `platformMcp`'s own trailing git-write-timeouts param just below —
  // the SAME boot-resolved numbers, so a companion's git_commit/git_push bound exactly like the human
  // REST git routes and the Platform Lead's own git tools.
  const orchMcp = new OrchestrationMcpRouter(db, sessions, companionHooks, pty, { gitLocalMs: timeouts.gitLocalMs, gitPushMs: timeouts.gitPushMs });
  // Platform MCP (Pillar C / P2) needs the registry (project/agent/profile/schedule + config) AND
  // SessionService (the cross-project session_spawn/session_stop lifecycle ops). P3 also threads the
  // BOOT-BOUND git-write timeouts so the Lead's elevated git tools (git_checkout/commit/push) bound a
  // git op EXACTLY like the human REST git routes (gateway/server.ts resolves the same numbers). `pty`
  // (added for `question_resolve`, card feat(mcp): let an owner chat reply resolve a pending Request as
  // answered) mirrors OrchestrationMcpRouter's own trailing-optional pty param just above.
  const platformMcp = new PlatformMcpRouter(db, sessions, { gitLocalMs: timeouts.gitLocalMs, gitPushMs: timeouts.gitPushMs }, pty);
  // Audit MCP (P5) — the Platform Auditor's RESTRICTED read-and-file-only surface. Needs the registry
  // (transcript reads + session list) AND SessionService (audit_file_finding → reserved Platform board).
  // Deliberately gets NO git-write timeouts: it has no git/vault/config/spawn tools, by design.
  const auditMcp = new AuditMcpRouter(db, sessions);
  // Workspace-audit MCP (End-User Platform tier B3) — the END-USER Auditor's de-privileged read-and-
  // suggest-only surface. Needs the registry (shared transcript reads + preset suggestions) AND
  // SessionService (audit_suggest_improvement → the user's reserved "Platform" setup home). Like the dev
  // Auditor it gets NO git-write timeouts: it has no git/vault/config/spawn tools, by design.
  const userAuditMcp = new WorkspaceAuditMcpRouter(db, sessions);
  // Setup MCP (Setup Assistant E1-3) — the ungated, user-facing onboarding assistant's CURATED,
  // fail-closed surface (project/agent/profile create+configure + manager|plain spawn). Needs the
  // registry (structural/profile/read ops) AND SessionService (session_spawn). Deliberately gets NO
  // git-write timeouts: it has no git/vault/config-elevation/schedule/message tool, by design.
  const setupMcp = new SetupMcpRouter(db, sessions);
  // Run MCP (Agent Runs R2) — the ephemeral run's restricted submit_result surface. Needs the registry
  // (resolve session→run) AND SessionService (validate + record + teardown). Gets NO git/vault timeouts.
  const runMcp = new RunMcpRouter(db, sessions);
  // Read-only Thunderbird mail MCP: the allowlist is the session's pinned `mailAccess`, re-read on every call.
  const mailService = new MailService({ findProfileDir: () => findThunderbirdProfileDir() });
  // Card 20eee6b2: a row still `attempting` belongs to a previous process (a crash mid-send): it is possibly-sent,
  // so it is marked `delivery-unknown` (still counted by every limit) and NEVER re-sent. Nothing is in flight yet.
  const staleMailSends = db.reconcileStaleMailSends(Date.now());
  if (staleMailSends > 0) console.warn(`[mail] ${staleMailSends} send(s) from a previous run were left unresolved and are counted as possibly delivered`);
  const mailSend = new MailSendService({ db, mail: mailService });
  const mailMcp = new MailMcpRouter(mailService, (sid) => db.getSession(sid)?.mailAccess ?? null, mailSend);

  // Account-wide Claude plan-usage poller — one shared cached fetch of the OAuth usage endpoint, served
  // read-only to Mission Control via GET /api/usage/limits. Created here so the gateway can read its
  // cache; started below (after listen). BOOT-BOUND cadence from the resolved platform config
  // (LOOM_USAGE_POLL_INTERVAL_MS env read + floor-clamped inside resolveConfig; default 60s).
  const usageStatus = new UsageStatusPoller({ intervalMs: watchers.usagePollMs });
  // Session-naming version gate (pty/session-name.ts): warm the cached `claude --version` read NOW, off
  // the spawn hot path, so createPty's gate almost never sees a cold cache. ASYNC + best-effort — never
  // blocks boot; a spawn that races ahead of this just omits `-n` for that one session (see
  // prewarmClaudeVersionAsync's doc). Independent of the usage poller/credentials below (the version
  // probe needs neither).
  prewarmClaudeVersionAsync();
  // Code Review M8 (card 353f6dc4): the codex sibling of the warm above — mirrors it exactly (async,
  // best-effort, off the spawn hot path). Previously defined but called from nowhere, so the cache never
  // warmed and every codex spawn hit the cold `fs.existsSync` path.
  prewarmCodexVersionAsync();

  // gracefulShutdown (boot-safe stub registered near installCrashHandlers() above, upgraded in place to
  // the full teardown further down) is already declared and assigned. The buildServer thunk below
  // delegates to it via this same mutable reference.

  // Epic 2c-2 (UI half) — periodic npm-registry "update available" check + the self-update trigger.
  // The watcher polls dist-tags for `loomctl` on the persisted channel (PACKAGED installs only; a
  // from-source daemon reports packaged:false and never hits the network); the gateway serves its cached
  // status read-only via GET /api/update-status. beginSelfUpdate is the loopback POST /internal/update
  // target: it spawns the DETACHED `loom update` (E2c-1) which runs the end-user stop→install→start cycle.
  // Sweep G6: `resolved.updateCheckIntervalMs` already folds in the platform override ??
  // LOOM_UPDATE_CHECK_INTERVAL_MS env ?? the hardcoded 6h default (config.ts), so it's always a defined
  // number here — no `|| undefined` fallback needed at this call site anymore.
  const updateCheck = new UpdateCheckWatcher({
    loomHome: LOOM_HOME,
    intervalMs: resolved.updateCheckIntervalMs,
  });
  // Spawn the detached updater. Packaged-gated by the route, double-checked here (a sensitive op): resolve
  // the CLI bin via the umbrella package walk-up (works in the packaged form), spawn it fully detached with
  // its own log file under LOGS_DIR, and unref so this daemon can exit cleanly when `loom update` stops it.
  // A bare `loom update` reuses the persisted channel (E2c-1), so no channel arg is needed.
  const beginSelfUpdate = (): void => {
    if (!isPackagedInstall()) { console.warn("[self-update] refused: not a packaged install"); return; }
    const root = umbrellaRootDir();
    if (!root) { console.warn("[self-update] refused: could not resolve the loomctl package root"); return; }
    const bin = path.join(root, "bin", "loom.mjs");
    const channel = readUpdateChannel(LOOM_HOME);
    try {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      const logFd = fs.openSync(path.join(LOGS_DIR, "self-update.log"), "a");
      const child = spawn(process.execPath, [bin, "update"], {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: { ...process.env },
      });
      child.unref();
      console.log(`[self-update] spawned 'loom update' (channel ${channel}, pid ${child.pid}) — daemon will stop, reinstall, restart`);
    } catch (err) {
      console.error(`[self-update] failed to spawn the updater: ${(err as Error).message}`);
    }
  };

  // Card 23496950: the remote listener's live endpoint — filled by `openRemoteListener` below once it is
  // really listening, read per request by the gateway's peer-scoped Origin check, and closed by app.close().
  const remoteEndpoint: RemoteEndpointRef = { current: null };
  // Pillar B cron Scheduler gate: OPT-IN, decided ONCE at boot (LOOM_SCHEDULER_ENABLED=1 env override OR
  // the resolved platform config). Consumed both here (surfaced on /api/orchestration/status so the
  // Schedules UI is honest about whether schedules will fire) and below, where the ticker starts — the
  // SAME const, so the reported state can never drift from the ticker's real state.
  const schedulerEnabled =
    process.env.LOOM_SCHEDULER_ENABLED === "1" || resolved.orchestration.schedulerEnabled;
  // Card 9ccedbee: the loopback human-only-write guard secret. Generated lazily (0600, under LOOM_HOME)
  // on first boot and re-read on every later boot — see gateway/loopback-secret.ts for why this MUST
  // stay plaintext-recoverable (unlike the hashed-at-rest gateway_tokens store): `loom open`/`loom start`
  // (bin/loom.mjs) re-reads this same file on every invocation to embed it in the browser-open URL, and a
  // fresh browser tab that never saw that URL has no other way to obtain it.
  const loopbackSecret = getOrCreateLoopbackSecret();
  // @decision b272d215 — this list must name EVERY canonical repo a merge can land on, not just each
  // project's primary repoPath; must stay in sync with sessions/service.ts's branch-ref sweep.
  //
  // Computed HERE (round 6, item #8 — moved up from after `startGatewayListeners` below) so it's ready for
  // the quarantine re-entry immediately below, which itself must run before ANY request can be served.
  const canonicalRepoPaths = computeCanonicalRepoPaths(db);
  // QUARANTINE RE-ENTRY (round 4, Code Review b2ebf41f, ruling 2a; MOVED HERE in round 6, Code Review
  // item #8) — unlike the crash-recovery latch (read further below), a quarantine latch is NOT
  // consumed-then-discarded: it RE-ARMS the same refusal this process would have applied had it never
  // restarted (see merge-quarantine.ts's own doc for why a plain restart-lifts-it design was itself a
  // latch bypass). MUST run before `buildServer`/`startGatewayListeners` below — the old position (after
  // `startGatewayListeners`) left a real window where the gateway was already accepting REST/MCP requests
  // (an agent could call `worker_merge_confirm`/`merge_batch` through it) before a restart-surviving
  // quarantine was re-armed to refuse them. Deliberately its own, distinct boot message — never routed
  // through describeMergeDangerLatchAtBoot below, which must never say "no action needed" for a quarantine
  // (that function only ever describes the UNRELATED crash-recovery latch).

  // Card c0be9bf9: partition by REGISTRATION (never by filesystem existence — a temporarily unmounted
  // drive must stay loud, see partitionQuarantinesByRegistration's own doc) so a leaked-test / deleted-repo
  // orphan latch collapses into ONE summary line instead of its own per-entry warning; a latch for a repo
  // that's still a registered project (live, reserved, OR archived — db.listAllRegisteredRepoPaths())
  // keeps the full, unchanged, per-entry warning below.
  // @decision 1de37538 (round 2, S1) — calls the SAME `computeCanonicalRepoPaths(db)` helper live on
  // every use, never `db.listAllRegisteredRepoPaths()` (also counts reserved/archived) — PASS 1's own
  // `registeredRepoPaths` param below is `canonicalRepoPaths`, so Step B must read the identical list.
  setRegisteredRepoPathsProvider(() => computeCanonicalRepoPaths(db));
  const { registered: registeredQuarantines, orphaned: orphanedQuarantines } =
    partitionQuarantinesByRegistration(reenterMergeQuarantinesAtBoot([...canonicalRepoPaths]), db.listAllRegisteredRepoPaths());
  for (const q of registeredQuarantines) {
    const opText = q.opId ? `, op ${q.opId}` : "";
    console.warn(`[boot] canonical repo ${q.repoPath} is QUARANTINED (branch '${q.branch}'${opText}, entered ${q.enteredAt}): ${q.reason} — re-armed after this restart; merges/batches/worktree-creates against it will refuse until a human clears it: POST /internal/merge-quarantine/clear`);
  }
  if (orphanedQuarantines.length > 0) {
    console.warn(`[boot] ${orphanedQuarantines.length} merge-quarantine latch(es) found for repo(s) that are not (or no longer) a registered Loom project — harmless (no merge can ever target them) but will keep re-arming on every boot until cleared: GET /internal/merge-quarantine/list to see them, POST /internal/merge-quarantine/clear-by-path to clear each by repoPath or id.`);
  }
  // daa5d02f: declared BEFORE buildServer so the PATCH-triggered rescan hook below can close over them. The chain
  // starts as a gate that the boot start opens once it has pushed its versioners, so a rescan always waits for boot.
  const vaultVersioners: VaultVersioner[] = [];
  let openVaultBootGate: () => void = () => undefined;
  let vaultRescanChain: Promise<void> = new Promise<void>((resolve) => { openVaultBootGate = resolve; });
  const app = await buildServer({
    db, pty, sessions, mcp, orchMcp, platformMcp, auditMcp, userAuditMcp, setupMcp, runMcp, mailMcp, mailService, control, usageStatus,
    schedulerEnabled,
    companion: companionController, inApp: inAppChannel, requestShutdown: () => gracefulShutdown?.("POST /internal/shutdown"),
    // daa5d02f: serialized (a second PATCH waits for the first) so one root is never started twice.
    onSharedVaultRootsChanged: async () => {
      vaultRescanChain = vaultRescanChain.then(async () => {
        const fresh = await startVaultVersioners(db, { rescan: { watched: vaultVersioners } });
        if (fresh.length > 0) {
          vaultVersioners.push(...fresh);
          console.log(`[vault] sharedVaultRoots changed: started ${fresh.length} previously refused vault auto-committer(s)`);
        }
      }, () => undefined);
      await vaultRescanChain;
    },
    updateStatus: () => updateCheck.current(), beginSelfUpdate,
    // Access-story Phase B (card 56ffe50a): verify a presented gateway token against the real
    // gateway_tokens store — fail-closed (any non-"ok" reason, incl. malformed/unknown/bad-secret/
    // paused/revoked, is a plain false; the trust-tier hook never distinguishes why).
    verifyGatewayToken: (token) => db.authenticateGatewayToken(token).ok,
    // Card 3c205fb5: resolves a verified token's stable id so the gateway can register/close the WS
    // sockets it opened on a later revoke/pause/rotate/delete — see GatewayDeps' own doc.
    identifyGatewayToken: (token) => {
      const r = db.authenticateGatewayToken(token);
      return r.ok ? r.token.id : undefined;
    },
    remoteEndpoint,
    loopbackSecret,
  });
  // @decision 23496950 — loopback is plain HTTP on PORT in EVERY config and opens first (failure fatal); the
  // remote listener opens second, fail-closed, and a refusal only warns. Do not fold TLS back into the app.
  const remoteAccessConfig = resolveConfig(undefined, db.getPlatformConfig()).remoteAccess;
  const gatewayTokenExists = (): boolean => db.listGatewayTokens().length > 0;
  // Both listeners come from ONE composition (gateway/remote-listener.ts `startGatewayListeners`) that the
  // real-listen test also calls — the boot wiring itself is under test, not a copy of it.
  await startGatewayListeners(app, {
    port: PORT, remoteAccess: remoteAccessConfig, tokenExists: gatewayTokenExists, ref: remoteEndpoint,
    onLoopbackListening: (addr) => console.log(`Loom daemon v${loomVersion()} listening on ${addr}`), // addr reflects the OS-assigned port when PORT is 0
  });
  // Card 9ccedbee follow-up (manager review, same card): `loom open`/`loom start` (bin/loom.mjs)
  // constructs the tokenized browser URL itself by reading the SAME secret file directly, so console
  // output is not that flow's only path to it. This line exists for the dev/self-host workflow (`pnpm
  // daemon`/`pnpm daemon:stable` + a manually-opened browser tab, no loomctl involved) — but it must NOT
  // print the secret itself: `pnpm daemon:stable`'s supervisor (scripts/daemon-supervisor.mjs) tees this
  // process's own stdout into a DURABLE, rotated `~/.loom/logs/daemon-output.log` that agents routinely
  // grep for unrelated diagnostics (gate/loom log lines) — printing the raw secret here would hand it to
  // any Bash-capable session that greps that log for something else entirely, which is a materially
  // larger and more incidental population than "an agent that deliberately hunts for the key file" (the
  // named residual limit this fix already accepts). Print only the FILE PATH; the human reads the secret
  // from disk themselves (or, in practice, uses `loom open`, which never touches this log at all).
  // eslint-disable-next-line no-console
  console.log(`[gateway] local access: open http://127.0.0.1:${PORT}/?token=<secret>, where <secret> is the contents of ${LOOPBACK_SECRET_PATH} (first visit only — the browser remembers the token after). The secret is intentionally NOT printed here — see the comment above.`);
  // Code Review Major 2: `localStorage` is per-ORIGIN, and the token above is scoped to THIS daemon's own
  // origin (127.0.0.1:PORT). `pnpm web`'s dev proxy serves the SPA from a DIFFERENT origin (127.0.0.1:5317
  // by default — see packages/web/vite.config.ts) that proxies /api+/ws through to here, so a token
  // captured while visiting the daemon's own origin directly is invisible to the dev-server origin's own
  // localStorage — every write there 401s with no visible cause otherwise (exactly the failure mode
  // CLAUDE.md's isolated-daemon UI-review recipe would hit). Print the SAME instruction for that origin
  // too, dev builds only (a packaged install never runs a separate dev server, so this line would be
  // noise there).
  if (!isPackagedInstall()) {
    // eslint-disable-next-line no-console
    console.log(`[gateway] dev workflow (pnpm web on a separate origin): ALSO visit http://127.0.0.1:5317/?token=<secret> once (same <secret> as above) — its localStorage is separate from the daemon's own origin.`);
  }
  // Boot-time orchestration reconcile (#22 run-2 + audit M4): finish any merge whose bookkeeping was
  // interrupted (branch merged but task/worktree not reconciled) and GC orphaned worktrees from
  // crashed workers. Runs AFTER recoverStaleSessions (no live pty holds a worktree) — pure git + db.
  // Best-effort cleanup: it must NEVER gate startup, so any unexpected failure is warned and swallowed
  // (a deterministic throw here would otherwise crash-loop the boot, since merging self-restarts the
  // dev daemon — and that would also block usage-limit auto-resume).
  // @decision 460d3178 — kicked AFTER listen, NOT awaited. Do not await this before app.listen() again — a stuck
  // Windows dir handle blocks the full GIT_OP_TIMEOUT_MS, serializing N dangling worktrees into N × that timeout of
  // unbound port. Do not parallelize the removals as a "fix" either — a separate, unreviewed change.
  //
  // @decision 8e5a7a5e — worktreesPruned counts only an ACTUAL removal, never a retried-but-still-wedged attempt;
  // worktreesStillWedged is included in this line's own gate condition separately so a retry-only boot pass still
  // surfaces instead of silently skipping the line.
  //
  // NOTE (multi-repo epic 49136451 phase 2): `worktreesStaleRepoKey` is DELIBERATELY left OUT of this
  // condensed summary line/gate — reconcileOrchestrationOnBoot already emits its OWN dedicated warn for
  // it, mirroring worktreesNeedsHuman/stillWedged (also not folded into this line's wording). Keep new
  // counters as SEPARATE surfaced signals rather than appending to this line — readability, not a test
  // constraint (see the fdf93d3a anchor just below for why growing this line is safe either way).
  //
  // @decision fdf93d3a — boot-listen-not-blocked.mjs asserts this chain via real AST shape, not a fixed
  // character-offset slice (an earlier slice-based version broke twice on unrelated nearby text growth) — so growing
  // this line or adding comments near the call site below is safe.
  //
  // @decision c33f94b2 — mergesFailed splits an honestly-retriable count from a permanently-wedged one: "retry next
  // boot" was false comfort for a repoKey that can never resolve (three records retried every boot for 26+ days,
  // never clearing) — the wedged count points at the per-entry warn for detail.
  void sessions.reconcileOrchestrationOnBoot(protectedSessionIds).then((reconciled) => {
    if (reconciled.mergesFinished || reconciled.mergesHeld || reconciled.mergesFailed || reconciled.staleMergesResolved || reconciled.worktreesPruned || reconciled.worktreesKept || reconciled.worktreesNeedsHuman || reconciled.worktreesStillWedged) {
      const retriableFailed = reconciled.mergesFailed - reconciled.mergeReconcileWedged;
      const wedgedPhrase = reconciled.mergeReconcileWedged > 0
        ? `, ${reconciled.mergeReconcileWedged} permanently wedged on an unresolvable repoKey — NOT retriable, see the dedicated [reconcile] warn above for which`
        : "";
      console.log(`[boot] orchestration reconcile: finished ${reconciled.mergesFinished} orphaned merge(s), ${reconciled.mergesHeld} skipped as HELD by a merge retain (branch/worktree kept for review), ${retriableFailed} failed (retry next boot)${wedgedPhrase}, resolved ${reconciled.staleMergesResolved} branch-gone dangling merge(s), pruned ${reconciled.worktreesPruned} orphaned worktree(s), ${reconciled.worktreesStillWedged} still wedged (retried, not skipped, until it clears), kept ${reconciled.worktreesKept} holding unmerged/uncommitted work, gave up on ${reconciled.worktreesNeedsHuman} worktree(s) wedged too long (needs a human)`);
    }
    // Card 37fe091c: a SEPARATE, non-zero-gated line — a review-fork worktree reclaimed ONLY because
    // worktreeHasWork now compares against reviewBaseSha instead of a hardcoded mainline HEAD. Kept
    // distinct from the combined line above (readability, matching this file's own convention for new
    // counters — see the fdf93d3a/8e5a7a5e anchors on the combined line) so the first post-deploy boot
    // makes the fix's own effect visible at a glance.
    if (reconciled.worktreesReviewForkReclaimed > 0) {
      console.log(`[boot] orchestration reconcile: reclaimed ${reconciled.worktreesReviewForkReclaimed} review-fork worktree(s) whose only "work" was inherited from the reviewed branch, not authored by the reviewer (card 37fe091c)`);
    }
    // A sibling of the review-fork line above: worktrees removed because Loom's own landing record proved the
    // branch tip landed (decision 69b631b8). Subset of worktreesPruned, printed only when > 0.
    if (reconciled.worktreesLandedByRecordReclaimed > 0) {
      console.log(`[boot] orchestration reconcile: reclaimed ${reconciled.worktreesLandedByRecordReclaimed} worktree(s) whose branch tip Loom's own landing record proved had landed (decision 69b631b8)`);
    }
    // Card 1d9674c9: a SEPARATE, non-zero-gated line, same convention as worktreesReviewForkReclaimed
    // above — distinct (project, repoKey) PAIRS whose finalize was withheld this pass by an unreadable/
    // unresolvable mainline watermark (never the per-SESSION unreadableWatermarkSkipCount/
    // unresolvableWatermarkRefSkipCount, which stay console.warn-only — see the dedicated [reconcile]
    // warns this pass already emits for those, naming each affected project/repoKey).
    if (reconciled.watermarkSkipAffectedPairs > 0) {
      console.log(`[boot] orchestration reconcile: ${reconciled.watermarkSkipAffectedPairs} project/repo pair(s) had finalize withheld this pass by an unreadable or unresolvable mainline watermark — a durable notice was filed for each first-seen occurrence (card 1d9674c9; see the dedicated [reconcile] warns above for which)`);
    }
  }).catch((err) => {
    console.warn(`[boot] orchestration reconcile failed (continuing boot): ${(err as Error).message}`);
  }).finally(() => {
    // @decision 69b631b8 — the periodic + retire-time worktree reclaim only arms AFTER boot reconcile settled, so it never races boot Pass A/B.
    sessions.startWorktreeGcSweeper();
    // Reap leaked `locked initializing` worktree records once reconcile settled; async, never throws, never gates boot.
    void sessions.sweepLockedInitializingWorktreesOnce();
  });

  // Boot-time canonical-index residue scan: READ-ONLY early-warning courtesy (shrinks "someone notices"
  // from "next merge attempt" to "next boot" for a corruption mergeBranchLocked's own entry check already
  // makes impossible on its own); never resets anything; best-effort like the reconcile kick above — never
  // gates boot.
  //
  // @decision 2eddf573 — scoped to STAGED residue only, not staged+unstaged. Do not widen this back to unstaged dirt
  // — an earlier broader check false-positived 4-for-4 on repos whose only dirt was unstaged (ordinary WIP, or a
  // submodule gitlink), which could have blocked a legitimately-configured repo's merges permanently.
  //
  // (2eddf573's record is at its byte cap — can't extend, so the specific old wording stays here: the
  // earlier broader version called this "possible stale merge residue" and asserted the next merge would
  // refuse, false for unstaged dirt — a user staring at a submodule gitlink (` M some/submodule`, a
  // normal steady state for a repo with submodules, not residue) had no way to guess what was being
  // asked of them.)
  //
  // `canonicalRepoPaths` (used below) is now computed EARLIER, before `buildServer` — see that computation's
  // own comment (round 6, item #8) for why. Reused here unchanged.
  //
  // Merge-danger LATCH read+clear (card 7efc2bff item 3, decoupling a prior coupling smell): read and
  // consume UNCONDITIONALLY, here — independent of the residue scan below, not nested inside its `.then()`.
  // The nested shape made this read's own execution depend on that unrelated scan's promise settling via
  // `.then()` at all: if that promise ever REJECTS, `readAndClearMergeDangerLatches()` would never run, and
  // a latch would survive to a LATER, unrelated boot — exactly what this module's own doc (above) says must
  // never happen. Reading it out here removes that dependency entirely; the scan's `.then()` below still
  // joins the ALREADY-read `latches` against its own `dirty` result for the richer cross-referenced message
  // (see describeMergeDangerLatchAtBoot's own doc), and the `.catch()` path now also reports any latch found,
  // just without that cross-reference (the scan that would have supplied it never resolved).
  // @decision 4fa36502 (Follow-up 59d2577a) — the mainline-move tripwire's boot pass: kicked here, after listen, fire-and-forget (never awaited, never gates boot; each repo's read is bounded + fail-open).
  void sessions.checkMainlineMovesOnBoot().catch((err) => { console.warn(`[boot] mainline-move check failed (continuing boot): ${(err as Error).message}`); });
  const latches = readAndClearMergeDangerLatches();
  void scanCanonicalReposForMergeResidue([...canonicalRepoPaths]).then((dirty) => {
    for (const d of dirty) {
      if (d.staged) {
        console.warn(`[boot] canonical repo has STAGED uncommitted changes at ${d.repoPath} — possible stale merge residue (card 9e77050f); the next merge attempt against it WILL refuse rather than risk absorbing it, a human should inspect \`git status\`/\`git diff --cached\` there:\n${d.status}`);
      } else {
        console.warn(`[boot] canonical repo has unstaged tracked changes at ${d.repoPath} — this is ordinary uncommitted work-in-progress in the canonical checkout, NOT staged, so it will NOT block the next merge attempt; no action needed unless it's unexpected (a common benign cause: a submodule whose checked-out commit is ahead of its recorded pointer, which shows up here but is normal steady state, not residue):\n${d.status}`);
      }
    }
    // Merge-danger LATCH cross-reference (card 5a7692a4 DoD-2): `latches` was already read+cleared above,
    // unconditionally — this join only ATTRIBUTES each one against `dirty` (already resolved at this point)
    // for the richer message; it is no longer what makes the read itself happen.
    for (const latch of latches) {
      console.warn(describeMergeDangerLatchAtBoot(latch, dirty, canonicalRepoPaths));
    }
  }).catch((err) => {
    console.warn(`[boot] canonical-repo merge-residue scan failed (continuing boot): ${(err as Error).message}`);
    // `latches` was already read+cleared above regardless of this failure — report each one plainly rather
    // than silently dropping it: the residue-scan cross-reference describeMergeDangerLatchAtBoot needs never
    // resolved on this path, so this can't distinguish staged/clean/unscanned the way the happy path does.
    for (const latch of latches) {
      const opText = latch.opId ? `, op ${latch.opId}` : "";
      console.warn(`[boot] we exited inside a merge window on ${latch.repoPath} (branch '${latch.branch}'${opText}) — the residue scan that would normally cross-reference this failed, so its tree state is UNKNOWN; a human should check \`git status\`/\`git diff --cached\` there by hand.`);
    }
  });

  // Card 29f22d83: cleanup of a stale `/AGENTS.md` exclude line a pre-9bf0db97 codex spawn may have left in
  // a registered repo's shared `info/exclude` (see that card's own decision record for why this is scoped
  // to a recognized Loom-managed run, never any `/AGENTS.md` line). `db` is passed as the per-commonDir
  // done-marker store (round 4) — see `PruneDoneMarkerStore`'s own doc — so this is called every boot but
  // only ever does real work once per commonDir. Deferred via `setImmediate` to stay off the pre-listen
  // path: this has no security-gate urgency, so it must never delay accepting requests.
  //
  // @decision 29f22d83 — only the initial read/stat and tmp-file write/chmod are bounded async I/O; the
  // per-repo git-dir resolution AND the final commit step (round 4's sync re-read/compare/rename) are
  // NOT — see `PRUNE_EXCLUDE_IO_TIMEOUT_MS`'s own doc and the record's residual note for why.
  setImmediate(() => {
    pruneStaleCodexDoctrineExcludesAtBoot([...canonicalRepoPaths], db, (commonDir) => pty.hasLiveCodexSessionAtCommonDir(commonDir))
      .then((removed) => {
        for (const r of removed) {
          console.log(`[boot] removed a stale codex AGENTS.md exclude entry from ${r.repoPath}'s shared info/exclude (left behind before card 9bf0db97; card 29f22d83)`);
        }
      })
      .catch((err) => {
        console.warn(`[boot] stale codex-doctrine exclude cleanup failed (continuing boot): ${(err as Error).message}`);
      });
  });

  // Boot-revive (bug 4cc7826d, companion/revive.ts): revive each bound session BEFORE the controller wires
  // its gateway around it — see revive.ts for the full why (no human viewer to click "Resume" like a
  // manager/worker has). Best-effort per session; never gates boot.
  for (const cfg of companionCfgs) {
    reviveCompanionSessionAtBoot(cfg, { isAlive: (sid) => pty.isAlive(sid), resume: (sid) => { sessions.resume(sid); } });
  }
  // Loom Companion: start every enabled companion now that the server is up (chat_reply routes back through
  // this process). The controller builds+starts each one's Telegram long-poll, arms its proactive heartbeat
  // if a positive cadence is set, and adds it to the chat_reply gate — a no-op when NO companion is enabled
  // at boot (companionCfgs empty). From here a human-only REST config write reconciles this SAME live set
  // with no daemon restart (start/update/stop per session), so this is the ONLY boot-time companion start.
  await companionController.startInitial(companionCfgs);
  if (companionCfgs.length > 0) {
    for (const cfg of companionCfgs) {
      // Boot-time warn: inbound is role-agnostic, but chat_reply only registers for manager|worker|assistant.
      // A binding to any OTHER role could "hear but not reply" — surface it rather than fail silently.
      const boundRole = db.getSession(cfg.sessionId)?.role ?? null;
      if (boundRole && boundRole !== "manager" && boundRole !== "worker" && boundRole !== "assistant") {
        console.warn(
          `[companion] WARNING: bound session ${cfg.sessionId.slice(0, 8)} has role '${boundRole}' — ` +
            "inbound will be delivered but chat_reply is NOT registered for this role (companion can HEAR but " +
            "not REPLY). Bind an assistant/manager/worker session.",
        );
      }
      console.log(`[boot] Loom Companion on (bound session ${cfg.sessionId.slice(0, 8)}, allowlisted chat ${cfg.allowedChatId})`);
      if (cfg.heartbeatIntervalMinutes > 0) {
        console.log(`[boot] Companion heartbeat on (every ${cfg.heartbeatIntervalMinutes}m, session ${cfg.sessionId.slice(0, 8)})`);
      } else {
        console.log("[boot] Companion heartbeat off (set LOOM_COMPANION_HEARTBEAT_INTERVAL_MINUTES to a positive value)");
      }
      // Recurring reminders (Companion Memory & Reminders Design, Surface 2 s3): armed by the SAME
      // startInitial → controller.applyDesired call above (rearmReminders), not a separate boot path — this
      // is purely an observability log, mirroring the heartbeat one. Zero rows (the common case today; s4
      // ships the reminder_* MCP tools) ⇒ this always reads 0, byte-identical to no watcher having existed.
      const reminderCount = db.listEnabledCompanionReminders(cfg.sessionId).length;
      if (reminderCount > 0) {
        console.log(`[boot] Companion reminders on (${reminderCount} enabled, session ${cfg.sessionId.slice(0, 8)})`);
      }
    }
  } else {
    console.log("[boot] Loom Companion off (set LOOM_COMPANION_BOT_TOKEN + LOOM_COMPANION_CHAT_ID + LOOM_COMPANION_SESSION_ID)");
  }

  // Pillar B: the cron trigger layer. Boots a manager (interactive pty, never headless) on each
  // due schedule's tick. OPT-IN (autonomy earned gate-by-gate): only start when enabled via the
  // platform config OR the LOOM_SCHEDULER_ENABLED=1 env override. LOOM_SCHEDULER_INTERVAL_MS tunes
  // the tick cadence (default 60s) — tests use a short interval to avoid a 60s wait.
  // schedulerEnabled is computed once up-front (before buildServer) and shared: the gateway reports it
  // on GET /api/orchestration/status so the UI is honest about whether schedules will fire.
  // BOOT-BOUND cadence from the resolved platform config (LOOM_SCHEDULER_INTERVAL_MS env read +
  // floor-clamped inside resolveConfig; default 60s).
  const intervalMs = watchers.schedulerMs;
  // card 52ab5d45: sourced from the daemon-global PlatformConfigOverride (`platformOverride`), not a
  // per-project override — the Scheduler is one daemon-wide service. `resolved.orchestration.
  // maxConcurrentManagers` already folds `platformOverride?.maxConcurrentManagers` in via resolveConfig's
  // merge (config.ts); the explicit `platformOverride?.maxConcurrentManagers ??` here is belt-and-suspenders
  // at the actual construction site, matching how `maxConcurrentManagers` is read at every other call site.
  const maxConcurrentManagers = platformOverride?.maxConcurrentManagers ?? resolved.orchestration.maxConcurrentManagers;
  // Sweep G2 (mirrors maxConcurrentManagers immediately above): SEPARATE daemon-global auditor budget,
  // same belt-and-suspenders construction-site read.
  const maxConcurrentAuditors = platformOverride?.maxConcurrentAuditors ?? resolved.orchestration.maxConcurrentAuditors;
  // card 53edd8d5: `{scheduled:true}` is what pins Session.scheduledSpawn on the spawned row, so ONLY
  // the Scheduler's own manager spawns count against `maxConcurrentManagers` (Db.countLiveScheduledManagers)
  // — every other startManager caller (REST, generic dispatch) omits it and stays unaffected.
  // @decision acd3c688 — forward the Scheduler's spawnHumanAuthorized opt (derived from the schedule's own
  // createdBy) alongside the scheduled:true flag; startAuditor/startWorkspaceAuditor forward it as-is.
  const scheduler = new Scheduler({ db, control, startManager: (agentId, prompt, opts) => sessions.startManagerWithPrefetch(agentId, prompt, { scheduled: true, spawnHumanAuthorized: opts?.spawnHumanAuthorized, deployStaleness: opts?.deployStaleness, beforeStart: opts?.beforeStart }), preReadDeployStaleness: () => sessions.resolveDeployStalenessAsync(), startAuditor: (agentId, prompt, opts) => sessions.startAuditor(agentId, prompt, opts), startWorkspaceAuditor: (agentId, prompt, opts) => sessions.startWorkspaceAuditor(agentId, prompt, opts), intervalMs, maxConcurrentManagers, maxConcurrentAuditors });
  if (schedulerEnabled) {
    scheduler.start();
    console.log(`[boot] scheduler enabled (tick ${intervalMs}ms)`);
  } else {
    console.log("[boot] scheduler disabled (enable it under Settings → Global / Daemon, or set LOOM_SCHEDULER_ENABLED=1)");
  }

  // Card 9223fe84: read-only, async, fire-and-forget scan of the user-level claude settings files for
  // routing keys (names only). Never throws; the result rides `served_status.claudeSettingsRouting`.
  void runBootClaudeSettingsRoutingScan();

  // Codescape fleet-daemon (C1): fire-and-forget, like the reconcile kick above — ingest-then-serve can
  // take a while (a real repo's initial graph build), and nothing here should delay listen() or later
  // boot steps. `.start()` itself logs its own "off"/"starting" state and NEVER throws past this .catch.
  // v1 bootstrap: feed every codescape-enabled project's repoPath so `start()` ingests each one BEFORE
  // `serve` boots — serve loads its project index from `.codescape/projects/index.json` at BOOT ONLY (the
  // CWD CONTRACT doc in codescape/supervisor.ts), so a project enabled here is the only way it's ever seen.
  // v1 has NO runtime registration: a project whose `codescape.enabled` flips ON after this boot is not
  // picked up until the NEXT daemon restart (see the log at the config-PATCH site in gateway/server.ts) —
  // a real gap, not silently papered over, and intentionally NOT solved here (that's a deferred v2 feature).
  // Card b8de5876: thread the DB-persisted `integrations.codescape.path` override into the boot gate —
  // index.ts is the ONE place in this call chain with DB access, so it's the only caller that CAN resolve
  // it. Without this, `start()` only ever saw env/bare-PATH, disagreeing with the per-spawn seam
  // (`pty/host.ts`, which already threads this same value) within the same boot.
  void codescapeSupervisor.start(codescapeBootRepoPaths(db.listProjects()), resolveCodescapeIntegrationPath(db.getPlatformConfig())).catch((err) => {
    console.warn(`[boot] codescape supervisor failed to start (continuing boot): ${(err as Error).message}`);
  });

  // §19c-b usage-limit RESUME watcher — ALWAYS ON (recovery ≠ autonomy; a manually-started session
  // can hit the cap too), so it runs regardless of schedulerEnabled. LOOM_RATE_LIMIT_WATCH_INTERVAL_MS
  // tunes the tick for tests (default 60s).
  const watchIntervalMs = watchers.rateLimitWatchMs;
  const rateLimitWatcher = new RateLimitWatcher({ db, pty, capQueue: sessions, intervalMs: watchIntervalMs });
  rateLimitWatcher.start();
  console.log(`[boot] usage-limit resume watcher on (tick ${watchIntervalMs}ms)`);

  // Account-wide plan-usage poller — start it now that the server is up (skips itself if there's no
  // credentials file). Read-only god-eye data for Mission Control; failures degrade to unavailable.
  // LOOM_SUPPRESS_USAGE_POLLER=1 (paths.ts isUsagePollerSuppressed) skips start() entirely for a
  // throwaway/e2e/demo daemon — start() is the ONLY caller of pollOnce() anywhere in the daemon, so
  // skipping it leaves the poller's cache at its constructor default (available:false), which
  // GET /api/usage/limits already serves unmodified. No real Claude credentials are ever read.
  if (isUsagePollerSuppressed()) {
    console.log("[boot] plan-usage poller suppressed (LOOM_SUPPRESS_USAGE_POLLER=1)");
  } else {
    usageStatus.start();
    console.log("[boot] plan-usage poller on (GET /api/usage/limits)");
  }

  // Update-availability watcher — periodic, best-effort npm dist-tags check (packaged installs only;
  // a source daemon short-circuits with no network). Read-only via GET /api/update-status.
  updateCheck.start();
  console.log(`[boot] update-check watcher on (packaged=${isPackagedInstall()}, GET /api/update-status)`);

  // The self-scheduled wake-up ticker (always on; reconciles past-due wakes fire-once on start()).
  wakes.start();
  console.log(`[boot] wake-up ticker on (tick ${wakeIntervalMs}ms)`);

  // The local poll-job trigger ticker (always on; zero rows ⇒ a no-op tick).
  polls.start();
  console.log(`[boot] poll ticker on (tick ${pollIntervalMs}ms)`);

  // The local event-trigger dispatcher (always on; zero rows ⇒ a no-op tick).
  eventTriggers.start();
  console.log("[boot] event-trigger dispatcher on");

  // Input-queue reconcile: self-heal stuck-busy sessions and drain any message held while the session
  // was busy / the human was typing — so a worker report never strands behind a phantom 'busy' or an
  // unfinished compose. The Stop hook is the fast path; this is the safety net (10s).
  const reconcileMs = watchers.reconcileMs;
  // Says in the log when the event loop stood still (unref'd timer; nothing to stop at shutdown).
  startLoopLagWarning();
  const reconcileTimer = setInterval(() => pty.reconcile(), reconcileMs);
  console.log(`[boot] input-queue reconcile on (tick ${reconcileMs}ms)`);

  // Periodic transcript-snapshot backstop — closes the hard-crash-no-signal gap the graceful
  // SIGINT/SIGTERM hook (5f838ef) can't cover: a kill-9 / power-loss fires NO signal, and a long-lived
  // session has no snapshot until it exits. A low-frequency timer snapshots every LIVE session's engine
  // transcript; snapshotTranscript is mtime-guarded → a cheap no-op when a session's JSONL is unchanged.
  // Best-effort: snapshotAllLive swallows per-session failures and never throws; the try guards the rest.
  // BOOT-BOUND cadence from the resolved platform config (LOOM_SNAPSHOT_INTERVAL_MS env, default ~7m).
  const snapshotMs = watchers.snapshotMs;
  const snapshotTimer = setInterval(() => {
    try { sessions.snapshotAllLive(); } catch { /* never let the periodic ticker throw */ }
  }, snapshotMs);
  console.log(`[boot] periodic transcript-snapshot on (tick ${snapshotMs}ms)`);

  // Manager context-recycle watcher — nudges a manager nearing its model's context window to hand off
  // to a fresh successor (run /loom-session-end → recycle_me). Ratio scales with the model. 0 disables.
  // LOOM_RECYCLE_CONTEXT_RATIO, if set, is a GLOBAL FORCE that overrides every project's own ratio —
  // it is NOT baked together with the platform default here; ContextWatcher/IdleWatcher instead resolve
  // each manager's threshold from ITS OWN project's config (resolveConfig folds the platform default
  // under any project override) so a per-project recycleAtContextRatio (e.g. 0.5) is actually honored.
  const recycleRatio = Number(process.env.LOOM_RECYCLE_CONTEXT_RATIO) || 0;
  const ctxWatchMs = watchers.contextWatchMs;
  const contextWatcher = new ContextWatcher({
    db, pty, ratio: recycleRatio, intervalMs: ctxWatchMs,
    // Card 9f279c7b Trigger A: the daemon-internal emergency interrupt hook, wrapping
    // SessionService.redirectManagerForEmergencyRecycle so context-watcher.ts stays SessionService-free
    // (see that class's own ContextWatcherDeps doc). `sessions` is constructed above this point.
    emergencyInterrupt: (managerId, text) => {
      const r = sessions.redirectManagerForEmergencyRecycle(managerId, text);
      if (!r.fired) return { fired: false, reason: r.reason };
      return { fired: true, delivered: r.result.delivered, interrupting: r.result.interrupting };
    },
    // Card dacc6d9e Trigger D: the daemon-internal WORKER context-interrupt hook, wrapping
    // SessionService.redirectWorkerForContextInterrupt for the SAME SessionService-free reason as
    // emergencyInterrupt above.
    workerContextInterrupt: (workerId, text) => {
      const r = sessions.redirectWorkerForContextInterrupt(workerId, text);
      if (!r.fired) return { fired: false, reason: r.reason };
      return { fired: true, delivered: r.result.delivered, interrupting: r.result.interrupting };
    },
    // Loom-authored owner chat message for an exhausted Companion (one per episode, DM binding only).
    notifyCompanionOwner: (sid, kind) => companionController.notifyOwnerContextExhausted(sid, kind),
    recycleCompanion: (sid) => companionController.recycle(sid),
  });
  contextWatcher.start();
  console.log(`[boot] context-recycle watcher on (${recycleRatio > 0 ? `env-forced ratio ${recycleRatio}` : `per-project ratio, platform default ${resolved.orchestration.recycleAtContextRatio}`}, tick ${ctxWatchMs}ms)`);

  // Mid-turn context sampler (card c5b234aa) — re-reads every LIVE, BUSY, context-telemetry-capable
  // session's transcript incrementally on the SAME cadence as the context-recycle watcher above, so
  // `ctxInputTokens` advances DURING a long turn instead of staying frozen at the previous turn's Stop
  // reading (the gap a 47-minute worker turn exhausted silently through). Writes through the SAME
  // ctx_input_tokens/ctx_turns/ctx_updated_at columns the Stop hook uses — see MidTurnContextSampler's own
  // doc for the full design and the Stop-hook race guard.
  const midTurnContextSampler = new MidTurnContextSampler({ db, intervalMs: ctxWatchMs });
  midTurnContextSampler.start();
  console.log(`[boot] mid-turn context sampler on (tick ${ctxWatchMs}ms)`);

  // Asleep-at-the-Wheel watcher — nudges a LIVE manager that has silently dropped its orchestration
  // loop (idle, no live workers, backlog open) to report why and resume. Per-project leash via
  // resolveConfig (idleNudgeMinutes; 0 disables); recycle takes precedence (shares recycleRatio).
  const idleWatchMs = watchers.idleWatchMs;
  const idleWatcher = new IdleWatcher({
    db, pty, control, recycleRatio, intervalMs: idleWatchMs,
    // Idle-WORKER coverage (board card b9d479b0): re-fire the SAME reconciled edge nudge periodically —
    // never a second, drifted reconciliation (board card 99efaab3 requirement).
    notifyIdleWorker: (workerSessionId) => sessions.notifyManagerOfIdleWorker(workerSessionId),
    // Single-sources the SAME reconciliation for the manager loop's own idle message (CR blocker #2).
    isWorkerStranded: (workerSessionId) => sessions.isWorkerGenuinelyStranded(workerSessionId),
    // MCP-silence watchdog (card d1521fca) — a LIVE session's MCP traffic going quiet one-sidedly
    // (worker shape) or entirely (manager/Lead shape). Delivery lives in SessionService (board task +
    // durable nudge machinery); IdleWatcher owns only the classification + message text.
    notifyMcpSilenceParent: (parentSessionId, text, taskId) => sessions.notifyMcpSilenceParent(parentSessionId, text, taskId),
    notifyMcpSilenceLead: (sessionId, text) => sessions.notifyMcpSilenceLead(sessionId, text),
    // MCP connect check (card 80c113f7): a mounted Loom server whose connect failed at startup — one recycle, or a notice.
    handleMcpConnectFailed: (a) => sessions.handleMcpConnectFailed(a),
  });
  idleWatcher.start();
  console.log(`[boot] idle-manager watcher on (tick ${idleWatchMs}ms)`);

  // Busy-worker stuck watchdog — the inverse of the idle-manager watcher: surfaces a LIVE worker stuck
  // `busy` past the per-project `stuckWorkerMinutes` window (no turn boundary → stale lastActivity) to
  // its OWNING MANAGER as a `worker_stuck` event + a nudge it can act on (re-nudge / recycle). Never a
  // hard kill. Shares the idle-watch cadence (sibling watchdog); 0 disables per project.
  const busyWorkerWatcher = new BusyWorkerWatcher({ db, pty, control, intervalMs: idleWatchMs });
  busyWorkerWatcher.start();
  console.log(`[boot] busy-worker stuck watchdog on (tick ${idleWatchMs}ms)`);

  // Worktree-vanished watchdog (card 652d312f) — detect-and-surface only: a LIVE worker whose
  // worktreePath has gone missing/broken (fs checks only, no git subprocess — see the watcher's own
  // doc) gets ONE `worktree_vanished` event + a nudge to itself ("stop, report blocked") and its
  // OWNING MANAGER ("check worker_status, recycle or re-dispatch"). Never auto-recovered. Shares the
  // idle-watch cadence (sibling watchdog); no dedicated config knob — the check is fs-only and cheap
  // enough not to need one.
  const worktreeVanishedWatcher = new WorktreeVanishedWatcher({ db, pty, control, intervalMs: idleWatchMs });
  worktreeVanishedWatcher.start();
  console.log(`[boot] worktree-vanished watchdog on (tick ${idleWatchMs}ms)`);

  // Resume-doc-size watcher (card 809cc4b5) — the mid-session proactive half of the resume-doc
  // size-budget nudge: `composeManagerStartupPrompt` only warns at spawn/recycle time, which is too
  // late for a manager that stays live and keeps growing its doc without ever recycling. Shares the
  // idle-watch cadence (sibling watchdog); no dedicated config knob.
  const resumeDocWatcher = new ResumeDocWatcher({ db, pty, intervalMs: idleWatchMs });
  resumeDocWatcher.start();
  console.log(`[boot] resume-doc-size watcher on (tick ${idleWatchMs}ms)`);

  // Session usage telemetry sampler (epic c9924bcd, card B) — a background ticker that reads each LIVE
  // session's engine transcript, computes the per-interval billed-usage DELTA (reset-aware), and appends a
  // session_usage_samples row. 100% daemon-side + token-FREE (pure file IO; never invokes an agent / makes
  // a model call). A one-time boot backfill (app_meta marker) seeds coarse history from transcripts still
  // on disk so the page isn't empty on day one; the teardown sample (onExit, above) catches each tail.
  // Cadence + retention are DAEMON-GLOBAL (resolved platform default; HUMAN-only). Declared here, referenced
  // by the pty onExit closure (forward ref, runtime-only — same pattern as `sessions`/`orchMcp`).
  const usageSampler = new UsageSampler({ db, intervalMs: resolved.usageSampleIntervalMs, retentionDays: resolved.usageSampleRetentionDays });
  try {
    // One-shot corrective reset (must precede the backfill): the boot that first ships the restart-double-
    // count fix scrubs the inflated samples + re-arms the backfill so the corrected accounting repopulates
    // clean. A no-op on every later boot (app_meta marker). See UsageSampler.correctiveResetOnce.
    const cleared = usageSampler.correctiveResetOnce();
    if (cleared > 0) console.log(`[boot] usage-sampler corrective reset: cleared ${cleared} inflated sample(s); rebuilding from transcripts`);
    const seeded = usageSampler.backfillOnce();
    if (seeded > 0) console.log(`[boot] usage-sampler backfill: seeded ${seeded} historical session usage sample(s)`);
  } catch (err) {
    console.warn(`[boot] usage-sampler backfill failed (continuing boot): ${(err as Error).message}`);
  }
  usageSampler.start();
  console.log(`[boot] session usage sampler on (tick ${resolved.usageSampleIntervalMs}ms, retain ${resolved.usageSampleRetentionDays}d)`);

  // Crash-recovery watchdog — the complement of resumeFleetOnBoot (which owns daemon-RESTART recovery):
  // bounded auto-resume of an ISOLATED session whose pty died UNEXPECTEDLY while the daemon stayed healthy
  // (the `session_died` trigger recorded in onExit). Caps attempts per project (crashRecoveryMaxAttempts;
  // 0 = off) via a persisted counter and ESCALATES on Mission Control after the cap instead of looping —
  // crash-loop safety is the load-bearing property. Resume re-spawns through the same hardened path.
  const crashRecoveryMs = watchers.crashRecoveryWatchMs;
  const crashRecoveryWatcher = new CrashRecoveryWatcher({
    db, control, pty, intervalMs: crashRecoveryMs,
    resume: (id) => { sessions.resume(id); return true; },
    // Card 9f7c59f1: route this watcher's continuation nudges through the SAME MCP-seen-gated + durable
    // dispatch `recoverCrashOrphanedWorkers` already uses, instead of the raw pty.enqueueStdin it used to
    // call directly — see CrashRecoveryDeps.enqueueDurableNudge's own doc. `resumeFleetOnBoot` now routes
    // through the SAME durable helper too (card 06ebbb78 converged that last gap) — see service.ts's
    // `resumeFleetOnBoot` doc (durability bullet) for the ruling.
    enqueueDurableNudge: (id, role, text, taskId) => sessions.enqueueDurableNudge(id, role, text, taskId),
    isFirstPromptLost: (id) => sessions.isFirstPromptLost(id),
    // Card 63edeb55: a manager refused by resume()'s SecondLiveManagerError check never crashed — see
    // CrashRecoveryDeps.findSupersedingLiveManager's own doc.
    findSupersedingLiveManager: (id) => sessions.findSupersedingLiveManager(id),
    findWaitingManagerAhead: (id) => sessions.findWaitingManagerAhead(id),
    isWaitingResume: (id) => sessions.isWaitingResume(id),
    findTaskClaimRefusal: (id) => sessions.findTaskClaimRefusal(id), // card 936dd348
  });
  crashRecoveryWatcher.start();
  console.log(`[boot] crash-recovery watchdog on (tick ${crashRecoveryMs}ms)`);

  // Automatic DB-backup ticker — periodic online snapshots of loom.db into ~/.loom/backups/auto/,
  // rotated to the newest `keep`. Best-effort; never blocks/crashes. Disabled when backups are off or
  // the interval is 0. LOOM_BACKUP_INTERVAL_MS overrides the tick cadence for tests (otherwise minutes).
  // Sweep G4: unlike the pre-migration `bootBackupCfg` above, `resolved.backup` here DOES consult the
  // platform override — `db` (and so `platformOverride`) is already open/loaded by this point in boot.
  const dbBackupWatcher = new DbBackupWatcher({
    enabled: resolved.backup.enabled,
    intervalMinutes: resolved.backup.intervalMinutes,
    keep: resolved.backup.keep,
    intervalMs: Number(process.env.LOOM_BACKUP_INTERVAL_MS) || undefined,
  });
  dbBackupWatcher.start();
  console.log(
    resolved.backup.enabled && resolved.backup.intervalMinutes > 0
      ? `[boot] db-backup ticker on (every ${resolved.backup.intervalMinutes}m, keep ${resolved.backup.keep})`
      : `[boot] db-backup ticker off (${resolved.backup.enabled ? "interval 0" : "disabled"})`,
  );

  // Card 446d97f0: periodic, zero-LLM likely-duplicate-notes report sweep — per-project cadence
  // (`memory.duplicateReportIntervalHours`, default 24h, `<= 0` disables it for that project), so this
  // outer tick just needs to be frequent enough to notice a newly-due project reasonably promptly.
  const memoryDedupWatcher = new MemoryDedupWatcher({
    db,
    intervalMs: Number(process.env.LOOM_MEMORY_DEDUP_WATCH_INTERVAL_MS) || undefined,
  });
  memoryDedupWatcher.start();
  console.log("[boot] memory-dedup report ticker on");

  // Vault auto-committer — start ONE VaultVersioner per UNIQUE governing repo root so agent doc rewrites
  // (the mandated rewrite-in-place loom-doc-hygiene flow, done with the plain Write/Edit tool) accrue git
  // history and a destructive overwrite has a recovery path. Without this the class was dead code: only
  // commitVault (the UI-write path) ever ran. Deduped by the resolved repo ROOT — the owner's real layout
  // is ONE repo at the vault root with each project's vaultPath a SUBFOLDER, so sibling subfolders collapse
  // to a single root watcher that commits the whole repo. An Obsidian-Git-managed repo is skipped (a real
  // external auto-committer owns its history); a bare vault folder with no repo is git-inited. Best-effort.
  // The code-repo-collision guard provider is wired much earlier now, right after `db` opens — see that
  // site's own comment (card a09b81a0 round 2).
  try {
    vaultVersioners.push(...await startVaultVersioners(db));
    console.log(`[boot] vault auto-committer on (${vaultVersioners.length} unique vault(s))`);
  } catch (err) {
    console.warn(`[boot] vault auto-committer start failed (continuing boot): ${(err as Error).message}`);
  } finally {
    openVaultBootGate();
  }

  // Card d671f1b8: shared shutdown-cleanup — vault flush + codescape-supervisor stop — factored into ONE
  // named function so every exit path that needs it calls the SAME code instead of a duplicated (and, as
  // found, divergent) copy per path. Today that's `gracefulShutdown` below (SIGINT/SIGTERM/SIGHUP + the
  // loopback `/internal/shutdown` hook) AND `SessionService.requestDaemonRestart`'s `process.exit(75)`
  // restart path, which used to run neither. Registered with `sessions` right here, the instant
  // vaultVersioners itself is ready — a `daemon_restart` requested any time before this line has nothing
  // to flush yet either way (the watcher isn't running), so the brief pre-registration window during boot
  // is harmless by construction, not by luck.
  const flushVaultsAndStopCodescape = async (): Promise<void> => {
    // Vault auto-commit final flush: synchronous, so an edit still inside the debounced-commit window
    // reaches git before the process dies instead of waiting for a debounced commit that may never fire
    // again (versioner.ts's chokidar watcher re-arms with `ignoreInitial: true` on the next boot).
    // flushSync honors its own externally-managed/pause-lease backoffs and is a no-op when nothing is
    // staged. Best-effort + never-throws; must not block exit. Unchanged by card df32be98's await below —
    // this half stays fully synchronous, exactly as before.
    try {
      let flushed = 0;
      for (const v of vaultVersioners) { if (v.flushSync()) flushed++; }
      if (flushed > 0) console.log(`[shutdown] flushed ${flushed} pending vault commit(s)`);
    } catch { /* never block the exit */ }
    // @decision d671f1b8 — codescapeSupervisor.stop() on Windows: a non-detached `codescape serve` child already dies
    // with this process via the OS job-object default. Do not remove this call on that theory — POSIX reparents
    // instead, so a POSIX host running this supervisor needs it explicitly.
    //
    // Guarded like the vault half above, not incidentally: stop() is designed to never reject, but a
    // throw/rejection HERE would differ across this function's two callers — gracefulShutdown just loses a
    // clean exit(0), while daemon_restart's exit-flush timer would escape as an uncaughtException routed
    // through crashlog.ts's handler (exits 1, not the restart sentinel 75), so the supervisor would NOT
    // relaunch. Swallowing here makes that impossible by construction, not by accident.
    //
    // @decision df32be98 — now awaited: stop()'s own bounded POSIX SIGTERM→SIGKILL escalation only
    // actually delays exit if something here awaits it; both callers of this closure already propagate
    // the resulting promise (see runGracefulTeardown / requestDaemonRestart's own finally-guarded await).
    try { await codescapeSupervisor.stop(); } catch { /* never block the exit */ }
    // Card 8ef582d0: final flush of the buffered per-call MCP records. Lives in THIS shared cleanup so BOTH
    // exit paths run it: gracefulShutdown and daemon_restart's exit-75 (which would otherwise drop up to the
    // last flush interval of rows, usually including the daemon_restart call's own). Idempotent, never throws.
    try { stopMcpCallRecorder(); } catch { /* never block the exit */ }
  };
  // Card 7f9444f3 audit: this function's only two writes (the `console.log` above and the
  // `codescapeSupervisor.stop()` call) are ALREADY each individually try/catch-guarded, so a throw here
  // (EPIPE included) can never escape this function — safe as-is, no change needed for that card.
  //
  // Card 347b3584 round 2: this step's own hard-exit-watchdog budget, derived from versioner.ts's REAL
  // timeout constants (never a copied number) and how many vaults THIS process actually flushes —
  // `vaultVersioners.length` is read LIVE at shutdown (a sharedVaultRoots rescan can start vaults after boot).
  // One getter is threaded to both call sites (gracefulShutdown's own `step()` call, and
  // `requestDaemonRestart`'s analogous one via `setShutdownCleanup`) so the two never drift onto different figures.
  const flushVaultsStepBudgetMs = (): number => computeFlushVaultsStepBudgetMs(vaultVersioners.length);
  sessions.setShutdownCleanup(flushVaultsAndStopCodescape, flushVaultsStepBudgetMs);

  // Vault push-status visibility (task f48ee77d): the auto-committer above is commit-only BY DESIGN —
  // pushing is a human-only trust-boundary action (git/writer.ts GitWriter.push()), never something this
  // unattended, filesystem-triggered watcher should do itself. For a vault whose governing repo DOES have
  // a configured upstream, that means its unpushed backlog would otherwise grow silently — so this makes
  // it VISIBLE instead: one read-only check at boot, then a periodic re-check, both via `logVaultPushStatus`
  // (git status reads only; no writes, no push). A vault with no upstream (the common local-only case)
  // is skipped with zero noise. Twin of the db-backup ticker just above in shape (boot check + interval).
  try {
    await logVaultPushStatus(vaultVersioners.map((v) => v.commitRoot));
  } catch (err) {
    console.warn(`[boot] vault-push-status check failed (continuing boot): ${(err as Error).message}`);
  }
  const vaultPushStatusWatcher = new VaultPushStatusWatcher({
    getCommitPaths: () => vaultVersioners.map((v) => v.commitRoot),
    intervalMs: Number(process.env.LOOM_VAULT_PUSH_CHECK_INTERVAL_MS) || undefined,
    // Card 227d9f0b — lets each tick ALSO run the proactive, stat-only stale-lock check.
    db,
    projectIdForPath: (commitPath) => vaultVersioners.find((v) => v.commitRoot === commitPath)?.projectId,
  });
  vaultPushStatusWatcher.start();

  // Outbound alert-webhook (external delivery): a passive listener on the orchestration event
  // chokepoint that POSTs to a HUMAN-configured `orchestration.alertWebhook` URL on matching event
  // kinds — best-effort + bounded, never blocks/breaks the event path. Registered AFTER the boot
  // reconcile so a restart's recovery events don't fire stale alerts. No external delivery happens
  // unless a human has configured a webhook for the project (default OFF).
  const alertWebhook = new AlertWebhookEmitter({ db });
  db.setEventListener((evt) => { void alertWebhook.onEvent(evt); });
  console.log("[boot] alert-webhook emitter registered (external delivery on configured projects)");

  // @decision 08c81809 — the LATER half of the recycle-settle boot reconcile. MUST run BEFORE either
  // resume path below — this ordering is LOAD-BEARING: `finalizeRecovery` populates the SessionService
  // exclusion set both resume paths consult unconditionally (see SessionService's own doc for why).
  {
    const { recoveredPredecessors, strandedPredecessors, confirmedLiveSuccessors } = sessions.finishReconcilingRecycleSettles(recycleSettleEarly);
    if (recoveredPredecessors.length || strandedPredecessors.length || confirmedLiveSuccessors.length) {
      console.log(
        `[boot] recycle-settle reconcile: ${recoveredPredecessors.length} predecessor(s) recovered, ` +
        `${confirmedLiveSuccessors.length} successor(s) confirmed the legitimate owner, ` +
        `${strandedPredecessors.length} lineage(s) left with no automatic owner (check [loom:orphaned-fleet] banners)`,
      );
    }
  }
  // @decision f1969787 — same ordering requirement as the recycle-settle reconcile just above: a halted
  // recycle's unresumable successor must be archived (and its retirement recorded) BEFORE the resume paths
  // below compute their candidate sets, or they'd attempt to resume an archived row for nothing.
  {
    // @decision 0d4effab — `recovered` is undercounted here by design (see that method's own doc) — a
    // fresh completion logs its own `[halted-recycle-reconcile] predecessor ... recovered` line instead
    // of being summarized by this count; nothing to log here for that bucket.
    const { pendingResolutionArmed, consolidated } = sessions.finishReconcilingHaltedRecycleSuccessors(haltedRecycleSettleEarly);
    // @decision a4c5f234 — both-dead lineages: consolidated onto the predecessor as bookkeeping only
    // (never resumed) — see that record for why.
    if (consolidated.length) console.log(`[boot] halted-recycle reconcile: ${consolidated.length} both-dead lineage(s) consolidated onto their predecessor (check [loom:orphaned-fleet] banners)`);
    // @decision d9512de7 — observability only: the actual resolved-filing happens later, once each armed
    // successor is observed to reach ready (or the bound expires) — see waitForHaltedSuccessorReadyThenResolve.
    if (pendingResolutionArmed.length) console.log(`[boot] halted-recycle reconcile: watching ${pendingResolutionArmed.length} durably-resumable successor(s) with an open unresolved alert for ready`);
  }

  // Self-host restart recovery (consume the intent read above): a manager deliberately restarted the
  // daemon (daemon_restart) to make merged code live. The daemon is ONE process for ALL projects, so the
  // restart tore down the WHOLE cross-project fleet — re-resume ALL of it (every manager, worker, plain
  // session), not just the requester (P1 17df54c5).
  //
  // @decision 17df54c5
  //
  // Then resumeFleetOnBoot re-spawns each with its role +
  // linkage, injects nothing into the resume, gives the requester its "code is live" re-prompt and the
  // rest a continuation nudge, and honors a parked session's usage hold. Best-effort + runs once.
  if (restartIntent) {
    clearRestartIntent();
    // Card bba7a8ec: resumeFleetOnBoot is synchronous and reads no git; the staleness it (and each resumed
    // manager's kickoff) needs is read HERE, off the event loop, and handed in — never recomputed per session.
    const { resumed, skippedParked, failed, retiredSkipped, setupResumeSuperseded, taskClaimSkipped } = sessions.resumeFleetOnBoot(
      restartIntent,
      // `.catch`: the restart intent is already consumed above, so a failed read must never abort the fleet
      // resume — `undefined` falls back to resumeFleetOnBoot's honest "not checked at boot" wording.
      { deployStaleness: await sessions.resolveDeployStalenessAsync().catch(() => undefined), recoveredSessionIds: recovered.map((s) => s.id) },
    );
    console.log(
      `[boot] self-host restart: resumed ${resumed.length} session(s) across the fleet` +
      (skippedParked.length ? `, ${skippedParked.length} resumed-but-parked (usage hold honored)` : "") +
      (failed.length ? `, ${failed.length} unresumable (skipped)` : "") +
      (retiredSkipped.length ? `, ${retiredSkipped.length} skipped as a retired recycle successor (see the reconcile line above)` : "") +
      // Card 39b58667: EXPECTED housekeeping (a stale duplicate setup row collapsing), never a failure —
      // logged separately from `failed` above on purpose.
      (setupResumeSuperseded.length ? `, ${setupResumeSuperseded.length} stale duplicate setup session(s) superseded (see setup_resume_superseded)` : "") +
      // Card 936dd348: a worker whose task already has a live worker — not a failure either.
      (taskClaimSkipped.length ? `, ${taskClaimSkipped.length} worker(s) not resumed because their task is already held (see the [restart] lines above)` : "") +
      ` (requester ${restartIntent.managerSessionId.slice(0, 8)})`,
    );
  } else if (recovered.length > 0) {
    // `recovered`, not only the candidates: a session that is not resumed may still have lost its first prompt.
    // Crash-orphaned recovery (card 9fc41af5): no restart-intent means this was a genuine crash (or an
    // OS-service restart), not a deliberate daemon_restart — resumeFleetOnBoot never ran, so this is the
    // ONLY path that brings these workers' managers (and any solo manager with no surviving worker) back.
    // Best-effort + runs once.
    // @decision 3d72900f — `recovered` (above) was read BEFORE recoverStaleSessions()'s own UPDATE
    // zeroed every busy flag. Card 7970db77: ONE map, keyed by ANY session id, read by both
    // escalateDeferredManagerKickoffAtBoot AND escalateParkedKickoffAtBoot (see each call site's doc).
    const busyAtCrashBySessionId = new Map(recovered.map((s) => [s.id, s.busy]));
    // Card 5643ce01: the NUL-filled-file scan was STARTED early (nulScanPromise, near the shutdown-marker read)
    // so it overlapped the rest of boot; recovery awaits it here, behind its own hard budget (nul-scan-boot.ts).
    const { resumed, skippedParked, failed, managersFailed, retiredSkipped, consolidatedSkipped } =
      await recoverCrashOrphanedWorkersWithNulScan(sessions, crashOrphanedWorkers, {
        soloManagerIds: crashOrphanedManagers, shutdownMarker, hadCrashLogAtBoot, bootedAt: bootStartedAt, supervisorIteration,
        busyAtCrashBySessionId, recoveredSessionIds: recovered.map((s) => s.id),
      }, nulScanPromise);
    console.log(
      `[boot] crash recovery: re-parented ${resumed.length} in-flight worker(s) to their resumed manager(s)` +
      (skippedParked.length ? `, ${skippedParked.length} resumed-but-parked (usage hold honored)` : "") +
      (failed.length ? `, ${failed.length} unresumable (skipped)` : "") +
      (managersFailed.length ? `, ${managersFailed.length} manager(s) themselves unresumable (check [crash-recovery] logs above for why)` : "") +
      (retiredSkipped.length ? `, ${retiredSkipped.length} skipped as a retired recycle successor (see the reconcile line above)` : "") +
      // @decision 4775165f: a predecessor already consolidated this boot (see the reconcile line above) —
      // never attempted here, never a duplicate manager_crash_resume_failed page.
      (consolidatedSkipped.length ? `, ${consolidatedSkipped.length} skipped as an already-consolidated halted-recycle predecessor (see the reconcile line above)` : "") +
      (shutdownMarker ? ` (clean ${shutdownMarker.reason} stop marker found — nudges classified as a restart, not a crash)` : "") +
      (supervisorIteration !== null ? ` (supervisor iteration ${supervisorIteration})` : ""),
    );
  }
  // Whatever this boot, or an earlier one, could not resume because a transcript folder gave no answer.
  sessions.startDeferredResumeRetries();
  // Durable queued-message recovery (card 2ca18433): re-drive any session_message/message_worker that was
  // HELD in a busy recipient's FIFO and never delivered before this process died — a sender death (API 529)
  // or a daemon restart used to drop it silently (it lost a P1 cross-project dispatch twice). Runs on EVERY
  // boot, AFTER the fleet resume above (so resumed recipients are live to re-enqueue onto) and unconditional
  // of a restart intent (covers crash / OS-service restart too). The re-enqueue owner for anything that
  // PREDATES this boot — a plain restart's intent snapshot already excludes these (getPersistablePendingSnapshot),
  // so no double there. Card 06ebbb78: `bootStartedAt` (captured as the first statement of `main()`, well
  // before the fleet-resume call above) is passed as `mintedBefore` so this scan skips any durable record
  // the fleet-resume call above JUST minted (its own now-durable continuation nudges, for a role that
  // dispatches immediately rather than deferring) — such a record already has a live in-memory FIFO entry
  // from that same dispatch, so re-driving it here would land the SAME nudge twice in one turn. See
  // `recoverUndeliveredMessagesOnBoot`'s own doc for the full reasoning and the reproduced defect this
  // closes. Best-effort: never gate boot.
  // A pause lifted just before the daemon died may not have told its managers yet.
  try { sessions.notifyPauseLifted(); } catch (err) { console.warn(`[boot] pause-lift notice failed (continuing boot): ${(err as Error).message}`); }
  try {
    const m = sessions.recoverUndeliveredMessagesOnBoot(bootStartedAt);
    if (m.reEnqueued || m.retired || m.senderNudges) {
      console.log(`[boot] queued-message recovery: re-enqueued ${m.reEnqueued} undelivered message(s), retired ${m.retired} (recipient gone), surfaced ${m.senderNudges} to live sender(s)`);
    }
  } catch (err) {
    console.warn(`[boot] queued-message recovery failed (continuing boot): ${(err as Error).message}`);
  }

  // Dead-owner merge-op sweep (card 27ea069e): the in-memory PendingOpRegistry is reset by an actual
  // process restart, so this is usually a no-op the moment it runs — it exists as belt-and-suspenders
  // for any orphaned-owner shape that survives to this point (e.g. a harness/host that doesn't fully
  // reconstruct SessionService across a "restart"). Runs AFTER the fleet-resume passes above so a
  // manager that was successfully re-resumed reads back as live, not dead, and its own in-flight merge is
  // left untouched. Never gates boot.
  try {
    const cleared = sessions.reconcileDeadOwnerMergeOps();
    if (cleared > 0) console.log(`[boot] dead-owner merge-op sweep: cleared ${cleared} orphaned merge op(s)`);
  } catch (err) {
    console.warn(`[boot] dead-owner merge-op sweep failed (continuing boot): ${(err as Error).message}`);
  }

  // Orphaned gate/merge-op sweep (card edc1ec12, Platform-Audit finding 7afa6ea9): the DURABLE complement
  // to the in-memory sweep just above — reads the `pending_gate_ops` table, which is exactly what
  // survives a real process death that wipes the in-memory PendingOpRegistry (the case the sweep above
  // admits it can't cover). A surviving row means some worker/manager was told "pending" and is waiting on
  // an async [loom:gate-*]/[loom:merge-*] nudge that can now never arrive via the normal settle path — this
  // resurfaces a synthetic terminal nudge for each one and clears the row. Runs AFTER the fleet-resume
  // passes above (same ordering reason as the sweep above: a resumed owning session must be live to
  // receive the push). Never gates boot. Bounded to rows minted before `bootStartedAt` (card d7f3416b) —
  // without that bound, a row minted moments into THIS boot (still genuinely running) could be swept.
  try {
    // Card bba7a8ec: the sweep is synchronous and spawns no git; read the staleness its nudges stamp HERE, off
    // the event loop — and only when there is at least one row to sweep (no git read on an ordinary boot).
    const sweepBefore = bootStartedAt.toISOString();
    const sweepStaleness = db.listSurfacedPendingGateOps(sweepBefore).length > 0
      ? await sessions.resolveDeployStalenessAsync().catch(() => undefined)
      : undefined;
    const cleared = sessions.reconcileOrphanedGateOps(sweepBefore, sweepStaleness);
    if (cleared > 0) console.log(`[boot] orphaned gate/merge-op sweep: resurfaced ${cleared} restart-killed op(s) to their owning session(s)`);
  } catch (err) {
    console.warn(`[boot] orphaned gate/merge-op sweep failed (continuing boot): ${(err as Error).message}`);
  }

  // Unsurfaced gate-op sweep (card 7239c712): the STATE-ONLY complement to the sweep just above. That sweep
  // only ever sees rows a caller was actually told "pending" about (`surfaced_pending=1`) — a `mergeBatch`
  // or `deployOwnProject` tombstone is minted+settled in one synchronous span and never flips that flag, so
  // a crash mid-run strands it `state:'pending'` forever, invisible to the sweep above. This one closes just
  // that: no caller was ever told "pending" for these rows, so — deliberately, see
  // reconcileUnsurfacedPendingGateOps's own doc — it pushes NO nudge to anyone; it only stops `gate_status`
  // from claiming `pending` forever for a row nothing will ever settle. Never gates boot. Bounded to rows
  // minted before `bootStartedAt` (card d7f3416b) — every op is minted `surfaced_pending=0`, so without
  // this bound an ordinary op minted moments into THIS boot could be swept while still genuinely running.
  try {
    const cleared = sessions.reconcileUnsurfacedPendingGateOps(bootStartedAt.toISOString());
    if (cleared > 0) console.log(`[boot] unsurfaced gate-op sweep: marked ${cleared} restart-stranded op(s) 'orphaned-by-restart' (no nudge — none was ever told "pending")`);
  } catch (err) {
    console.warn(`[boot] unsurfaced gate-op sweep failed (continuing boot): ${(err as Error).message}`);
  }

  // Card cee17efe (LEAD round-2 ruling 4a): a dist-importer-check worktree/branch left behind by a crash
  // mid-run is invisible to every OTHER boot sweep (it has no session row at all) — this re-derives its
  // path from the durable pending_gate_ops row the two sweeps just above already settle, and removes it.
  // Never gates boot.
  try {
    const swept = await sessions.sweepOrphanedDistImporterCheckWorktrees();
    if (swept > 0) console.log(`[boot] dist-importer-check worktree sweep: removed ${swept} leftover worktree(s)/branch(es)`);
  } catch (err) {
    console.warn(`[boot] dist-importer-check worktree sweep failed (continuing boot): ${(err as Error).message}`);
  }
  // Card c9a21e8f: AFTER the sweep above (so a re-fired check never races it for a leftover worktree) —
  // re-fire the ONE coalesced advisory check per (project, repo) the restart pre-empted, at the current HEAD.
  // Fire-and-forget: a check runs minutes and must never delay or fail boot.
  try {
    if (restartIntent?.distImporterRefire?.length) {
      const { started } = await sessions.refireDistImporterChecks(restartIntent.distImporterRefire);
      console.log(`[boot] dist-importer-check re-fire: started ${started} of ${restartIntent.distImporterRefire.length} pre-empted advisory check(s)`);
    }
  } catch (err) {
    console.warn(`[boot] dist-importer-check re-fire failed (continuing boot): ${(err as Error).message}`);
  }

  // Setup Assistant E1-6: FIRST-RUN auto-launch. On a brand-new/empty install (no ordinary projects + the
  // one-time app_meta marker unset) greet the user by auto-spawning the Setup Assistant ONCE; the marker
  // is stamped at launch so it never re-fires — not after a daemon_restart, not after the user later
  // deletes all their projects. Runs AFTER the server is listening (the spawned setup pty needs the MCP
  // endpoints up, exactly like the restart-intent resume above) and AFTER that resume (a restart is never
  // a fresh install — the marker is already set / ordinary projects exist — so this naturally no-ops then).
  // Best-effort: a fault here must never gate boot.
  try {
    const firstRun = maybeAutoLaunchSetup(db, sessions);
    if (firstRun.launched) console.log(`[boot] first-run: auto-launched Setup Assistant (session ${firstRun.sessionId.slice(0, 8)})`);
    else if (firstRun.reason === "suppressed") console.log("[boot] first-run: auto-launch suppressed (LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1)");
  } catch (err) {
    console.warn(`[boot] first-run setup auto-launch failed (continuing boot): ${(err as Error).message}`);
  }

  // The full graceful-teardown path — REASSIGNS the `gracefulShutdown` binding (declared + given its
  // boot-safe stub value near installCrashHandlers() above) now that every subsystem it closes over
  // below is actually constructed. Invoked by a SIGINT/SIGTERM/SIGHUP signal AND by the loopback
  // POST /internal/shutdown control hook (the cross-platform `loom stop`, since Windows has no SIGTERM) —
  // the signal handlers were already registered early and read this same mutable reference, so no new
  // registration is needed here.
  gracefulShutdown = (reason: string) => {
    // Shutdown-reason marker (card 42cf3944): a signal-driven stop used to leave NO trace — crash.log
    // only fires on a fatal, and a signal exits 0 (clean, by design), so it was indistinguishable from a
    // hard crash after the fact (a real incident cost a whole session chasing a phantom crash that was
    // really the machine sleeping). Write it FIRST, before any other teardown step that could stall/throw,
    // and classify: a raw signal name (SIGINT/SIGTERM/SIGHUP — see the imported HANDLED_SIGNALS) is an
    // unexpected OS signal; anything else reaching this path (today: only "POST /internal/shutdown") is
    // the owner's own intentional stop — recorded as such, not masqueraded as a signal. `daemon_restart`
    // never calls this path at all (see the exit-75 branch below `main`), so its own restart-intent.json
    // remains the sole marker for that flow — untouched here.
    const isSignal = (HANDLED_SIGNALS as readonly string[]).includes(reason);
    // Card 7f9444f3: the ENTIRE teardown body below is best-effort inside runGracefulTeardown's try —
    // a real crash showed the LAST console.log here (just before the gate-aware exit) throwing EPIPE on a
    // destroyed stdout (the Windows-console-close SIGHUP case), which skipped the merge-danger-window
    // guard entirely and turned a clean stop into a phantom crash.log. Wrapping the whole body (not just
    // that one write) means the guard below always runs, and no future write/throw added to this
    // teardown sequence can reopen either hole — see graceful-teardown.ts for the full reasoning.
    runGracefulTeardown(async (step) => {
      step("writeShutdownMarker");
      writeShutdownMarkerPinned({ kind: isSignal ? "signal" : "intentional", reason, signal: isSignal ? reason : null });
      // Crash/shutdown transcript backstop: snapshot every LIVE session's engine transcript BEFORE we
      // exit. The pty onExit hook (the per-session snapshot trigger) never fires on a signal-kill, so
      // without this a long-lived session loses its transcript when Claude later prunes the JSONL.
      // Best-effort + never-throws (snapshotAllLive swallows per-session failures); must not block exit.
      step("stopDeferredResumeRetries"); // no retry may spawn a session into a daemon that is going down
      try { sessions.stopDeferredResumeRetries(); } catch { /* never block the exit */ }
      step("snapshotAllLive");
      try { const n = sessions.snapshotAllLive(); if (n > 0) console.log(`[shutdown] snapshotted ${n} live transcript(s)`); } catch { /* never block the exit */ }
      // Vault flush + codescape-supervisor stop: shared with `daemon_restart`'s exit path — see
      // flushVaultsAndStopCodescape's own doc above for why this is factored out and what each half does.
      // Card 347b3584 round 2: this step gets its OWN derived budget (flushVaultsStepBudgetMs, read live
      // from the current vault count), never the watchdog's flat per-step default — a healthy multi-minute flush must not
      // be killed mid `git commit`.
      step("flushVaultsAndStopCodescape", flushVaultsStepBudgetMs());
      await flushVaultsAndStopCodescape();
      // Best-effort courtesy stop of the companion (long-poll + heartbeat, no-op when off); it dies with the
      // process anyway. The controller owns BOTH now, so stop() disarms the heartbeat too (no separate stop).
      step("companionStop");
      void companionController.stop().catch(() => { /* never block the exit */ });
      step("watchersStop");
      scheduler.stop(); rateLimitWatcher.stop(); usageStatus.stop(); updateCheck.stop(); wakes.stop(); polls.stop(); eventTriggers.stop(); clearInterval(reconcileTimer); clearInterval(snapshotTimer); contextWatcher.stop(); midTurnContextSampler.stop(); idleWatcher.stop(); busyWorkerWatcher.stop(); worktreeVanishedWatcher.stop(); resumeDocWatcher.stop(); usageSampler.stop(); crashRecoveryWatcher.stop(); dbBackupWatcher.stop(); vaultPushStatusWatcher.stop(); memoryDedupWatcher.stop();
      step("finalLog");
      console.log(`[shutdown] graceful stop (${reason})`);
    }, () => process.exit(0)); // clean stop — NOT exit 75 (the supervisor's restart sentinel)
    // Gate-aware exit (board card 5a7692a4): this path used to `process.exit(0)` unconditionally, with
    // zero awareness of an in-flight canonical merge squash — a measured ~92s-margin near-miss. Delay the
    // actual exit by a SHORT, BOUNDED grace ONLY if a merge is currently inside its danger window (the
    // common case — nothing in flight — resolves this synchronously, so an ordinary stop's exit latency is
    // unchanged). Fail-open: never a hard refusal of the owner's stop, always exits within the grace
    // ceiling regardless of what the merge does — runGracefulTeardown always awaits it before exiting. See
    // merge-danger-window.ts for the full mechanism.
  };
  // The SIGINT/SIGTERM/SIGHUP handlers were already registered early (near installCrashHandlers()
  // above, off the imported HANDLED_SIGNALS) — do not register them again here; a second loop would
  // double-fire this teardown on a real signal.
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("Loom daemon failed to start:", err);
  process.exit(1);
});
