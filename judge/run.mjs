#!/usr/bin/env node
// Exit 0: all selected scenarios green; 1: any red; 2: harness/usage error.
//   node judge/run.mjs [--filter <substr>[,<substr>...] | --scenario-id <exact-id>[,<exact-id>...]] [--list] [--update-goldens] [--bail] [--coverage <out.json>] [--jobs <n>] [--shard <i>/<n>] [--skip-notes-check (with --filter only)] [--mutant-run (needs a .judge-mutant- JUDGE_DAEMON_CMD)]
// A full unfiltered run splits into shard processes (one daemon each; count: --jobs, else LOOM_JUDGE_JOBS, else adaptive from free RAM and CPUs, see lib/shards.mjs); --filter/--bail/--shard run in-process.
// Daemon under test: JUDGE_DAEMON_CMD (default: this checkout's TS daemon, packages/daemon/dist/index.js).
import "./lib/run-flags.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scrubProcessGitEnv } from "./lib/git-env.mjs";
import { daemonLine } from "./lib/daemon.mjs";
import { updateRefusal } from "./lib/golden.mjs";
import { preRunTools } from "./lib/pre-run.mjs";
import { orphanLeakCount } from "./lib/rejection-guard.mjs";
import { runExitCode } from "./lib/run-exit.mjs";
import { runScenarios } from "./lib/runner.mjs";
import { scrubOwnOutput } from "./lib/scrub.mjs";
import { reuseVerdicts } from "./lib/teardown.mjs";
import { MAX_START_RETRIES, retriesByScenario, startRetries } from "./lib/start-retries.mjs";
import { MAX_TEARDOWN_RETRIES, teardownRetries, teardownRetryDetails } from "./lib/teardown-retry.mjs";
import { JOBS_ENV, resolveJobs, runSharded } from "./lib/shards.mjs";

scrubOwnOutput();
scrubProcessGitEnv();

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const filter = opt("--filter");
if (args.includes("--scenario-id") && (opt("--scenario-id") === undefined || opt("--scenario-id").startsWith("--"))) { console.error("--scenario-id needs a value"); process.exit(2); }
const refusal = args.includes("--update-goldens") ? updateRefusal() : null;
if (refusal) { console.error(refusal); process.exit(2); }

// The shard count is validated before any pre-run tool (the reap selftest spawns real engines), so a bad --jobs or LOOM_JUDGE_JOBS exits 2 at once.
const selectedAll = !filter && !opt("--scenario-id") && !opt("--shard");
const freeBytes = os.freemem();
const cpus = os.availableParallelism();
let chosen;
try { chosen = resolveJobs({ flag: opt("--jobs"), env: process.env[JOBS_ENV], selectedAll, freeBytes, cpus }); } catch (e) { console.error(e.message); process.exit(2); }

// The row-notes check and its selftest gate every run before a daemon boots; shard children and --list skip it (the parent ran it).
// The reap selftest (~55 s, spawns real engines) is in that list only for a full unfiltered run (see lib/pre-run.mjs), so a filtered dev run stays fast.
// --skip-notes-check is for a scenario-filtered dev run only; --mutant-run is for the mutant runners, so a stale row note can never become a red that reads as a kill.
if (args.includes("--skip-notes-check") && !filter && !opt("--scenario-id")) { console.error("--skip-notes-check is only allowed together with --filter or --scenario-id"); process.exit(2); }
if (args.includes("--mutant-run") && !(process.env.JUDGE_DAEMON_CMD ?? "").includes(".judge-mutant-")) { console.error("--mutant-run needs JUDGE_DAEMON_CMD to name a .judge-mutant- daemon copy"); process.exit(2); }
if (!args.includes("--skip-notes-check") && !args.includes("--mutant-run") && !opt("--shard") && !args.includes("--list")) {
  for (const tool of preRunTools({ filter, scenarioId: opt("--scenario-id"), shard: opt("--shard") })) {
    const r = spawnSync(process.execPath, [path.join(here, "tools", tool)], { encoding: "utf8" });
    process.stdout.write(r.stdout ?? "");
    process.stderr.write(r.stderr ?? "");
    if (r.status !== 0) { console.error(`${tool} failed (exit ${r.status}): no scenario was run`); process.exit(r.status === 2 ? 2 : 1); }
  }
}

const files = fs.readdirSync(path.join(here, "scenarios")).filter((f) => f.endsWith(".mjs")).sort();
let scenarios = [];
for (const f of files) scenarios.push(...(await import(pathToFileURL(path.join(here, "scenarios", f)).href)).default);
const ids = new Set();
for (const s of scenarios) {
  if (ids.has(s.id)) { console.error(`duplicate scenario id ${s.id}`); process.exit(2); }
  ids.add(s.id);
}
const exactIds = opt("--scenario-id")?.split(",");
if (exactIds && filter) { console.error("--scenario-id and --filter are mutually exclusive"); process.exit(2); }
if (exactIds) {
  const unknown = exactIds.filter((id) => !ids.has(id));
  if (unknown.length) { console.error(`--scenario-id: no scenario with id ${unknown.join(", ")}`); process.exit(2); }
  scenarios = scenarios.filter((s) => exactIds.includes(s.id));
}
if (filter) scenarios = scenarios.filter((s) => filter.split(",").some((f) => s.id.includes(f) || s.title.includes(f)));
// A pipe write that outlasts process.exit is cut off when the reader is slow, so exit only once the whole list is flushed.
if (args.includes("--list")) { await new Promise((done) => process.stdout.write(scenarios.map((s) => `${s.id}\t${s.title}\n`).join(""), done)); process.exit(0); }
if (!scenarios.length) { console.error("no scenarios selected"); process.exit(2); }
if (!args.includes("--shard")) console.log(daemonLine());

const shard = opt("--shard");
if (!shard) {
  const ref = JSON.parse(fs.readFileSync(path.join(here, "reference.json"), "utf8"));
  console.log(`reference TS contract: primary main ${ref.sha} (${ref.subject}), fork point ${ref.forkPoint}`);
}
if (shard) {
  const [i, n] = shard.split("/").map(Number);
  scenarios = scenarios.filter((_, k) => k % n === i);
}
const { jobs } = chosen;
if (chosen.source !== "in-process") console.log(`jobs=${jobs} (${chosen.source}${chosen.source === "adaptive" ? `; free RAM ${(freeBytes / 1024 ** 3).toFixed(1)} GiB, ${cpus} CPUs` : ""})`);
if (jobs > 1) process.exit(await runSharded({ jobs, runFile: fileURLToPath(import.meta.url), args, coverageFile: opt("--coverage") }));

const wallStart = Date.now();
const results = await runScenarios(scenarios, { updateGoldens: args.includes("--update-goldens"), bail: args.includes("--bail"), bailFile: opt("--bail-file"), coverageFile: opt("--coverage") });
const pass = results.filter((r) => r.ok).length;
const bailed = args.includes("--bail") && pass < results.length;
const verdicts = reuseVerdicts();
console.log(`\npid-reuse verdicts (this process only; a shard prints its own): ${verdicts.length} distinct pids judged, ${verdicts.filter((v) => v.reused).length} reused`);
const reusedVerdicts = verdicts.filter((v) => v.reused);
for (const v of reusedVerdicts.slice(0, 10)) console.log(`  reused pid ${v.pid} via=${v.via} cmd=${(v.cmd ?? "unreadable").slice(0, 200)}`);
if (reusedVerdicts.length > 10) console.log(`  +${reusedVerdicts.length - 10} more`);
console.log(`\n${pass}/${results.length} scenarios green${bailed ? " (stopped at first red: --bail)" : ""}, ${results.reduce((n, r) => n + r.checks.length, 0)} checks, ${results.reduce((n, r) => n + r.checks.filter((c) => c.skipped).length, 0)} skipped, ${results.reduce((n, r) => n + r.enginesLate, 0)} engines outlived a stop, ${results.reduce((n, r) => n + r.enginesStuck, 0)} engines stuck, ${startRetries()} start retries, ${teardownRetries()} teardown retries, ${Math.round((Date.now() - wallStart) / 1000)} s wall`);
if (teardownRetries()) console.log(`teardown retries by scenario: ${teardownRetryDetails().join(", ")}`);
if (teardownRetries() > MAX_TEARDOWN_RETRIES) console.log(`FAIL: ${teardownRetries()} teardown retries exceed the bound of ${MAX_TEARDOWN_RETRIES}: stops are settling late more often than a loaded host explains`);
if (startRetries()) console.log(`start retries by scenario: ${retriesByScenario().map(([id, n]) => `${id}=${n}`).join(", ")}`);
const tooManyRetries = startRetries() > MAX_START_RETRIES;
if (tooManyRetries) console.log(`FAIL: ${startRetries()} start retries exceed the bound of ${MAX_START_RETRIES}: engines are dying after spawn more often than the host's pid reuse explains`);
if (orphanLeakCount()) console.log(`FAIL: ${orphanLeakCount()} unhandled rejection(s) landed outside every scenario`);
process.exit(runExitCode({ passed: pass, total: results.length, tooManyStartRetries: tooManyRetries, teardownRetries: teardownRetries(), maxTeardownRetries: MAX_TEARDOWN_RETRIES, orphanLeaks: orphanLeakCount() }));
