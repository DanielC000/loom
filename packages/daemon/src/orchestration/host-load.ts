import { readWholeBoxLoadPercent } from "../pty/host.js";

/** Whole-box CPU load as surfaced on `capacity` / `gate_queue`. Mirrors the reader's own fields; `windowNote`
 *  is dropped (the `source` string already names the time base). */
export interface HostLoad {
  loadPercent: number;
  source: string;
  measuredAt: string;
}

type Reader = () => Promise<{ loadPercent: number; source: string; measuredAt: string }>;

/** A reading older than this triggers ONE background re-measure on the next read. Win32 spawns a
 *  powershell CIM query (~1s), so this bounds that to at most one per interval however often
 *  `worker_list`/`gate_queue` are called. */
export const HOST_LOAD_TTL_MS = 15_000;
/** A reading older than this is dropped (`null`), never served: a stale figure must not pass for current. */
export const HOST_LOAD_MAX_AGE_MS = 60_000;

let reader: Reader = readWholeBoxLoadPercent;
let cached: { value: HostLoad; at: number } | null = null;
let inFlight: Promise<void> | null = null;

function refresh(): void {
  if (inFlight) return;
  inFlight = (async () => {
    try {
      const r = await reader();
      if (typeof r.loadPercent === "number" && Number.isFinite(r.loadPercent)) {
        cached = { value: { loadPercent: r.loadPercent, source: r.source, measuredAt: r.measuredAt }, at: Date.now() };
      } else {
        cached = null;
      }
    } catch {
      // Fail soft: a failed measurement clears the cache so a stale figure is never mistaken for current.
      cached = null;
    } finally {
      inFlight = null;
    }
  })();
}

/** SYNCHRONOUS, never blocks the event loop: returns the cached reading (or `null` when there is none, it is
 *  older than {@link HOST_LOAD_MAX_AGE_MS}, or the last measurement failed) and, when the cache is older than
 *  {@link HOST_LOAD_TTL_MS}, starts one background refresh. The first call after boot therefore returns `null`
 *  and warms the cache for the next one. Never a fake 0. */
export function getHostLoad(now: number = Date.now()): HostLoad | null {
  if (!cached || now - cached.at >= HOST_LOAD_TTL_MS) refresh();
  if (!cached || now - cached.at > HOST_LOAD_MAX_AGE_MS) return null;
  return { ...cached.value };
}

/** Test seam: swap the reader and reset the cache. Pass nothing to restore the real reader. */
export function __setHostLoadReaderForTest(r?: Reader): void {
  reader = r ?? readWholeBoxLoadPercent;
  cached = null;
  inFlight = null;
}

/** Test seam: resolves once any in-flight refresh settled. */
export async function __settleHostLoadForTest(): Promise<void> {
  while (inFlight) await inFlight;
}
