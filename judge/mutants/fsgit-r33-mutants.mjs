// Mutants for the fs-git B1 mapping round 33 (granted: m6709, m6710, m6711, m6778, m6779, m6838 to m6842; used: m6709, m6710, m6711, m6778, m6838; the rest go back to the Lead).
// All four edit the defer branch of firstSightSeedAllowed (reference service.ts:27490-27504) and are aimed at the boot first-sight defer scenario.
// PREDICTIONS, written before any run:
//  m6709 the event fires at streak 2 (threshold minus one): only the "no event after boots one and two" check goes false.
//  m6710 the event fires at streak 4 (threshold plus one): the boot-three check (no event) and the boot-four check (the event is not the one read after boot three) go false; the absent-before-three check stays green.
//  m6711 the streak row is rewritten as 1 every time (no accumulation): the streak read is [1,1,1,1] and the event never fires, so the streak check and the boot-three check go false.
//  m6838 the event fires at every streak from 3 on (>=): EQUIVALENT in this scenario, expected to SURVIVE: the recorder returns early when the prior marker already names the same evidence and branch (service.ts:27570), and the marker is written after the first event.
//  m6778 is the control (unchanged daemon).
const DEFER = "boot-first-sight-defer-files-its-one-event";
const FIRE = "if (streak === MAINLINE_FIRST_SIGHT_DEFER_ALERT_THRESHOLD)";

export default [
  { id: "m6709-the-first-sight-defer-event-fires-one-boot-early-r33", file: "sessions/service.js", filter: DEFER, find: FIRE, replace: "if (streak === MAINLINE_FIRST_SIGHT_DEFER_ALERT_THRESHOLD - 1)", what: "the deferred first-sight notice is filed at the second consecutive deferral instead of the third" },
  { id: "m6710-the-first-sight-defer-event-fires-one-boot-late-r33", file: "sessions/service.js", filter: DEFER, find: FIRE, replace: "if (streak === MAINLINE_FIRST_SIGHT_DEFER_ALERT_THRESHOLD + 1)", what: "the deferred first-sight notice is filed at the fourth consecutive deferral instead of the third" },
  { id: "m6711-the-first-sight-defer-streak-never-accumulates-r33", file: "sessions/service.js", filter: DEFER, find: "this.db.setMeta(streakKey, String(streak));", replace: "this.db.setMeta(streakKey, \"1\");", what: "the defer streak row is rewritten as 1 on every deferral, so it never reaches the threshold" },
  { id: "m6778-control-identity-fsgit-r33-first-sight-defer", control: true, file: "index.js", find: "", replace: "", filter: DEFER, what: "an unchanged daemon, to prove the first-sight defer scenario is green on it" },
  { id: "m6838-the-first-sight-defer-event-fires-at-every-streak-from-three-r33", file: "sessions/service.js", filter: DEFER, find: FIRE, replace: "if (streak >= MAINLINE_FIRST_SIGHT_DEFER_ALERT_THRESHOLD)", what: "the deferred first-sight notice is attempted at every deferral from the third on (the recorder's own same-evidence early return keeps it to one event here: expected to survive)" },
];
