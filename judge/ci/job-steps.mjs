// The command lines of one remote job, as data: run-job.mjs runs them, selftest.mjs asserts them. A step is { log, runS, cmd, args, env?, stopOnFail? }.
import path from "node:path";

// workflow timeout-minutes 350 = 21000 s; chunk 0's worst case is 1800+300 (preflight) + RUN_S+300 = 19200 s, leaving 30 min for checkout, install, build and seal
export const RUN_S = 16800;
const PREFLIGHT_S = 1800;
/** The longest gated-run waits for free RAM before a step; run-job.mjs passes it, and every step's cap plus this must fit its job's timeout (modes-selftest). */
export const WAIT_S = 300;
export const CARGO_TEST_S = 5400;
export const CARGO_BUILD_S = 3600;
// a scenario takes about a minute, so the 48 a request may name (request.mjs MAX_SCENARIOS) fit this cap; the workflow gives a scenarios job 180 minutes: build 3600 + judge 3600 + two 300 s gate waits leave 50 minutes for setup
export const SCENARIOS_JUDGE_S = 3600;
const CARGO_ENV = { CARGO_TERM_COLOR: "never", CARGO_TERM_PROGRESS_WHEN: "never" };
// a test that would SKIP for a missing host capability (a refused junction, 8.3 names off) fails instead, so an `... ok` of an expected test is never a hidden skip
const TEST_ENV = { ...CARGO_ENV, LOOM_TEST_NO_SKIP: "1" };

/** The Rust daemon the scenarios of a target-rust job drive; the build below produces it. */
export const rustBinary = (root, platform) => path.join(root, "target", "debug", platform === "win32" ? "loom.exe" : "loom");

/** ctx: { root, out, node (the node binary), platform, filterJobs (shard processes of a filtered run) }. */
export function stepsFor(job, ctx) {
  const { root, out, node, platform, filterJobs } = ctx;
  const judge = (...a) => path.join(root, "judge", ...a);
  const log = (suffix = "") => `${job.name}${suffix}.txt`;
  if (job.kind === "cargo") {
    const selection = job.workspace ? ["--workspace"] : job.packages.flatMap((p) => ["-p", p]);
    return [{ log: log(), runS: CARGO_TEST_S, cmd: "cargo", args: ["test", "--locked", "--color", "never", ...selection, "--no-fail-fast", ...(job.testFilter ? ["--", ...job.testFilter] : [])], env: TEST_ENV }];
  }
  if (job.kind === "scenarios") {
    const rust = job.target === "rust";
    const run = { log: log(), runS: SCENARIOS_JUDGE_S, cmd: node, args: [judge("run.mjs"), "--jobs", filterJobs, "--scenario-id", job.ids.join(",")] };
    if (!rust) return [run];
    return [
      { log: log("-build"), runS: CARGO_BUILD_S, cmd: "cargo", args: ["build", "--locked", "--color", "never", "-p", "loom"], env: CARGO_ENV, stopOnFail: true },
      { ...run, env: { JUDGE_TARGET: "rust", JUDGE_DAEMON_CMD: JSON.stringify([rustBinary(root, platform)]) } },
    ];
  }
  if (job.kind === "only") return [{ log: log(), runS: RUN_S, cmd: node, args: [judge("run.mjs"), "--jobs", filterJobs, "--filter", job.filter] }];
  if (job.kind === "chunk") {
    return [
      ...(job.shard === 0 ? [{ log: log("-preflight"), runS: PREFLIGHT_S, cmd: node, args: [judge("ci", "preflight.mjs")] }] : []),
      { log: log(), runS: RUN_S, cmd: node, args: [judge("tools", "run-chunk.mjs"), `${job.shard}/${job.shards}`] },
    ];
  }
  return [{ log: log(), runS: RUN_S, cmd: node, args: [judge("mutants", "run-mutants.mjs"), "--only", job.mutant, ...(job.controlFilter ? ["--control-filter", job.controlFilter] : []), "--log-dir", path.join(out, `${job.name}-logs`), "--report", path.join(out, `${job.name}-report.json`)] }];
}
