// The command that starts the daemon under judgement, and the line a judge process prints to name it. Imports only node: modules, so a tool that must run
// beside lib/scrub.mjs alone (run-chunk.mjs in scrub-selftest's sandbox) can load it.
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Split a command string into argv (supports "double"/'single' quotes) or accept a JSON array. */
export function parseCommand(s) {
  const t = s.trim();
  if (t.startsWith("[")) return JSON.parse(t);
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(t))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function defaultDaemonCommand() {
  return [process.execPath, path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js")];
}

export function daemonCommand() {
  const env = process.env.JUDGE_DAEMON_CMD;
  return env ? parseCommand(env) : defaultDaemonCommand();
}

/** The line a judge process prints to name the daemon it drives; collect.mjs reads it to prove which binary ran. */
export function daemonLine() {
  const cmd = daemonCommand();
  return `judge: target=${process.env.JUDGE_TARGET ?? "unset"} elements=${cmd.length} daemon=${cmd.join(" ")}`;
}
