// Usage (on a Linux box, in a built tree): node judge/ci/box-run.mjs [--shards N [--chunks i,j] | --mutants a,b | --scenarios id,id | --only text] [--lanes N (default 1)] --out <dir>
// The shapes are defined once, in box-args.mjs.
// The no-GitHub twin of the workflow: request.mjs's Linux jobs are dealt round-robin to N lanes, each lane its own copy of the built tree (a mutant run keeps
// scratch dirs inside its tree, so lanes cannot share one) and running its jobs one at a time through run-job.mjs; then seal.mjs. Exit 0 only when every job and the seal passed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SHAPE_FLAGS, parseShape, runPlan, shapeJobs } from "./box-args.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const USAGE = "usage: box-run.mjs [--shards N [--chunks i,j] | --mutants a,b | --scenarios id,id | --only text] [--lanes N | --max-lanes N] [--print-plan] --out <dir>";
const pairs = {};
const printPlan = process.argv.includes("--print-plan");
const argv = process.argv.slice(2).filter((a) => a !== "--print-plan");
for (let i = 0; i < argv.length; i += 2) { if (![...Object.keys(SHAPE_FLAGS), "--lanes", "--max-lanes", "--out"].includes(argv[i]) || argv[i + 1] === undefined || Object.hasOwn(pairs, argv[i])) { console.error(USAGE); process.exit(2); } pairs[argv[i]] = argv[i + 1]; }
const given = pairs["--lanes"] === undefined ? null : Number(pairs["--lanes"]);
const maxLanes = Number(pairs["--max-lanes"] ?? 1);
if (!pairs["--out"] || (given !== null && !(Number.isInteger(given) && given >= 1)) || !(Number.isInteger(maxLanes) && maxLanes >= 1)) { console.error(`box-run: --out and positive integer --lanes and --max-lanes are required\n${USAGE}`); process.exit(2); }
const out = path.resolve(pairs["--out"]);

const { shape, problems } = parseShape(pairs);
if (problems.length) { console.error(`box-run: ${problems.join("; ")}`); process.exit(2); }
let jobs;
try { jobs = shapeJobs(shape); } catch (e) { console.error(`box-run: ${e.message}`); process.exit(2); }

const plan = runPlan(shape, jobs.length, maxLanes);
const lanes = given ?? plan.lanes;
if (printPlan) { console.log(`${lanes} ${plan.needKb} ${plan.reserveKb}`); process.exit(0); }
console.log(`LANES ${lanes} jobs ${jobs.length}`);
const trees = Array.from({ length: lanes }, (_, k) => (k === 0 ? root : `${root}-lane${k}`));
const copies = trees.slice(1);
const runLane = (tree, mine) => new Promise((resolve) => {
  let worst = 0;
  const next = (i) => {
    if (i >= mine.length) return resolve(worst);
    console.log(`JOB ${mine[i].name} lane ${trees.indexOf(tree)}`);
    const child = spawn(process.execPath, [path.join(tree, "judge", "ci", "run-job.mjs"), out], { cwd: tree, stdio: "inherit", env: { ...process.env, JOB: JSON.stringify(mine[i]) } });
    child.on("close", (code) => { worst ||= code ?? 2; next(i + 1); });
  };
  next(0);
});
let exitCode = 1;
try {
  for (const c of copies) fs.cpSync(root, c, { recursive: true, verbatimSymlinks: true });
  const codes = await Promise.all(trees.map((t, k) => runLane(t, jobs.filter((_, j) => j % lanes === k))));
  const sealed = spawnSync(process.execPath, [path.join(root, "judge", "ci", "seal.mjs"), out], { stdio: "inherit" }).status;
  exitCode = sealed !== 0 ? 1 : codes.find((c) => c !== 0) ?? 0;
} finally {
  for (const c of copies) fs.rmSync(c, { recursive: true, force: true });
}
process.exit(exitCode);
