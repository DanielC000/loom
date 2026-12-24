/**
 * Says when the daemon's event loop stood still, so the next freeze names itself. A timer that should fire
 * every `intervalMs` and fires `thresholdMs` or more late was held up: by something synchronous, or because
 * the host slept, stalled or its clock jumped, which this cannot tell apart. At most one line per
 * `throttleMs`, except that a stall at least twice as long as the last one reported is logged at once. What a
 * window holds back is said with the next line, or on its own when the window ends. Numbers only, no content.
 */
export interface LoopLagOptions {
  intervalMs?: number;
  thresholdMs?: number;
  throttleMs?: number;
  /** Monotonic milliseconds; test seam. */
  now?: () => number;
  log?: (line: string) => void;
}

export function startLoopLagWarning(opts: LoopLagOptions = {}): { stop(): void } {
  const intervalMs = opts.intervalMs ?? 1000;
  const thresholdMs = opts.thresholdMs ?? 2000;
  const throttleMs = opts.throttleMs ?? 60_000;
  const now = opts.now ?? (() => performance.now());
  // eslint-disable-next-line no-console
  const log = opts.log ?? ((line: string) => console.warn(line));
  let last = now();
  let loggedAt: number | null = null;
  let loggedLag = 0;
  let held = 0;
  let longestHeld = 0;
  const said = (t: number, lag: number, line: string): void => {
    log(line);
    loggedAt = t;
    loggedLag = lag;
    held = 0;
    longestHeld = 0;
  };
  const timer = setInterval(() => {
    const t = now();
    const lag = t - last - intervalMs;
    last = t;
    const windowOver = loggedAt === null || t - loggedAt >= throttleMs;
    if (lag < thresholdMs) {
      if (held > 0 && windowOver) said(t, longestHeld, `[loop-lag] ${held} more stall(s) since the last such line, longest ${Math.round(longestHeld)} ms`);
      return;
    }
    if (!windowOver && lag < 2 * loggedLag) {
      held++;
      longestHeld = Math.max(longestHeld, lag);
      return;
    }
    const earlier = held > 0 ? ` (${held} more since the last such line, longest ${Math.round(longestHeld)} ms)` : "";
    said(t, lag, `[loop-lag] the event loop stood still for about ${Math.round(lag)} ms (blocked, or the host slept or stalled)${earlier}`);
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
