// Usage: JOB='<one matrix entry from plan.mjs, JSON>' node judge/ci/run-job.mjs <out-dir>
// Runs one remote job from the repo root this script lives in: provenance, then the steps job-steps.mjs lists for the job (the preflight tools for chunk 0, the chunk, the mutant, cargo test, or the Rust build and the scenarios), each through
// gated-run (RAM gate, fail-closed scrub, --run-s cap). The workflow and box-run.mjs both call this, so the judge command lines exist once.
// Exit: 0 when every step was green, else the first non-zero step status. The logs are NOT yet safe to publish: run seal.mjs on <out-dir>.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { filterJobs } from "./box-args.mjs";
import { WAIT_S, stepsFor } from "./job-steps.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = path.resolve(process.argv[2] ?? "");
let job;
try { job = JSON.parse(process.env.JOB ?? ""); } catch { job = null; }
if (!process.argv[2] || !job?.name || !["chunk", "mutant", "scenarios", "only", "cargo"].includes(job.kind)) { console.error("usage: JOB='<matrix entry json>' run-job.mjs <out-dir>"); process.exit(2); }
fs.mkdirSync(out, { recursive: true });

// a filtered or named run splits into this many shard processes (one daemon each); the box sets it from its measured headroom, every other caller keeps one
const FILTER_JOBS = filterJobs(process.env);
const node = (args, opts = {}) => spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", ...opts }).status ?? 2;
const gated = (step) => node([path.join(root, "judge", "tools", "gated-run.mjs"), "--wait-s", String(WAIT_S), "--run-s", String(step.runS), path.join(out, step.log), "--", step.cmd, ...step.args], { env: { ...process.env, ...step.env } });

// the judge keeps a red scenario's daemon output as a .log; only .txt/.json may be published, so the logs are republished beside the others
// one dir per job: jobs sharing an out (box lanes, parallel runs) must neither sweep nor delete each other's dumps
const keptDir = path.join(out, "..", `${path.basename(out)}-kept-failures-${job.name}`);
fs.rmSync(keptDir, { recursive: true, force: true });
process.env.JUDGE_KEEP_FAILURES_DIR = keptDir;

const statuses = [node([path.join(root, "judge", "ci", "provenance.mjs"), path.join(out, `${job.name}-provenance.txt`), job.name])];
for (const step of stepsFor(job, { root, out, node: process.execPath, platform: process.platform, filterJobs: FILTER_JOBS })) {
  const status = gated(step);
  statuses.push(status);
  if (status !== 0 && step.stopOnFail) break;
}
if (fs.existsSync(keptDir)) {
  for (const f of fs.readdirSync(keptDir).filter((n) => n.endsWith(".log"))) fs.copyFileSync(path.join(keptDir, f), path.join(out, `${job.name}-failure-${f.slice(0, -4)}.txt`));
  fs.rmSync(keptDir, { recursive: true, force: true });
}
process.exit(statuses.find((s) => s !== 0) ?? 0);
