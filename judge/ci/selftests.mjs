// Usage: node judge/ci/selftests.mjs [--fast]
// Runs the judge/ci selftests (selftest, modes-selftest, run-job-selftest) and the confirm selftest, which reads run.mjs --list and so goes red with it. --fast runs only modes-selftest and confirm-selftest (what a mutant run needs).
// Exit 0 only when every one passed. Each selftest is its own process; run this through gated-run.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const all = [path.join(here, "selftest.mjs"), path.join(here, "modes-selftest.mjs"), path.join(here, "..", "tools", "confirm-selftest.mjs")];
const chosen = process.argv.includes("--fast") ? all.slice(1) : [...all, path.join(here, "run-job-selftest.mjs")];
let failed = 0;
for (const script of chosen) {
  const status = spawnSync(process.execPath, [script], { stdio: "inherit" }).status ?? 2;
  console.log(`selftests: ${path.basename(script)} exit ${status}`);
  if (status !== 0) failed++;
}
console.log(failed ? `selftests: ${failed} FAILED` : "selftests: all passed");
process.exit(failed ? 1 : 0);
