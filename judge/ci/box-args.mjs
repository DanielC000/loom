// The run shapes a box run accepts, parsed and validated once for ssh-run.mjs (this side) and box-run.mjs (the box). Everything here is pure: no network, no spawn.
//   (none)                       a full judge, --shards N chunks (default 8), optionally only --chunks i,j
//   --mutants a,b*               a mutant run (a trailing * makes an id a prefix)
//   --scenarios id,id            exactly these scenario ids, one process (run.mjs --scenario-id)
//   --only text,text             scenarios whose id or title contains one of the texts (run.mjs --filter)
import { SCENARIO_ID_SOURCE, planMatrix, validateRequest } from "./request.mjs";

const LIST = (item) => new RegExp(`^${item}(,${item})*$`);
export const SHAPE_FLAGS = {
  "--shards": /^\d{1,3}$/,
  "--chunks": LIST("\\d{1,3}"),
  "--mutants": LIST("[\\w.-]+\\*?"),
  "--scenarios": LIST(SCENARIO_ID_SOURCE),
  "--only": LIST("[\\w.-]+"),
  "--whole-control": /^true$/,
};
const SELECTORS = ["--mutants", "--scenarios", "--only"];

/** `pairs` is a flag -> value object holding only the flags the caller gave. Returns {shape, problems}; a shape exists only when problems is empty. */
export function parseShape(pairs) {
  const problems = [];
  for (const [k, re] of Object.entries(SHAPE_FLAGS)) if (k in pairs && !re.test(pairs[k])) problems.push(`bad ${k}`);
  const chosen = SELECTORS.filter((k) => k in pairs);
  if (chosen.length > 1) problems.push(`${chosen.join(" and ")} are mutually exclusive`);
  if (chosen.length && ("--shards" in pairs || "--chunks" in pairs)) problems.push("--shards and --chunks belong to a full run only");
  if ("--whole-control" in pairs && chosen[0] !== "--mutants") problems.push("--whole-control belongs to --mutants only");
  if ("--chunks" in pairs && !("--shards" in pairs)) problems.push("--chunks needs --shards");
  if (problems.length) return { shape: null, problems };
  if (chosen[0] === "--mutants") return { shape: { kind: "mutants", mutants: pairs["--mutants"].split(","), ...("--whole-control" in pairs ? { wholeControl: true } : {}) }, problems };
  if (chosen[0] === "--scenarios") return { shape: { kind: "scenarios", ids: pairs["--scenarios"].split(",") }, problems };
  if (chosen[0] === "--only") return { shape: { kind: "only", filter: pairs["--only"] }, problems };
  const shards = Number(pairs["--shards"] ?? 8);
  const chunks = "--chunks" in pairs ? pairs["--chunks"].split(",").map(Number) : undefined;
  return { shape: { kind: "full", shards, chunks }, problems: [] };
}

/** The Linux job list of a shape, as run-job.mjs takes it. Throws on an unplannable shape. */
export function shapeJobs(shape) {
  if (shape.kind === "scenarios") return [{ os: "linux", kind: "scenarios", ids: shape.ids, name: "linux-scenarios" }];
  if (shape.kind === "only") return [{ os: "linux", kind: "only", filter: shape.filter, name: "linux-only" }];
  const request = shape.kind === "mutants"
    ? { mode: "mutants", oses: ["linux"], tag: "box", mutants: shape.mutants, ...(shape.wholeControl ? { wholeControl: true } : {}) }
    : { mode: "full", oses: ["linux"], tag: "box", shards: shape.shards, ...(shape.chunks ? { chunks: shape.chunks, ...(shape.chunks.includes(0) ? {} : { skipPreflight: true }) } : {}) };
  const problems = validateRequest(request);
  if (problems.length) throw new Error(problems.join("; "));
  return planMatrix(request).include;
}

// The box's memory policy, passed to the box scripts by ssh-run.mjs: the owner keeps OWNER_RESERVE_KB; a run is admitted only with RUN_RESERVE_KB free for it and for each
// run admitted in the last RAMP_S seconds (a judge ramps to its peak in about 90 s); the backstop aborts a running job with REAPED_EXIT if the owner's share is ever breached.
export const OWNER_RESERVE_KB = 4194304;
// measured with session-based RSS (judge/runs/judgebox-lanes-2026-12-03/measure-*-session-rss.txt): build peak 1996664 kB, judge at 3 shards 1708928 kB; 2621440 kB is 1.31x the larger
export const RUN_RESERVE_KB = 2621440;
export const RAMP_S = 150;
export const REAPED_EXIT = 144;
export const BOX_LANES = 6;
export const OLD_BOX_LANES = 2;

// A mutants run deals its jobs over this many tree copies at most; a mutant job is one judge process (--jobs 1, about 0.54 GiB), so each lane beyond the first reserves 1 GiB.
export const MAX_RUN_LANES = 3;
export const EXTRA_LANE_KB = 1048576;

/** The tree copies one run uses: a mutants run gets one per job, at most maxLanes and MAX_RUN_LANES; every other shape keeps one. */
export const runLanesFor = (shape, jobCount, maxLanes = MAX_RUN_LANES) => (shape.kind === "mutants" ? Math.max(1, Math.min(maxLanes, MAX_RUN_LANES, jobCount)) : 1);

/** The RAM a run needs free to be admitted (the owner's reserve, one run's, and the extra lanes') and the part of it other admissions must reserve for this run. */
export const runPlan = (shape, jobCount, maxLanes) => {
  const lanes = runLanesFor(shape, jobCount, maxLanes);
  const reserveKb = RUN_RESERVE_KB + (lanes - 1) * EXTRA_LANE_KB;
  return { lanes, reserveKb, needKb: OWNER_RESERVE_KB + reserveKb };
};

/** The lanes to ask for, from the uploaded commit's box-lane.sh: a script without the admissions record is an older one, which scans lanes ascending and takes no admit.lock, so it gets only the 2 it was written for. */
export const lanesFor = (boxLaneSource) => (/admissions/.test(boxLaneSource) ? BOX_LANES : OLD_BOX_LANES);

/** The shard processes of a filtered or named run: JUDGE_FILTER_JOBS when it is an integer 1..99, else one. */
export const filterJobs = (env) => (/^[1-9]\d?$/.test(env.JUDGE_FILTER_JOBS ?? "") ? env.JUDGE_FILTER_JOBS : "1");

export const SSH_USAGE = "usage: ssh-run.mjs --host <dest> --commit <40-hex> --out <dir> [--shards N [--chunks i,j] | --mutants a,b | --scenarios id,id | --only text] [--whole-control] [--max-wait <s>] [--run-lanes 1-3] [--keep]\n       ssh-run.mjs --host <dest> --gc";
const SSH_FLAGS = { "--host": /^[\w.@][\w.@-]*$/, "--commit": /^[0-9a-f]{40}$/, "--out": /^.+$/, "--max-wait": /^[1-9]\d{0,6}$/, "--run-lanes": /^[1-3]$/ };

/** ssh-run.mjs's whole argv (without node and the script). Returns {problems, host, commit, out, keep, maxWait, gc, shape}; a gc run needs only a host. */
export function parseSshRunArgs(argv) {
  const bools = new Set(["--keep", "--gc", "--whole-control"]);
  const pairs = {};
  const problems = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (bools.has(a)) { if (a in pairs) problems.push(`${a} given twice`); pairs[a] = true; continue; }
    if (!Object.hasOwn(SSH_FLAGS, a) && !Object.hasOwn(SHAPE_FLAGS, a)) { problems.push(`unknown argument ${a}`); continue; }
    if (argv[i + 1] === undefined) { problems.push(`${a} needs a value`); continue; }
    if (a in pairs) problems.push(`${a} given twice`);
    pairs[a] = argv[++i];
  }
  const out = { problems, host: pairs["--host"], commit: pairs["--commit"], out: pairs["--out"], keep: pairs["--keep"] === true, maxWait: pairs["--max-wait"] === undefined ? undefined : Number(pairs["--max-wait"]), runLanes: pairs["--run-lanes"] === undefined ? undefined : Number(pairs["--run-lanes"]), gc: pairs["--gc"] === true, shape: null };
  if (!("--host" in pairs)) problems.push("--host is required");
  else if (!SSH_FLAGS["--host"].test(pairs["--host"])) problems.push("bad --host");
  if (out.gc) {
    const extra = Object.keys(pairs).filter((k) => !["--host", "--gc"].includes(k));
    if (extra.length) problems.push(`--gc takes only --host, not ${extra.join(" ")}`);
    return out;
  }
  for (const k of ["--max-wait", "--run-lanes"]) if (k in pairs && !SSH_FLAGS[k].test(pairs[k])) problems.push(`bad ${k}`);
  for (const k of ["--commit", "--out"]) if (!(k in pairs)) problems.push(`${k} is required`); else if (!SSH_FLAGS[k].test(pairs[k])) problems.push(`bad ${k}`);
  const shapePairs = Object.fromEntries(Object.entries(pairs).filter(([k]) => Object.hasOwn(SHAPE_FLAGS, k)));
  if (shapePairs["--whole-control"] === true) shapePairs["--whole-control"] = "true";
  const shape = parseShape(shapePairs);
  if (pairs["--run-lanes"] !== undefined && shape.shape && shape.shape.kind !== "mutants") problems.push("--run-lanes belongs to --mutants only");
  problems.push(...shape.problems);
  out.shape = shape.shape;
  return out;
}
