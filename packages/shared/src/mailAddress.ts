/**
 * The ONE definition of a mail addr-spec and of the normalisation the send-grant recipient matcher compares on.
 * Pure (no I/O). It lives in `shared` so the daemon's send path (`mail/send.ts`, `mail/sendGrant.ts`,
 * `connections/mailConfig.ts`) and the grant-reach "did this save newly allow a recipient" predicate
 * (`profileGrants.ts`) can never disagree about what counts as the same recipient.
 *
 * @decision 28d28ae5 — a send-grant recipient is "added" exactly when the server's own normaliser says it is a
 * recipient that would newly be allowed; do not hand-roll a second normaliser in the reach predicate.
 */

/** RFC 5321 path limit. */
export const MAIL_ADDRESS_MAX = 254;

/** One mailbox as a bare addr-spec: dot-atom local part + a DNS-ish domain. Deliberately narrower than RFC
 *  5322 (no quoted local parts, no comments, no domain literals, no display name) so nothing that survives it
 *  can carry a second recipient, a header break or a command separator. ASCII only (no SMTPUTF8 in v1). */
const ADDR_SPEC = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** True for a single bare addr-spec (see ADDR_SPEC). Exported: the send-side recipient policy reuses it. */
export function isValidMailAddress(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAIL_ADDRESS_MAX) return false;
  const at = v.lastIndexOf("@");
  if (at < 1 || at > 64) return false; // local part max 64
  // `%` and `!` are atext, but they are the percent-hack / bang-path relay routing characters: refuse them.
  if (/[%!]/.test(v.slice(0, at))) return false;
  // `=?` opens an RFC 2047 encoded word, which a receiving client may decode into a different address.
  if (v.slice(0, at).includes("=?")) return false;
  return ADDR_SPEC.test(v);
}

/** A validated addr-spec with its domain lower-cased (the local part is case-significant and kept as is). */
export function normalizeMailAddress(v: unknown): string | undefined {
  if (!isValidMailAddress(v)) return undefined;
  const at = v.lastIndexOf("@");
  return `${v.slice(0, at)}@${v.slice(at + 1).toLowerCase()}`;
}

/** A send-grant recipient DOMAIN as the matcher compares it (`checkSendGrant`): lower-cased, nothing else. */
export function normalizeMailDomain(v: unknown): string {
  return typeof v === "string" ? v.toLowerCase() : "";
}
