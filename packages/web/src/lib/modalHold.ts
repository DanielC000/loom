// The mid-session modal hold (card 20ff76de) as the web sees it: pure, JSX-free helpers shared by the
// "Resume deliveries" control on the fleet attention rows, the session page (card 91d182c6) and the terminal
// cards' header (card e47d421b), so the surfaces can never disagree on when the control shows or what its
// button says. Unit-tested by
// test/modalHold.mjs.
import type { SessionModalHold } from "@loom/shared";

/** How long the "Prompt still on screen — resume anyway?" confirm stays armed before a click re-checks the screen. */
export const RESUME_CONFIRM_MS = 10_000;

/** The hold the session page should show a control for, or null. Only a live (or starting) session can
 *  be held: an exited row's `modalHold` is meaningless, so it never renders a control that can only fail. */
export function activeModalHold(s: { processState?: string | null; modalHold?: SessionModalHold | null }): SessionModalHold | null {
  if (s.processState !== "live" && s.processState !== "starting") return null;
  return s.modalHold ?? null;
}

/** What the release mutation last did, reduced to the facts the button's label depends on. */
export interface ResumeAttempt {
  pending: boolean;
  /** The last attempt failed (any reason). */
  failed: boolean;
  /** The failure was the daemon's SOFT refusal: a 409 whose structured body says `stillOnScreen:true`. */
  softRefused: boolean;
  /** The failure's message, for telling "not held" apart from a real fault. */
  errorMessage: string;
  /** The soft refusal's confirm is still armed (within RESUME_CONFIRM_MS), so the next click forces. */
  confirmArmed: boolean;
}

export type ResumeButtonState = "idle" | "pending" | "confirm" | "not-held" | "failed";

/** The button's state. A soft refusal whose confirm window lapsed falls back to "idle", so a stale second
 *  click re-checks the screen instead of forcing blindly. */
export function resumeButtonState(a: ResumeAttempt): ResumeButtonState {
  if (a.pending) return "pending";
  if (a.softRefused) return a.confirmArmed ? "confirm" : "idle";
  if (a.failed) return /not held/.test(a.errorMessage) ? "not-held" : "failed";
  return "idle";
}

export const RESUME_BUTTON_LABEL: Record<ResumeButtonState, string> = {
  idle: "Resume deliveries",
  pending: "Resuming…",
  confirm: "Prompt still on screen — resume anyway?",
  "not-held": "Not held",
  failed: "Failed",
};

/** The same states, worded for a terminal tile's header (card e47d421b), where the action cluster never
 *  compresses and every character is taken from the session's identity. Only the confirm differs: the full
 *  sentence moves into the button's title. The idle label stays whole, so the action is never ambiguous
 *  next to Stop. */
export const RESUME_BUTTON_LABEL_COMPACT: Record<ResumeButtonState, string> = {
  ...RESUME_BUTTON_LABEL,
  confirm: "Still on screen — resume?",
};

/** A click sends `force` only while the soft refusal's confirm is armed. */
export function resumeClickForces(state: ResumeButtonState): boolean {
  return state === "confirm";
}

/** The detector's signature name (e.g. `unknown-modal`, `workspace-trust`), or "none recognized" — the same
 *  wording the fleet attention row uses. */
export function modalHoldSignatureLabel(hold: Pick<SessionModalHold, "signature">): string {
  return hold.signature ?? "none recognized";
}
