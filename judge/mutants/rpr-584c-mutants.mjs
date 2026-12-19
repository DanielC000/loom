// Reviewer counter-probes (RPR seed 584-c) for card c570c086 round 11. Ids m8580-m8583; m8584-m8589 are released. Predictions and verdicts: README.md beside this file.
const ESC = "parked-large-kickoff-escalates-on-a-timer";
const STALE = "stale-requests-of-a-busy-asker";
const BOOT = "parked-large-kickoff-is-escalated-at-the-next-boot";
const RESTART_INTENT = "parked-large-kickoff-is-escalated-once-at-a-restart-intent-boot";

export default [
  { id: "m8580-escalation-timer-fires-30s-late", filter: ESC, edits: [{ file: "sessions/service.js", find: "}, Math.max(0, delayMs));", replace: "}, Math.max(0, delayMs) + 30000);" }], what: "the one-shot kickoff escalation fires 30 s after the window ends instead of at it" },
  { id: "m8581-restart-intent-boot-never-escalates-a-parked-kickoff", filter: RESTART_INTENT, edits: [{ file: "sessions/service.js", find: "if (this.escalateParkedKickoffAtBoot(e.sessionId, e.hadUnsentDraft === true, hasQueuedPending, e.busy === true))", replace: "if (false)" }], what: "a boot over a restart intent (resumeFleetOnBoot) never escalates a parked kickoff and nudges the worker instead; the clean-stop recovery path is untouched" },
  { id: "m8582-clean-stop-boot-never-escalates-a-parked-kickoff", filter: BOOT, edits: [{ file: "sessions/service.js", find: "if (this.escalateParkedKickoffAtBoot(w.workerSessionId, false, ", replace: "if (false && this.escalateParkedKickoffAtBoot(w.workerSessionId, false, " }], what: "the clean-stop recovery boot (recoverCrashOrphanedWorkers) never escalates a parked kickoff; the restart-intent path is untouched" },
  { id: "m8583-stale-request-scan-skips-a-busy-asker", filter: STALE, edits: [{ file: "orchestration/idle-watcher.js", find: "for (const q of db.listStalePendingQuestions(nowIso)) {", replace: "for (const q of db.listStalePendingQuestions(nowIso)) { if (db.getSession(q.sessionId)?.busy) continue;" }], what: "the stale-Request watchdog skips a Request whose asker is mid-turn" },
];
