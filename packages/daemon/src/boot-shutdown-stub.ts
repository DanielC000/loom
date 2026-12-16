import type { ShutdownMarkerInput } from "./shutdown-marker.js";

/**
 * SIGINT/SIGTERM plus SIGHUP — Node also emits SIGHUP for the Windows console-close case (closing the
 * terminal window) as well as the POSIX hangup case. Hoisted to module scope (card f1366911) so it can
 * be read both by the signal-registration loop — now installed in index.ts BEFORE the full
 * post-boot graceful-teardown function exists — and by that full function once it does; both classify
 * off this ONE list, same as before this card.
 */
export const HANDLED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Wraps a shutdown-marker writer so it writes NOTHING (not even the mkdir before it) when the pinned home has been
 * swapped: a marker planted in another home reads as a clean stop on that home's next boot and suppresses its crash
 * recovery. `refusal` is the pinned-home check (`pinHome(...).refusal`, "" = fine). On refusal it logs ONE line (the
 * refusal text, same `[boot] REFUSING to start:` family) and returns; a throwing check counts as a refusal. The stop
 * itself is unaffected. Never throws.
 * @decision 6fbb1736 — never write the marker unguarded, and never make this exit: a missing marker only makes the next
 * boot treat the stop as a crash (fail-safe).
 */
export function makeGuardedShutdownMarkerWriter(
  write: (input: ShutdownMarkerInput) => void,
  refusal: () => string,
  log: (message: string) => void,
): (input: ShutdownMarkerInput) => boolean {
  // Returns false when the pin refused (nothing written), true otherwise: the stub reads that ONE verdict to also skip
  // its DB close, so the check is never computed twice with possibly different results.
  return (input) => {
    let message = "";
    try { message = refusal(); } catch (err) { message = `[boot] REFUSING to start: the home pin could not be checked (${(err as Error).message}).`; }
    if (message) {
      try { log(`${message} (shutdown marker NOT written: ${input.reason})`); } catch { /* never block the stop */ }
      return false;
    }
    try { write(input); } catch { /* the marker write must never block the stop */ }
    return true;
  };
}

/**
 * Dependencies {@link makeBootShutdownStub} needs, injected so the stub is unit-testable with fakes
 * (card f1366911 — no test here boots a real daemon; see that card's decision record for why).
 */
export interface BootShutdownStubDeps {
  /** A return of exactly `false` means the home pin refused: the stub then also skips `closeDb` (6fbb1736). */
  writeShutdownMarker: (input: ShutdownMarkerInput) => void | boolean;
  /** Best-effort DB close, for when a DB connection already exists at the time of the stop. Omit (or
   *  have it resolve to undefined) before `new Db()` has run — the stub tolerates either. */
  closeDb?: () => void;
  exit: (code: number) => void;
  log: (message: string) => void;
}

/**
 * @decision f1366911 — never reference any other boot-constructed subsystem handle from this stub, and
 * never widen what it does beyond marker-write + DB-close + log + exit: those handles may not exist yet
 * this early in boot, and the full teardown (not this stub) owns tearing them down.
 */
export function makeBootShutdownStub(deps: BootShutdownStubDeps): (reason: string) => void {
  let fired = false;
  return (reason: string) => {
    if (fired) {
      // A second signal/stop arriving before `exit` has actually torn the process down — don't repeat
      // the marker write / DB close / log, just re-request the exit.
      try { deps.exit(0); } catch { /* never throw on the exit path */ }
      return;
    }
    fired = true;
    const isSignal = (HANDLED_SIGNALS as readonly string[]).includes(reason);
    let homeRefused = false;
    try {
      homeRefused = deps.writeShutdownMarker({ kind: isSignal ? "signal" : "intentional", reason, signal: isSignal ? reason : null }) === false;
    } catch { /* the marker write must never block the exit */ }
    // @decision 6fbb1736 — on a home-pin refusal exit with the handle OPEN: closing the last connection checkpoints and
    // deletes loom.db-wal/-shm by path, which after a swap would unlink the REAL home's WAL/SHM.
    try {
      if (!homeRefused) deps.closeDb?.();
    } catch { /* a DB close failure must never block the exit */ }
    try {
      deps.log(`[shutdown] stop during boot (${reason})`);
    } catch { /* a logging failure must never block the exit */ }
    try {
      deps.exit(0);
    } catch { /* never throw on the exit path */ }
  };
}
