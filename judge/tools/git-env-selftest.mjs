#!/usr/bin/env node
// Selftest of lib/git-env.mjs: hostile host git env is removed, benign env survives, and a real git call under the scrubbed process env ignores a hostile GIT_DIR.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { daemonChildEnv } from "../lib/daemon.mjs";
import { scrubGitEnv, scrubProcessGitEnv } from "../lib/git-env.mjs";

let failed = 0;
const t = (name, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) failed++; };

const hostile = {
  GIT_ASKPASS: "", SSH_ASKPASS: "x", GIT_SSH_COMMAND: "x", GIT_TERMINAL_PROMPT: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c",
  GIT_DIR: "/nowhere", GIT_WORK_TREE: "/nowhere", GIT_INDEX_FILE: "/nowhere", GIT_AUTHOR_NAME: "host", GIT_COMMITTER_EMAIL: "host@x", GIT_PAGER: "less",
};
const benign = { PATH: "/bin", HOME: "/h", LC_ALL: "C", GIT_EXEC_PATH: "/gx", LOOM_X: "1" };
const input = { ...hostile, ...benign };
const inputKeys = Object.keys(input).sort().join(",");
const out = scrubGitEnv(input);
t("every hostile key is removed", Object.keys(hostile).every((k) => !(k in out)));
t("every benign key survives", Object.entries(benign).every(([k, v]) => out[k] === v));
t("the input env is not mutated", Object.keys(input).sort().join(",") === inputKeys);
const parity = ["EDITOR", "VISUAL", "PAGER", "GIT_TEST_X", "GIT_CONFIG_NOSYSTEM", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_GRAFT_FILE", "GIT_ATTR_SOURCE", "GIT_CONFIG_GLOBAL"];
t("the TS strip-list parity keys are removed", Object.keys(scrubGitEnv(Object.fromEntries(parity.map((k) => [k, "x"])))).length === 0);
if (process.platform === "win32") t("win32: a differently-cased key (Git_Dir) is removed", !("Git_Dir" in scrubGitEnv({ Git_Dir: "/nowhere", Path: "p" })));
else console.log("skip win32 case-insensitive key check (not win32)");

const child = daemonChildEnv({ ...hostile, GIT_CONFIG_GLOBAL: "/host", ...benign, LOOM_HOST: "1" }, { GIT_DIR: "/scenario", GIT_CONFIG_COUNT: "1", LOOM_HOME: "/h" });
t("the daemon child keeps a scenario's explicit GIT_DIR / GIT_CONFIG_COUNT", child.GIT_DIR === "/scenario" && child.GIT_CONFIG_COUNT === "1");
t("the daemon child drops the host's copies of every other hostile key, incl. GIT_CONFIG_GLOBAL", !("GIT_ASKPASS" in child) && !("GIT_WORK_TREE" in child) && !("GIT_CONFIG_GLOBAL" in child) && !("LOOM_HOST" in child));
t("the daemon child keeps benign host env", child.PATH === "/bin" && child.LC_ALL === "C" && child.LOOM_HOME === "/h");
t("the daemon child drops the host's NODE_ENV but keeps a scenario's explicit one", !("NODE_ENV" in daemonChildEnv({ NODE_ENV: "test", PATH: "/bin" }, {})) && daemonChildEnv({ NODE_ENV: "test" }, { NODE_ENV: "x" }).NODE_ENV === "x");

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "lj-ge-"));
const decoy = fs.mkdtempSync(path.join(os.tmpdir(), "lj-ge-decoy-"));
try {
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["init", "-q", decoy]);
  const root = (env) => execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: repo, env, encoding: "utf8" }).trim();
  // .native: a hosted Windows runner's temp dir is an 8.3 short path, which only the native realpath expands to the long path git prints.
  const same = (a, b) => fs.realpathSync.native(a) === fs.realpathSync.native(b);
  t("control: a hostile GIT_DIR really redirects an unscrubbed git call", (() => { try { return !same(root({ ...process.env, GIT_DIR: path.join(decoy, ".git"), GIT_WORK_TREE: decoy }), repo); } catch { return true; } })());
  Object.assign(process.env, { GIT_DIR: path.join(decoy, ".git"), GIT_WORK_TREE: decoy, GIT_ASKPASS: "" });
  scrubProcessGitEnv();
  t("scrubProcessGitEnv removes them from process.env", !("GIT_DIR" in process.env) && !("GIT_ASKPASS" in process.env));
  t("a git call after the scrub targets its own cwd repo", same(root(process.env), repo));
  const gcfg = process.env.GIT_CONFIG_GLOBAL;
  t("the global gitconfig is pinned to an empty judge-owned file", !!gcfg && fs.existsSync(gcfg) && fs.statSync(gcfg).size === 0 && execFileSync("git", ["config", "--global", "--list"], { encoding: "utf8" }).trim() === "");
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(decoy, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
