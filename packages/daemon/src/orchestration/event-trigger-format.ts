import type { OrchestrationEvent } from "@loom/shared";
import { neutraliseLoomFrames } from "../sessions/current-plan.js";

/**
 * Format an event trigger's matched orchestration event(s) as a `[loom:trigger]` kickoff block.
 *
 * DELIBERATE DIVERGENCE from `poll-format.ts`'s `formatPollItemsBlock`: a poll job's payload is fetched
 * from an EXTERNAL endpoint (untrusted third-party content — a prompt-injection surface), so it is framed
 * as explicit DATA the recipient must not obey. An event trigger's payload is a Loom-INTERNAL
 * `orchestration_events` row — already-trusted daemon-authored telemetry, never third-party content — so
 * it is framed plainly, with no "treat as data, not instructions" caveat. Reviewer: this is the one place
 * this subsystem intentionally does NOT reuse the poll untrusted-DATA wrapper.
 */
export function formatEventTriggerBlock(
  events: (OrchestrationEvent & { seq: number })[],
  eventKind: string,
  overflowCount: number,
): string {
  // @decision 0e5d61e1 — `detail` carries agent-written text (report summaries, notes): neutralise the serialised
  // body. The fence is sized from the content as harmless defence in depth only (under CommonMark JSON output
  // cannot close a ``` fence: no line starts with backticks); `\[` inside the JSON makes it invalid JSON, which is fine.
  const body = neutraliseLoomFrames(JSON.stringify(
    events.map((e) => ({
      kind: e.kind, ts: e.ts, managerSessionId: e.managerSessionId,
      workerSessionId: e.workerSessionId ?? null, taskId: e.taskId ?? null, detail: e.detail ?? {},
    })),
    null, 2,
  ));
  // A loop, never `Math.max(0, ...runs)`: spreading a very large array (a ~400KB worker summary of backtick-separated
  // runs) throws RangeError, which would silently drop the whole trigger batch.
  let longestTicks = 0;
  for (const r of body.match(/`+/g) ?? []) if (r.length > longestTicks) longestTicks = r.length;
  const fence = "`".repeat(Math.max(3, longestTicks + 1));
  const overflow = overflowCount > 0
    ? `\n\n(+${overflowCount} more matching event(s) not shown — capped at ${events.length}.)`
    : "";
  return (
    `[loom:trigger] ${events.length + overflowCount} orchestration event(s) of kind '${eventKind}' matched ` +
    `this trigger.\n\n${fence}json\n${body}\n${fence}${overflow}`
  );
}
