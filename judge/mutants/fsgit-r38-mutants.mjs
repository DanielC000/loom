// Mutants for the fs-git B1 mapping round 38: ids m7281 to m7284 (first pass) and m7285 to m7288 (fix round; m7289 to m7290 unused).
// PREDICTIONS (written before any run), for the repoPath guard of the advance (service.ts :27755 solo and :27825 batch). Scenarios: the trailing-separator ones start from a seeded watermark and read the held state; the other-repo ones start from an absent watermark.
//   m7281 the solo guard is deleted: a rebind to ANOTHER repo no longer skips the store, so the other-repo solo scenario sees a watermark under the key that now names the other repo.
//   m7282 the batch guard is deleted: the same for the other-repo batch scenario.
//   m7283 the solo guard compares the raw strings: the trailing-separator spelling is a mismatch, so the store is skipped and the watermark stays at the seed tip; the solo trailing-separator scenarios fail their advance check (its second element, "moved off the seed tip", reads false).
//   m7284 the batch guard compares the raw strings: the same for the batch trailing-separator scenarios.
//   m7285 the solo guard normalises only the project's current path (`literalRepoPathKey(currentRepoPath) !== repoPath`): the TS direction (caller repoPath WITH a separator, project plain) mismatches and skips, so only the TS-direction solo scenario fails its advance check; the reverse scenario (caller plain, project with a separator) still advances.
//   m7286 the same one-sided normalisation in the batch guard, killed by the TS-direction batch scenario.
//   m7287 the solo guard normalises only the caller's path (`currentRepoPath !== literalRepoPathKey(repoPath)`): the reverse direction mismatches, so only the reverse solo scenario fails its advance check.
//   m7288 the same for the batch guard, killed by the reverse batch scenario.
const SOLO = "landing-first-sight-seeds-nothing-when-the-repopath,landing-advances-the-watermark-when-the-repopath,landing-advances-the-watermark-when-the-callers-repopath";
const BATCH = "merge-batch-first-sight-seeds-nothing-when-the-repopath,merge-batch-advances-the-watermark-when-the-repopath,merge-batch-advances-the-watermark-when-the-callers-repopath";
const GUARD = "if (literalRepoPathKey(currentRepoPath) !== literalRepoPathKey(repoPath))\n                return;\n";
const RAW = "if (currentRepoPath !== repoPath)\n                return;\n";
const CURRENT_ONLY = "if (literalRepoPathKey(currentRepoPath) !== repoPath)\n                return;\n";
const CALLER_ONLY = "if (currentRepoPath !== literalRepoPathKey(repoPath))\n                return;\n";
const SOLO_TAIL = "            // @decision c013e8a5 round 2 — the seeded-stray NOTICE fires only AFTER both guards above pass: firing";
const BATCH_TAIL = "            // @decision c013e8a5 round 2 — same reorder as the solo twin: notice only after both guards pass.";

export default [
  { id: "m7281-solo-first-sight-ignores-a-rebind-to-another-repo-r38", file: "sessions/service.js", filter: SOLO, find: `            ${GUARD}${SOLO_TAIL}`, replace: SOLO_TAIL, what: "the solo first-sight advance no longer compares the landing's repoPath with the project's current one" },
  { id: "m7282-batch-first-sight-ignores-a-rebind-to-another-repo-r38", file: "sessions/service.js", filter: BATCH, find: `            ${GUARD}${BATCH_TAIL}`, replace: BATCH_TAIL, what: "the batch first-sight advance no longer compares the batch's repoPath with the project's current one" },
  { id: "m7283-solo-first-sight-compares-raw-repopath-strings-r38", file: "sessions/service.js", filter: SOLO, find: `            ${GUARD}${SOLO_TAIL}`, replace: `            ${RAW}${SOLO_TAIL}`, what: "the solo first-sight advance compares the two repoPaths as raw strings" },
  { id: "m7284-batch-first-sight-compares-raw-repopath-strings-r38", file: "sessions/service.js", filter: BATCH, find: `            ${GUARD}${BATCH_TAIL}`, replace: `            ${RAW}${BATCH_TAIL}`, what: "the batch first-sight advance compares the two repoPaths as raw strings" },
  { id: "m7285-solo-guard-normalises-only-the-projects-path-r38", file: "sessions/service.js", filter: SOLO, find: `            ${GUARD}${SOLO_TAIL}`, replace: `            ${CURRENT_ONLY}${SOLO_TAIL}`, what: "the solo advance guard normalises only the project's current path, not the landing's own" },
  { id: "m7286-batch-guard-normalises-only-the-projects-path-r38", file: "sessions/service.js", filter: BATCH, find: `            ${GUARD}${BATCH_TAIL}`, replace: `            ${CURRENT_ONLY}${BATCH_TAIL}`, what: "the batch advance guard normalises only the project's current path, not the batch's own" },
  { id: "m7287-solo-guard-normalises-only-the-callers-path-r38", file: "sessions/service.js", filter: SOLO, find: `            ${GUARD}${SOLO_TAIL}`, replace: `            ${CALLER_ONLY}${SOLO_TAIL}`, what: "the solo advance guard normalises only the landing's own path, not the project's current one" },
  { id: "m7288-batch-guard-normalises-only-the-callers-path-r38", file: "sessions/service.js", filter: BATCH, find: `            ${GUARD}${BATCH_TAIL}`, replace: `            ${CALLER_ONLY}${BATCH_TAIL}`, what: "the batch advance guard normalises only the batch's own path, not the project's current one" },
];
