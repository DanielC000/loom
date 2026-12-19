// Usage: node judge/ci/make-snapshot.mjs <tip> <request.json> <branch>   (branch: judge-run/<name>)
// Builds the one-commit, parentless snapshot a remote run is pushed as: the tree of <tip> plus judge/ci/run-request.json, which is <request.json> with the
// source tip and tree added. Creates the LOCAL branch only; it never pushes. Prints the snapshot, source tip and tree shas. Whoever pushes pushes that branch.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REQUEST_FILE, planMatrix, validateRequest } from "./request.mjs";

const fail = (m) => { console.error(`make-snapshot: ${m}`); process.exit(2); };
const [tipArg, requestFile, branch] = process.argv.slice(2);
if (!tipArg || !requestFile || !branch || process.argv.length !== 5) fail("usage: make-snapshot.mjs <tip> <request.json> <judge-run/name>");
if (!/^judge-run\/[\w.-]{1,60}$/.test(branch)) fail("branch must be judge-run/<1-60 characters of [A-Za-z0-9_.-]>");

const git = (args, opts = {}) => execFileSync("git", args, { encoding: "utf8", ...opts }).trim();
const tryGit = (args) => { try { return git(args, { stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; } };
const tip = tryGit(["rev-parse", "--verify", `${tipArg}^{commit}`]);
if (!tip) fail(`${tipArg} is not a commit in this repository`);
const sourceTree = git(["rev-parse", `${tip}^{tree}`]);
if (tryGit(["cat-file", "-e", `${tip}:${REQUEST_FILE}`]) !== null) fail(`the tip already contains ${REQUEST_FILE}`);
if (tryGit(["rev-parse", "--verify", `refs/heads/${branch}`])) fail(`${branch} already exists locally`);

let req;
try { req = JSON.parse(fs.readFileSync(requestFile, "utf8")); } catch (e) { fail(`cannot read ${requestFile}: ${e.message}`); }
if (req && typeof req === "object" && ("sourceTip" in req || "sourceTree" in req)) fail("the request must not carry sourceTip or sourceTree: this tool sets them");
const final = { ...req, sourceTip: tip, sourceTree };
const problems = validateRequest(final);
const registryHint = "this tool checks mutant ids against the judge registry of the checkout it runs in, not of <tip>: build the snapshot from a worktree at <tip>";
if (problems.length) fail(`refused ${requestFile} (${registryHint}):\n  ${problems.join("\n  ")}`);
try { planMatrix(final); } catch (e) { fail(`the request cannot be planned (${registryHint}): ${e.message}`); }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "snap-"));
try {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
  const blob = git(["hash-object", "-w", "--stdin"], { input: `${JSON.stringify(final, null, 2)}\n`, env });
  git(["read-tree", tip], { env });
  git(["update-index", "--add", "--cacheinfo", `100644,${blob},${REQUEST_FILE}`], { env });
  const snapshotTree = git(["write-tree"], { env });
  const when = `${Math.floor(Date.now() / 1000)} +0000`;
  const ident = { GIT_AUTHOR_NAME: "judge-run", GIT_AUTHOR_EMAIL: "judge-run@users.noreply.github.com", GIT_COMMITTER_NAME: "judge-run", GIT_COMMITTER_EMAIL: "judge-run@users.noreply.github.com", GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
  const snapshot = git(["commit-tree", "--no-gpg-sign", snapshotTree, "-m", `judge run ${final.tag}: snapshot of ${tip}`], { env: { ...process.env, ...ident } });
  const changed = git(["diff-tree", "-r", "--name-status", tip, snapshot]);
  if (changed !== `A\t${REQUEST_FILE}`) fail(`the snapshot differs from the tip by more than ${REQUEST_FILE}:\n${changed}`);
  git(["update-ref", `refs/heads/${branch}`, snapshot]);
  console.log(`snapshot=${snapshot}\nsnapshotTree=${snapshotTree}\nsourceTip=${tip}\nsourceTree=${sourceTree}\nbranch=${branch} (local only, not pushed)`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
