// Mutants for the idle-worker B1 mapping round 1 (scenarios/b1-idle-r1-nudges.mjs): each is killed by the scenario of its filter.
const WORDING = "idle-nudge-wording-reaches-a-busy-manager-for-a-stranded-parked-and-acked-worker";
const PARKED = "idle-nudge-for-a-worker-parked-on-its-own-wake-or-task-says-no-reply-is-owed";
const WAKE_ONLY = "idle-nudge-is-withheld-for-a-worker-with-a-pending-wake-and-no-report-until-the-wake-is-cancelled";
const QUEUED = "idle-nudge-is-withheld-for-a-worker-whose-own-report-is-still-queued-for-the-manager";
const TASKLESS = "idle-nudge-for-a-taskless-worker-says-it-never-called-worker-report";
const F = "sessions/service.js";

export default [
  { id: "m1950-stranded-nudge-stops-saying-the-worker-did-not-report", file: F, filter: WORDING, find: "finished a turn and is idle but did NOT call worker_report (its task is still in_progress)", replace: "finished a turn and is idle and did call worker_report (its task is still in_progress)", what: "the stranded worker's idle nudge claims the worker reported" },
  { id: "m1951-parked-ack-nudge-calls-the-worker-stalled", file: F, filter: WORDING, find: "it IS parked awaiting your reply, not stalled", replace: "it is stalled and ignoring you", what: "a worker parked after a progress report is called stalled instead of awaiting the manager's reply" },
  { id: "m1952-wake-parked-nudge-loses-its-own-wake-wording", file: F, filter: PARKED, find: "and is parked on its OWN scheduled wake (self-resumes at", replace: "and is parked on its OWN timer (self-resumes at", what: "the wake-parked nudge no longer says scheduled wake" },
  { id: "m1953-background-parked-nudge-blames-the-manager", file: F, filter: PARKED, find: "and flagged it's parked on its OWN backgrounded task (not you)", replace: "and flagged it's parked on YOUR reply (not its own task)", what: "the background-parked nudge says the worker waits for the manager" },
  { id: "m1954-a-pending-wake-no_longer-classifies-a-reported-worker-as-wake-parked", file: F, filter: PARKED, find: "            if (nextWake)", replace: "            if (false)", what: "a reported worker with a pending wake is no longer classified wake-parked" },
  { id: "m1955-a-pending-wake-no-longer-suppresses-the-stranded-nudge", file: F, filter: WAKE_ONLY, find: "if (pendingWakes.length > 0)", replace: "if (false)", what: "a worker with a pending wake and no report is nudged as stranded" },
  { id: "m1956-a-report-queued-for-the-manager-no-longer-suppresses-the-idle-nudge", file: F, filter: QUEUED, find: "stripPossibleDuplicateFrame(e.text).startsWith(`[loom:worker-report] worker ${workerSessionId} `)", replace: "false", what: "the queued-report guard never matches" },
  { id: "m1957-a-manager-answer-no-longer-ends-the-parked-state", file: F, filter: WORDING, find: "&& !ackedSince) {", replace: ") {", what: "a worker the manager has answered still reads as parked awaiting its reply" },
  { id: "m1958-taskless-nudge-drops-the-no-board-card-note", file: F, filter: TASKLESS, find: "has never called worker_report (taskless — no board card to check). It may be", replace: "has never called worker_report. It may be", what: "the taskless worker's nudge no longer says there is no board card" },
  { id: "m1959-the-background-flag-is-never-read-back", file: F, filter: PARKED, find: 'if (reportedAwaiting === "background") {', replace: 'if (reportedAwaiting === "never") {', what: "a report flagged awaiting background is classified as awaiting the manager" },
  { id: "m1960-only-a-redirect-counts-as-the-managers-answer", file: F, filter: WORDING, find: 'events.slice(lastReportIdx + 1).some((e) => e.kind === "message_worker" || e.kind === "redirect_worker");', replace: 'events.slice(lastReportIdx + 1).some((e) => e.kind === "redirect_worker");', what: "a worker_message no longer counts as the manager's answer to a progress report" },
  { id: "m1961-background-parked-nudge-asserts-the-continuation-as-fact", file: F, filter: PARKED, find: "it flagged that it expects to continue on its own", replace: "it will continue on its own", what: "the background-parked nudge states the worker's continuation as settled fact instead of its own claim" },
];
