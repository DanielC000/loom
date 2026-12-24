// The answer to `POST /api/orchestration/kill` and the words the owner reads about it. JSX-free, so the copy
// and its branches are unit-testable without a DOM renderer (test/kill-notice.mjs).

export interface KillAnswer {
  /** Stops the daemon sent. */
  stopped: number;
  /** The steps the daemon could not do; absent when it did them all. */
  incomplete?: string[];
  /** The daemon could not read its session list. */
  listUnread?: boolean;
}

/** How the last Kill all ended: the daemon answered, or the request itself failed. `unanswered`: there was no
 *  HTTP answer at all, so Loom may be down. */
export type KillResult = { answer: KillAnswer } | { error: string; unanswered?: boolean };

/** Whether a failed Kill all got no answer from Loom: `fetch` rejected (a TypeError), or a proxy answered
 *  502/503/504 for a stopped or blocked Loom. The kill route itself never sends those. */
export function isUnanswered(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return status === 502 || status === 503 || status === 504;
}

export interface KillNotice {
  /** False for a kill that did everything it set out to do. */
  unfinished: boolean;
  text: string;
  details: string[];
}

const NOT_STOPPED = "Kill all does not stop managers, the Platform Lead or companions.";
const WAIT = "Press Resume or restart Loom only after a Kill all reports no problem.";
const MAY_RUN = "A worker may still be running, or may start again after you press Resume.";
const workers = (n: number): string => (n === 1 ? "1 worker" : `${n} workers`);

// @decision aae153f4 — an unfinished kill says only what was sent; never that no worker was found or none runs.
export function killNotice(result: KillResult): KillNotice {
  if ("error" in result) {
    // @decision aae153f4 — with no answer at all, never tell the owner not to restart: starting Loom may be the way out.
    return {
      unfinished: true,
      text: result.unanswered
        ? "Loom did not answer and may have stopped. Kill all may not have run, and workers may still be running. If Loom is running, press Kill all again, and press Resume only after it reports no problem. If it has stopped, start it and press Kill all first, before anything else."
        : `Kill all may not have run. Check Sessions, then press Kill all again. ${WAIT} ${MAY_RUN}`,
      details: [result.error],
    };
  }
  const { stopped, incomplete = [], listUnread } = result.answer;
  if (listUnread || incomplete.length > 0) {
    const sent = stopped === 0 ? "No stop is confirmed as sent." : `Stop sent to ${workers(stopped)}.`;
    const action = listUnread
      ? "Kill all could not read the session list. Do this now: leave orchestration paused and press Kill all again in a moment."
      : "Kill all did not finish. Do this now: leave orchestration paused, stop any worker still shown as running, then press Kill all again.";
    return { unfinished: true, text: `${action} ${WAIT} ${sent} ${MAY_RUN} ${NOT_STOPPED}`, details: incomplete };
  }
  const first = stopped === 0 ? "Kill all: no running worker was found." : `Kill all: stop sent to ${workers(stopped)}.`;
  return {
    unfinished: false,
    text: `${first} Orchestration is paused: nothing new starts until you press Resume. ${NOT_STOPPED}`,
    details: [],
  };
}
