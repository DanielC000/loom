import { execFileSync } from "node:child_process";
import { confirmMode } from "./confirm.mjs";

export const USAGE = `usage: node judge/mutants/run-mutants.mjs [--only <id-substr>[,<id-substr>...]] [--full] [--log-dir <dir>] [--check-finds] [--help]
  --check-finds    only check every selected mutant's find matches exactly once in the dist; run no judge (exit 0 all unique, 2 otherwise)
  --only <ids>     run only the mutants whose id contains one of the comma-separated substrings
  --full           run each mutant's whole judge instead of stopping at its first red scenario
  --log-dir <dir>  keep each mutant's whole judge output under <dir> (and its rule-3 report, mutant-report.json, unless --report names one)
  --confirm on|off (or =on|off) a first-pass kill counts only after rule 3: its killing scenario, run ALONE (exact id), fails by assertion on the same check label 2/2 against
                   the mutant and passes 2/2 unmutated; otherwise it is UNCONFIRMED / ORDER-DEPENDENT / UNMUTATED-RED. Default on; off prints a loud banner and the tally is first-pass only
  --report <file>  write each real mutant's verdict, scenario, check, class and confirmation runs (with the judge commit sha) to <file> as JSON
  --control-filter <f>  run the control (m00) over only the scenarios --filter <f> selects, instead of the whole judge
  --help           print this usage
a mutant with \`platforms\` that excludes this host is reported SKIPPED (platform), neither killed nor survived
a mutant with \`requires: { git: ">=X.Y" }\` whose host lacks it (its killing checks c.skip there) is reported SKIPPED (requirement), likewise neither killed nor survived
exit: 0 every mutant that ran was OK; 1 a mutant that ran was BAD; 2 bad arguments or setup; 3 nothing ran (empty selection, or every selected mutant skipped)`;

const VALUE_FLAGS = new Set(["--only", "--log-dir", "--report", "--control-filter"]);
const BOOL_FLAGS = new Set(["--full", "--help", "--check-finds"]);

export function parseArgs(argv) {
  const out = { only: null, full: false, logDir: null, report: null, controlFilter: null, confirm: true, help: false, checkFinds: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue;
    if (a === "--confirm"|| a.startsWith("--confirm=")) {
      const mode = confirmMode(argv.slice(i));
      if (mode.error) { out.error = mode.error; return out; }
      out.confirm = mode.on;
      if (a === "--confirm") i++;
    } else if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) { out.error = `${a} needs a value`; return out; }
      if (a === "--only") out.only = v; else if (a === "--report") out.report = v; else if (a === "--control-filter") out.controlFilter = v; else out.logDir = v;
    } else if (BOOL_FLAGS.has(a)) {
      if (a === "--full") out.full = true; else if (a === "--help") out.help = true; else out.checkFinds = true;
    } else { out.error = `unknown argument: ${a}`; return out; }
  }
  return out;
}

export const NOTHING_RAN_EXIT = 3;
export const finalExit = ({ ran, allOk }) => (ran === 0 ? NOTHING_RAN_EXIT : allOk ? 0 : 1);

// rows are keyed on the mutant's own control flag, never on its id: an id may name control bytes without being the control
export function summarizeRows(rows) {
  const real = rows.filter((r) => !r.control && !r.noop);
  const control = rows.find((r) => r.control);
  return { real, killedCount: real.filter((r) => r.ok).length, controlText: control?.ok ? "green" : "NOT green / not run" };
}

export const IDENTITY_CONTROL = "m00-control-identity";
/** The scenario filter a mutant's judge runs with: only the identity control takes the request's control filter; every other mutant, a family control included, keeps its own. */
export const scenarioFilterOf = (m, controlFilter) => (m.id === IDENTITY_CONTROL ? controlFilter : m.filter);
export const runsOn =(m, platform = process.platform) => !m.platforms || m.platforms.includes(platform);

const realGitVersion = () => execFileSync("git", ["--version"], { encoding: "utf8" });

// The host's git as [major, minor]. JUDGE_HOST_GIT (any value, even empty) replaces the probe: it is a simulation seam, so `simulated` tells the caller never to run a real mutant on it.
// Throws, rather than returning a guess, when the version cannot be read: an unreadable host must stop the run, not skip mutants.
export function hostGitVersion(env = process.env, probe = realGitVersion) {
  const simulated = env.JUDGE_HOST_GIT !== undefined;
  let text;
  try { text = simulated ? env.JUDGE_HOST_GIT : probe(); } catch (e) { throw new Error(`cannot probe the host git: ${e.message}`); }
  const v = /(\d+)\.(\d+)/.exec(text);
  if (!v) throw new Error(`${simulated ? "JUDGE_HOST_GIT" : "git --version"} is not a git version: ${JSON.stringify(text)}`);
  return { version: [+v[1], +v[2]], simulated };
}

// A mutant's `requires: { git: ">=X.Y" }` names a host capability its killing checks need (they c.skip without it). Returns what is malformed about it, or null.
export function requirementProblem(m) {
  for (const [name, spec] of Object.entries(m.requires ?? {})) {
    if (name !== "git" || !/^>=\d+\.\d+$/.test(spec)) return `mutant ${m.id}: unsupported requirement ${name}: ${JSON.stringify(spec)} (only git: ">=X.Y")`;
  }
  return null;
}

// A mutant applies its `find` to the FIRST match only, so a find that matches more than once mutates the wrong site and reads SURVIVED or killed-for-the-wrong-reason.
// Returns one problem per edit whose find does not match EXACTLY ONCE in the text it is applied to (edits apply in order, a later edit sees an earlier edit's output). `read(rel)` returns a file's text.
export function findMatchProblems(m, read) {
  return m.control ? [] : applyEdits(m, read).problems;
}

// Overlapping matches count: "aa" occurs twice in "aaa".
export function countMatches(text, find) {
  if (find === "") return 0;
  let n = 0;
  for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + 1)) n++;
  return n;
}

// The one place a mutant's edits are applied and counted: the mutated text per file (`texts`, keyed by the edit's relative path) and the edits whose find was not unique.
export function applyEdits(m, read) {
  const texts = new Map();
  const problems = [];
  for (const [i, e] of (m.edits ?? [{ find: m.find, replace: m.replace }]).entries()) {
    const rel = e.file ?? m.file;
    const text = texts.get(rel) ?? read(rel);
    const count = countMatches(text, e.find);
    if (count !== 1) problems.push({ id: m.id, edit: m.edits ? i : null, file: rel, count });
    texts.set(rel, text.replace(e.find, () => e.replace));
  }
  return { texts, problems };
}

export const describeFindProblem = (p) => `NON-UNIQUE FIND ${p.id}${p.edit === null ? "" : ` (edit ${p.edit})`}: ${p.count} match(es) in ${p.file}, need exactly 1`;

// Why this host lacks what the mutant requires, or null.
export function unmetRequirement(m, git) {
  const need = /^>=(\d+)\.(\d+)$/.exec(m.requires?.git ?? "");
  if (!need) return null;
  const [maj, min] = [+need[1], +need[2]];
  return git[0] < maj || (git[0] === maj && git[1] < min) ? `needs git ${m.requires.git}, this host has ${git.join(".")}` : null;
}
