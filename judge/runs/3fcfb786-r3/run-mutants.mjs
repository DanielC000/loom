// Usage: node judge/runs/3fcfb786-r3/run-mutants.mjs <tip> <scratch-dir> <out-dir>
// For each mutant below: a scratch copy of judge/{ci,lib,mutants,tools} and the workflow, taken from `git show <tip>:<path>` (the worktree is never touched), one text edit applied to the copy,
// `diff -u` of that edit written to <out>/<id>.diff.txt, and modes-selftest.mjs run IN THE COPY through gated-run into <out>/<id>.txt. Mutant ids are the whole id, never a substring.
// <out>/control.txt is the same run of an unmutated copy. A mutant is killed when its log ends EXIT=1 and holds a FAIL line; the control must end EXIT=0 with none.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [tip, scratch, outArg] = process.argv.slice(2);
const out = outArg && path.resolve(outArg);
if (!tip || !scratch || !out) { console.error("usage: run-mutants.mjs <tip> <scratch-dir> <out-dir>"); process.exit(2); }
const git = (...a) => spawnSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 });
const STEPS = "judge/ci/job-steps.mjs";
const REQ = "judge/ci/request.mjs";
const LOG = "judge/ci/cargo-log.mjs";

const COLLECT = "judge/ci/collect.mjs";
const JOBSTEPS = STEPS;
const RUNJOB = "judge/ci/run-job.mjs";
const PROV = "judge/ci/provenance.mjs";
const LINKS = "judge/ci/links-probe.mjs";
const MUTANTS = [
  // the earlier mutants whose edited text changed or whose claim in the r2 README was unverified (m5105, m5107, x5, x6, x13); run at the current code
  { id: "m5105-cargo-test-drops-locked", file: STEPS, from: '["test", "--locked", "--color", "never", ...selection', to: '["test", "--color", "never", ...selection' },
  { id: "m5107-test-filter-loses-its-separator", file: STEPS, from: '["--", ...job.testFilter]', to: "[...job.testFilter]" },
  { id: "x5-summary-hides-the-failed-test-names", file: COLLECT, from: "${totals.failed ? `", to: "${false ? `" },
  { id: "x6-collect-refuses-a-job-the-cap-killed", file: COLLECT, from: "if (!incomplete.includes(p.job)) for (const m of cargoLogProblems", to: "for (const m of cargoLogProblems" },
  { id: "x13-provenance-probe-omits-the-directory-symlink", file: LINKS, from: 'dirSymlink: attempt(() => symlink(targetDir, dirLink, "dir"), dirLink, { through: "inside.txt", text: "x" }),', to: 'dirSymlink: "ok",' },
  // M1: an expected test is a whole name or a :: tail, and one that names two tests is ambiguous
  { id: "y1-expected-test-matches-as-a-substring", file: LOG, from: "t.name === want || t.name.endsWith(`::${want}`)", to: "t.name.includes(want)" },
  { id: "y2-ambiguous-expected-test-is-accepted", file: LOG, from: "if (names.length > 1) {", to: "if (false) {" },
  { id: "y3-leaf-match-ignores-the-module-boundary", file: LOG, from: "t.name.endsWith(`::${want}`)", to: "t.name.endsWith(want)" },
  // M2: provenance records the job the runner received and collect compares it with the plan
  { id: "y4-collect-ignores-the-received-job", file: COLLECT, from: "if (plannedJob && p.jobJson !== canonicalJson(plannedJob))", to: "if (false && plannedJob && p.jobJson !== canonicalJson(plannedJob))" },
  { id: "y5-provenance-omits-the-received-job", file: PROV, from: "job: name, jobJson: receivedJob(e.JOB), runId", to: "job: name, runId" },
  { id: "y6-tree-request-without-a-source-tree-is-trusted", file: COLLECT, from: "if (request.sourceTree !== sourceTree) throw", to: "if (request.sourceTree !== undefined && request.sourceTree !== sourceTree) throw" },
  { id: "y7-request-may-carry-expectOses", file: COLLECT, from: "if (request.expectOses !== undefined) throw", to: "if (false) throw" },
  { id: "y8-canonical-job-depends-on-key-order", file: "judge/ci/job-json.mjs", from: "Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))", to: "Object.entries(v)" },
  // M3: the log proves which daemon ran; run-job delivers the step env
  { id: "y9-run-job-drops-the-step-env", file: RUNJOB, from: "{ env: { ...process.env, ...step.env } }", to: "{}" },
  { id: "y10-collect-does-not-require-the-daemon-line", file: COLLECT, from: 'if (job?.kind === "scenarios" && text !== null && !incomplete.includes(p.job)) {', to: "if (false) {" },
  { id: "y11-rust-job-accepts-any-daemon", file: COLLECT, from: 'named[1] === "rust" && named[2] === "1" && BUILT.test(named[3].trim())', to: "true" },
  { id: "y12-ts-job-accepts-the-rust-daemon", file: COLLECT, from: 'named[1] !== "unset" || named[3].split(" ").some((e) => BUILT.test(e))', to: "false" },
  { id: "y13-run-names-no-daemon", file: "judge/run.mjs", from: 'if (!args.includes("--shard")) { const cmd', to: 'if (false) { const cmd' },
  // minors
  { id: "y14-aborted-test-binary-is-not-flagged", file: COLLECT, from: '${exit !== "0" && !totals.failed && !incomplete.includes(p.job) ? `', to: '${false ? `' },
  { id: "y15-tree-collect-without-request-stays-silent", file: COLLECT, from: "cargoUnchecked.length ? `cargoChecks=NOT RUN", to: "false ? `cargoChecks=NOT RUN" },
  { id: "y16-scenarios-cap-over-the-job-timeout", file: JOBSTEPS, from: "runS: SCENARIOS_JUDGE_S,", to: "runS: RUN_S," },
  { id: "y17-a-request-may-name-64-scenarios", file: REQ, from: "const MAX_SCENARIOS = 48;", to: "const MAX_SCENARIOS = 64;" },
  // round 4
  { id: "z1-list-prints-the-judge-line", file: "judge/run.mjs", from: 'if (args.includes("--list")) { await new Promise', to: 'console.log("judge: target=unset elements=1 daemon=x"); if (args.includes("--list")) { await new Promise' },
  { id: "z2-tree-collect-ignores-the-recorded-job", file: COLLECT, from: "const job = planned ? planned.find((j) => j.name === p.job) : recorded;", to: "const job = planned ? planned.find((j) => j.name === p.job) : undefined;" },
  { id: "z3-unchecked-daemon-stays-silent", file: COLLECT, from: "daemonUnchecked.length ? `daemonChecks=NOT RUN", to: "false ? `daemonChecks=NOT RUN" },
  { id: "z4-same-path-in-two-crates-is-one-test", file: LOG, from: "`${t.bin ? `${t.bin}: ` : \"\"}${t.name}`", to: "t.name" },
  { id: "z5-crate-headers-are-not-read", file: LOG, from: "const b = BINARY_LINE.exec(l) ?? DOCTEST_LINE.exec(l);", to: "const b = null;" },
  { id: "z6-should-panic-lines-are-not-parsed", file: LOG, from: "(\\S+)(?: - should panic)? ", to: "(\\S+) " },
  { id: "z7-two-element-daemon-is-accepted", file: COLLECT, from: 'named[2] === "1" && ', to: "" },
  { id: "z8-ts-job-accepts-the-binary-as-a-later-element", file: COLLECT, from: 'named[3].split(" ").some((e) => BUILT.test(e))', to: "false" },
  { id: "z9-run-job-env-is-not-the-steps-env", file: RUNJOB, from: "{ env: { ...process.env, ...step.env } }", to: "{ env: { ...process.env } }" },
  { id: "y18-run-job-waits-longer-than-the-timeout-allows", file: JOBSTEPS, from: "export const WAIT_S = 300;", to: "export const WAIT_S = 3000;" },
];
// optional whole ids after <out-dir> re-run just those mutants (an earlier run that exited 3, RAM never cleared, judged nothing); the control is re-run only when no id is named
const only = process.argv.slice(5);
const COPIED = ["judge/ci", "judge/lib", "judge/mutants", "judge/tools", ".github/workflows", "judge/run.mjs", "judge/fixtures", "judge/traceability", "judge/scenarios", "judge/reference.json", ".gitignore", ".gitattributes"];

const files = git("ls-tree", "-r", "--name-only", tip, "--", ...COPIED).stdout.split("\n").filter(Boolean);
const blob = (p) => git("show", `${tip}:${p}`).stdout;
const copyTo = (dir) => { for (const p of files) { const dest = path.join(dir, p); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, blob(p)); } };
fs.mkdirSync(out, { recursive: true });
for (const m of MUTANTS) { const n = blob(m.file).split(m.from).length - 1; if (n !== 1) { console.error(`${m.id}: the edited text occurs ${n} times in ${m.file} at ${tip}, not once`); process.exit(2); } }

const run1 = (dir, log) => spawnSync(process.execPath, [path.join(dir, "judge", "tools", "gated-run.mjs"), "--wait-s", "500", "--run-s", "900", log, "--", process.execPath, path.join(dir, "judge", "ci", "selftests.mjs"), "--fast"], { stdio: "inherit", cwd: dir, env: { ...process.env, JUDGE_WSL_EXE: "none" } }).status;

const run = (dir, log) => { for (let i = 0; i < 4; i++) { const st = run1(dir, log); if (st !== 3) return st; } return 3; };

const controlDir = path.join(scratch, "control");
fs.rmSync(controlDir, { recursive: true, force: true });
copyTo(controlDir);
if (!only.length) console.log(`control: gated-run status ${run(controlDir, path.join(out, "control.txt"))}`);
for (const m of MUTANTS.filter((x) => !only.length || only.includes(x.id))) {
  const dir = path.join(scratch, m.id);
  fs.rmSync(dir, { recursive: true, force: true });
  copyTo(dir);
  const target = path.join(dir, m.file);
  const before = fs.readFileSync(target, "utf8");
  if (before.split(m.from).length !== 2) { console.error(`${m.id}: the edited text must occur exactly once in ${m.file}`); process.exit(2); }
  fs.writeFileSync(target, before.replace(m.from, () => m.to));
  const diff = spawnSync("diff", ["-u", "--label", `a/${m.file}`, "--label", `b/${m.file}`, path.join(controlDir, m.file), target], { encoding: "utf8" }).stdout;
  fs.writeFileSync(path.join(out, `${m.id}.diff.txt`), diff);
  console.log(`${m.id}: gated-run status ${run(dir, path.join(out, `${m.id}.txt`))}`);
}
