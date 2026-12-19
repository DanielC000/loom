// Mutants for card b39d3187 round 2: each one gives the daemon a 0 ms merge sync wait, so every merge_batch / worker_merge_confirm answers pending and the scenario reads the manager's settle note,
// and then breaks one thing the note or the REST merge route reports. Each is killed by the scenario of its filter.
const FORCE = [
  { find: 'this.pendingOps.attach(batchKey, "merge", managerSessionId, this.syncAttachBudgetMs,', replace: 'this.pendingOps.attach(batchKey, "merge", managerSessionId, 0,' },
  { find: 'this.pendingOps.attach(key, "merge", managerSessionId, this.syncAttachBudgetMs,', replace: 'this.pendingOps.attach(key, "merge", managerSessionId, 0,' },
];
const LANDING = "db-merged-card-lands-on-the-merge-landing-column-or-falls-back-to-done";
const DB_RED = "db-landing-writes-one-merge-landing-started-before-merge-done-and-none-when-refused";
const MIXED = "batch-merge-lands-oldest-work-first-skips-a-main-forward-merge-drops-a-content-merge-and-forfeits-when-main-moves";
const DROPS = "merge-batch-drops-a-branch-whose-merge-commit-is-not-a-pure-forward-of-main";
const WATERMARK = "db-mainline-batch-first-sight-on-a-stray-branch-seeds-with-one-notice-and-a-corrupt-watermark-row-refuses-the-landing-untouched";
const pending = (id, filter, find, replace, what, file = "sessions/service.js") => ({ id, file, filter, edits: [...FORCE, { find, replace }], what });

export default [
  pending("m3706-pending-confirm-settle-note-says-the-merge-failed", LANDING, "[loom:merge-done] ${who(opId)} merged.", "[loom:merge-failed] ${who(opId)} merged.", "a worker_merge_confirm that went pending is told to the manager as failed although it merged"),
  pending("m3707-pending-confirm-settle-note-reports-a-rejection-as-done", DB_RED, 'const rejectNotify = async (reason, msg) => {', 'const rejectNotify = async (reason, msg) => { msg = msg.replace("[loom:merge-rejected]", "[loom:merge-done]");', "a worker_merge_confirm that went pending and was refused is told to the manager as merged"),
  pending("m3708-pending-batch-settle-note-names-the-wrong-branch", MIXED, "(branch ${l.branch}, commit ${l.sha.slice(0, 8)})", "(branch ${l.branch}-x, commit ${l.sha.slice(0, 8)})", "a merge_batch that went pending names a landed branch that is not the one that landed"),
  pending("m3709-pending-batch-settle-note-counts-one-landed-too-many", DROPS, "landed ${landedTotal(outcome.value)} branch(es) on main", "landed ${landedTotal(outcome.value) + 1} branch(es) on main", "a merge_batch that went pending says it landed one more branch than it did"),
  pending("m3710-pending-batch-settle-note-names-the-wrong-dropped-worker", DROPS, "worker ${f.workerSessionId.slice(0, 8)}: ${r}", "worker ${f.workerSessionId.slice(1, 9)}: ${r}", "a merge_batch that went pending lists a dropped candidate's reason under another worker id"),
  pending("m3711-pending-watermark-refusal-note-reads-as-an-ordinary-failure", WATERMARK, "[loom:merge-batch-watermark-unreadable] merge_batch [op", "[loom:merge-batch-failed] merge_batch [op", "a merge_batch that went pending and was refused for an unreadable watermark is told to the manager as an ordinary failure"),
  { id: "m3712-merge-route-reports-a-landed-merge-as-not-merged", file: "gateway/server.js", filter: DB_RED, find: "return reply.send(r.value);", replace: "return reply.send({ ...r.value, merged: false });", what: "the REST merge route answers a landed merge with merged false" },
  { id: "m3713-merge-route-drops-whether-the-gate-ran", file: "gateway/server.js", filter: DB_RED, find: "return reply.send(r.value);", replace: "return reply.send({ ...r.value, gateRan: undefined });", what: "the REST merge route no longer says whether the gate ran" },
  pending("m3714-pending-held-confirm-settle-note-says-the-merge-failed", "seq-gate-queue", "[loom:merge-done] ${who(opId)} merged.", "[loom:merge-failed] ${who(opId)} merged.", "a held worker_merge_confirm that went pending and landed is told to the manager as failed"),
  pending("m3715-pending-batch-settle-note-says-a-landed-batch-landed-nothing", DROPS, "[loom:merge-batch-done] merge_batch [op ${opId}] landed", "[loom:merge-batch-failed] merge_batch [op ${opId}] landed", "a merge_batch that went pending and landed is told to the manager as landing nothing"),
];
