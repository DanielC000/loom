// Mutants for the idle-worker B1 mapping round 9 (scenarios/b1-idle-r9-parked-lead.mjs): a Platform Lead parked with idle_report is still woken by an escalation.
const F = "sessions/service.js";
const PARKED = "lead-parked-by-idle-report-is-woken";
const STALE = "stale-request-escalation-planted";
const SEND = "deliveryStatus = this.deliveryStatusFor(this.pty.enqueueStdin(liveLead.id, note,";

export default [
  { id: "m7436-parked-lead-nudge-skipped", file: F, filter: PARKED, find: SEND, replace: `if (this.db.db.prepare("SELECT idle_nudge_policy AS p FROM sessions WHERE id = ?").get(liveLead.id).p === "snoozed") throw new Error("parked"); ${SEND}`, what: "an escalation is only boarded for a Lead whose idle policy is snoozed, so the parked Lead is never woken" },
  { id: "m7437-busy-lead-told-delivered-live", file: F, filter: PARKED, find: "deliveryStatus = this.deliveryStatusFor(this.pty.enqueueStdin(liveLead.id, note,", replace: `deliveryStatus = "delivered-live"; this.deliveryStatusFor(this.pty.enqueueStdin(liveLead.id, note,`, what: "a held escalation to a busy Lead is reported delivered-live" },
  { id: "m7438-stale-age-check-dropped", file: "orchestration/idle-watcher.js", filter: STALE, find: "if (ageMinutes < staleMinutes)", replace: "if (false)", what: "every pending Request is escalated whatever its age, so the 1400-minute and the fresh one are escalated" },
  { id: "m7439-answered-also-scanned", file: "db.js", filter: STALE, find: "WHERE state = 'pending' AND escalated_at IS NULL AND created_at <= ? ORDER BY created_at", replace: "WHERE state IN ('pending','answered') AND escalated_at IS NULL AND created_at <= ? ORDER BY created_at", what: "an answered Request of the same age is escalated too" },
  { id: "m7440-event-age-zeroed", file: "orchestration/idle-watcher.js", filter: STALE, find: "ageMinutes: Math.round(ageMinutes) }", replace: "ageMinutes: 0 }", what: "the escalation event names a zero age" },
  { id: "m7443-answered-scanned-and-stamped", filter: STALE, edits: [{ file: "db.js", find: "WHERE state = 'pending' AND escalated_at IS NULL AND created_at <= ? ORDER BY created_at", replace: "WHERE state IN ('pending','answered') AND escalated_at IS NULL AND created_at <= ? ORDER BY created_at" }, { file: "db.js", find: "UPDATE questions SET escalated_at = ? WHERE id = ? AND state = 'pending' AND escalated_at IS NULL", replace: "UPDATE questions SET escalated_at = ? WHERE id = ? AND escalated_at IS NULL" }], what: "the scan lists answered Requests and the stamp no longer refuses a row that is not pending, so the answered one of the same age is escalated" },
  { id: "m7441-control-parked", control: true, file: "index.js", filter: PARKED, find: "", replace: "", what: "no change; the parked Lead scenario must stay green" },
  { id: "m7442-control-stale", control: true, file: "index.js", filter: STALE, find: "", replace: "", what: "no change; the stale Request scenario must stay green" },
];
