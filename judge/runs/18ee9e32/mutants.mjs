// Run by leg.sh's `mutant` leg inside the uploaded tree on the box (a scratch copy, never this worktree). Applies ONE one-line mutant to the
// source, runs the card's tests, and prints `MUTANT <id> killed|SURVIVED`. `control` applies nothing and must pass.
// Usage: node judge/runs/18ee9e32/mutants.mjs <id>
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const REAL_HOME = "crates/loom/src/real_home.rs";
const BOOT = "crates/loom/src/boot.rs";
const ENV = "crates/loom/src/env.rs";
const CHECK_STEP =
  'let checked = env.clone();\n    tokio::task::spawn_blocking(move || real_home::check(&checked)).await.context("checking the home against the agent session")??;\n';

const MUTANTS = {
  control: [],
  // canonicalisation: a lexical comparison misses a link, a junction and a missing tail under a linked ancestor
  "canonical-lexical": [[REAL_HOME, "let resolved = resolve(path);\n", "let resolved = resolve(path);\n    if resolved == resolved { return fold_case(resolved); }\n"]],
  // before-EnsureDirs ordering: the check runs after the home is claimed
  "check-after-claim": [
    [BOOT, CHECK_STEP, ""],
    [BOOT, "    trace.push(Step::ClaimHome);\n", `    trace.push(Step::ClaimHome);\n    ${CHECK_STEP}`],
  ],
  // a marker dropped from the set
  "marker-dropped": [[REAL_HOME, '["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR"]', '["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR_"]']],
  // the opt-in widened from the literal 1 to any value
  "optin-any-value": [[ENV, 'flag(get, "LOOM_ALLOW_REAL_HOME_IN_SESSION")', 'get("LOOM_ALLOW_REAL_HOME_IN_SESSION").is_some()']],
  // the stamped home ignored
  "stamp-ignored": [[REAL_HOME, ".chain(env.daemon_home_stamp.clone())", ""]],
  // the account home dropped: only the HOME-derived home is protected (the review's miss)
  "account-dropped": [[REAL_HOME, "account.or(env.user_home.as_deref())", "env.user_home.as_deref()"]],
  // a failed account lookup no longer falls back to the env-derived home
  "no-failclosed": [[REAL_HOME, "account.or(env.user_home.as_deref())", "account"]],
  // an empty stamp protects the working directory
  "empty-stamp-counts": [[ENV, 'daemon_home_stamp: path(get, "LOOM_DAEMON_HOME")', 'daemon_home_stamp: get("LOOM_DAEMON_HOME").map(PathBuf::from)']],
  // the POSIX account lookup answers a wrong directory (killed by the passwd-entry test, not by the HOME comparison it replaced)
  "account-wrong-dir-unix": [["crates/loom-pty/src/account_home.rs", "return (!dir.is_empty()).then(|| PathBuf::from(OsString::from_vec(dir)));", "return (!dir.is_empty()).then(|| PathBuf::from(\"/\"));"]],
  // the home is compared as raw text: a trailing-separator or relative spelling slips through
  "raw-text-compare": [[REAL_HOME, "protected.contains(&canonical(&env.home))", "protected.iter().any(|p| env.home.to_string_lossy() == p.to_string_lossy())"]],
  // no absolutisation at all: a relative spelling slips through
  "identity-canonical": [[REAL_HOME, "let resolved = resolve(path);\n", "let resolved = resolve(path);\n    if resolved == resolved { return path.to_path_buf(); }\n"]],
  // the refusal text drifts from the TS template
  "message-drift": [[REAL_HOME, "(human-only).", "(human only)."]],
  // an empty marker counts as set
  "empty-marker-counts": [[REAL_HOME, '&& value != OsStr::new("")', ""]],
};

const id = process.argv[2];
const edits = MUTANTS[id];
if (!edits) {
  console.error(`unknown mutant ${id}; known: ${Object.keys(MUTANTS).join(", ")}`);
  process.exit(2);
}
for (const [file, from, to] of edits) {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  if (text.split(from).length !== 2) {
    console.error(`MUTANT ${id}: the target text is not present exactly once in ${file}`);
    process.exit(2);
  }
  writeFileSync(file, text.replace(from, to));
}
const run = (args) => spawnSync("cargo", ["test", "--locked", "-j", "4", "-p", "loom", ...args], { stdio: "inherit" }).status;
const lib = run(["--lib", "real_home"]);
const boot = run(["--test", "real_home_precheck"]);
const pty = spawnSync("cargo", ["test", "--locked", "-j", "4", "-p", "loom-pty", "--lib", "account_home"], { stdio: "inherit" }).status;
const killed = lib !== 0 || boot !== 0 || pty !== 0;
console.log(`MUTANT ${id} ${id === "control" ? (killed ? "RED (control must pass)" : "green") : killed ? "killed" : "SURVIVED"} lib=${lib} precheck=${boot} pty=${pty}`);
process.exit(id === "control" ? (killed ? 1 : 0) : killed ? 0 : 1);
