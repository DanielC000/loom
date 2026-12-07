/**
 * @decision 20ff76de — the ONE phrase naming BOTH steps of getting out of a mid-session modal hold. Every surface that
 * tells a human (composer 409, Lead card, owner alert, parent nudge) uses it, so none can drift back to "any human input
 * releases the hold" (raw terminal bytes never release).
 */
export const MODAL_RESOLVE_STEPS = "resolve the prompt in the terminal, then press Resume deliveries";

/** Max length of an AGENT release's reason (the human REST route takes none). */
export const MODAL_RELEASE_REASON_MAX = 300;

/**
 * The ONE validator for an agent-supplied modal-hold release reason: every agent tool (a manager's own-worker release,
 * the Platform Lead's) calls this, so the rule cannot diverge. Trimmed, non-empty, at most MODAL_RELEASE_REASON_MAX chars.
 */
export function validateModalReleaseReason(raw: unknown): { ok: true; reason: string } | { ok: false; error: string } {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (!reason) return { ok: false, error: "a non-empty reason is required" };
  if (reason.length > MODAL_RELEASE_REASON_MAX) return { ok: false, error: `reason is too long (max ${MODAL_RELEASE_REASON_MAX} characters)` };
  return { ok: true, reason };
}

/**
 * The manager-facing counterpart, for a refusal a MANAGER reads (its worker_redirect / worker_flush on a held worker):
 * same two steps, plus the manager's own release tool. The human composer 409 keeps the owner-worded MODAL_RESOLVE_STEPS.
 */
export const MODAL_MANAGER_RESOLVE_STEPS = `${MODAL_RESOLVE_STEPS}; once it is resolved, or if it was only quoted text, a manager can release its own worker with worker_release_modal_hold`;
