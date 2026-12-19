// Usage: node judge/ci/run-job-selftest.mjs
// Two concurrent jobs share one out dir; each one's red scenario dump must be published under its own job name and no job may delete the other's.
// The real run-job.mjs, job-steps.mjs and gated-run.mjs run in a throwaway tree whose judge/run.mjs is a fake that keeps one dump and then waits for the other job's dump.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const judgeDir = path.join(here, "..");
const tmp = fs.mkdtempSync(path.join(process.env.LOOM_SCRATCH_DIR ?? os.tmpdir(), "run-job-selftest-"));
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`); };
const put = (rel, text) => { const f = path.join(tmp, "tree", rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const copy = (rel) => { const f = path.join(tmp, "tree", "judge", rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.copyFileSync(path.join(judgeDir, rel), f); };

const JOBS = ["job-a", "job-b"];
const barrier = path.join(tmp, "barrier");
const FAKE_JUDGE = `
import fs from "node:fs";
import path from "node:path";
const name = JSON.parse(process.env.JOB).name;
const mark = (n) => path.join(${JSON.stringify(barrier)}, n);
fs.mkdirSync(${JSON.stringify(barrier)}, { recursive: true });
fs.mkdirSync(process.env.JUDGE_KEEP_FAILURES_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.JUDGE_KEEP_FAILURES_DIR, "scenario-" + name + "-" + Date.now() + ".log"), "dump from " + name + "\\n");
fs.writeFileSync(mark(name), "");
const until = Date.now() + 60000;
while (Date.now() < until && !${JSON.stringify(JOBS)}.every((n) => fs.existsSync(mark(n)))) await new Promise((r) => setTimeout(r, 50));
process.exit(1);
`;

try {
  copy(path.join("ci", "run-job.mjs"));
  copy(path.join("ci", "job-steps.mjs"));
  copy(path.join("tools", "gated-run.mjs"));
  copy(path.join("lib", "scrub.mjs"));
  copy(path.join("lib", "ssh.mjs"));
  put(path.join("judge", "package.json"), '{"type":"module"}');
  put(path.join("judge", "ci", "box-args.mjs"), 'export const filterJobs = () => "1";\n');
  put(path.join("judge", "ci", "provenance.mjs"), "");
  put(path.join("judge", "run.mjs"), FAKE_JUDGE);

  const out = path.join(tmp, "out");
  const runJob = (name) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(tmp, "tree", "judge", "ci", "run-job.mjs"), out], { cwd: path.join(tmp, "tree"), stdio: "ignore", env: { ...process.env, JOB: JSON.stringify({ kind: "only", name, filter: "x" }) } });
    child.on("close", resolve);
  });
  await Promise.all(JOBS.map(runJob));

  const files = fs.readdirSync(out).filter((n) => n.includes("-failure-"));
  for (const name of JOBS) {
    const mine = files.filter((n) => n.startsWith(`${name}-failure-`));
    const bodies = mine.map((n) => fs.readFileSync(path.join(out, n), "utf8"));
    check(`${name}: exactly its own dump is published under its name`, mine.length === 1 && bodies[0] === `dump from ${name}\n`, JSON.stringify({ mine, bodies }));
  }
  check("no dump is published under a name other than the two jobs'", files.length === JOBS.length, JSON.stringify(files));
  check("no kept-failures dir is left beside out", !fs.readdirSync(tmp).some((n) => n.includes("kept-failures")), JSON.stringify(fs.readdirSync(tmp)));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `run-job-selftest: ${failed} FAILED` : "run-job-selftest: all passed");
process.exit(failed ? 1 : 0);
