// Usage: node judge/runs/3fcfb786-r2/run-mutants.mjs <tip> <scratch-dir> <out-dir>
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

const MUTANTS = [
  { id: "m5105-cargo-test-drops-locked", file: STEPS, from: '["test", "--locked", "--color", "never", ...selection', to: '["test", "--color", "never", ...selection' },
  { id: "m5106-package-job-also-passes-workspace", file: STEPS, from: ': job.packages.flatMap((p) => ["-p", p]);', to: ': ["--workspace", ...job.packages.flatMap((p) => ["-p", p])];' },
  { id: "m5107-test-filter-loses-its-separator", file: STEPS, from: '["--", ...job.testFilter]', to: "[...job.testFilter]" },
  { id: "m5108-ts-scenarios-job-sets-rust-target", file: STEPS, from: "if (!rust) return [run];", to: 'if (!rust) return [{ ...run, env: { JUDGE_TARGET: "rust" } }];' },
  { id: "m5109-rust-scenarios-job-omits-rust-target", file: STEPS, from: '{ JUDGE_TARGET: "rust", JUDGE_DAEMON_CMD:', to: "{ JUDGE_DAEMON_CMD:" },
  { id: "m5110-cargo-job-name-carries-the-crates", file: REQ, from: "name: `${os}-cargo`,", to: 'name: `${os}-cargo-${(req.packages ?? ["workspace"]).join("-")}`,' },
  { id: "m5111-collect-accepts-zero-tests", file: LOG, from: "else if (totals.passed + totals.failed === 0)", to: "else if (false)" },
  { id: "m5112-collect-ignores-a-missing-expected-test", file: LOG, from: "if (!hits.length) problems.push", to: "if (false) problems.push" },
  { id: "m5113-scenarios-target-may-be-omitted", file: REQ, from: 'if (!["rust", "ts"].includes(req.target))', to: 'if (req.target !== undefined && !["rust", "ts"].includes(req.target))' },
  { id: "m5114-scenarios-accepts-a-cargo-only-key", file: REQ, from: "if (mode !== req.mode) for (const k of keys)", to: 'if (mode !== req.mode && !(req.mode === "scenarios" && mode === "cargo")) for (const k of keys)' },
  // the ids below are outside the card's m5105-m5114 range: it was spent, and these pin the later scope delta (no-skip env, red jobs, the hard cap, the link probe)
  { id: "x1-collect-accepts-an-ignored-expected-test", file: LOG, from: 'if (t.status === "ignored") problems.push', to: "if (false) problems.push" },
  { id: "x2-collect-refuses-a-red-job", file: LOG, from: 'if (t.status === "ignored") problems.push', to: 'if (t.status !== "ok") problems.push' },
  { id: "x3-cargo-job-drops-the-no-skip-env", file: STEPS, from: 'const TEST_ENV = { ...CARGO_ENV, LOOM_TEST_NO_SKIP: "1" };', to: "const TEST_ENV = { ...CARGO_ENV };" },
  { id: "x4-no-skip-env-leaks-to-the-rust-build", file: STEPS, from: '"-p", "loom"], env: CARGO_ENV, stopOnFail: true }', to: '"-p", "loom"], env: TEST_ENV, stopOnFail: true }' },
  { id: "x5-summary-hides-the-failed-test-names", file: "judge/ci/collect.mjs", from: "${totals.failed ? `", to: "${false ? `" },
  { id: "x6-collect-refuses-a-job-the-cap-killed", file: "judge/ci/collect.mjs", from: "if (!incomplete.includes(p.job)) for (const m of cargoLogProblems", to: "for (const m of cargoLogProblems" },
  { id: "x7-provenance-omits-the-link-probe", file: "judge/ci/provenance.mjs", from: "distro: distro(), ...probeLinks(),", to: "distro: distro()," },
  // added after the first real run (47529483355), where the setup-node pnpm cache post step failed both cargo jobs; run at tip d16905730
  // run at tip 00ad9e021, with the 200-character names and collect --tree --request
  { id: "x9-test-names-are-capped-at-80-characters", file: REQ, from: "const TEST_NAME = /^[\\w:]{1,200}$/;", to: "const TEST_NAME = /^[\\w:]{1,80}$/;" },
  { id: "x10-tree-collect-skips-the-cargo-checks", file: "judge/ci/collect.mjs", from: 'if (job?.kind === "cargo" && text !== null) {', to: 'if (job?.kind === "cargo" && text !== null && flag !== "--tree") {' },
  // run at tip 3e699d985, with expectOses, --no-fail-fast and the directory-symlink probe
  { id: "x11-collect-ignores-expectOses", file: "judge/ci/collect.mjs", from: "request.expectOses === undefined || request.expectOses.includes(job.os)", to: "true" },
  { id: "x12-cargo-test-fails-fast", file: STEPS, from: '...selection, "--no-fail-fast", ', to: "...selection, " },
  { id: "x13-provenance-probe-omits-the-directory-symlink", file: "judge/ci/links-probe.mjs", from: 'dirSymlink: attempt(() => fs.symlinkSync(targetDir, dirLink, "dir"), dirLink, { through: "inside.txt", text: "x" }),', to: 'dirSymlink: "ok",' },
  { id: "x8-cargo-job-asks-setup-node-for-a-pnpm-cache", file: ".github/workflows/judge-remote.yml", from: "cache: ${{ matrix.kind != 'cargo' && 'pnpm' || '' }}", to: "cache: pnpm" },
];
// optional whole ids after <out-dir> re-run just those mutants (an earlier run that exited 3, RAM never cleared, judged nothing); the control is re-run only when no id is named
const only = process.argv.slice(5);
const COPIED =["judge/ci", "judge/lib", "judge/mutants", "judge/tools", ".github/workflows"];

const files = git("ls-tree", "-r", "--name-only", tip, "--", ...COPIED).stdout.split("\n").filter(Boolean);
const blob = (p) => git("show", `${tip}:${p}`).stdout;
const copyTo = (dir) => { for (const p of files) { const dest = path.join(dir, p); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, blob(p)); } };
fs.mkdirSync(out, { recursive: true });

const run = (dir, log) => spawnSync(process.execPath, [path.join(dir, "judge", "tools", "gated-run.mjs"), "--wait-s", "500", "--run-s", "300", log, "--", process.execPath, path.join(dir, "judge", "ci", "modes-selftest.mjs")], { stdio: "inherit", cwd: dir, env: { ...process.env, JUDGE_WSL_EXE: "none" } }).status;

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
