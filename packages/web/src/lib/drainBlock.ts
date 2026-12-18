// The session page's "why isn't this sending" readout on the queue strip (card c0990900): pure, JSX-free
// wording + tone + action for each drain gate the daemon names (`SessionDrainBlockReason`, computed
// server-side by PtyHost.getDrainBlock). Unit-tested by test/drainBlock.mjs.
import type { SessionDrainBlock, SessionDrainBlockReason } from "@loom/shared";

/** A human action that already exists for a reason. The rate-limit park has `POST /api/sessions/:id/rate-limit/clear`,
 *  a context-exhausted manager or Platform Lead has `POST /api/sessions/:id/recycle` (card 3a21b728), and an unsent
 *  terminal draft has a confirm-gated discard (`POST /api/sessions/:id/draft/discard`, card a33bdfc0). The modal
 *  hold's Resume lives in its own notice above the terminal, and every other reason either clears on its own or is
 *  answered in the terminal itself. */
export type DrainBlockAction = "clear-rate-limit" | "recycle-exhausted" | "discard-draft" | null;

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
    needs: "you", action: "discard-draft",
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
  "kickoff-pending": {
    label: "Starting task", detail: "The session's first prompt is still being delivered. Other messages send right after it.",
    needs: "self", action: null,
  },
};

/** The readout for a block, or null when nothing is holding the queue. An unknown reason (a newer daemon
 *  than this page) still says the queue is held rather than going silent. */
export function drainBlockReadout(block: SessionDrainBlock | null | undefined, role?: string | null): DrainBlockReadout | null {
  if (!block) return null;
  const base = READOUT[block.reason] ?? { label: "Held", detail: "Loom is holding this session's queue.", needs: "self", action: null };
  if (block.reason !== "context-exhausted" || role === undefined) return base;
  return { ...base, ...exhaustedByRole(role) };
}

/** Card 3a21b728: what a human can DO about a full context window depends on the session's role. Only a manager
 *  or Platform Lead has a human recycle route. `role === undefined` (not loaded yet) keeps the generic text. */
function exhaustedByRole(role: string | null): Pick<DrainBlockReadout, "detail" | "action"> {
  const full = "The session's context window is full. Agent messages wait; your own messages still send.";
  const step = exhaustedNextStep(role);
  return { detail: `${full} ${step.text}`, action: step.action };
}

/** The role-dependent half of the context-exhausted wording, shared by the queue strip's readout and the session
 *  page's standing notice (card 5b26d672), so the two can never disagree about who can recycle. */
export function exhaustedNextStep(role: string | null): { text: string; action: DrainBlockAction } {
  if (role === "manager" || role === "platform") {
    return { text: "Recycle it onto a fresh session to carry on.", action: "recycle-exhausted" };
  }
  if (role === "worker") return { text: "Its manager recycles it.", action: null };
  if (role === "assistant") return { text: "Recycle it from the Companion page.", action: null };
  return { text: "Start a fresh session with Spawn + at the top of the project page.", action: null };
}
