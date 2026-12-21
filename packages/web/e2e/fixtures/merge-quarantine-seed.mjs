// Run as a child process with LOOM_HOME pointed at an ISOLATED daemon's own home, while that daemon is STOPPED
// (card 77986602). Plants merge-quarantine latches the next boot re-arms, through the daemon's own writer:
//   LOOM_E2E_MQ_RAISES  JSON [{ repoPath, branch, reason, opId? }] -> enterMergeQuarantine (a durable latch file)
//   LOOM_E2E_MQ_ORPHAN  a 24-hex stem -> a CORRUPT `<stem>.json` that matches no registered repo, which boot's
//                       PASS 2 fans out to every registered repo as a fail-closed placeholder.
// Refuses to run without LOOM_TEST=1 and an explicit LOOM_HOME, so it can never write into a real ~/.loom.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = process.env.LOOM_HOME;
if (process.env.LOOM_TEST !== "1" || !home || path.resolve(home) === path.resolve(os.homedir(), ".loom")) {
  console.error("merge-quarantine-seed: refusing — needs LOOM_TEST=1 and a throwaway LOOM_HOME");
  process.exit(2);
}

const { enterMergeQuarantine, MERGE_QUARANTINE_DIR } = await import("../../../daemon/dist/git/merge-quarantine.js");
for (const r of JSON.parse(process.env.LOOM_E2E_MQ_RAISES ?? "[]")) {
  enterMergeQuarantine(r.repoPath, r.branch, r.reason, r.opId);
}
const orphan = process.env.LOOM_E2E_MQ_ORPHAN;
if (orphan) {
  fs.mkdirSync(MERGE_QUARANTINE_DIR, { recursive: true });
  fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, `${orphan}.json`), "{");
}
process.stdout.write(MERGE_QUARANTINE_DIR);
