// Shared by landing-silent-git*.mjs (card 208caeb3): the swap that makes a chosen git call die, and the temp-repo
// helpers. Imports nothing from dist, so the importing test still puts its own LOOM_HOME in force first.
import cp, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup } from "./_tmp-fixture.mjs";

// The swap: a matching git call runs a node that exits `code` instead, silent unless `say` is set. With `times`,
// only the first so many matching calls die; a list of codes gives each call its own.
let dying = null; // { match(args), code, hits, say?, times? }
const realSpawn = cp.spawn;
cp.spawn = (cmd, args, opts) => {
  if (dying && Array.isArray(args) && dying.match(args.map(String))) {
    dying.hits++;
    if (dying.hits <= (dying.times ?? Infinity)) {
      const say = dying.say ? `process.stderr.write(${JSON.stringify(dying.say)});` : "";
      return realSpawn(process.execPath, ["-e", `${say}process.exitCode=${Array.isArray(dying.code) ? dying.code[dying.hits - 1] : dying.code}`], opts);
    }
  }
  return realSpawn(cmd, args, opts);
};
syncBuiltinESMExports();

let failures = 0;
export const check = (label, cond, got) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || got === undefined ? "" : `  got: ${JSON.stringify(got).slice(0, 600)}`}`);
  if (!cond) failures++;
};
export const GIT_ID = "-c user.email=ls@loom -c user.name=ls";
export const git = (cwd, ...args) => execFileSync("git", [...GIT_ID.split(" "), ...args], { cwd, encoding: "utf8" }).trim();
export const now = new Date().toISOString();
export const PASS_GATE = process.platform === "win32" ? "node -e \"process.exit(0)\"" : "true";
export const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {}, getPid() { return undefined; } };

export function makeRepo(name) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `loom-lsilent-${name}-`));
  registerForCleanup(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "ls@loom");
  git(repo, "config", "user.name", "ls");
  git(repo, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "# ls\n");
  commitAll(repo, "init", GIT_ID);
  return repo;
}
export const write = (repo, file, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};
/** `loom/x` changes f; main gets a trailer commit holding `mainText`. */
export function handLanded(name, mainText) {
  const repo = makeRepo(name);
  git(repo, "checkout", "-q", "-b", "loom/x");
  write(repo, "f", "branch\n");
  commitAll(repo, "feat: work", GIT_ID);
  git(repo, "checkout", "-q", "main");
  write(repo, "f", mainText);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "feat: x\n\nLoom-Worker-Branch: loom/x");
  return repo;
}

export const has = (...words) => (args) => words.every((w) => args.includes(w));
export const logRead = (args) => args.some((a) => a.startsWith("--grep=Loom-Worker-Branch"));
export const firstListing = (args) => args.includes("--name-only") && args.some((a) => a.includes("..refs/heads/"));
export const secondListing = (args) => args.includes("--name-only") && !args.some((a) => a.includes("..")) && args.includes("refs/heads/loom/x");

/** Runs `act` while the calls `swap` names die. */
export async function whileDying(swap, act) {
  dying = { hits: 0, ...swap };
  try { return { r: await act(), hits: dying.hits }; } finally { dying = null; }
}

export function finish() {
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}
