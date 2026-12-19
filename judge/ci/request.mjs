// The remote-run request: what a committed judge/ci/run-request.json (or box-run's arguments) asks for, validated fail-closed, and the job matrix it plans.
import mutants from "../mutants/mutants.mjs";
import { IDENTITY_CONTROL as CONTROL, runsOn } from "../mutants/cli.mjs";

export const REQUEST_FILE = "judge/ci/run-request.json";
const RUNNERS = { linux: "ubuntu-24.04", windows: "windows-2025" };
const PLATFORM = { linux: "linux", windows: "win32" };
const COMMON_KEYS = ["mode", "oses", "tag", "retention_days", "sourceTip", "sourceTree"];
// the keys each mode owns; a key present under another mode is refused
const MODE_KEYS = {
  full: ["shards", "chunks", "skipPreflight", "target"],
  mutants: ["mutants", "wholeControl"],
  cargo: ["packages", "workspace", "testFilter", "expectTests", "expectOses"],
  scenarios: ["scenarios", "target", "jobs"],
};
const KEYS = [...new Set([...COMMON_KEYS, ...Object.values(MODE_KEYS).flat()])];
const TARGETS = ["rust", "ts"];
const MODES = Object.keys(MODE_KEYS);
const CARGO_TIMEOUT_MINUTES = 120;
const SCENARIOS_TIMEOUT_MINUTES = 180;
const MAX_SCENARIOS = 48;
const MAX_SHARD_PROCESSES = 6;
const CRATE = /^[a-z][a-z0-9_-]{0,40}$/;
const TEST_NAME = /^[\w:]{1,200}$/;
// the corpus's longest id is 186 characters (modes-selftest.mjs pins the margin); the planned job name, and so the artifact and collected paths, carries no id (GitHub's display name does, and it truncates that itself); the one tracked path an id reaches is a golden's, which xtask's 200-character limit bounds on its own
export const MAX_SCENARIO_ID_CHARS = 200;
export const SCENARIO_ID_SOURCE = `\\w[\\w.-]{0,${MAX_SCENARIO_ID_CHARS - 1}}`;
const SCENARIO_ID = new RegExp(`^${SCENARIO_ID_SOURCE}$`);
const distinctStrings = (v, re, max) => Array.isArray(v) && v.length >= 1 && v.length <= max && new Set(v).size === v.length && v.every((s) => typeof s === "string" && re.test(s));
const MAX_JOBS = 256;
const HEX40 = /^[0-9a-f]{40}$/;
const known = (table, key) => typeof key === "string" && Object.hasOwn(table, key);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** The reasons `req` is refused; empty means it may be planned. Unknown keys, a bad mode, os, count or tag all refuse. */
export function validateRequest(req) {
  if (req === null || typeof req !== "object" || Array.isArray(req)) return ["the request must be a JSON object"];
  const p = [];
  for (const k of Object.keys(req)) if (!KEYS.includes(k)) p.push(`unknown key ${JSON.stringify(k)}`);
  if (!MODES.includes(req.mode)) p.push(`mode must be one of: ${MODES.join(", ")}`);
  for (const [mode, keys] of Object.entries(MODE_KEYS)) if (mode !== req.mode) for (const k of keys) if (req[k] !== undefined && !MODE_KEYS[req.mode]?.includes(k)) p.push(`${k} belongs to ${Object.keys(MODE_KEYS).filter((m) => MODE_KEYS[m].includes(k)).join(" and ")} mode only`);
  if (!Array.isArray(req.oses) || !req.oses.length || new Set(req.oses).size !== req.oses.length || req.oses.some((o) => !known(RUNNERS, o))) p.push(`oses must be a non-empty list without repeats of: ${Object.keys(RUNNERS).join(", ")}`);
  if (typeof req.tag !== "string" || !/^[\w.-]{1,40}$/.test(req.tag)) p.push("tag must be 1-40 characters of [A-Za-z0-9_.-]");
  if (req.retention_days !== undefined && !isInt(req.retention_days, 1, 90)) p.push("retention_days must be an integer from 1 to 90");
  if ((req.sourceTip === undefined) !== (req.sourceTree === undefined)) p.push("sourceTip and sourceTree come together");
  for (const k of ["sourceTip", "sourceTree"]) if (req[k] !== undefined && !HEX40.test(req[k])) p.push(`${k} must be a 40-hex sha`);
  if (req.mode === "full") {
    if (!isInt(req.shards, 1, MAX_JOBS)) p.push("full mode needs shards, an integer from 1 to 256");
    if (req.chunks !== undefined && (!Array.isArray(req.chunks) || !req.chunks.length || new Set(req.chunks).size !== req.chunks.length || req.chunks.some((c) => !isInt(c, 0, (req.shards ?? 1) - 1)))) p.push("chunks must be a non-empty list of distinct integers in [0, shards)");
    if (Array.isArray(req.chunks) && !req.chunks.includes(0) && req.skipPreflight !== true) p.push("chunks omits 0, which carries the preflight tools: add 0 or set skipPreflight to true");
    if (req.skipPreflight !== undefined && (req.skipPreflight !== true || req.chunks === undefined)) p.push("skipPreflight is true or absent, and only with chunks");
    if (req.skipPreflight === true && Array.isArray(req.chunks) && req.chunks.includes(0)) p.push("skipPreflight is meaningless with chunk 0 in chunks");
    if (req.target !== undefined && !TARGETS.includes(req.target)) p.push('target is "rust", "ts" or absent (the TS reference)');
  } else if (req.mode === "mutants") {
    if (!Array.isArray(req.mutants) || !req.mutants.length || req.mutants.some((m) => typeof m !== "string" || !/^[\w.-]+\*?$/.test(m))) p.push("mutants mode needs mutants, a non-empty list of exact ids (a trailing * makes one a prefix)");
    if (req.wholeControl !== undefined && typeof req.wholeControl !== "boolean") p.push("wholeControl must be true or false");
  } else if (req.mode === "cargo") {
    if ((req.packages === undefined) === (req.workspace === undefined)) p.push("cargo mode needs exactly one of packages and workspace");
    if (req.packages !== undefined && !distinctStrings(req.packages, CRATE, 16)) p.push("packages must be 1-16 distinct crate names ([a-z][a-z0-9_-]*)");
    if (req.workspace !== undefined && req.workspace !== true) p.push("workspace is true or absent");
    if (req.testFilter !== undefined && !distinctStrings(req.testFilter, TEST_NAME, 8)) p.push("testFilter must be 1-8 distinct names of [A-Za-z0-9_:]");
    if (req.expectTests !== undefined && !distinctStrings(req.expectTests, TEST_NAME, 16)) p.push("expectTests must be 1-16 distinct names of [A-Za-z0-9_:]");
    if (req.expectOses !== undefined && (req.expectTests === undefined || !Array.isArray(req.oses) || !distinctStrings(req.expectOses, /^[a-z]+$/, 8) || req.expectOses.some((o) => !req.oses.includes(o)))) p.push("expectOses is a non-empty list of distinct entries of oses, and only with expectTests: it names the OSes whose job must show every expected test (a Windows-only test never runs on Linux)");
  } else if (req.mode === "scenarios") {
    if (!distinctStrings(req.scenarios, SCENARIO_ID, MAX_SCENARIOS)) p.push(`scenarios mode needs scenarios, 1-${MAX_SCENARIOS} distinct exact scenario ids`);
    if (!TARGETS.includes(req.target)) p.push('scenarios mode needs target "rust" or "ts"');
    if (req.jobs !== undefined && !isInt(req.jobs, 1, MAX_SHARD_PROCESSES)) p.push(`jobs must be an integer from 1 to ${MAX_SHARD_PROCESSES}`);
  }
  return p;
}

/** The scenario filter the identity control runs with: the union of the filters the given mutants run with, or null (the whole judge) when any of them runs unfiltered. The caller passes the non-control mutants, or the family controls only when the request has no other. */
export function controlFilter(selected) {
  if (!selected.length || selected.some((m) => !m.filter)) return null;
  return [...new Set(selected.flatMap((m) => m.filter.split(",")))].join(",");
}

/** The job matrix of a VALID request, plus the retention to upload with. Throws on an unplannable one (an unmatched mutant, nothing to run, too many jobs). */
export function planMatrix(req) {
  const include = [];
  if (req.mode === "full") {
    const chunks = req.chunks ?? Array.from({ length: req.shards }, (_, i) => i);
    for (const os of req.oses) for (const i of chunks) include.push({ os, runner: RUNNERS[os], kind: "chunk", shard: i, shards: req.shards, name: `${os}-chunk-${i}-of-${req.shards}`, ...(req.target === undefined ? {} : { target: req.target }) });
  } else if (req.mode === "cargo") {
    for (const os of req.oses) include.push({ os, runner: RUNNERS[os], kind: "cargo", name: `${os}-cargo`, timeoutMinutes: CARGO_TIMEOUT_MINUTES, ...(req.workspace ? { workspace: true } : { packages: req.packages }), ...(req.testFilter ? { testFilter: req.testFilter } : {}) });
  } else if (req.mode === "scenarios") {
    for (const os of req.oses) include.push({ os, runner: RUNNERS[os], kind: "scenarios", target: req.target, ids: req.scenarios, ...(req.jobs === undefined ? {} : { jobs: req.jobs }), name: `${os}-scenarios`, timeoutMinutes: SCENARIOS_TIMEOUT_MINUTES });
  } else {
    const ids = [...new Set([CONTROL, ...req.mutants.flatMap((w) => {
      const hits = mutants.filter((m) => (w.endsWith("*") ? m.id.startsWith(w.slice(0, -1)) : m.id === w)).map((m) => m.id);
      if (!hits.length) throw new Error(`no mutant matches ${w}`);
      return hits;
    })])];
    for (const os of req.oses) {
      const runnable = ids.map((id) => mutants.find((x) => x.id === id)).filter((m) => runsOn(m, PLATFORM[os]));
      const others = runnable.filter((m) => m.id !== CONTROL);
      const scored = others.filter((m) => !m.control);
      const filter = req.wholeControl ? null : controlFilter(scored.length ? scored : others);
      for (const m of runnable) {
        if (mutants.filter((x) => x.id.includes(m.id)).length !== 1) throw new Error(`id ${m.id} is a substring of another id`);
        include.push({ os, runner: RUNNERS[os], kind: "mutant", mutant: m.id, ...(m.id === CONTROL && filter ? { controlFilter: filter } : {}), name: `${os}-${m.id}`.slice(0, 80) });
      }
    }
  }
  if (req.mode === "mutants") for (const os of req.oses) if (!include.some((j) => j.os === os && j.mutant !== CONTROL)) throw new Error(`no requested mutant can run on ${os}`);
  if (new Set(include.map((j) => j.name)).size !== include.length) throw new Error("job names are not unique");
  if (!include.length) throw new Error("nothing to run on the selected os list");
  if (include.length > MAX_JOBS) throw new Error(`${include.length} jobs exceeds the matrix limit of ${MAX_JOBS}`);
  return { include, retention_days: req.retention_days ?? 7 };
}
