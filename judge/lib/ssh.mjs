// The one definition of how the judge calls ssh, and of how the address a host alias stands for is learned.
import { spawnSync } from "node:child_process";
import net from "node:net";
import { extraBareNames, extraHosts, isBareName, isHost } from "./scrub.mjs";

/** LogLevel=ERROR keeps ssh's own warnings, including the one that names the host's address on a first connection, out of every log. */
export const SSH_QUIET_OPTS = ["-o", "LogLevel=ERROR", "-o", "BatchMode=yes"];

export const SSH_G_TIMEOUT_MS = 10_000;
export const REMOTE_PROBE_TIMEOUT_MS = 30_000;

/** The program and leading arguments of an ssh call; LOOM_SSH_RUN_STUB (a node script) is the selftests' stand-in for the ssh binary. */
export const sshCommand = (env = process.env) => (env.LOOM_SSH_RUN_STUB ? [process.execPath, env.LOOM_SSH_RUN_STUB] : ["ssh"]);

/**
 * What `ssh -G <dest>` says the destination connects to and logs in as. `users` is a safety net only: with no `User` configured ssh prints the LOCAL user, which
 * over-scrubs but never under-scrubs (the login's own `id -un` is the authority). `state`: "ok" (`hosts` holds the name or address), "alias" (ssh echoed a bare dotless name back: an
 * unconfigured alias, nothing to scrub) or "failed" (ssh could not be run or printed no hostname). The value is returned, never printed.
 * A destination that is itself an IP literal or a dotted name is echoed back too, and ssh's own error lines (`connect to host <dest> port 22`) name it: it is kept.
 */
export function sshHostnames(dest, run = spawnSync, env = process.env) {
  const [bin, ...lead] = sshCommand(env);
  const r = run(bin, [...lead, "-G", ...SSH_QUIET_OPTS, "--", dest], { encoding: "utf8", windowsHide: true, timeout: SSH_G_TIMEOUT_MS });
  const host = /^hostname\s+(\S+)\s*$/m.exec(String(r.stdout ?? ""))?.[1]?.replace(/\.$/, "");
  if (r.status !== 0 || !host) return { state: "failed", hosts: [], users: [] };
  const user = /^user\s+(\S+)\s*$/m.exec(String(r.stdout ?? ""))?.[1];
  const users = user && isBareName(user) ? [user] : [];
  const bareAlias = host.toLowerCase() === dest.toLowerCase() && net.isIP(host) === 0 && !host.includes(".");
  return bareAlias ? { state: "alias", hosts: [], users } : { state: "ok", hosts: [host], users };
}

const mergedHosts = (named, env) => (named.state === "failed" || !named.hosts.every(isHost) ? null : [...new Set([...extraHosts(env), ...named.hosts.map((h) => h.toLowerCase())])]);

/**
 * The hosts a remote leg's logs must not name: the caller's JUDGE_SCRUB_EXTRA_HOSTS plus what `ssh -G` says `dest` is (one trailing dot of a fully qualified name dropped);
 * null when ssh cannot name it or names it with something that is no IP address or host name (the caller refuses: nothing derived is ever dropped silently).
 */
export const remoteHosts = (dest, run = spawnSync, env = process.env) => mergedHosts(sshHostnames(dest, run, env), env);

const HOME_LINE = /^\/[^\s,]+$/;

/**
 * The host's own $HOME and login user, read over ssh in one call: exactly two lines, an absolute home without spaces or commas and a usable user name; anything else
 * (a failed or timed-out ssh, a banner, a missing line) is null.
 */
export function remoteLogin(dest, run = spawnSync, env = process.env) {
  const [bin, ...lead] = sshCommand(env);
  const r = run(bin, [...lead, ...SSH_QUIET_OPTS, "-o", "ConnectTimeout=10", "--", dest, "echo $HOME; id -un"], { encoding: "utf8", windowsHide: true, timeout: REMOTE_PROBE_TIMEOUT_MS });
  const lines = String(r.stdout ?? "").trim().split(/\r?\n/);
  return r.status === 0 && lines.length === 2 && HOME_LINE.test(lines[0]) && isBareName(lines[1]) ? { home: lines[0], user: lines[1] } : null;
}

/**
 * What a remote leg's logs must not carry: the hosts (`remoteHosts`), the login's home, and the user names (the login's `id -un`, `ssh -G`'s user, the caller's
 * JUDGE_SCRUB_BARE_NAMES). Null when the hosts or the login cannot be read: the caller refuses, nothing derived is ever dropped silently.
 */
export function remoteIdentity(dest, run = spawnSync, env = process.env) {
  const named = sshHostnames(dest, run, env);
  const hosts = mergedHosts(named, env);
  const login = remoteLogin(dest, run, env);
  if (!hosts || !login) return null;
  return { hosts, home: login.home, names: [...new Set([...extraBareNames(env), ...named.users, login.user].map((n) => n.toLowerCase()))] };
}
