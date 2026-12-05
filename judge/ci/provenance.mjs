// Usage: node judge/ci/provenance.mjs <out-file> <job-name>
// Writes key=value lines naming what a remote run ran on and what it ran: runner image, tool versions, the checked-out commit and its TREE sha, and the SOURCE tip
// and tree the run is a snapshot of (from judge/ci/run-request.json, or JUDGE_SOURCE_TIP/JUDGE_SOURCE_TREE for a box run, which has no .git).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { receivedJob } from "./job-json.mjs";
import { probeLinks } from "./links-probe.mjs";

const [file, name] = process.argv.slice(2);
if (!file || !name) { console.error("usage: provenance.mjs <out-file> <job-name>"); process.exit(2); }
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8", shell: process.platform === "win32" && cmd === "pnpm" }).trim(); } catch { return "unavailable"; } };
const csc = process.platform === "win32" ? fs.existsSync(`${process.env.windir ?? "C:/Windows"}/Microsoft.NET/Framework64/v4.0.30319/csc.exe`) : "n/a";
const distro = () => { try { return /^PRETTY_NAME="?([^"\r\n]*)/m.exec(fs.readFileSync("/etc/os-release", "utf8"))?.[1] ?? "unknown"; } catch { return "n/a"; } };
const e = process.env;
const request = (() => { try { return JSON.parse(fs.readFileSync(new URL("./run-request.json", import.meta.url), "utf8")); } catch { return {}; } })();
const lines = {
  job: name, jobJson: receivedJob(e.JOB), runId: e.GITHUB_RUN_ID, runAttempt: e.GITHUB_RUN_ATTEMPT, repo: e.GITHUB_REPOSITORY, workflowSha: e.GITHUB_WORKFLOW_SHA,
  commit: run("git", ["rev-parse", "HEAD"]), tree: run("git", ["rev-parse", "HEAD^{tree}"]), sourceTip: request.sourceTip ?? e.JUDGE_SOURCE_TIP, sourceTree: request.sourceTree ?? e.JUDGE_SOURCE_TREE, autocrlf: run("git", ["config", "core.autocrlf"]),
  imageOs: e.ImageOS, imageVersion: e.ImageVersion, runnerOs: e.RUNNER_OS, runnerArch: e.RUNNER_ARCH,
  osRelease: `${os.type()} ${os.release()}`, cpus: os.cpus().length, totalMemKb: Math.round(os.totalmem() / 1024),
  node: process.version, git: run("git", ["--version"]), pnpm: run("pnpm", ["--version"]), rustc: run("rustc", ["--version"]), cargo: run("cargo", ["--version"]), cscFound: csc,
  distro: distro(), ...probeLinks(),
  startedAt: new Date().toISOString(),
};
fs.writeFileSync(file, `${Object.entries(lines).map(([k, v]) => `${k}=${v ?? "unset"}`).join("\n")}\n`);
