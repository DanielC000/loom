#!/usr/bin/env node
// Self-test of the argument front door of judge/run.mjs and of every judge entry point that reads, writes or spawns on argv:
// --help/-h prints usage and exits 0, an unknown flag exits 2, and neither reads a scenario, runs a tool or writes a file.
// Everything runs as COPIES in scratch dirs, never the real tree: run.mjs beside stub pre-run tools and a stub scenario that record every use
// (so a regression cannot start a judge), the other scripts beside a copy of the traceability and mutant data whose bytes are compared before and after.
// Pins the full list of flags run.mjs accepts, and that every flag its callers and README pass is in it.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sfl-"));
let failures = 0;
const t = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures++; };
const copy = (dst, rels) => { for (const r of rels) { fs.mkdirSync(path.dirname(path.join(dst, r)), { recursive: true }); fs.cpSync(path.join(root, r), path.join(dst, r), { recursive: true }); } };
const node = (cwd, args, env = {}) => spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, JUDGE_DAEMON_CMD: "", CI: "", ...env } });
const treeHash = (dir) => {
  const h = crypto.createHash("sha256");
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else h.update(`${path.relative(dir, p)}\0`).update(fs.readFileSync(p)); } };
  walk(dir);
  return h.digest("hex");
};
const flagsIn = (text) => [...text.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)].map((m) => m[1]);

try {
  // run.mjs: beside stub pre-run tools and one stub scenario, each appending to a marker file.
  const run = path.join(tmp, "run");
  copy(run, ["run.mjs", "lib", "fixtures", "traceability", "mutants/script-args.mjs", "reference.json"]);
  const mark = path.join(tmp, "marker.log");
  const note = (what) => `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(mark)}, ${JSON.stringify(`${what}\n`)});\n`;
  const { preRunTools } = await import(pathToFileURL(path.join(run, "lib", "pre-run.mjs")).href);
  const fullTools = preRunTools({});
  fs.mkdirSync(path.join(run, "tools"));
  for (const tool of fullTools) fs.writeFileSync(path.join(run, "tools", tool), note(`tool ${tool}`));
  fs.mkdirSync(path.join(run, "scenarios"));
  fs.writeFileSync(path.join(run, "scenarios", "stub.mjs"), `${note("scenario-imported")}export default [];\n`);
  const runJudge = (...a) => { fs.rmSync(mark, { force: true }); return { ...node(run, [path.join(run, "run.mjs"), ...a], { JUDGE_DAEMON_CMD: "" }), touched: fs.existsSync(mark) }; };

  for (const flag of ["--help", "-h"]) {
    const r = runJudge(flag);
    t(`run.mjs ${flag} prints usage and exits 0`, r.status === 0 && /usage: node judge\/run\.mjs/.test(r.stdout));
    t(`run.mjs ${flag} runs no pre-run tool and reads no scenario`, !r.touched);
  }
  for (const [bad, offender] of [[["--bogus"], "--bogus"], [["--filter=x"], "--filter=x"], [["--list=1"], "--list=1"], [["--jobs2"], "--jobs2"], [["--check-finds"], "--check-finds"], [["--bail", "--lst"], "--lst"], [["--filter", "x", "--nope"], "--nope"], [["-x"], "-x"], [["stray"], "stray"]]) {
    const r = runJudge(...bad);
    t(`run.mjs ${bad.join(" ")} exits 2 with the usage on stderr`, r.status === 2 && r.stderr.includes(`unknown argument: ${offender}`) && /usage:/.test(r.stderr));
    t(`run.mjs ${bad.join(" ")} runs no pre-run tool and reads no scenario`, !r.touched);
  }

  // pnpm forwards the literal `--` of `pnpm run judge -- --list`: a lone `--` is a no-op that is dropped, and the rest parses as usual.
  const listed = runJudge("--", "--list");
  const listedMarks = fs.existsSync(mark) ? fs.readFileSync(mark, "utf8").trim() : "";
  t("run.mjs -- --list lists (exit 0, the scenarios are read, no pre-run tool runs)", listed.status === 0 && !/unknown argument/.test(listed.stderr) && listedMarks === "scenario-imported");
  for (const bad of [["--", "--bogus"], ["--bogus", "--"], ["--", "--filter=x"], ["--", "stray"]]) {
    const offender = bad.find((a) => a !== "--");
    const r = runJudge(...bad);
    t(`run.mjs ${bad.join(" ")} exits 2 naming ${offender}, runs no pre-run tool and reads no scenario`, r.status === 2 && r.stderr.includes(`unknown argument: ${offender}`) && !r.touched);
  }
  const lone = runJudge("--");
  t("run.mjs -- alone behaves as no arguments (the full pre-run tools run, then 'no scenarios selected')", !/unknown argument/.test(lone.stderr) && lone.touched && /no scenarios selected/.test(lone.stderr) && fs.readFileSync(mark, "utf8").includes(`tool ${fullTools[0]}`));
  const filtered = runJudge("--", "--filter", "x");
  t("run.mjs -- --filter x is a filtered run (the reap-tier tools are skipped)", !/unknown argument/.test(filtered.stderr) && !fs.readFileSync(mark, "utf8").includes("tool reap-engines-selftest.mjs"));
  for (const help of [["--help", "--"], ["--", "--help"]]) {
    const r = runJudge(...help);
    t(`run.mjs ${help.join(" ")} prints usage and exits 0`, r.status === 0 && /usage: node judge\/run\.mjs/.test(r.stdout) && !r.touched);
  }

  const noArg = runJudge();
  const order = fs.existsSync(mark) ? fs.readFileSync(mark, "utf8").trim().split("\n") : [];
  t("no arguments (the gate command): every full-run pre-run tool runs in order, then the scenarios are read", JSON.stringify(order) === JSON.stringify([...fullTools.map((x) => `tool ${x}`), "scenario-imported"]));
  t("no arguments: with no scenario to run it stops with 'no scenarios selected' (exit 2), never an 'unknown argument'", noArg.status === 2 && /no scenarios selected/.test(noArg.stderr) && !/unknown argument/.test(noArg.stderr));

  // The complete accepted list: each flag, in the spelling callers use, gets past the front door (and then meets the empty scenario list).
  const ACCEPTED = [
    ["--list"], ["--filter", "x"], ["--scenario-id", "x"], ["--update-goldens"], ["--bail"], ["--coverage", "c.json"], ["--jobs", "1"], ["--shard", "0/2"],
    ["--skip-notes-check", "--filter", "x"], ["--bail-file", "b"],
  ];
  for (const a of ACCEPTED) { const r = runJudge(...a); t(`run.mjs accepts ${a.join(" ")}`, !/unknown argument/.test(r.stderr) && r.status !== null); }
  const mutantRun = node(run, [path.join(run, "run.mjs"), "--mutant-run", "--jobs", "1", "--scenario-id", "x", "--bail"], { JUDGE_DAEMON_CMD: "node .judge-mutant-x/index.js" });
  t("run.mjs accepts the mutant runners' --mutant-run --jobs 1 --scenario-id <id> --bail", !/unknown argument/.test(mutantRun.stderr) && /no scenario with id|no scenarios selected/.test(mutantRun.stderr));
  const acceptedFlags = new Set(ACCEPTED.flat().filter((a) => a.startsWith("--")).concat("--mutant-run"));
  t("the accepted list pinned here is the eleven flags run.mjs documents plus the internal --bail-file", acceptedFlags.size === 11);

  // Every flag a caller or the docs hand to run.mjs must be in that list.
  const passed = new Map();
  const sources = new Set();
  const found = (flag, from) => { passed.set(flag, from); sources.add(`${flag}@${from}`); };
  const CALLERS = ["lib/shards.mjs", "lib/sequence.mjs", "mutants/confirm.mjs", "mutants/run-independent.mjs", "mutants/run-mutants.mjs", "tools/run-chunk.mjs", "tools/sample-tree.mjs"];
  for (const f of CALLERS) {
    for (const line of fs.readFileSync(path.join(root, f), "utf8").split(/\r?\n/)) if (/run\.mjs|runFile|childArgs|\bpick\b/.test(line) && !/^\s*\/\//.test(line)) for (const flag of flagsIn(line.replace(/\s\/\/.*$/, ""))) found(flag, f);
  }
  const sampleTree = fs.readFileSync(path.join(root, "tools", "sample-tree.mjs"), "utf8");
  for (const m of sampleTree.matchAll(/node judge\/tools\/sample-tree\.mjs([^\r\n]*)/g)) for (const flag of flagsIn(m[1])) found(flag, "tools/sample-tree.mjs");
  t("sample-tree.mjs hands its own arguments to run.mjs unchanged (its flags are run.mjs's flags, checked below)", /\[run, \.\.\.process\.argv\.slice\(2\)\]/.test(sampleTree));
  t("control: the scan reaches run-independent's pick (--mutant-run, --shard), sequence.mjs's replay (--jobs) and sample-tree's usage line", ["--shard@mutants/run-independent.mjs", "--mutant-run@mutants/run-independent.mjs", "--jobs@lib/sequence.mjs", "--jobs@tools/sample-tree.mjs"].every((s) => sources.has(s)));
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  for (const m of readme.matchAll(/node judge\/run\.mjs([^`\n#]*)/g)) for (const flag of flagsIn(m[1])) found(flag, "README.md");
  t("control: the caller scan finds the flags it should (--shard, --bail-file, --mutant-run, --scenario-id, --filter, --coverage)", ["--shard", "--bail-file", "--mutant-run", "--scenario-id", "--filter", "--coverage"].every((f) => passed.has(f)));
  const missing = [...passed].filter(([flag]) => !acceptedFlags.has(flag));
  t(`every flag a caller or the README passes to run.mjs is accepted (not accepted: ${missing.map(([f, from]) => `${f} from ${from}`).join(", ") || "none"})`, missing.length === 0);

  // The other entry points, as copies beside the real traceability, mutant and scenario data; the bytes must be identical afterwards.
  const other = path.join(tmp, "other");
  copy(other, ["lib", "mutants", "tools", "traceability", "scenarios", "fixtures", "goldens", "TRACEABILITY.md", "reference.json"]);
  const SCRIPTS = [
    "traceability/build-matrix.mjs", "traceability/map-b1.mjs", "traceability/extract-inventory.mjs", "traceability/sample-b1.mjs",
    "tools/check-row-notes.mjs", "tools/run-chunk.mjs", "tools/seq-sessions-sim.mjs", "tools/slice-compare.mjs", "tools/slice-real-claude.mjs",
    "mutants/independent-summary.mjs", "mutants/sample-curated.mjs",
  ];
  const before = treeHash(other);
  for (const s of SCRIPTS) {
    for (const flag of ["--help", "-h"]) {
      const r = node(other, [path.join(other, s), flag]);
      t(`${s} ${flag} prints usage and exits 0`, r.status === 0 && /usage: /.test(r.stdout));
    }
    for (const bad of ["--bogus", "--check-finds"]) {
      const r = node(other, [path.join(other, s), bad], { LOOM_ALLOW_REAL_ENGINE: "" });
      t(`${s} ${bad} exits 2 with 'unknown argument' and the usage`, r.status === 2 && r.stderr.includes(`unknown argument: ${bad}`) && /usage:/.test(r.stderr));
    }
  }
  // The `--` rule on the shared helper itself, through a probe beside the copy: the `--` is dropped from the checked list and from process.argv, so positionals still sit at argv[2] and the rest parses as usual.
  const probeFile = path.join(other, "mutants", "args-probe.mjs");
  fs.writeFileSync(probeFile, `import { refuseUnknownFlags } from "./script-args.mjs";\nrefuseUnknownFlags(process.argv.slice(2), { positional: process.env.PROBE_POSITIONAL === "1", bool: ["--x"], usage: "usage: probe" });\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`);
  const probe1 = node(other, [probeFile, "--x", "--", "7"], { PROBE_POSITIONAL: "1" });
  t("a flag and a positional around a lone -- print as [\"--x\",\"7\"] with the -- dropped", probe1.status === 0 && probe1.stdout.trim() === JSON.stringify(["--x", "7"]));
  const probe2 = node(other, [probeFile, "--", "--x", "--bogus"], { PROBE_POSITIONAL: "0" });
  t("flags after -- are still checked: an unknown one exits 2 naming it", probe2.status === 2 && probe2.stderr.includes("unknown argument: --bogus"));
  const probe3 = node(other, [probeFile, "--", "--x", "--"], { PROBE_POSITIONAL: "0" });
  t("each lone -- is dropped (two of them, and a trailing one, are satisfied)", probe3.status === 0 && probe3.stdout.trim() === JSON.stringify(["--x"]));
  fs.rmSync(probeFile);
  // The judge:mutants script (run-mutants.mjs, its own parser): parseArgs is checked directly, since a real `-- --only x` would run mutants; the refusal and help paths run for real, before anything is read.
  const { parseArgs } = await import(pathToFileURL(path.join(root, "mutants", "cli.mjs")).href);
  const viaPnpm = parseArgs(["--", "--only", "x"]);
  t("run-mutants parseArgs(-- --only x) reads --only x with no error (what `pnpm judge:mutants -- --only x` forwards)", viaPnpm.only === "x" && viaPnpm.error === null);
  t("run-mutants parseArgs(-- --bogus) still reports the unknown argument", parseArgs(["--", "--bogus"]).error === "unknown argument: --bogus");
  const mutants = node(root, [path.join(root, "mutants", "run-mutants.mjs"), "--", "--bogus"]);
  t("run-mutants.mjs -- --bogus exits 2 naming --bogus, with the usage", mutants.status === 2 && mutants.stderr.includes("unknown argument: --bogus") && /usage:/.test(mutants.stderr));
  const mutantsHelp = node(root, [path.join(root, "mutants", "run-mutants.mjs"), "--", "--help"]);
  t("run-mutants.mjs -- --help prints usage and exits 0", mutantsHelp.status === 0 && /usage: node judge\/mutants\/run-mutants\.mjs/.test(mutantsHelp.stdout));
  t("none of them wrote, changed or removed a file (the real TRACEABILITY.md copy included)", treeHash(other) === before);

  // The one that boots a daemon is not run, even in a copy: the call must come before any daemon, spawn or file read.
  const probe = fs.readFileSync(path.join(root, "tools", "session-stall-probe.mjs"), "utf8");
  t("session-stall-probe.mjs calls refuseUnknownFlags before it boots a daemon (source check; the script is not run)", /refuseUnknownFlags\(/.test(probe) && probe.indexOf("refuseUnknownFlags(") < probe.search(/new DaemonProcess|new Ctx/));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
