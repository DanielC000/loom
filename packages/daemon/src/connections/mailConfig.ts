/**
 * Validation + (de)serialisation of a `mail` connection's NON-SECRET config (card 20eee6b2). Pure: no db, no
 * crypto, no I/O. Every string a caller supplies ends up in an SMTP/IMAP command or a mail header, so the
 * rules here are strict allowlists, and every error is FIXED text that never echoes the submitted value.
 *
 * @decision 20eee6b2 — a mail connection is TLS-only (no plaintext fallback member in the type) and its
 * From identity is the fixed `fromAddress`; do not add a transport-security value or a caller-set sender.
 */
import type { MailConnectionConfig, MailConnectionSecurity } from "@loom/shared";

export const MAIL_USER_MAX = 256;
export const MAIL_FROM_NAME_MAX = 100;
export const MAIL_FOLDER_NAME_MAX = 200;
/** RFC 5321 path limit. */
export const MAIL_ADDRESS_MAX = 254;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/;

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

function isPort(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535;
}

function boundedText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= max && !CONTROL.test(v);
}

export type MailConfigInput = {
  smtpPort?: unknown; smtpSecurity?: unknown; imapHost?: unknown; imapPort?: unknown; user?: unknown;
  fromAddress?: unknown; fromName?: unknown; credential?: unknown; saveSentCopy?: unknown;
  sentFolder?: unknown; draftsFolder?: unknown;
};

/**
 * Validate and normalise the config half of a mail connection. `smtpHost` (the row's `host`) is validated by
 * the caller through the shared host validator; `imapHost` is validated through the SAME callback so the two
 * can never drift. An unset `imapHost` stays ABSENT in the result (the IMAP host then follows the SMTP host, see
 * {@link resolveImapHost}); it is never stored as a defaulted copy that would silently go stale.
 */
export function validateMailConfig(
  input: MailConfigInput,
  checkHost: (h: unknown) => { ok: true } | { ok: false; error: string },
): { ok: true; config: MailConnectionConfig } | { ok: false; error: string } {
  if (!isPort(input.smtpPort)) return { ok: false, error: "smtpPort must be an integer between 1 and 65535" };
  if (input.smtpSecurity !== "tls" && input.smtpSecurity !== "starttls") {
    return { ok: false, error: "smtpSecurity must be 'tls' (implicit TLS, usually port 465) or 'starttls' (usually port 587); plaintext is not supported" };
  }
  let imapHost: string | undefined;
  if (input.imapHost !== undefined && input.imapHost !== null && !(typeof input.imapHost === "string" && input.imapHost.trim() === "")) {
    const h = checkHost(input.imapHost);
    if (!h.ok) return { ok: false, error: `imapHost: ${h.error}` };
    imapHost = (input.imapHost as string).trim();
  }
  const imapPort = input.imapPort === undefined || input.imapPort === null ? 993 : input.imapPort;
  if (!isPort(imapPort)) return { ok: false, error: "imapPort must be an integer between 1 and 65535 (the IMAP leg always uses implicit TLS, usually 993)" };
  if (!boundedText(input.user, MAIL_USER_MAX)) return { ok: false, error: `user must be a non-empty string of at most ${MAIL_USER_MAX} characters with no control characters` };
  const fromAddress = typeof input.fromAddress === "string" ? input.fromAddress.trim() : input.fromAddress;
  if (!isValidMailAddress(fromAddress)) return { ok: false, error: "fromAddress must be a single plain email address (name@example.com): no display name, angle brackets, quotes or list" };
  let fromName: string | undefined;
  if (input.fromName !== undefined && input.fromName !== null && !(typeof input.fromName === "string" && input.fromName.trim() === "")) {
    if (!boundedText(input.fromName, MAIL_FROM_NAME_MAX)) return { ok: false, error: `fromName must be at most ${MAIL_FROM_NAME_MAX} characters with no control characters` };
    fromName = input.fromName.trim();
  }
  const cred = input.credential === undefined ? { kind: "password" } : input.credential;
  if (typeof cred !== "object" || cred === null || (cred as { kind?: unknown }).kind !== "password") {
    return { ok: false, error: "credential.kind must be 'password' (OAuth is not supported yet)" };
  }
  if (input.saveSentCopy !== undefined && typeof input.saveSentCopy !== "boolean") return { ok: false, error: "saveSentCopy, when given, must be a boolean" };
  const folders: { sentFolder?: string; draftsFolder?: string } = {};
  for (const key of ["sentFolder", "draftsFolder"] as const) {
    const v = input[key];
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) continue;
    if (!boundedText(v, MAIL_FOLDER_NAME_MAX)) return { ok: false, error: `${key} must be at most ${MAIL_FOLDER_NAME_MAX} characters with no control characters` };
    folders[key] = v.trim();
  }
  const config: MailConnectionConfig = {
    smtpPort: input.smtpPort,
    smtpSecurity: input.smtpSecurity as MailConnectionSecurity,
    imapPort,
    user: (input.user as string).trim(),
    fromAddress: fromAddress as string,
    credential: { kind: "password" },
    saveSentCopy: input.saveSentCopy !== false,
  };
  if (imapHost !== undefined) config.imapHost = imapHost;
  if (fromName !== undefined) config.fromName = fromName;
  if (folders.sentFolder !== undefined) config.sentFolder = folders.sentFolder;
  if (folders.draftsFolder !== undefined) config.draftsFolder = folders.draftsFolder;
  return { ok: true, config };
}

/** The IMAP host to connect to: the human-set `imapHost` when there is one, otherwise the connection's SMTP
 *  host (resolved at USE time, so editing the SMTP host moves the IMAP leg with it). */
export function resolveImapHost(smtpHost: string, config: { imapHost?: string }): string {
  return config.imapHost ?? smtpHost;
}

/** A password goes into an IMAP LOGIN command and SMTP AUTH; control characters (CR/LF/NUL) would break the
 *  protocol framing, so they are refused at the door rather than escaped downstream. */
export function validateMailPassword(v: unknown, max: number): { ok: true } | { ok: false; error: string } {
  if (typeof v !== "string" || v.trim().length === 0 || v.length > max) return { ok: false, error: `password must be a non-empty string of at most ${max} characters` };
  if (CONTROL.test(v)) return { ok: false, error: "password must not contain control characters" };
  return { ok: true };
}

/** Parse a stored `mail_config` column. Returns undefined for NULL or anything that does not re-validate
 *  structurally, so a tampered row fails closed rather than being half-trusted. */
export function parseMailConfigColumn(json: string | null): MailConnectionConfig | undefined {
  if (!json) return undefined;
  try {
    const v = JSON.parse(json) as MailConnectionConfig;
    const r = validateMailConfig(v, (h) => (typeof h === "string" && h.length > 0 && !CONTROL.test(h) ? { ok: true } : { ok: false, error: "bad host" }));
    return r.ok ? r.config : undefined;
  } catch {
    return undefined;
  }
}
