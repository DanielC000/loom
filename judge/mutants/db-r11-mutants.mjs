// Mutants for the DB-protocol B1 mapping round 11 (scenarios/b1-db-r11-*.mjs): each is killed by the scenario(s) of its filter.
const SERVICE = "sessions/service.js";
const HALT = "db-halted-recycle-a-wake-that-cannot-change-owner";
const SELF = "db-halted-recycle-a-halted-successor-cannot-recycle-itself";

const haltedMutants = [
  { id: "m2782-a-failed-ownership-step-no-longer-halts-the-recycle", file: SERVICE, filter: HALT, find: "if (failedSteps.length > 0 || pendingCarryFailedRefs.length > 0) {\n            // @decision f1969787 — HALT, don't retire:", replace: "if (false) {\n            // @decision f1969787 — HALT, don't retire:", what: "a recycle whose wakes step keeps failing retires the predecessor as if the handoff had worked" },
  { id: "m2783-the-transfer-failed-event-names-no-stranded-wake", file: SERVICE, filter: HALT, find: 'const strandedWakeIds = failedSteps.includes("wakes")\n                ?', replace: 'const strandedWakeIds = false\n                ?', what: "the transfer-failed event and the predecessor's nudge list no stranded wake" },
  { id: "m2784-the-recycle-result-does-not-say-halted", file: "mcp/orchestration.js", filter: HALT, find: "halted: true, failedSteps: haltEvent.detail?.failedSteps ?? []", replace: "failedSteps: haltEvent.detail?.failedSteps ?? []", what: "recycle_me answers a halted recycle without the halted flag" },
  { id: "m2785-the-failed-handoff-nudge-carries-a-different-notice-tag", file: SERVICE, filter: HALT, find: "`[loom:recycle-ownership-transfer-failed] your recycle's", replace: "`[loom:recycle-ownership-transfer-FAILED] your recycle's", what: "the nudge to the halted predecessor carries a different notice tag" },
  { id: "m2786-a-halted-successor-may-recycle-itself", file: SERVICE, filter: SELF, find: "if (ownPredecessor && currentHaltedSuccessor(this.db, ownPredecessor.id)?.id === oldManagerId) {", replace: "if (false) {", what: "the guard against recycling a session that is itself the unresolved halted successor of another is gone" },
  { id: "m2787-a-repeated-blocked-self-recycle-files-another-event", file: SERVICE, filter: SELF, find: "const alreadyNotifiedThisChannel = priorEpisodeEvents.some((e) => e.detail?.predecessorLive === predecessorLive);", replace: "const alreadyNotifiedThisChannel = false;", what: "every blocked self-recycle attempt files a new blocked event instead of one per episode" },
];

export default [
  { id: "m2780-control-identity-db-r11-scenarios", control: true, file: "index.js", find: "", replace: "", filter: "db-halted-recycle-", what: "no change; the round 11 scenarios must stay green" },
  ...haltedMutants,
];
