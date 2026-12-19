#!/usr/bin/env node
// The shard-count rule of a full run: the adaptive clamp edges (floor 2, ceiling 6, written here as literals, never read from the module under test), the
// --jobs > env > adaptive precedence and the strict 1-8 override syntax, each also run against a mutant that must be caught; plus run-mutants.mjs's pin to two shards.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { adaptiveJobs, resolveJobs } from "../lib/shards.mjs";

const GIB = 1024 ** 3;
const here = path.dirname(fileURLToPath(import.meta.url));
const raw = ({ freeBytes, cpus }, floor, ceiling) => Math.min(ceiling, Math.max(floor, Math.min(Math.floor((freeBytes - 4 * GIB) / (1.5 * GIB)), Math.floor(cpus / 2))));

/** Every expectation of the rule, run against one implementation; returns the labels that failed. */
export function failures({ adaptive, resolve }) {
  const bad = [];
  const expect = (label, got, want) => { try { assert.deepStrictEqual(got, want); } catch { bad.push(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); } };
  expect("no free RAM and one CPU is the floor of 2", adaptive({ freeBytes: 0, cpus: 1 }), 2);
  expect("RAM below the reserve is the floor", adaptive({ freeBytes: 2 * GIB, cpus: 32 }), 2);
  expect("RAM short of two shards is the floor", adaptive({ freeBytes: 6.5 * GIB, cpus: 32 }), 2);
  expect("RAM for exactly three shards", adaptive({ freeBytes: 8.5 * GIB, cpus: 32 }), 3);
  expect("RAM just short of three shards", adaptive({ freeBytes: 8.4 * GIB, cpus: 32 }), 2);
  expect("CPUs bind: 8 CPUs allow four shards", adaptive({ freeBytes: 64 * GIB, cpus: 8 }), 4);
  expect("CPUs bind: 7 CPUs round down to three", adaptive({ freeBytes: 64 * GIB, cpus: 7 }), 3);
  expect("the ceiling of 6 holds with unlimited RAM and CPUs", adaptive({ freeBytes: 1024 * GIB, cpus: 128 }), 6);
  expect("the ceiling of 6 is reached exactly", adaptive({ freeBytes: 13 * GIB, cpus: 12 }), 6);
  expect("5 shards fit under the ceiling", adaptive({ freeBytes: 11.5 * GIB, cpus: 10 }), 5);
  const base = { selectedAll: true, freeBytes: 64 * GIB, cpus: 16 };
  expect("adaptive when nothing overrides", resolve(base), { jobs: 6, source: "adaptive" });
  expect("the env override beats adaptive, up to 8", resolve({ ...base, env: "8" }), { jobs: 8, source: "LOOM_JUDGE_JOBS" });
  expect("the env override may go below the floor", resolve({ ...base, env: "1" }), { jobs: 1, source: "LOOM_JUDGE_JOBS" });
  expect("--jobs beats the env override", resolve({ ...base, flag: "3", env: "5" }), { jobs: 3, source: "--jobs" });
  expect("an empty env value is no override", resolve({ ...base, env: "" }), { jobs: 6, source: "adaptive" });
  expect("a filtered or sharded run stays in-process and ignores the env", resolve({ ...base, selectedAll: false, env: "5" }), { jobs: 1, source: "in-process" });
  expect("--jobs still applies to a filtered run", resolve({ ...base, selectedAll: false, flag: "3" }), { jobs: 3, source: "--jobs" });
  for (const v of ["0", "9", "10", "-1", "1.5", "1e1", "0x3", "03", " 3", "3 ", "x", "two"]) {
    for (const [flag, env] of [[v, undefined], [undefined, v]]) {
      let threw = false;
      try { resolve({ ...base, flag, env }); } catch { threw = true; }
      if (!threw) bad.push(`${JSON.stringify(v)} must be refused as ${flag === undefined ? "LOOM_JUDGE_JOBS" : "--jobs"}`);
    }
  }
  return bad;
}

const real = { adaptive: adaptiveJobs, resolve: resolveJobs };
assert.deepEqual(failures(real), [], "the real rule meets every expectation");

const ramCpu = ({ freeBytes, cpus }) => Math.min(Math.floor((freeBytes - 4 * GIB) / (1.5 * GIB)), Math.floor(cpus / 2));
const mutants = {
  "clamp removed (no floor, no ceiling)": { ...real, adaptive: ramCpu },
  "ceiling removed": { ...real, adaptive: (a) => Math.max(2, ramCpu(a)) },
  "floor removed": { ...real, adaptive: (a) => Math.min(6, ramCpu(a)) },
  "floor constant 1 instead of 2": { ...real, adaptive: (a) => raw(a, 1, 6) },
  "ceiling constant 4 instead of 6": { ...real, adaptive: (a) => raw(a, 2, 4) },
  "RAM term ignored": { ...real, adaptive: ({ cpus }) => Math.min(6, Math.max(2, Math.floor(cpus / 2))) },
  "env beats --jobs": { ...real, resolve: (a) => resolveJobs({ ...a, flag: a.env ? undefined : a.flag }) },
  "env ignored": { ...real, resolve: (a) => resolveJobs({ ...a, env: undefined }) },
  "env applies to a filtered run": { ...real, resolve: (a) => resolveJobs({ ...a, selectedAll: a.selectedAll || a.env !== undefined }) },
  "override accepts any positive integer": { ...real, resolve: (a) => { const n = Number(a.flag ?? a.env); if (Number.isInteger(n) && n >= 1) return { jobs: n, source: a.flag === undefined ? "LOOM_JUDGE_JOBS" : "--jobs" }; return resolveJobs(a); } },
};
for (const [name, impl] of Object.entries(mutants)) assert.ok(failures(impl).length > 0, `mutant not caught: ${name}`);

const mutantRunner = fs.readFileSync(path.join(here, "..", "mutants", "run-mutants.mjs"), "utf8");
assert.match(mutantRunner, /scenarioFilter\(m\) \? \["--filter", scenarioFilter\(m\)\] : \["--jobs", "2"\]/, "an unfiltered mutant or whole-control run must pass --jobs 2, never the adaptive count the box lane admission is not sized for");

/** A bad shard count must be refused before any pre-run tool: the position of the resolve call against the pre-run loop in run.mjs's own text. */
export const resolvesBeforePreRun = (source) => { const at = source.indexOf("resolveJobs({"); const pre = source.indexOf("preRunTools({"); return at >= 0 && pre >= 0 && at < pre; };
const runSource = fs.readFileSync(path.join(here, "..", "run.mjs"), "utf8");
assert.ok(resolvesBeforePreRun(runSource), "run.mjs resolves the shard count before its pre-run tools");
const resolveLine = /^try \{ chosen = resolveJobs.*$/m.exec(runSource)?.[0];
assert.ok(resolveLine, "run.mjs has its resolve line");
assert.ok(!resolvesBeforePreRun(runSource.replace(resolveLine, "").replace("const { jobs } = chosen;", `${resolveLine}\nconst { jobs } = chosen;`)), "mutant not caught: resolving after the pre-run tools");

// Run it for real on a path that never reaches the reap selftest (a --filter run skips it): a bad value exits 2 with no pre-run output, however long the tools would take.
const bad = spawnSync(process.execPath, [path.join(here, "..", "run.mjs"), "--filter", "no-such-scenario-xyz", "--jobs", "9"], { encoding: "utf8", timeout: 20000 });
assert.equal(bad.status, 2, `a --jobs of 9 exits 2 (got ${bad.status}, signal ${bad.signal})`);
assert.match(bad.stderr, /--jobs must be a plain decimal integer from 1 to 8/, "and says why");
assert.equal(`${bad.stdout}`.trim(), "", "and no pre-run tool printed anything");

console.log(`jobs-selftest: ok (${Object.keys(mutants).length} mutants caught)`);
