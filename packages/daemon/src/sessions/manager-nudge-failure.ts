/**
 * Loud-but-best-effort logging for a manager-bound nudge whose `enqueueStdin` THREW.
 *
 * `PtyHost.enqueueStdin` never throws for a manager that is merely not live (it returns
 * `{ delivered:false, reason:"session-dead" }`), so a throw reaching a `notify*` catch is always an
 * unexpected one — an M1/M2 invariant or a real fault — never "manager not live". Callers stay
 * best-effort (log, continue, never rethrow), but the loss is no longer silent.
 *
 * @decision 1cfe617c — never put a bare `catch { /* manager not live *\/ }` back around a manager nudge.
 *
 * Content-safe by construction: logs the session id, the error class and — only for an `M1/M2 invariant`
 * message, which carries no session text — the message. Never the nudge text, never another error's message.
 */
export function logManagerNudgeFailure(managerSessionId: string, err: unknown): void {
  const cls = err instanceof Error ? err.name : typeof err;
  const msg = err instanceof Error && /^M[12] invariant violated/.test(err.message) ? ` — ${err.message}` : "";
  // eslint-disable-next-line no-console
  console.error(`[nudge] enqueue into manager ${managerSessionId} THREW (${cls}${msg}) — the nudge was NOT delivered`);
}
