// Mutants for the idle-worker B1 mapping round 8: the stale background park threshold, pinned from both sides by an 18 and a 22 minute worker (scenarios/b1-idle-r7-park.mjs).
const F = "sessions/service.js";
const STALE = "idle-notice-for-a-worker-parked-on-a-background-task-turns-stale-after-twenty-minutes-and-not-before";
const GUARD = "if (minutesSinceReport >= BACKGROUND_PARK_STALE_MINUTES) {";

export default [
  { id: "m4079-a-background-park-goes-stale-after-sixteen-minutes", file: F, filter: STALE, find: GUARD, replace: "if (minutesSinceReport >= 16) {", what: "a background-flagged worker is told as stale after sixteen minutes, so the 18-minute worker draws the stale notice" },
  { id: "m4080-a-background-park-goes-stale-after-twenty-four-minutes", file: F, filter: STALE, find: GUARD, replace: "if (minutesSinceReport >= 24) {", what: "a background-flagged worker is told as stale only after twenty-four minutes, so the 22-minute worker stays parked" },
  { id: "m4081-control-stale-park-scenario-unmutated", control: true, file: "index.js", filter: STALE, find: "", replace: "", what: "no change; the stale park scenario must stay green" },
];
