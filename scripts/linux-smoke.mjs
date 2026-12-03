#!/usr/bin/env node
// Loom-on-Linux smoke: install the PACKED loomctl on a Linux box over ssh and drive a fake-engine session end to end.
//
//   node scripts/linux-smoke.mjs [--ref <commit-ish>] [--host <ssh alias>] [--port <n>] [--log <file.txt>] [--max-wait <s>]
//
// The merge gate runs on Windows and ci.yml runs the hermetic suite, so nothing else exercises the INSTALLED product on Linux.
// This script streams `git archive <ref>` (never a push, never this machine's .git) into its own ~/loom-judge/r-ls-* folder on the box,
// where scripts/linux-smoke/box-job.sh runs, under the box's build lock and RAM gate: pnpm install, `pnpm pack:npm`, `npm i -g` into a
// prefix under that folder, then scripts/linux-smoke/box-drive.mjs (daemon start/stop, REST, a session against scripts/linux-smoke/fake-claude.mjs).
// It writes the box's output, scrubbed of the box's home/user and this machine's profile path, to --log, then removes the box folder.
// Only the box's output is trusted as evidence: exit 0 means every box step printed its own PASS and the final SMOKE-PASS line arrived.
// Box rules (the box is a personal machine): nothing outside ~/loom-judge/<own folder>, own PIDs only, no push, no sudo.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_HOST = "judgebox";
export const DEFAULT_PORT = 48713;
/** Ports a Loom daemon or its dev web server use by default: the smoke must never aim at an owner's real one. */
export const REFUSED_PORTS = [4317, 5317];
/** 4 GiB for the box's owner plus 2.5 GiB for this run (the shared judge box's own figures; MemAvailable, kB). */
export const NEED_KB = 6815744;
export const USAGE = "usage: node scripts/linux-smoke.mjs [--ref <commit-ish>] [--host <ssh alias>] [--port <1024-65535>] [--log <file.txt>] [--max-wait <seconds>]";

/** Pure argument parser: returns { ref, host, port, log, maxWait, problems }. Never touches the network, the box or git. */
export function parseArgs(argv) {
  const out = { ref: "HEAD", host: DEFAULT_HOST, port: DEFAULT_PORT, log: undefined, maxWait: undefined, help: false, problems: [] };
  const bad = (m) => out.problems.push(m);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) { bad(`${a} needs a value`); return undefined; }
      return v;
    };
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--ref") { const v = value(); if (v !== undefined) { if (!/^[A-Za-z0-9._/@^~{}-]+$/.test(v) || v.startsWith("-")) bad(`--ref '${v}' is not a plain commit-ish`); else out.ref = v; } }
    else if (a === "--host") { const v = value(); if (v !== undefined) { if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)) bad(`--host '${v}' is not a plain ssh alias or host name`); else out.host = v; } }
    else if (a === "--port") {
      const v = value();
      if (v !== undefined) {
        const n = Number(v);
        if (!/^\d+$/.test(v) || n < 1024 || n > 65535) bad(`--port '${v}' must be an integer in 1024-65535`);
        else if (REFUSED_PORTS.includes(n)) bad(`--port ${n} is Loom's own default port; pick another so a real daemon is never the target`);
        else out.port = n;
      }
    }
    else if (a === "--log") { const v = value(); if (v !== undefined) { if (!v.endsWith(".txt")) bad(`--log '${v}' must be a .txt file`); else out.log = v; } }
    else if (a === "--max-wait") { const v = value(); if (v !== undefined) { if (!/^\d+$/.test(v) || Number(v) < 1) bad(`--max-wait '${v}' must be a positive whole number of seconds`); else out.maxWait = Number(v); } }
    else if (a.startsWith("-")) bad(`unknown option ${a}`);
    else bad(`unexpected argument '${a}'`);
  }
  return out;
}

/** Resolves a commit-ish to { sha, tree } (full 40-hex each) in `cwd`'s repo, or returns { error }. Refuses anything that is not a commit. */
export function resolveCommit(ref, cwd = process.cwd()) {
  const run = (arg) => spawnSync("git", ["--no-pager", "rev-parse", "--verify", "--end-of-options", arg], { cwd, encoding: "utf8" });
  const c = run(`${ref}^{commit}`);
  if (c.status !== 0) return { error: `--ref '${ref}' does not resolve to a commit in this repo` };
  const t = run(`${ref}^{tree}`);
  const sha = c.stdout.trim(), tree = t.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{40}$/.test(tree)) return { error: `--ref '${ref}' did not resolve to full object ids` };
  return { sha, tree };
}

/**
 * Removes every identifier of the box and of this machine from `text`: the box's home directory and user name (whole word),
 * this machine's profile directory (both slash styles) and user name (whole word). Values shorter than 3 characters are ignored
 * (they would mangle ordinary text). The longest value is replaced first so a home directory is never half-replaced.
 */
export function scrub(text, { boxHome, boxUser, localHome, localUser }) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const paths = [[boxHome, "<BOX_HOME>"], [localHome, "<LOCAL_HOME>"], [localHome?.replaceAll("\\", "/"), "<LOCAL_HOME>"], [localHome?.replaceAll("\\", "\\\\"), "<LOCAL_HOME>"]]
    .filter(([v]) => v && v.length >= 3).sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [v, to] of paths) out = out.replace(new RegExp(esc(v), "gi"), to);
  for (const [v, to] of [[boxUser, "<BOX_USER>"], [localUser, "<LOCAL_USER>"]]) {
    if (v && v.length >= 3) out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${esc(v)}(?![A-Za-z0-9_])`, "gi"), to);
  }
  return out;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

function sshSpawn(host, cmd, stdio) {
  return spawn("ssh", ["-o", "BatchMode=yes", "--", host, cmd], { stdio });
}
const exited = (child) => new Promise((resolve) => { child.on("error", () => resolve(2)); child.on("exit", (c) => resolve(c ?? 2)); });
function sshCapture(host, cmd) {
  const r = spawnSync("ssh", ["-o", "BatchMode=yes", "--", host, cmd], { encoding: "utf8" });
  return { status: r.status, out: r.stdout ?? "" };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); return 0; }
  if (args.problems.length) { console.error(`linux-smoke: ${args.problems.join("; ")}\n${USAGE}`); return 2; }
  const commit = resolveCommit(args.ref, repoRoot);
  if (commit.error) { console.error(`linux-smoke: ${commit.error}`); return 2; }
  const logPath = path.resolve(args.log ?? path.join(repoRoot, "docs", "linux-smoke-runs",`${commit.sha.slice(0, 8)}.txt`));

  // Who the box is, learned at run time so that nothing about it is written into this file.
  const who = sshCapture(args.host, 'printf "%s\\n%s\\n" "$HOME" "$(id -un)"');
  const [boxHome, boxUser] = who.out.split("\n");
  if (who.status !== 0 || !boxHome?.startsWith("/") || !boxUser) { console.error(`linux-smoke: could not reach '${args.host}' over ssh (exit ${who.status})`); return 2; }
  const scrubIds = { boxHome, boxUser, localHome: os.homedir(), localUser: os.userInfo().username };

  const dir = `${boxHome}/loom-judge/r-ls-${commit.tree.slice(0, 8)}-${crypto.randomBytes(4).toString("hex")}`;
  const lines = [`SMOKE-START commit ${commit.sha} tree ${commit.tree} host-alias ${args.host} port ${args.port} at ${new Date().toISOString()}`];
  let verdict = 2;
  try {
    // core.autocrlf=false AND core.eol=lf: on Windows `git archive` otherwise converts text=auto files to CRLF (autocrlf=true, or core.eol's native default),
    // which breaks a `#!/usr/bin/env node` shebang on Linux; the box must get the committed LF blobs, as a Linux checkout or the release CI would.
    const archive = spawn("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", commit.sha], { cwd: repoRoot, stdio: ["ignore", "pipe", "inherit"] });
    const upload = sshSpawn(args.host, `mkdir -p "$HOME/loom-judge" && mkdir "${dir}" && tar -x -C "${dir}"`, [archive.stdout, "inherit", "inherit"]);
    const [up, ar] = await Promise.all([exited(upload), exited(archive)]);
    if (up !== 0 || ar !== 0) { lines.push(`SMOKE-FAIL upload (ssh ${up}, git archive ${ar})`); return (verdict = 2); }
    lines.push("UPLOAD ok");

    // The job's ssh stdin stays open for the whole run; if this process dies the box sees EOF and ends the job's own process group.
    const job = sshSpawn(args.host, `cd "${dir}" && bash scripts/linux-smoke/box-job.sh "${dir}" ${args.port} ${NEED_KB} ${args.maxWait ?? 0}`, ["pipe", "pipe", "inherit"]);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { job.kill(); });
    let carry = "";
    job.stdout.on("data", (d) => {
      const text = carry + d.toString("utf8");
      const parts = text.split("\n");
      carry = parts.pop();
      for (const l of parts) { const s = scrub(l, scrubIds); lines.push(s); process.stdout.write(s + "\n"); }
    });
    const code = await exited(job);
    if (carry) lines.push(scrub(carry, scrubIds));
    const passed = lines.some((l) => l === "SMOKE-PASS") && !lines.some((l) => l.startsWith("SMOKE-FAIL"));
    lines.push(`SMOKE-EXIT box job exit ${code}`);
    verdict = code === 0 && passed ? 0 : 1;
  } finally {
    // Remove exactly this run's folder (exact path, never a glob), then confirm it is gone.
    await exited(sshSpawn(args.host, `rm -rf -- "${dir}"`, "ignore"));
    const gone = sshCapture(args.host, `test ! -e "${dir}" && echo gone`).out.trim() === "gone";
    lines.push(gone ? "CLEANUP box folder removed" : "CLEANUP FAILED box folder still present");
    if (!gone) verdict = verdict || 1;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, lines.join("\n") + "\n");
    console.log(`linux-smoke: ${verdict === 0 ? "PASS" : "FAIL"}; log ${logPath}`);
  }
  return verdict;
}

function isDirect() {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (isDirect()) process.exit(await main());
