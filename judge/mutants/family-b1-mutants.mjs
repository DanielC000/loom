// Mutants for the reference sync's family B1 (card dd9d1138): the tool surfaces that gained park_me, the job_* tools and worker_park/unpark/resume.
// A removed registration is turned into `void (...)`, so the handler is still parsed and the tool is simply never registered.
const WORKER_GOLDENS = "contract-tools-list-worker,mcp-agent-surfaces-omit-human-only-tools";
const INBOX = "mcp-inbox-pull-returns-and-clears-the-queued-messages-in-order-and-pulled-ones-never-reach-the-engine";
const MANAGER_GOLDENS = "contract-tools-list-manager,mcp-manager-surface,mcp-conformance-suite";
const drop = (tool) => ({ find: `server.registerTool("${tool}", {`, replace: `void ("${tool}", {` });
const WORKER_EDITS = ["park_me", "job_list", "job_run", "job_result", "job_cancel"].map(drop);
const MANAGER_EDITS = ["worker_park", "worker_unpark", "worker_resume"].map(drop);

export default [
  { id: "m4310-worker-park-me-and-job-tools-are-not-registered", file: "mcp/orchestration.js", filter: WORKER_GOLDENS, viaGolden: true, edits: WORKER_EDITS, what: "a worker's tool list loses park_me and the four job_* tools" },
  { id: "m4311-worker-park-me-and-job-tools-are-not-registered-inbox-pull", file: "mcp/orchestration.js", filter: INBOX, edits: WORKER_EDITS, what: "the worker surface seen through a real worker session loses park_me and the four job_* tools" },
  { id: "m4312-manager-park-unpark-resume-tools-are-not-registered", file: "mcp/orchestration.js", filter: MANAGER_GOLDENS, viaGolden: true, edits: MANAGER_EDITS, what: "a manager's tool list loses worker_park, worker_unpark and worker_resume" },
  { id: "m4313-platform-host-list-tool-is-not-registered", file: "mcp/platform.js", filter: "mcp-conformance-suite", viaGolden: true, find: 'server.registerTool("host_list", {', replace: 'void ("host_list", {', what: "the Platform tool list loses host_list" },
];
