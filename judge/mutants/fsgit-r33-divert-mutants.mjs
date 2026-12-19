// Mutants for the fs-git B1 mapping round 33 batch divert scenario (TS test batch-merge-diverted-not-cached): used m6839 and its control m6882 (fix round). Before m6882 the Windows run passed --control-filter, which cli.mjs applies to the identity control m00 only, so m6839 had no control of its own.
// PREDICTION, written before any run: m6839 takes branch-diverted out of the never-cached outcome set (reference orchestration/pending-ops.ts), so the second merge_batch call with the same workers is served the stale divert verdict: the gate-run count stays 1, nothing lands. Only the second-call checks (the run count, the landing, main's advance) go false; every check of the first call stays green. m6882 is the unchanged-daemon control.
const DIVERT = "merge-batch-refused-by-a-divert-in-its-gate";

export default [
  { id: "m6839-a-diverted-batch-verdict-is-served-from-the-cache-r33", file: "orchestration/pending-ops.js", filter: DIVERT, find: "\"post-gate-error\", \"branch-diverted\", \"fork-point-diverged\"", replace: "\"post-gate-error\", \"fork-point-diverged\"", what: "branch-diverted is no longer a never-cached outcome, so a re-call with the same candidate heads is answered with the stale divert refusal without running the gate" },
  { id: "m6882-control-identity-fsgit-r33-batch-divert", control: true, file: "index.js", find: "", replace: "", filter: DIVERT, what: "an unchanged daemon, to prove the batch divert scenario is green on it" },
];
