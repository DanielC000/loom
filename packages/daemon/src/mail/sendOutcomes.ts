/**
 * The audit outcomes of an agent mail send/draft (card 20eee6b2) and which of them COUNT toward the rate limit
 * and the idempotency window. One definition shared by the service, the DB ledger and the tests.
 *
 * @decision 20eee6b2 — "possibly delivered" counts. A rate limit that ignored a send whose outcome is unknown
 * (a timeout, a crash mid-send, a partial delivery, an unclassified SMTP error) would let a flaky server turn a
 * cap of N into unlimited mail.
 */
export const MAIL_SEND_OUTCOMES = [
  // reserved, not yet resolved (also what a daemon crash mid-send leaves behind until boot reconciles it)
  "attempting",
  "delivery-unknown", // a stale "attempting" row marked at boot: never re-sent, still counted
  "sent",
  "smtp-partial", // delivered to N of M recipients
  "smtp-timeout", // delivery unknown
  "smtp-error", // an unclassified SMTP failure: delivery unknown
  // Definitively not delivered: an explicit server answer, or a failure BEFORE any connection was established
  // (DNS, refused, a TLS handshake that never completed). A connection lost once the session began is `smtp-error`.
  "smtp-rejected", "smtp-auth", "smtp-tls", "smtp-connect", "invalid-message",
  "drafted", "draft-failed",
  "refused-no-grant", "refused-mode", "refused-connection", "refused-recipient", "refused-recipients-cap",
  "refused-rate", "refused-duplicate", "refused-invalid", "refused-size", "refused-reply",
  "refused-suppressed", // ONE marker row per session-hour: refusals past the logging ceiling are no longer written
] as const;
export type MailSendOutcome = (typeof MAIL_SEND_OUTCOMES)[number];

/** Outcomes in which mail MAY have left the building: counted by every rate limit and by the duplicate window. */
export const COUNTED_SEND_OUTCOMES: readonly MailSendOutcome[] = ["attempting", "delivery-unknown", "sent", "smtp-partial", "smtp-timeout", "smtp-error"];

/** Generous per-session hourly ceilings that only bound ledger growth and IMAP traffic; neither is a send cap. */
export const MAIL_DRAFTS_MAX_PER_HOUR = 60;
export const MAIL_REFUSALS_LOGGED_MAX_PER_HOUR = 200;

/** Outcome of the Sent/Drafts copy (`copy` column): never changes the send outcome. */
export type MailCopyOutcome = "none" | "saved" | `failed:${string}`;
