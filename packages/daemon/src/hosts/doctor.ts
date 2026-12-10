/**
 * Host doctor (card 0e742b2a, design §4): a human-readable PASS/WARN/FAIL list with the exact fix for each line.
 * It is a REPORT: nothing consults it before a run (a run itself refuses a host missing a required tool). Checks reach the host through the same pinned session the
 * runner uses, and report only facts a human needs (never the key, never raw host identity beyond what they typed).
 */
import type { Db } from "../db.js";
import { SecretKeyFileError, SecretKeyMissingError } from "../keys/envelope.js";
import { agentsGrantedConnection, sessionsPinnedToConnection } from "./store.js";
import { HostSshError, HostLostError, openHostSession } from "./ssh-run.js";
import { HostTargetError, prepareHost, resolveHostTarget } from "./remote-run.js";
import type { ComputeHostRow } from "./types.js";

export type DoctorStatus = "PASS" | "WARN" | "FAIL";
export interface DoctorCheck { id: string; status: DoctorStatus; message: string; fix?: string }
export interface DoctorReport { hostId: string; ok: boolean; checks: DoctorCheck[] }

const MIN_GIT = [2, 38];

function gitOk(v: string | undefined): boolean {
  const m = /^(\d+)\.(\d+)/.exec(v ?? "");
  return !!m && (Number(m[1]) > MIN_GIT[0]! || (Number(m[1]) === MIN_GIT[0] && Number(m[2]) >= MIN_GIT[1]!));
}

export async function runDoctor(db: Db, host: ComputeHostRow, keyPath?: string): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (id: string, status: DoctorStatus, message: string, fix?: string): void => { checks.push({ id, status, message, ...(fix ? { fix } : {}) }); };
  const finish = (): DoctorReport => ({ hostId: host.id, ok: !checks.some((c) => c.status === "FAIL"), checks });

  const granted = agentsGrantedConnection(db, host.connectionId);
  if (granted.length > 0) add("connection-grant", "WARN", `This host's connection is also granted to ${granted.length} agent(s); that gives them ssh_exec on the compute host.`, "Remove the connection from those agents' grants.");
  else add("connection-grant", "PASS", "The host's connection is granted to no agent.");
  // ssh_exec authority is the session's PINNED connections (fixed at spawn and kept across stop/resume/recycle/fork), not the agent's current grants: removing a grant does not reach a session already spawned with it, live or resumable.
  const pinned = sessionsPinnedToConnection(db, host.connectionId);
  if (pinned.length > 0) add("connection-pinned-sessions", "WARN", `${pinned.length} non-archived session(s) hold this host's connection in their pinned connections and have, or regain on their next resume, ssh_exec on the compute host (${pinned.slice(0, 5).join(", ")}${pinned.length > 5 ? ", ..." : ""}), whatever the agents' grants say now.`, "Stopping a session does NOT revoke this. First remove the connection from the owning agents' grants, then re-pin each manager/worker/platform session (human-only: the session's re-pin control in the web UI, shown for live sessions only, or POST /api/sessions/<id>/repin-grants for an exited one), or archive the session (any other role). Re-pinning takes effect on the session's next tool call.");
  else add("connection-pinned-sessions", "PASS", "No non-archived session has the host's connection pinned.");

  let target;
  // Card 6ad95cfe: a key fault must never be answered with "Re-create the host." — re-creating encrypts a
  // new ssh key, which on a key-missing host mints a NEW secret key and strands every stored secret.
  try { target = resolveHostTarget(db, host, keyPath); } catch (e) {
    if (e instanceof SecretKeyMissingError) add("connection", "FAIL", "Can't read this host's connection: the secret key file is missing.", "Put the original secret.key back at <LOOM_HOME>/secret.key, then run Doctor again. Don't re-create the host: it can't be saved until the key is back.");
    else if (e instanceof SecretKeyFileError) add("connection", "FAIL", `Can't read this host's connection: ${e.message}`, "Put the original secret.key back at <LOOM_HOME>/secret.key, then run Doctor again.");
    else add("connection", "FAIL", (e as Error).message, "Re-create the host.");
    return finish();
  }
  let session;
  try { session = await openHostSession(target, { connectTimeoutMs: 15_000 }); } catch (e) {
    const kind = e instanceof HostSshError ? e.kind : "connection-failed";
    if (kind === "host-key-mismatch") add("reachable", "FAIL", "The host key does not match the pinned fingerprint.", "If the host was legitimately rebuilt, re-register it; otherwise treat this as an attack.");
    else if (kind === "auth-refused") add("reachable", "FAIL", "The host refused the daemon's key.", "Append the host's public key to the remote user's ~/.ssh/authorized_keys.");
    else add("reachable", "FAIL", `The host is not reachable (${kind}).`, "Check the address, port and that sshd is running.");
    return finish();
  }
  add("reachable", "PASS", "Reachable; host key matches the pin.");
  try {
    const p = await prepareHost(session, host);
    const kv = p.kv;
    add("shell", kv.shell === "posix" ? "PASS" : "FAIL", kv.shell === "posix" ? "POSIX shell." : "The login shell is not POSIX.", "Use a POSIX sh login shell for this user.");
    for (const [t, need] of [["tar", true], ["flock", true], ["setsid", true], ["base64", true], ["git", false], ["node", false], ["pnpm", false]] as const) {
      const has = kv[`has_${t}`] === "1";
      // macOS ships neither setsid nor flock: the host is accepted, but the doctor says exactly what it needs.
      const macMissing = !has && host.osFamily === "macos" && (t === "flock" || t === "setsid");
      add(`has-${t}`, has ? "PASS" : need ? "FAIL" : "WARN", has ? `${t} found.` : macMissing ? `${t} not found: this host needs util-linux setsid and flock (macOS does not ship them).` : `${t} not found on the run PATH.`, has ? undefined : macMissing ? `Install util-linux (e.g. brew install util-linux) and set the host's PATH prefix to its bin directory.` : t === "flock" || t === "setsid" ? `Install util-linux (${t}).` : t === "tar" || t === "base64" ? `Install ${t} (coreutils).` : `Install ${t}, or set the host's PATH prefix to its directory.`);
    }
    if (kv.has_git === "1") add("git-version", gitOk(kv.git_version) ? "PASS" : "WARN", `git ${kv.git_version}`, gitOk(kv.git_version) ? undefined : "Some git features need >= 2.38.");
    const ram = Number(kv.free_ram_mb); const disk = Number(kv.free_disk_mb);
    add("free-ram", ram >= host.ramFloorMb ? "PASS" : "WARN", `${ram} MB free RAM (floor ${host.ramFloorMb} MB).`, ram >= host.ramFloorMb ? undefined : "Runs will wait, then report host-busy, until this is above the floor.");
    add("free-disk", disk >= 2048 ? "PASS" : "WARN", `${disk} MB free in the work dir.`, disk >= 2048 ? undefined : "Free disk space in the work dir.");
    add("work-dir", kv.work_writable === "1" ? "PASS" : "FAIL", kv.work_writable === "1" ? "Work dir is writable." : "Work dir is not writable.", "Pick a work dir the user can write.");
    const skew = Math.abs(Number(kv.now) - Math.floor(Date.now() / 1000));
    add("clock", skew <= 120 ? "PASS" : "WARN", `Clock skew ${skew}s.`, skew <= 120 ? undefined : "Sync the host clock (NTP).");
    add("os", host.osFamily === "linux" || host.osFamily === "macos" ? "PASS" : "FAIL", `OS family ${host.osFamily}.`);
  } catch (e) {
    if (e instanceof HostLostError || e instanceof HostSshError) add("probe", "FAIL", "The link dropped while probing the host.", "Retry; check the network.");
    else add("probe", "FAIL", e instanceof HostTargetError ? e.message : "The host probe failed.", "Check the work dir and shell.");
  } finally { session.close(); }
  return finish();
}
