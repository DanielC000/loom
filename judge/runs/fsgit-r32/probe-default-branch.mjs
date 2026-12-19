// Round 32 item 5 probe: which read state does the reference's resolveMainlineBranchState give for a repository whose default branch cannot be resolved?
// It runs the same git call (`symbolic-ref refs/remotes/origin/HEAD`) on three repositories and classifies the error text with the reference's own pattern (worktrees.ts NOT_A_SYMBOLIC_REF).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NOT_A_SYMBOLIC_REF = /fatal:\s*ref\s.*\sis not a symbolic ref/i;
const ID = ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false"];
const root = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "probe-"));
const mk = (name) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", [...ID, "commit", "-q", "--allow-empty", "-m", "x"], { cwd: dir });
  return dir;
};
const state = (dir) => {
  try {
    const out = execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], { cwd: dir, env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" }, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
    return { state: "resolved", out };
  } catch (e) {
    const msg = String(e.stderr ?? e.message).trim();
    return { state: NOT_A_SYMBOLIC_REF.test(msg) ? "no-default" : "failed", msg };
  }
};
try {
  const plain = mk("plain");
  const garbage = mk("garbage");
  fs.mkdirSync(path.join(garbage, ".git", "refs", "remotes", "origin"), { recursive: true });
  fs.writeFileSync(path.join(garbage, ".git", "refs", "remotes", "origin", "HEAD"), "garbage not a ref\n");
  const control = mk("control");
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: control });
  execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: control });
  for (const [name, dir] of [["plain git init (no remote)", plain], ["origin/HEAD holds garbage", garbage], ["origin/HEAD is a real symbolic ref (positive control)", control]]) console.log(`${name}: ${JSON.stringify(state(dir))}`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
