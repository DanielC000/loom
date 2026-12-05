// Diagnostics for a pty that exited with no pid ever reported (PtyHostEvents.onExit `spawnFailed`).
//
// node-pty 1.2 on Windows fails a deferred ConPTY connect whose conout worker is not ready within a fixed,
// untunable 5000 ms. Under host memory pressure that looks exactly like any other no-pid exit, so the
// elapsed time and the host's free memory are recorded alongside it, and an exit near 5 s carries a hint.
// The hint is a "possible" match on elapsed time only — never a diagnosis.

/** The elapsed window (ms, inclusive lower / exclusive upper) around node-pty's 5000 ms connect timeout. */
export const CONPTY_TIMEOUT_HINT_MIN_MS = 4500;
export const CONPTY_TIMEOUT_HINT_MAX_MS = 6000;

export interface SpawnFailureInfo {
  /** ms from spawn() to the exit that carried no pid. */
  elapsedMs: number;
  /** os.freemem() at the moment of the exit. */
  freeMemBytes: number;
  /** elapsed time falls in the window around node-pty 1.2's 5000 ms ConPTY connect timeout (win32 only). */
  possibleConptyTimeout: boolean;
}

export function buildSpawnFailureInfo(elapsedMs: number, freeMemBytes: number, platform: NodeJS.Platform = process.platform): SpawnFailureInfo {
  const possibleConptyTimeout = platform === "win32" && elapsedMs >= CONPTY_TIMEOUT_HINT_MIN_MS && elapsedMs < CONPTY_TIMEOUT_HINT_MAX_MS;
  return { elapsedMs, freeMemBytes, possibleConptyTimeout };
}

/** The human-readable suffix appended to the session's lastError / the warn line. */
export function describeSpawnFailure(info: SpawnFailureInfo): string {
  const freeMb = Math.round(info.freeMemBytes / (1024 * 1024));
  const base = `${info.elapsedMs}ms after spawn, ${freeMb} MB free host memory`;
  return info.possibleConptyTimeout
    ? `${base}; possibly the ConPTY connection timeout (about 5 s) — check host free memory`
    : base;
}
