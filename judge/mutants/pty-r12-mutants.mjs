// Mutants for the pty B1 mapping round 10 fix and new rows (scenarios/b1-pty-r10-trigger.mjs, b1-pty-r12-*.mjs): each is killed by the scenario of its filter.
// m3603 and m3604 were taken from the older free pool (m3603-m3605), m3846 from this round's own pool (m3846-m3875).
const TRIGGER = "pty-event-trigger-wakes-or-spawns-with-the-matched-events-whole-once-for-a-burst-and-skips-another-project-a-disabled-trigger-an-unrelated-kind-and-history";
const STOPPING = "pty-redirect-to-a-worker-being-stopped-writes-no-escape-and-delivers-nothing-while-a-redirect-to-a-busy-worker-not-being-stopped-writes-one";
const INTERRUPT_GUARD = "if (!live?.alive || live.stopping || !live.ready || !live.busy) {";
const FIRE_STAMP = "this.deps.db.advanceEventTriggerSeq(trigger.id, lastScannedSeq, now.toISOString());";

export default [
  { id: "m3603-an-event-trigger-is-stamped-fired-with-a-time-that-is-not-iso", file: "orchestration/event-triggers.js", filter: TRIGGER, find: FIRE_STAMP, replace: FIRE_STAMP.replace("now.toISOString()", "String(now.getTime())"), what: "a firing trigger's last-fired stamp is the epoch milliseconds as text instead of an ISO time, which a bare not-null check accepted" },
  { id: "m3604-an-event-trigger-advances-its-watermark-only-past-its-first-match", file: "orchestration/event-triggers.js", filter: TRIGGER, find: FIRE_STAMP, replace: FIRE_STAMP.replace("lastScannedSeq", "matches[0].seq"), what: "a firing trigger is stamped fired and moves past only the first of its matched reports, so the next tick sees the other two again" },
  { id: "m3846-a-redirect-interrupts-a-worker-whose-stop-is-under-way", file: "pty/host.js", filter: STOPPING, find: INTERRUPT_GUARD, replace: INTERRUPT_GUARD.replace("live.stopping || ",""), what: "the redirect interrupt no longer refuses a stopping session, so a busy worker being stopped is sent an ESC as well" },
];
