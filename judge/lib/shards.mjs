// Runs a full judge pass as N shard processes (each with its own daemon) so one command fits the gate timeout.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MAX_START_RETRIES } from "./start-retries.mjs";
import { MAX_TEARDOWN_RETRIES } from "./teardown-retry.mjs";

export const DEFAULT_JOBS = 2;
export const MAX_JOBS = 6;
export const JOBS_ENV = "LOOM_JUDGE_JOBS";
const GIB = 1024 ** 3;
const RAM_RESERVE_BYTES = 4 * GIB;
const SHARD_RAM_BYTES = 1.5 * GIB;

/** Shard count a full run can afford: free RAM beyond the reserve in whole shards, at most one per two CPUs, kept in [DEFAULT_JOBS, MAX_JOBS]. */
export function adaptiveJobs({ freeBytes, cpus }) {
  const byRam = Math.floor((freeBytes - RAM_RESERVE_BYTES) / SHARD_RAM_BYTES);
  return Math.min(MAX_JOBS, Math.max(DEFAULT_JOBS, Math.min(byRam, Math.floor(cpus / 2))));
}

const OVERRIDE = /^[1-8]$/;
const overrideJobs = (v, name) => {
  if (!OVERRIDE.test(String(v))) throw new Error(`${name} must be a plain decimal integer from 1 to 8, got ${JSON.stringify(v)}`);
  return Number(v);
};

/** The shard count of a run and where it came from: --jobs, else (a full unfiltered run only) the env override, else the adaptive value; any other run is one process. */
export function resolveJobs({ flag, env, selectedAll, freeBytes, cpus }) {
  if (flag !== undefined) return { jobs: overrideJobs(flag, "--jobs"), source: "--jobs" };
  if (!selectedAll) return { jobs: 1, source: "in-process" };
  if (env !== undefined && env !== "") return { jobs: overrideJobs(env, JOBS_ENV), source: JOBS_ENV };
  return { jobs: adaptiveJobs({ freeBytes, cpus }), source: "adaptive" };
}
const SUMMARY = /^(\d+)\/(\d+) scenarios green.*?, (\d+) checks, (\d+) skipped(?:, (\d+) engines outlived a stop, (\d+) engines stuck(?:, (\d+) start retries(?:, (\d+) teardown retries)?)?)?/;

/** The counts of one shard's summary line, or null for any other line. */
export function parseSummary(line) {
  const m = SUMMARY.exec(line);
  return m ? { pass: +m[1], total: +m[2], checks: +m[3], skipped: +m[4], late: +(m[5] ?? 0), stuck: +(m[6] ?? 0), retried: +(m[7] ?? 0), tdRetried: +(m[8] ?? 0) } : null;
}

/** Exit code of a sharded run: 2 if any shard crashed, 1 if any was red or the start or teardown retries summed over the shards exceed their bounds, else 0. */
export function shardsExitCode(results) {
  const retried = results.reduce((n, r) => n + r.retried, 0);
  const tdRetried = results.reduce((n, r) => n + (r.tdRetried ?? 0), 0);
  return results.some((r) => r.code === 2) ? 2 : results.some((r) => r.code !== 0) || retried > MAX_START_RETRIES || tdRetried > MAX_TEARDOWN_RETRIES ? 1 : 0;
}

function runShard(runFile, args, i, jobs, coverageFile, bailFile) {
  const childArgs = [runFile, ...args.filter((a, k) => a !== "--jobs" && args[k - 1] !== "--jobs" && a !== "--coverage" && args[k - 1] !== "--coverage"), "--shard", `${i}/${jobs}`];
  if (coverageFile) childArgs.push("--coverage", coverageFile);
  if (args.includes("--bail")) childArgs.push("--bail-file", bailFile);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, childArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let pass = 0, total = 0, checks = 0, skipped = 0, late = 0, stuck = 0, retried = 0, tdRetried = 0, buf = "";
    const onData = (chunk) => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const s = parseSummary(line);
        if (s) ({ pass, total, checks, skipped, late, stuck, retried, tdRetried } = s); else if (line.trim()) console.log(`[shard ${i}] ${line}`);
      }
    };
    child.stdout.setEncoding("utf8").on("data", onData);
    child.stderr.setEncoding("utf8").on("data", onData);
    child.on("close", (code) => resolve({ code: code ?? 2, pass, total, checks, skipped, late, stuck, retried, tdRetried }));
  });
}

function mergeCoverage(target, files) {
  const merged = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, "utf8")) : {};
  for (const f of files) if (fs.existsSync(f)) Object.assign(merged, JSON.parse(fs.readFileSync(f, "utf8")));
  fs.writeFileSync(target, JSON.stringify(Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b))), null, 1) + "\n");
}

export async function runSharded({ jobs, runFile, args, coverageFile }) {
  const t0 = Date.now();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jg-"));
  const covFiles = Array.from({ length: jobs }, (_, i) => path.join(tmp, `cov${i}.json`));
  try {
    const bailFile = path.join(tmp, "bail");
    const results = await Promise.all(covFiles.map((f, i) => runShard(runFile, args, i, jobs, coverageFile ? f : null, bailFile)));
    if (coverageFile) mergeCoverage(coverageFile, covFiles);
    const pass = results.reduce((n, r) => n + r.pass, 0);
    const total = results.reduce((n, r) => n + r.total, 0);
    const retried = results.reduce((n, r) => n + r.retried, 0);
    const tdRetried = results.reduce((n, r) => n + r.tdRetried, 0);
    console.log(`\n${pass}/${total} scenarios green, ${results.reduce((n, r) => n + r.checks, 0)} checks, ${results.reduce((n, r) => n + r.skipped, 0)} skipped, ${results.reduce((n, r) => n + r.late, 0)} engines outlived a stop, ${results.reduce((n, r) => n + r.stuck, 0)} engines stuck, ${retried} start retries, ${tdRetried} teardown retries (${jobs} shards, ${Math.round((Date.now() - t0) / 1000)} s wall)`);
    if (retried > MAX_START_RETRIES) console.log(`FAIL: ${retried} start retries across the shards exceed the bound of ${MAX_START_RETRIES}`);
    if (tdRetried > MAX_TEARDOWN_RETRIES) console.log(`FAIL: ${tdRetried} teardown retries across the shards exceed the bound of ${MAX_TEARDOWN_RETRIES}`);
    return shardsExitCode(results);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
