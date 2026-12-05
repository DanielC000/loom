/**
 * A STREAMING, pinned ssh2 session for compute hosts (card 0e742b2a). `connections/ssh.ts`'s `runSshExecCommand`
 * cannot serve a gate leg: it caps a call at 10 minutes, buffers output in memory and has no stdin. This is the
 * daemon-driven sibling — same no-TOFU host-key pin, no pty / agent / X11 forwarding, never echoes ssh2's own error
 * text — but streams stdin in and stdout/stderr out, and treats ANY loss of the link as a distinct `host-lost`.
 *
 * @decision 0e742b2a — never route a host run through ssh_exec, and never add a key/passphrase parameter to a host tool.
 * It is NOT `ssh_exec` and must never import `sshExec.ts` / `sshPolicy.ts` / `sshApproval.ts` (the agent-text
 * approval flow): everything run through here is daemon-authored (`hosts-trust-boundary.mjs`).
 */
import type { Readable } from "node:stream";
import type { Socket } from "node:net";
import ssh2 from "ssh2";
import { computeHostKeyFingerprint } from "../connections/ssh.js";

const { Client } = ssh2;

export type HostSshFailureKind = "host-key-mismatch" | "auth-refused" | "unreachable" | "timeout" | "connection-failed";

export class HostSshError extends Error {
  constructor(public readonly kind: HostSshFailureKind, message: string, public readonly presentedFingerprint?: string) {
    super(message);
    this.name = "HostSshError";
  }
}

/** The link dropped (or the channel died) after the session was up. Never a result; never a pass. */
export class HostLostError extends Error {
  constructor(message = "ssh link to the host was lost") { super(message); this.name = "HostLostError"; }
}

export interface HostSshTarget {
  host: string;
  port: number;
  user: string;
  privateKey: string;
  expectedFingerprint: string;
}

export interface HostExecOptions {
  /** Bytes to feed the command's stdin; ended (EOF) when the source ends. Omit for no stdin (closed immediately). */
  stdin?: Readable | Buffer | string;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Deadline for THIS exec; on expiry the channel is closed and the exec rejects with kind "timeout". */
  timeoutMs?: number;
  /** Aborting closes the channel (it does not kill the remote process group — the caller runs `cancel` for that). */
  signal?: AbortSignal;
}

export interface HostExecResult { code: number | null; signal: string | null }

export interface HostSshSession {
  exec(command: string, opts?: HostExecOptions): Promise<HostExecResult>;
  close(): void;
  readonly lost: boolean;
}

function classify(err: unknown): HostSshFailureKind {
  const level = (err as { level?: string } | null)?.level;
  const code = (err as { code?: string } | null)?.code;
  if (level === "client-authentication") return "auth-refused";
  if (level === "client-timeout" || code === "ETIMEDOUT") return "timeout";
  if (level === "client-socket" || code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ECONNRESET") return "unreachable";
  return "connection-failed";
}

/** ssh2's Client.end()/destroy() no-op on a half-closed socket (see connections/ssh.ts settleSsh2Client): destroy the socket directly. */
function teardown(client: InstanceType<typeof Client>): void {
  client.removeAllListeners();
  client.on("error", () => { /* a late readyTimeout/keepalive error after teardown must never crash the daemon */ });
  try { client.end(); } catch { /* already closing */ }
  try { (client as unknown as { _sock?: Socket })._sock?.destroy(); } catch { /* already destroyed */ }
}

export function openHostSession(target: HostSshTarget, opts: { connectTimeoutMs?: number; keepaliveMs?: number } = {}): Promise<HostSshSession> {
  const connectTimeoutMs = opts.connectTimeoutMs ?? 20_000;
  return new Promise<HostSshSession>((resolve, reject) => {
    const client = new Client();
    let up = false;
    let lost = false;
    let mismatch = false;
    let presented: string | undefined;
    const active = new Set<{ fail: (e: Error) => void }>();

    const markLost = (): void => {
      if (lost) return;
      lost = true;
      for (const a of [...active]) a.fail(new HostLostError());
      active.clear();
    };

    const fail = (kind: HostSshFailureKind, message: string): void => {
      teardown(client);
      reject(new HostSshError(kind, message, presented));
    };

    client.on("error", (err: unknown) => {
      if (!up) {
        if (mismatch) return fail("host-key-mismatch", "host key verification failed (fingerprint mismatch)");
        const kind = classify(err);
        return fail(kind, kind === "auth-refused" ? "ssh authentication was refused by the host" : kind === "unreachable" ? "ssh host unreachable" : kind === "timeout" ? "ssh connection timed out" : "ssh connection failed");
      }
      markLost();
    });
    client.on("close", () => { if (up) markLost(); });
    client.on("end", () => { if (up) markLost(); });

    client.on("ready", () => {
      up = true;
      const session: HostSshSession = {
        get lost() { return lost; },
        close() { teardown(client); lost = true; },
        exec(command, o = {}) {
          return new Promise<HostExecResult>((res, rej) => {
            if (lost) return rej(new HostLostError());
            let done = false;
            let stream: import("ssh2").ClientChannel | undefined;
            let timer: NodeJS.Timeout | undefined;
            const entry = { fail: (e: Error) => settle(() => rej(e)) };
            const settle = (f: () => void): void => {
              if (done) return;
              done = true;
              if (timer) clearTimeout(timer);
              active.delete(entry);
              o.signal?.removeEventListener("abort", onAbort);
              try { stream?.close(); } catch { /* closing */ }
              f();
            };
            const onAbort = (): void => settle(() => rej(new HostSshError("connection-failed", "ssh exec aborted")));
            active.add(entry);
            if (o.signal) { if (o.signal.aborted) return onAbort(); o.signal.addEventListener("abort", onAbort, { once: true }); }
            if (o.timeoutMs) timer = setTimeout(() => settle(() => rej(new HostSshError("timeout", "ssh command timed out"))), o.timeoutMs);
            // No `pty`/`x11`/agent forwarding is ever requested on this channel (same posture as runSshExecCommand).
            client.exec(command, {}, (err, s) => {
              if (err) return settle(() => rej(new HostSshError("connection-failed", "ssh command failed to start")));
              if (done) { try { s.close(); } catch { /* */ } return; }
              stream = s;
              s.on("data", (c: Buffer) => o.onStdout?.(c));
              s.stderr.on("data", (c: Buffer) => o.onStderr?.(c));
              s.on("error", () => settle(() => rej(new HostLostError("ssh channel error"))));
              s.on("close", (code: number | null, sig?: string) => {
                // A channel that closed with neither an exit status nor a signal while the link is gone is a lost link.
                if (lost || (code == null && !sig && !up)) return settle(() => rej(new HostLostError()));
                settle(() => res({ code: code ?? null, signal: sig ?? null }));
              });
              const src = o.stdin;
              if (src === undefined) s.end();
              else if (Buffer.isBuffer(src) || typeof src === "string") s.end(src);
              else { src.on("error", () => settle(() => rej(new HostSshError("connection-failed", "stdin source failed")))); src.pipe(s); }
            });
          });
        },
      };
      resolve(session);
    });

    try {
      client.connect({
        host: target.host,
        port: target.port,
        username: target.user,
        privateKey: target.privateKey,
        readyTimeout: connectTimeoutMs,
        keepaliveInterval: opts.keepaliveMs ?? 15_000,
        keepaliveCountMax: 4,
        hostVerifier: (key: Buffer) => {
          const fp = computeHostKeyFingerprint(key);
          if (fp !== target.expectedFingerprint) { mismatch = true; presented = fp; return false; }
          return true;
        },
      });
    } catch {
      fail("connection-failed", "failed to establish ssh connection");
    }
  });
}
