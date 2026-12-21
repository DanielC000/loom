import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

// @decision 0fc40bfd — the single-owner claim on a LOOM_HOME: acquire it FIRST in boot, before any write to
// LOOM_HOME or the DB; never replace it with a bare pid check (pids get reuse) or write anything on refusal.

/**
 * The claim is a listening endpoint named after the CANONICAL home: a Windows named pipe, a Linux abstract
 * unix socket (no file, no TMPDIR, no stale-unlink race, no path-length limit), or — on macOS/other — a unix
 * socket file under tmpdir (residual documented in the decision record). `canonicalHome` MUST come from
 * canonicalLoomHome (realpath + 8.3 expansion), never a bare path.resolve: a junction/8.3 spelling would
 * otherwise get its own endpoint and two owners would coexist.
 */
export function homeLockEndpoint(canonicalHome: string, platform: NodeJS.Platform = process.platform): string {
  const digest = createHash("sha1").update(canonicalHome).digest("hex").slice(0, 16);
  if (platform === "win32") return `\\\\.\\pipe\\loom-home-${digest}`;
  if (platform === "linux") return `\0loom-home-${digest}`;
  return path.join(os.tmpdir(), `loom-home-${digest}.sock`);
}

/** True where the endpoint is a filesystem entry that can outlive its owner (macOS/other POSIX). */
function endpointIsFile(): boolean {
  return process.platform !== "win32" && process.platform !== "linux";
}

/**
 * The shared canonicaliser (bin/lib/canonical-home.mjs — also used by the launcher start guard). It lives
 * outside src/ so the CLI can import it too, so it is located relative to this module: packaged it is
 * <pkg>/bin/lib (this file is <pkg>/dist/), in the repo it is <root>/bin/lib (this file is
 * <root>/packages/daemon/{dist,src}/).
 */
export async function loadBinLib(name: string): Promise<any> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of [["..", "bin", "lib"], ["..", "..", "..", "bin", "lib"]]) {
    const file = path.join(here, ...rel, name);
    if (fs.existsSync(file)) return import(pathToFileURL(file).href);
  }
  throw new Error(`home-lock: bin/lib/${name} not found next to the daemon`);
}

export async function loadCanonicalLoomHome(): Promise<(home: string) => string> {
  return (await loadBinLib("canonical-home.mjs")).canonicalLoomHome;
}

export interface HomeLock {
  endpoint: string;
  release(): void;
}

export class HomeOwnedError extends Error {
  constructor(readonly home: string, readonly ownerPid: number | null) {
    super(`another Loom daemon (pid ${ownerPid ?? "unknown"}) owns ${home}`);
    this.name = "HomeOwnedError";
  }
}

/**
 * Ask the endpoint's current holder who it is. Resolves {held:false} on ECONNREFUSED/ENOENT (nobody listening).
 *
 * @decision 35625b35 — this probe only connects and READS, and must never write to the socket (nor hand it to a helper or stream).
 * libuv opens a pipe client without SECURITY_SQOS_PRESENT, so a squatter of the pipe name could impersonate us once it has read a byte from us.
 */
export function probeOwner(endpoint: string, timeoutMs: number): Promise<{ held: boolean; pid: number | null }> {
  return new Promise((resolve) => {
    const sock = net.connect(endpoint);
    let buf = "";
    let settled = false;
    const done = (r: { held: boolean; pid: number | null }) => { if (!settled) { settled = true; sock.destroy(); resolve(r); } };
    const timer = setTimeout(() => done({ held: true, pid: null }), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => { buf += d; });
    sock.on("end", () => {
      clearTimeout(timer);
      let pid: number | null = null;
      try { const p = JSON.parse(buf.trim()).pid; if (Number.isInteger(p)) pid = p; } catch { /* unknown holder */ }
      done({ held: true, pid });
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      done(err.code === "ECONNREFUSED" || err.code === "ENOENT" ? { held: false, pid: null } : { held: true, pid: null });
    });
  });
}

/**
 * Read-only check for launchers (CLI, supervisor): is a live daemon holding `home`'s claim right now? Connects
 * to the SAME endpoint acquireHomeLock binds and never binds/holds anything itself (a launcher that held the
 * claim would starve the daemon child it launches). Advisory only — the daemon's own acquireHomeLock stays the
 * authority; this exists so a REFUSED second start writes nothing (pid record, crash.log, output log) first.
 */
export async function probeHomeOwner(home: string, opts: { probeTimeoutMs?: number } = {}): Promise<{ held: boolean; pid: number | null }> {
  const { endpoint, legacy } = await resolveEndpoints(home);
  const timeout = opts.probeTimeoutMs ?? 2000;
  const r = await probeOwner(endpoint, timeout);
  if (r.held) return r;
  return legacy === null ? r : probeOwner(legacy, timeout);
}

/** Thrown for a loopback UNC home that cannot be mapped to a local drive (`code` lets a launcher tell it from a probe failure). */
export class HomeUnmappableError extends Error {
  readonly code = "ELOOPBACKUNC";
  constructor(message: string) { super(message); this.name = "HomeUnmappableError"; }
}

// @decision 4d5e600a — resolve the home ONCE (endpoint, legacy probe, refusal from one result); refuse an unmappable loopback UNC.
//
// `legacy` is TRANSITIONAL and probe-only (never bound), non-null only when `endpoint` was remapped; delete it with its probes once no pre-4d5e600a build can run.
async function resolveEndpoints(home: string): Promise<{ endpoint: string; legacy: string | null }> {
  const resolved = (await loadBinLib("canonical-home.mjs")).resolveLoomHome(home) as { canonical: string; legacy: string | null; refusal: string | null };
  if (resolved.refusal !== null) throw new HomeUnmappableError(resolved.refusal);
  return { endpoint: homeLockEndpoint(resolved.canonical), legacy: resolved.legacy === null ? null : homeLockEndpoint(resolved.legacy) };
}

function listenOnce(server: net.Server, endpoint: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => { server.off("listening", onListening); reject(e); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
}

/**
 * Claim `home` for this process. Throws HomeOwnedError if a live process already holds it. The OS drops the
 * claim when the holder dies (named pipe / socket handle), so a hard-killed owner never blocks the next boot.
 * Writes NOTHING to `home` (the claim lives outside it).
 */
export async function acquireHomeLock(home: string, opts: { probeTimeoutMs?: number } = {}): Promise<HomeLock> {
  const { endpoint, legacy } = await resolveEndpoints(home);
  const probeTimeoutMs = opts.probeTimeoutMs ?? 2000;
  if (legacy !== null) {
    const old = await probeOwner(legacy, probeTimeoutMs);
    if (old.held) throw new HomeOwnedError(home, old.pid);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const server = net.createServer((socket) => {
      socket.on("error", () => { /* a prober hanging up early is harmless */ });
      socket.end(JSON.stringify({ pid: process.pid, home }) + "\n");
    });
    try {
      await listenOnce(server, endpoint);
    } catch (err) {
      server.close();
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      const owner = await probeOwner(endpoint, probeTimeoutMs);
      if (owner.held) throw new HomeOwnedError(home, owner.pid);
      // Stale socket FILE from a dead owner (macOS/other only; a pipe or abstract socket never goes stale).
      // Re-probe immediately before the unlink to narrow the window in which a live owner could have just
      // bound it — unlink-then-retry is otherwise racy; the residual is in the decision record.
      if (endpointIsFile()) {
        const again = await probeOwner(endpoint, probeTimeoutMs);
        if (again.held) throw new HomeOwnedError(home, again.pid);
        try { fs.unlinkSync(endpoint); } catch { /* raced */ }
      }
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1))); // small backoff before the retry
      continue;
    }
    server.unref(); // the claim must never keep the event loop alive on its own
    return {
      endpoint,
      release: () => { try { server.close(); } catch { /* already closed */ } if (endpointIsFile()) { try { fs.unlinkSync(endpoint); } catch { /* gone */ } } },
    };
  }
  throw new Error(`could not claim ${home}: endpoint ${endpoint} stayed unavailable`);
}
