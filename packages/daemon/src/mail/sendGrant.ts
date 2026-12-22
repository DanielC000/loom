/**
 * The shape, normalisation, recipient matching and live NARROWING of the mail send grant
 * (`MailAccess.send`, card 20eee6b2). Pure functions: no I/O, so the Profile validator, the DB read/write
 * path, the MCP router and the send service all share ONE definition of what a well-formed grant is.
 *
 * @decision 20eee6b2 — a grant is human-only, `anyRecipient` is an explicit `true` and is never inferred from
 * empty lists, and a live session's pinned grant only ever narrows (see `narrowSendGrant`).
 */
import { MAIL_SEND_LIMITS, type MailSendGrant } from "@loom/shared";
import { normalizeMailAddress } from "../connections/mailConfig.js";

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export type SendGrantCheck = { ok: true; grant: MailSendGrant } | { ok: false; error: string };

/** Strict structural check + normalisation (addresses/domains lower-cased as the matcher expects, deduped). */
export function checkSendGrant(v: unknown): SendGrantCheck {
  const bad = (error: string): SendGrantCheck => ({ ok: false, error });
  if (!v || typeof v !== "object" || Array.isArray(v)) return bad("mailAccess.send must be an object");
  const g = v as Record<string, unknown>;
  const allowed = new Set(["connectionId", "mode", "recipients", "anyRecipient", "maxPerHour", "maxPerHourProfile", "maxRecipientsPerMail"]);
  for (const k of Object.keys(g)) if (!allowed.has(k)) return bad(`mailAccess.send has an unknown key ${JSON.stringify(k.slice(0, 40))}`);
  if (typeof g.connectionId !== "string" || g.connectionId.length === 0 || g.connectionId.length > 100) return bad("mailAccess.send.connectionId must name a mail connection");
  if (g.mode !== "draft" && g.mode !== "send") return bad('mailAccess.send.mode must be "draft" or "send"');
  if (g.anyRecipient !== undefined && g.anyRecipient !== true && g.anyRecipient !== false) return bad("mailAccess.send.anyRecipient must be a boolean");
  const r = g.recipients as { addresses?: unknown; domains?: unknown } | undefined;
  if (!r || typeof r !== "object" || Array.isArray(r)) return bad("mailAccess.send.recipients must be { addresses, domains }");
  for (const k of Object.keys(r)) if (k !== "addresses" && k !== "domains") return bad("mailAccess.send.recipients has an unknown key");
  if (!Array.isArray(r.addresses) || r.addresses.length > MAIL_SEND_LIMITS.addresses) return bad("mailAccess.send.recipients.addresses must be a bounded list");
  if (!Array.isArray(r.domains) || r.domains.length > MAIL_SEND_LIMITS.domains) return bad("mailAccess.send.recipients.domains must be a bounded list");
  const addresses = new Set<string>();
  for (const a of r.addresses) {
    const n = normalizeMailAddress(a);
    if (!n) return bad("mailAccess.send.recipients.addresses contains an invalid address");
    addresses.add(n);
  }
  const domains = new Set<string>();
  for (const d of r.domains) {
    const n = typeof d === "string" ? d.toLowerCase() : "";
    if (!n || n.length > 253 || !DOMAIN.test(n)) return bad("mailAccess.send.recipients.domains contains an invalid domain (a bare domain such as example.com, no @ and no wildcard)");
    domains.add(n);
  }
  if (!isInt(g.maxPerHour, 1, MAIL_SEND_LIMITS.maxPerHour)) return bad(`mailAccess.send.maxPerHour must be an integer 1..${MAIL_SEND_LIMITS.maxPerHour}`);
  if (!isInt(g.maxPerHourProfile, 1, MAIL_SEND_LIMITS.maxPerHourProfile)) return bad(`mailAccess.send.maxPerHourProfile must be an integer 1..${MAIL_SEND_LIMITS.maxPerHourProfile}`);
  if (!isInt(g.maxRecipientsPerMail, 1, MAIL_SEND_LIMITS.maxRecipientsPerMail)) return bad(`mailAccess.send.maxRecipientsPerMail must be an integer 1..${MAIL_SEND_LIMITS.maxRecipientsPerMail}`);
  const anyRecipient = g.anyRecipient === true;
  // "Anyone" is never inferred from empty lists: a send grant needs an entry or the explicit flag. Draft mode needs neither.
  if (g.mode === "send" && !anyRecipient && addresses.size === 0 && domains.size === 0) {
    return bad("mailAccess.send in send mode needs at least one allowed address or domain, or an explicit anyRecipient:true");
  }
  return {
    ok: true,
    grant: {
      connectionId: g.connectionId,
      mode: g.mode,
      recipients: { addresses: [...addresses].sort(), domains: [...domains].sort() },
      ...(anyRecipient ? { anyRecipient: true } : {}),
      maxPerHour: g.maxPerHour,
      maxPerHourProfile: g.maxPerHourProfile,
      maxRecipientsPerMail: g.maxRecipientsPerMail,
    },
  };
}

/**
 * The connection a grant names must exist and be a `mail` connection with a readable config. Checked at the
 * REST save (a profile is not tied to one database row, so the pure validator cannot see it); the send service
 * re-checks at use, because the connection can be deleted after the grant was saved.
 */
export function mailSendBindingError(
  send: MailSendGrant | undefined | null,
  db: { getConnection(id: string): { authScheme: string; mailConfig: string | null } | undefined },
  parseConfig: (json: string | null) => unknown,
): string | null {
  if (!send) return null;
  const row = db.getConnection(send.connectionId);
  if (!row) return "mailAccess.send.connectionId does not name an existing connection";
  if (row.authScheme !== "mail") return "mailAccess.send.connectionId must name a mail connection";
  if (!parseConfig(row.mailConfig)) return "the chosen mail connection has no usable configuration (re-save it first)";
  return null;
}

/** Fail-closed read: anything not exactly a valid grant reads as no grant. */
export function parseSendGrant(v: unknown): MailSendGrant | undefined {
  const c = checkSendGrant(v);
  return c.ok ? c.grant : undefined;
}

/**
 * Is ONE already-normalised recipient allowed by the grant? Compares NORMALISED addresses (domain lower-cased,
 * local-part case kept) and an EXACT domain match (a subdomain is not covered by its parent's entry).
 */
export function recipientAllowed(grant: MailSendGrant, normalizedAddress: string): boolean {
  if (grant.anyRecipient === true) return true;
  if (grant.recipients.addresses.includes(normalizedAddress)) return true;
  const domain = normalizedAddress.slice(normalizedAddress.lastIndexOf("@") + 1);
  return grant.recipients.domains.includes(domain);
}

/**
 * A live session's pinned grant after a Profile edit: pinned ∩ profile, NEVER wider than the pinned one. A
 * changed connection or a draft→send flip is a widening (or a different authority) and drops the grant;
 * recipient lists intersect; numeric caps take the minimum; a send grant left with no way to name a recipient
 * is dropped. Returns undefined when nothing is left.
 */
export function narrowSendGrant(pinned: MailSendGrant | undefined, profile: MailSendGrant | undefined): MailSendGrant | undefined {
  if (!pinned || !profile) return undefined;
  if (pinned.connectionId !== profile.connectionId) return undefined;
  if (pinned.mode === "send" && profile.mode === "draft") return { ...pinned, ...nextCommon(pinned, profile), mode: "draft" };
  if (pinned.mode === "draft" && profile.mode === "send") return keep(pinned, profile, "draft");
  return keep(pinned, profile, pinned.mode);
}

function nextCommon(pinned: MailSendGrant, profile: MailSendGrant) {
  return {
    maxPerHour: Math.min(pinned.maxPerHour, profile.maxPerHour),
    maxPerHourProfile: Math.min(pinned.maxPerHourProfile, profile.maxPerHourProfile),
    maxRecipientsPerMail: Math.min(pinned.maxRecipientsPerMail, profile.maxRecipientsPerMail),
  };
}

function keep(pinned: MailSendGrant, profile: MailSendGrant, mode: "draft" | "send"): MailSendGrant | undefined {
  const pAny = pinned.anyRecipient === true, fAny = profile.anyRecipient === true;
  const inProfile = (a: string) => recipientAllowed(profile, a);
  const addresses = pinned.recipients.addresses.filter(inProfile);
  // A pinned domain survives only if the profile still allows the whole domain (a profile that lists single
  // addresses of it does not cover the domain).
  const domains = pinned.recipients.domains.filter((d) => fAny || profile.recipients.domains.includes(d));
  const any = pAny && fAny;
  // pinned anyone ∩ profile list = the profile's list; pinned list ∩ profile anyone = the pinned list.
  const addrOut = pAny && !fAny ? [...profile.recipients.addresses] : addresses;
  const domOut = pAny && !fAny ? [...profile.recipients.domains] : domains;
  if (mode === "send" && !any && addrOut.length === 0 && domOut.length === 0) return undefined;
  return {
    connectionId: pinned.connectionId,
    mode,
    recipients: { addresses: [...new Set(addrOut)].sort(), domains: [...new Set(domOut)].sort() },
    ...(any ? { anyRecipient: true as const } : {}),
    ...nextCommon(pinned, profile),
  };
}
