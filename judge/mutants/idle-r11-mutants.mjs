// Mutants for the idle-worker B1 mapping round 11 (card c570c086). Ids m8525-m8549; unused ids are released in runs/c570c086-r11/README.md.
const ESC = "parked-large-kickoff-escalates-on-a-timer";
const STALE = "stale-requests-of-a-busy-asker";
const BOOT = "parked-large-kickoff-is-escalated-at-the-next-boot";
const RESUMED = "large-held-message-after-a-completed-turn";
const RECHECK_DELAY = { file: "sessions/service.js", find: "}, Math.max(0, delayMs));" };
const RE_ARM = { file: "sessions/service.js", find: "if (stillPending) {", replace: "if (false) {" };

export default [
  { id: "m8525-escalation-timer-never-fires", filter: ESC, edits: [{ ...RECHECK_DELAY, replace: "}, Math.max(0, delayMs) + 3600000);" }], what: "the one-shot kickoff escalation timer fires an hour late, so a parked large kickoff never escalates in time" },
  { id: "m8526-escalation-fires-at-the-park", filter: ESC, edits: [{ ...RECHECK_DELAY, replace: "}, 0);" }, RE_ARM], what: "the kickoff escalation fires at the park instead of when the window ends (no re-arm for the remaining time)" },
  { id: "m8527-escalation-recorded-as-immediate", filter: ESC, edits: [{ file: "sessions/service.js", find: 'ww.taskId ?? null, rootMsgId, "timer");', replace: 'ww.taskId ?? null, rootMsgId, "immediate");' }], what: "the timer's escalation event is recorded with the immediate park's source" },
  { id: "m8535-stale-request-refires-every-pass", filter: STALE, edits: [{ file: "db.js", find: "WHERE state = 'pending' AND escalated_at IS NULL AND created_at <= ?", replace: "WHERE state = 'pending' AND created_at <= ?" }, { file: "db.js", find: "WHERE id = ? AND state = 'pending' AND escalated_at IS NULL", replace: "WHERE id = ? AND state = 'pending'" }], what: "an escalated stale Request is scanned and escalated again on every watcher pass" },
  { id: "m8536-stale-request-scan-includes-cancelled", filter: STALE, edits: [{ file: "db.js", find: "WHERE state = 'pending' AND escalated_at IS NULL AND created_at <= ?", replace: "WHERE state IN ('pending','cancelled') AND escalated_at IS NULL AND created_at <= ?" }, { file: "db.js", find: "WHERE id = ? AND state = 'pending' AND escalated_at IS NULL", replace: "WHERE id = ? AND state IN ('pending','cancelled') AND escalated_at IS NULL" }], what: "the stale-Request scan escalates a cancelled Request too" },
  { id: "m8537-stale-request-one-per-pass", filter: STALE, edits: [{ file: "orchestration/idle-watcher.js", find: "for (const q of db.listStalePendingQuestions(nowIso)) {", replace: "for (const q of db.listStalePendingQuestions(nowIso).slice(0, 1)) {" }], what: "only the oldest stale Request is escalated on each watcher pass" },
  { id: "m8548-control-stale-request", control: true, file: "index.js", filter: STALE, find: "", replace: "", what: "no change; the stale-Request scenario must stay green" },
  { id: "m8529-completed-turn-guard-dropped-alone", filter: RESUMED, edits: [{ file: "pty/host.js", find: "if ((turnSeq ?? 0) !== 0)", replace: "if (false)" }], what: "the completed-turn guard of the confirm window is dropped on its own (the round 10 survivor m8254 shape): a resumed worker that completed a turn reads pending while its composer is marked large" },
  { id: "m8549-control-resumed-size", control: true, file: "index.js", filter: RESUMED, find: "", replace: "", what: "no change; the resumed-worker size scenario must stay green" },
  { id: "m8538-boot-escalation-never-fires", filter: BOOT, edits: [{ file: "sessions/service.js", find: "if (!parkedKickoff)", replace: "if (true)" }], what: "the boot never escalates a parked kickoff" },
  { id: "m8539-boot-escalation-without-dedupe", filter: BOOT, edits: [{ file: "sessions/service.js", find: "if (alreadyEscalated)", replace: "if (false)" }], what: "the boot escalates again although the parked chain was already escalated, on every boot" },
  { id: "m8540-boot-escalation-then-continuation-nudge", filter: BOOT, edits: [{ file: "sessions/service.js", find: "if (this.escalateParkedKickoffAtBoot(w.workerSessionId, false, ", replace: "if (void this.escalateParkedKickoffAtBoot(w.workerSessionId, false, " }], what: "the boot escalates the parked kickoff and also sends the worker its continuation nudge" },
  { id: "m8541-boot-escalation-recorded-as-timer", filter: BOOT, edits: [{ file: "sessions/service.js", find: 'rootMsgId, "boot");', replace: 'rootMsgId, "timer");' }], what: "the boot's escalation event is recorded with the timer's source" },
  { id: "m8546-control-boot-rearm", control: true, file: "index.js", filter: BOOT, find: "", replace: "", what: "no change; the boot-rearm scenario must stay green" },
  { id: "m8547-control-escalation", control: true, file: "index.js", filter: ESC, find: "", replace: "", what: "no change; the kickoff escalation scenario must stay green" },
];
