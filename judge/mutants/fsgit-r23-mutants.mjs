// Mutants for the fs-git B1 mapping round 23: m5972 and m5973 and their control m5974 serve scenarios/b1-fsgit-r23-shared-residue.mjs; m5972 also reaches the round 22 CLEAR_ONE scenario, which reads the same whole reason.
const TMP = "merge-quarantine-clear-of-one-of-two-missing-folders-sharing-a-torn-tmp-latch-keeps-the-file-and-both-return-on-a-restart";
const SAFETY = "merge-quarantine-clear-of-one-of-two-missing-folders-sharing-a-torn-safety-tmp-latch-keeps-the-file-and-both-return-on-a-restart";
const CLEAR_ONE = "merge-quarantine-clear-of-one-of-two-missing-folders-sharing-a-torn-latch-keeps-the-file-and-both-return-on-a-restart-until-it-is-cleared-by-id";

export default [
  { id: "m5972-a-clear-of-one-claimant-does-not-name-a-torn-file-another-claimant-shares", file: "git/merge-quarantine.js", filter: `${TMP},${SAFETY},${CLEAR_ONE}`, find: "        if (mine.some((p) => p.sharedCorruptLatch === true && latchBasenameStillOnDisk(p.sourceFile)))", replace: "        if (false)", what: "a clear of one claimant of a torn latch file no longer reports that the file is shared, so its reason says the folder will not re-divert" },
  { id: "m5973-a-clear-of-one-claimant-forgets-the-claimant-that-holds-a-temp-file", file: "git/merge-quarantine.js", filter: `${TMP},${SAFETY}`, find: "    const ownersOfResidue = (f) => new Set([...orphanLatchFileOwners(f), ...pendingSourceFileOwners(f, pendingOwnerExempt, exemptPendingEntries)]);", replace: "    const ownersOfResidue = (f) => new Set();", what: "the sweep of a temp file after a clear sees no claimant that still holds it" },
  { id: "m5974-control-identity-fsgit-r23-shared-residue-scenarios", control: true, file: "index.js", find: "", replace: "", filter: `${TMP},${SAFETY}`, what: "an unchanged daemon, to prove the round 23 scenarios are green on it" },
];
