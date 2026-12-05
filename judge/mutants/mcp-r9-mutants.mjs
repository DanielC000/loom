// Mutants for the MCP-protocol B1 mapping round 9 (scenarios/b1-mcp-r8-mismatch.mjs and b1-mcp-r8-delivery.mjs, re-read): each is killed by the scenario of its filter.
const MM = "mcp-worker-reads-a-replayed-fused-or-unmatched-prompt";
const BUSY = "mcp-a-done-report-to-a-live-busy-manager";
const EX = "mcp-a-done-report-to-an-exited-manager";

export default [
  { id: "m2940-worker-list-reads-no-mismatch", file: "mcp/orchestration.js", filter: MM, find: "lastMismatch: mismatch,\n                    lastMismatchNoticeSuppressed", replace: "lastMismatch: null,\n                    lastMismatchNoticeSuppressed", what: "worker_list always reads lastMismatch null" },
  { id: "m2941-a-queued-report-files-the-wake-trigger", file: "sessions/service.js", filter: BUSY, find: "if (deliveryStatus === \"boarded\") {\n                const mgr = this.db.getSession(managerSessionId);", replace: "if (deliveryStatus !== \"delivered-live\") {\n                const mgr = this.db.getSession(managerSessionId);", what: "a report queued behind a live busy manager files a worker_report_undelivered wake trigger as a boarded one does" },
  { id: "m2942-a-boarded-report-files-no-wake-trigger", file: "sessions/service.js", filter: EX, find: "if (deliveryStatus === \"boarded\") {\n                const mgr = this.db.getSession(managerSessionId);", replace: "if (false) {\n                const mgr = this.db.getSession(managerSessionId);", what: "a report to an exited manager files no wake trigger, so nothing resumes the manager" },
];
