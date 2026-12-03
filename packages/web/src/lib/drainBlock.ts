// The session page's "why isn't this sending" readout on the queue strip (card c0990900): pure, JSX-free
// wording + tone + action for each drain gate the daemon names (`SessionDrainBlockReason`, computed
// server-side by PtyHost.getDrainBlock). Unit-tested by test/drainBlock.mjs.
import type { SessionDrainBlock, SessionDrainBlockReason } from "@loom/shared";

/** A human action that already exists for a reason. Only the rate-limit park has a human route today
 *  (`POST /api/sessions/:id/rate-limit/clear`); the modal hold's Resume lives in its own notice above the
 *  terminal, and every other reason either clears on its own or is answered in the terminal itself. */
export type DrainBlockAction = "clear-rate-limit" | null;

export interface DrainBlockReadout {
  /** Short state name, shown first. */
  label: string;
  /** One plain sentence: what is holding the queue and what happens next. */
  detail: string;
  /** "self" clears without the human; "you" needs the human (in the terminal or via the action). */
  needs: "self" | "you";
  action: DrainBlockAction;
}

const READOUT: Record<SessionDrainBlockReason, DrainBlockReadout> = {
  starting: { label: "Starting", detail: "Sends once the session is ready.", needs: "self", action: null },
  busy: { label: "Mid-turn", detail: "Sends when the current turn ends.", needs: "self", action: null },
  stopping: { label: "Stopping", detail: "The session is stopping, so nothing more is sent.", needs: "self", action: null },
  "boot-dialog": {
    label: "Startup prompt",
    detail: "A startup prompt is waiting in the terminal. Answer it there and delivery starts.",
    needs: "you", action: null,
  },
  "boot-mode-cycle": {
    label: "Setting mode", detail: "Loom is setting the session's permission mode. This takes a few seconds.",
    needs: "self", action: null,
  },
  "screen-prompt": {
    label: "Prompt on screen",
    detail: "A prompt is waiting in the terminal, so Loom is holding writes. Answer it there.",
    needs: "you", action: null,
  },
  "rate-limited": {
    label: "Usage limit",
    detail: "This account hit its usage limit. Messages wait for the reset, or you can retry now.",
    needs: "you", action: "clear-rate-limit",
  },
  "human-submit": {
    label: "Confirming your send",
    detail: "Waiting for the session to pick up what you just sent from the terminal.",
    needs: "self", action: null,
  },
  "drain-held": {
    label: "Briefly held", detail: "Loom is holding deliveries while it changes this session. This clears on its own.",
    needs: "self", action: null,
  },
  "human-draft": {
    label: "Unsent text",
    detail: "You have unsent text in the terminal. Queued messages wait until you send it or clear it.",
    needs: "you", action: null,
  },
  "retry-wait": {
    label: "Retry pending", detail: "A message may not have arrived. Loom waits a few seconds, then retries it.",
    needs: "self", action: null,
  },
  "context-exhausted": {
    label: "Context full",
    detail: "The session's context window is full. Agent messages wait; your own messages still send.",
    needs: "you", action: null,
  },
};

/** The readout for a block, or null when nothing is holding the queue. An unknown reason (a newer daemon
 *  than this page) still says the queue is held rather than going silent. */
export function drainBlockReadout(block: SessionDrainBlock | null | undefined): DrainBlockReadout | null {
  if (!block) return null;
  return READOUT[block.reason] ?? { label: "Held", detail: "Loom is holding this session's queue.", needs: "self", action: null };
}
