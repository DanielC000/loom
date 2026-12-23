/**
 * Run a project's gate command on a compute host (card 0e742b2a, design §4). Daemon-driven: the command is the
 * human-set gate string (never agent text), the transfer is `git archive <committed sha>` (tracked files only, no
 * `.git`, never a push) streamed over the pinned ssh channel, and the verdict is the runner's `exit` marker file —
 * never the exit status of the stream, never a log line.
 *
 * FAIL-CLOSED: the only `pass` is an `exit` marker that names THIS run id AND THIS tree sha with status 0. A dropped
 * link is `host-lost`; an absent/mismatched marker is `unverified`; a full host is `host-busy`; none of those is ever
 * upgraded to a pass (a late reconnect does not read the marker to promote a result — re-run instead).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { PassThrough } from "node:stream";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Db } from "../db.js";
import { getConnectionMetadata, getSshPrivateKeyForUse } from "../connections/store.js";
import { CANONICAL_GIT_CONFIG_ARGS, resolveGitBinaryForSpawn, scrubGitEnv } from "../git/bounded.js";
import { HostLostError, HostSshError, openHostSession, type HostSshSession, type HostSshTarget } from "./ssh-run.js";
import { RUNNER_BYTES, RUNNER_HASH, RUNNER_SCRIPT, RUNNER_SHA256 } from "./runner-script.js";
import { buildScrubber, createStreamScrubber, type ScrubIdentity } from "./scrub.js";
import { createMaskedTail } from "../security/mask-credentials.js";
import type { ComputeHostRow, HostOutcome } from "./types.js";

const SHA_RE = /^[0-9a-f]{40}$/;
const TAIL_BYTES = 12 * 1024;
/** A run dir untouched this long (minutes) and with no live process is reclaimed by the runner's `gc` on the next prepare. */
export const HOST_RUN_GC_TTL_MIN = 360;

export interface HostRunResult {
  outcome: HostOutcome;
  /** True ONLY for `outcome === "pass"`. */
  passed: boolean;
  where: `host:${string}`;
  reason?: string;
  runId: string;
  treeSha?: string;
  durationMs: number;
  failedStatus?: number | null;
  timedOut?: boolean;
  /** Scrubbed, bounded tail of the run's output. */
  outputTail?: string;
  /** Scrubbed full log (spill file), when anything was captured. */
  outputFile?: string;
}

export class HostTargetError extends Error {}

/** Resolve the ssh target for a host from its dedicated Connection. The key is read ONLY here, ONLY in memory. */
export function resolveHostTarget(db: Db, host: ComputeHostRow, keyPath?: string): HostSshTarget {
  const meta = getConnectionMetadata(db, host.connectionId);
  if (!meta || meta.authScheme !== "ssh" || !meta.user || !meta.hostKeyFingerprint) throw new HostTargetError("the host's ssh connection is missing or incomplete");
  const privateKey = getSshPrivateKeyForUse(db, host.connectionId, keyPath);
  if (!privateKey) throw new HostTargetError("the host's ssh key could not be read");
  return { host: meta.host, port: meta.port ?? 22, user: meta.user, privateKey, expectedFingerprint: meta.hostKeyFingerprint };
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

async function execCollect(s: HostSshSession, command: string, stdin?: string | Buffer, timeoutMs = 30_000): Promise<{ code: number | null; out: string; err: string }> {
  let out = ""; let err = "";
  const r = await s.exec(command, { stdin, timeoutMs, onStdout: (c) => { if (out.length < 64_000) out += c.toString("utf8"); }, onStderr: (c) => { if (err.length < 64_000) err += c.toString("utf8"); } });
  return { code: r.code, out, err };
}

export interface HostProbe { kv: Record<string, string>; home: string; workDir: string }

/** Resolve the remote home, install the runner (content-addressed name) and probe the host. */
export async function prepareHost(s: HostSshSession, host: ComputeHostRow): Promise<HostProbe & { runnerPath: string }> {
  const h = await execCollect(s, 'printf %s "$HOME"');
  const home = h.out.trim();
  if (h.code !== 0 || !home.startsWith("/")) throw new HostTargetError("could not resolve the remote home directory (is the login shell POSIX?)");
  const rel = host.workDir ?? ".loom-hosts";
  const workDir = rel.startsWith("/") ? rel : rel.startsWith("~/") ? `${home}/${rel.slice(2)}` : `${home}/${rel}`;
  if (/[\s'"`$\\;|&<>*?()]/.test(workDir)) throw new HostTargetError("the resolved work dir contains characters the runner refuses");
  const runnerPath = `${workDir}/bin/runner-${RUNNER_HASH}.sh`;
  // The runner name is content-addressed, but a copy left by an older in-place upload can be truncated under the right name, so an existing file is trusted only after its size (and sha256, via sha256sum or else shasum -a 256, where the host has either) match; otherwise it is replaced by a rename (never truncated in place: a run may be executing
  // it right now). A missing one is written to a temp file and renamed into place, so a reader never sees a partial script.
  const rp = q(runnerPath); const tmp = q(`${runnerPath}.tmp.${randomBytes(6).toString("hex")}`);
  const up = await execCollect(s, `mkdir -p ${q(`${workDir}/bin`)} && if [ -f ${rp} ] && [ "$(wc -c < ${rp} | tr -d ' ')" = ${RUNNER_BYTES} ] && { if command -v sha256sum > /dev/null 2>&1; then [ "$(sha256sum < ${rp} | cut -d' ' -f1)" = ${RUNNER_SHA256} ]; elif command -v shasum > /dev/null 2>&1; then [ "$(shasum -a 256 < ${rp} | cut -d' ' -f1)" = ${RUNNER_SHA256} ]; else true; fi; }; then cat > /dev/null; else cat > ${tmp} && chmod 700 ${tmp} && mv -f ${tmp} ${rp}; fi`, RUNNER_SCRIPT);
  if (up.code !== 0) throw new HostTargetError("could not install the runner in the work dir");
  const pfx = host.pathPrefix ? b64(host.pathPrefix) : "-";
  const p = await execCollect(s, `sh ${rp} probe ${q(workDir)} ${q(pfx)}`, undefined, 60_000);
  // Reclaim the run dirs of cancelled, timed-out, unverified and lost runs (only a parsed exit marker triggers `cleanup`). Best-effort.
  try { await execCollect(s, `sh ${rp} gc ${q(workDir)} ${HOST_RUN_GC_TTL_MIN}`, undefined, 60_000); } catch { /* a failed gc never fails a run */ }
  const kv: Record<string, string> = {};
  for (const line of p.out.split("\n")) { const i = line.indexOf("="); if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1).trim(); }
  return { kv, home, workDir, runnerPath };
}

/** Every git call here is READ-ONLY on a committed sha, resolved through the shared binary chokepoint with the canonical config
 *  (`core.useReplaceRefs=false`, `core.commitGraph=false`) so a planted replace ref cannot swap the content that leaves the machine. */
const gitBase = (repoPath: string): string[] => [...CANONICAL_GIT_CONFIG_ARGS, "-C", repoPath];

function gitText(repoPath: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(resolveGitBinaryForSpawn(), [...gitBase(repoPath), ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: scrubGitEnv(process.env) });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`git ${args[0]} failed`))));
  });
}

export interface RemoteRunOptions {
  db: Db;
  host: ComputeHostRow;
  repoPath: string;
  /** A COMMITTED sha. Anything else is refused. */
  sha: string;
  /** The human-set gate command. */
  command: string;
  timeoutMs: number;
  /** Seconds the runner waits for a free lane / the RAM floor before reporting host-busy. */
  busyWaitSec?: number;
  spillFile?: string;
  signal?: AbortSignal;
  keyPath?: string;
  /** Test seam (never set by product code): receives the `git archive` child so a test can assert it is reaped on every path. */
  onGitChild?: (child: ChildProcess) => void;
}

/** Upper bound on how long an aborted run waits for the remote cancel to end the exec before the exec itself is torn down. */
const ABORT_EXEC_GRACE_MS = 8_000;

export async function runOnHost(o: RemoteRunOptions): Promise<HostRunResult> {
  const t0 = Date.now();
  const runId = randomBytes(16).toString("hex");
  const where = `host:${o.host.id}` as const;
  const done = (outcome: HostOutcome, extra: Partial<HostRunResult> = {}): HostRunResult =>
    ({ outcome, passed: outcome === "pass", where, runId, durationMs: Date.now() - t0, ...extra });

  if (!SHA_RE.test(o.sha)) return done("refused", { reason: "only a full 40-hex committed sha can be sent to a host" });
  if (!o.command.trim()) return done("refused", { reason: "no gate command to run" });
  let treeSha: string;
  try {
    await gitText(o.repoPath, ["cat-file", "-e", `${o.sha}^{commit}`]);
    treeSha = await gitText(o.repoPath, ["rev-parse", "--verify", `${o.sha}^{tree}`]);
  } catch { return done("refused", { reason: "the sha is not a commit in this repo" }); }
  if (!/^[0-9a-f]{40}$/.test(treeSha)) return done("refused", { reason: "could not resolve the tree sha" });

  let target: HostSshTarget;
  try { target = resolveHostTarget(o.db, o.host, o.keyPath); } catch (e) { return done("refused", { reason: (e as Error).message, treeSha }); }

  let session: HostSshSession;
  try { session = await openHostSession(target); } catch (e) {
    if (e instanceof HostSshError) {
      if (e.kind === "host-key-mismatch" || e.kind === "auth-refused") return done("refused", { reason: e.message, treeSha });
      return done("host-lost", { reason: `could not reach the host (${e.kind})`, treeSha });
    }
    return done("host-lost", { reason: "could not reach the host", treeSha });
  }

  let probe: Awaited<ReturnType<typeof prepareHost>>;
  try { probe = await prepareHost(session, o.host); } catch (e) {
    session.close();
    if (e instanceof HostLostError || e instanceof HostSshError) return done("host-lost", { reason: "the host link failed during setup", treeSha });
    return done("refused", { reason: (e as Error).message, treeSha });
  }
  for (const need of ["tar", "flock", "setsid", "base64"]) {
    if (probe.kv[`has_${need}`] !== "1") { session.close(); return done("refused", { reason: `host is missing "${need}" (run the host doctor)`, treeSha }); }
  }

  const id: ScrubIdentity = { home: probe.home, workDir: probe.workDir, user: probe.kv.user, hostname: probe.kv.hostname, address: target.host };
  const scrub = buildScrubber(id);
  const stream = createStreamScrubber(scrub);
  const tail = createMaskedTail(TAIL_BYTES); // the tail is masked, the spill file is not
  let spill: ReturnType<typeof createWriteStream> | undefined;
  let spilled = false;
  if (o.spillFile) { mkdirSync(path.dirname(o.spillFile), { recursive: true }); spill = createWriteStream(o.spillFile); }
  const emit = (text: string): void => {
    if (!text) return;
    spilled = true; spill?.write(text);
    tail.push(text);
  };

  let busy = false; let timedOut = false; let extractFailed = false;
  const handleErrLine = (line: string): void => {
    if (line.startsWith("LOOM-BUSY")) busy = true;
    else if (line.startsWith("LOOM-TIMEOUT")) timedOut = true;
    else if (line.startsWith("LOOM-ERR extract")) extractFailed = true;
    else if (line.trim() && !line.startsWith("LOOM-")) emit(scrub(line) + "\n");
  };
  // Line-buffered like stdout: a chunk boundary must never split an identity value across two scrub calls.
  let errCarry = "";
  const errDecoder = new TextDecoder("utf-8");
  const onStderr = (c: Buffer): void => {
    errCarry += errDecoder.decode(c, { stream: true });
    let i: number;
    while ((i = errCarry.indexOf("\n")) >= 0) { handleErrLine(errCarry.slice(0, i)); errCarry = errCarry.slice(i + 1); }
    if (errCarry.length > 64 * 1024) { handleErrLine(errCarry); errCarry = ""; }
  };
  const flushErr = (): void => { const rest = errCarry + errDecoder.decode(); errCarry = ""; if (rest) handleErrLine(rest); };

  const git = spawn(resolveGitBinaryForSpawn(), [...gitBase(o.repoPath), "-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", o.sha], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: scrubGitEnv(process.env) });
  // Attach a consumer NOW. Node's child_process resumes (discards) the stdout of an exited child that nobody is reading, and
  // `git archive` of a small tree exits long before the ssh channel opens — the late pipe would then deliver zero bytes.
  const archive = new PassThrough();
  git.stdout.pipe(archive);
  o.onGitChild?.(git);
  let gitFailed = false; let reaped = false;
  const gitClosed = new Promise<void>((r) => { git.on("close", () => r()); git.on("error", () => r()); });
  git.on("error", () => { if (!reaped) gitFailed = true; });
  git.on("close", (c) => { if (c !== 0 && !reaped) gitFailed = true; });
  /** Runs on EVERY finish path. The remote may exit without reading all of stdin (host-busy exits before tar reads, an extract
   *  failure, a lost link): the unpiped PassThrough fills and `git archive` then blocks on a full pipe forever. */
  const reapGit = async (): Promise<void> => {
    reaped = true;
    try { git.stdout.unpipe(archive); } catch { /* */ }
    archive.destroy();
    try { git.kill(); } catch { /* already gone */ }
    await Promise.race([gitClosed, new Promise<void>((r) => setTimeout(r, 5_000).unref())]);
  };

  // Cancelling is best-effort and BOUNDED: a fresh session (never the lost one), then `cancel` kills only the recorded group.
  const cancelRemote = async (): Promise<void> => {
    try {
      const s2 = await openHostSession(target, { connectTimeoutMs: 10_000 });
      try { await execCollect(s2, `sh ${q(probe.runnerPath)} cancel ${q(probe.workDir)} ${runId}`, undefined, 20_000); } finally { s2.close(); }
    } catch { /* best effort: the runner also detects its own lost link (heartbeat + parent poll) and kills its group */ }
  };

  const busyWait = o.busyWaitSec ?? 30;
  const runCmd = [
    "sh", q(probe.runnerPath), "run", q(probe.workDir), runId, String(o.host.lanes), String(o.host.ramFloorMb), String(busyWait),
    String(Math.max(1, Math.ceil(o.timeoutMs / 1000))), treeSha, q(o.host.pathPrefix ? b64(o.host.pathPrefix) : "-"), q(b64(o.command)),
  ].join(" ");

  let execErr: unknown; let code: number | null = null;
  // On abort the remote cancel normally ends the exec; if it cannot (the cancel session failed), the exec is torn down after a grace.
  const execAbort = new AbortController();
  const abort = (): void => {
    try { git.kill(); } catch { /* */ }
    void cancelRemote().finally(() => { setTimeout(() => execAbort.abort(), ABORT_EXEC_GRACE_MS).unref(); });
  };
  o.signal?.addEventListener("abort", abort, { once: true });
  if (o.signal?.aborted) abort();
  try {
    const r = await session.exec(runCmd, {
      stdin: archive, timeoutMs: o.timeoutMs + busyWait * 1000 + 120_000, signal: execAbort.signal,
      onStdout: (c) => emit(stream.push(c)), onStderr,
    });
    code = r.code;
  } catch (e) { execErr = e; }
  o.signal?.removeEventListener("abort", abort);
  const gitBad = gitFailed;
  await reapGit();
  emit(stream.flush());
  flushErr();

  const finish = async (res: HostRunResult): Promise<HostRunResult> => {
    await new Promise<void>((r) => (spill ? spill.end(() => r()) : r()));
    const shown = tail.read();
    return { ...res, ...(shown ? { outputTail: shown } : {}), ...(spilled && o.spillFile ? { outputFile: o.spillFile } : {}) };
  };

  if (o.signal?.aborted) { session.close(); return finish(done("cancelled", { reason: "cancelled", treeSha })); }
  if (execErr) {
    session.close();
    if (execErr instanceof HostSshError && execErr.kind === "timeout") { await cancelRemote(); return finish(done("timeout", { reason: "gate timed out", timedOut: true, treeSha })); }
    // A no-pty exec gets no SIGHUP from sshd, so a lost link does not by itself stop the remote group: ask for it over a FRESH session
    // (bounded). The runner's own heartbeat/parent poll is the backstop when even that cannot connect.
    await cancelRemote();
    return finish(done("host-lost", { reason: "the ssh link to the host was lost mid-run; this is not a result", treeSha }));
  }
  if (gitBad) { session.close(); return finish(done("refused", { reason: "git archive failed", treeSha })); }
  if (busy || code === 75) { session.close(); return finish(done("host-busy", { reason: "host had no free lane or RAM within the wait", treeSha })); }
  if (extractFailed) { session.close(); return finish(done("refused", { reason: "the host could not extract the source archive", treeSha })); }

  // The verdict: the exit marker, which must name THIS run and THIS tree.
  let marker = "";
  try { marker = (await execCollect(session, `sh ${q(probe.runnerPath)} result ${q(probe.workDir)} ${runId}`, undefined, 30_000)).out.trim(); }
  catch { session.close(); return finish(done("host-lost", { reason: "the link was lost before the result marker could be read", treeSha })); }
  const m = /^([0-9a-f]{32}) ([0-9a-f]{40}) (-?\d+)$/.exec(marker);
  if (!m || m[1] !== runId || m[2] !== treeSha) {
    session.close();
    if (timedOut) return finish(done("timeout", { reason: "gate timed out", timedOut: true, treeSha }));
    return finish(done("unverified", { reason: "no valid exit marker for this run and tree; treated as a failure", treeSha }));
  }
  const status = Number(m[3]);
  try { await execCollect(session, `sh ${q(probe.runnerPath)} cleanup ${q(probe.workDir)} ${runId}`, undefined, 30_000); } catch { /* the next prepare's gc reclaims it */ }
  session.close();
  void code;
  return finish(status === 0 ? done("pass", { treeSha, failedStatus: 0 }) : done("fail", { treeSha, failedStatus: status, reason: `gate exited ${status}` }));
}
