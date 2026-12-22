/**
 * MailSendService — the ONE chokepoint through which an agent can send mail or save a draft (card 20eee6b2).
 * Nothing else may reach `submitMail`/`imapAppend` on behalf of a session.
 *
 * Policy order (each step refuses with a fixed text and an audited outcome, and nothing after it runs):
 *   grant -> mode -> connection -> shape + normalisation -> recipient allowlist -> recipient cap -> size caps
 *   -> reply target -> ATOMIC {duplicate window, rolling-hour caps, insert the `attempting` row} -> submit
 *   -> resolve the row -> Sent/Drafts copy.
 * The From identity is the connection's fixed address and is not an input. Fields are structured: no headers,
 * no bcc, no attachments, text/plain only.
 *
 * @decision 20eee6b2 — the `attempting` row is reserved BEFORE submit, in the same transaction as the duplicate and
 * rate checks; an unresolved row counts as possibly-sent and is never re-sent; a failed Sent copy never changes
 * the send outcome; the body is never stored or logged.
 */
import { createHash, randomUUID } from "node:crypto";
import { MAIL_CONNECTION_MAX_PER_HOUR, type MailAccess } from "@loom/shared";
import type { Db } from "../db.js";
import { getMailPasswordForUse } from "../connections/store.js";
import { normalizeMailAddress, parseMailConfigColumn, resolveImapHost } from "../connections/mailConfig.js";
import { buildMessage, isValidThreadId, submitMail, type SmtpResult } from "./smtp.js";
import { imapAppend, type ImapAppendOptions, type ImapAppendResult } from "./imapAppend.js";
import { recipientAllowed } from "./sendGrant.js";
import { MailRefusal, type MailService } from "./access.js";
import type { MailCopyOutcome, MailSendOutcome } from "./sendOutcomes.js";

export const MAIL_SEND_SUBJECT_MAX = 200;
export const MAIL_SEND_TEXT_MAX = 100_000;
const WINDOW_MS = 3_600_000;
const DUP_WINDOW_MS = 60_000;
// eslint-disable-next-line no-control-regex
const CTL = /[\x00-\x1f\x7f]/;
/** Global twin of `CTL` for `replace` only: a global regex keeps `lastIndex` between `.test` calls, so `CTL` stays non-global. */
// eslint-disable-next-line no-control-regex
const CTL_ALL = /[\x00-\x1f\x7f]/g;

export interface MailSendInput {
  to: unknown;
  cc?: unknown;
  subject: unknown;
  text: unknown;
  /** A message the session can READ under its pinned folder grant, addressed exactly as `mail_read` does. */
  inReplyTo?: unknown;
}

export interface MailSendResult {
  ok: boolean;
  outcome: MailSendOutcome;
  /** Fixed text, never server-derived and never echoing the input. */
  message: string;
  recipients?: number;
  /** How many recipients the server accepted (smtp-partial only). */
  accepted?: number;
  copy?: MailCopyOutcome;
}

export interface MailSendDeps {
  db: Db;
  mail: MailService;
  /** Test seams; production leaves them unset. `trustedCa` only ADDS a trust anchor. */
  submit?: typeof submitMail;
  append?: (o: ImapAppendOptions) => Promise<ImapAppendResult>;
  trustedCa?: string | Buffer;
  now?: () => number;
  getPassword?: (connectionId: string) => string | undefined;
  /** Test seam: shorten the SMTP overall deadline. */
  smtpTimeoutMs?: number;
}

const TEXT: Record<string, string> = {
  "refused-no-grant": "this session has no permission to send or draft mail",
  "refused-mode": "this session may only save drafts, not send",
  "refused-connection": "the mail account chosen for this session is not available",
  "refused-recipient": "a recipient is not on the allowed list for this session; nothing was sent",
  "refused-recipients-cap": "too many recipients for one mail; nothing was sent",
  "refused-rate": "the hourly sending or drafting limit has been reached; nothing was sent",
  "refused-invalid": "the mail is not valid (check recipients, subject and text); nothing was sent",
  "refused-size": "the subject or text is too long; nothing was sent",
  "refused-reply": "the message to reply to is not available to this session; nothing was sent",
  sent: "sent",
  "smtp-partial": "delivered to only some recipients; the rest were refused by the mail server",
  "smtp-timeout": "the mail server did not finish in time; delivery is unknown and the mail is counted as possibly sent",
  "smtp-error": "the connection to the mail server failed or it reported an error after the session began; delivery is unknown and the mail is counted as possibly sent, so do not resend it; it is not filed in the Sent folder",
  "smtp-rejected": "the mail server rejected the mail; nothing was delivered",
  "smtp-auth": "the mail server refused the account login; nothing was delivered",
  "smtp-tls": "a secure connection to the mail server could not be made; nothing was delivered",
  "smtp-connect": "the mail server could not be reached (no connection was ever established); nothing was delivered",
  "invalid-message": "the mail could not be built; nothing was sent",
  drafted: "saved to the Drafts folder",
  "draft-failed": "the draft could not be saved",
};

export class MailSendService {
  constructor(private deps: MailSendDeps) {}

  send(sessionId: string, access: MailAccess | null, input: MailSendInput): Promise<MailSendResult> {
    return this.run("send", sessionId, access, input);
  }
  saveDraft(sessionId: string, access: MailAccess | null, input: MailSendInput): Promise<MailSendResult> {
    return this.run("draft", sessionId, access, input);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private async run(kind: "send" | "draft", sessionId: string, access: MailAccess | null, input: MailSendInput): Promise<MailSendResult> {
    const { db } = this.deps;
    const grant = access?.send;
    const profileId = (() => { try { return db.getSessionProfileId(sessionId); } catch { return null; } })();
    let recipientsForAudit: string[] = [];
    let subjectForAudit = "";
    const refuse = (outcome: Extract<MailSendOutcome, `refused-${string}`>, extra?: string): MailSendResult => {
      try {
        db.insertMailSendRefusal({ id: randomUUID(), now: this.now(), sessionId, profileId, connectionId: grant?.connectionId ?? "", mode: kind, recipients: recipientsForAudit, subject: subjectForAudit, outcome });
      } catch { /* the audit write must never turn a refusal into a throw */ }
      return { ok: false, outcome, message: extra ?? TEXT[outcome]! };
    };

    // 1. grant, 2. mode
    if (!grant) return refuse("refused-no-grant");
    if (kind === "send" && grant.mode !== "send") return refuse("refused-mode");

    // 3. connection (exists, is a mail connection with a usable config, in this session's project scope)
    const row = db.getConnection(grant.connectionId);
    const cfg = row && row.authScheme === "mail" ? parseMailConfigColumn(row.mailConfig) : undefined;
    const session = db.getSession(sessionId);
    if (!row || !cfg || !session || (row.projectId != null && row.projectId !== session.projectId)) return refuse("refused-connection");

    // 4. shape + normalisation (structure only; nothing is sent or reserved yet)
    const norm = (v: unknown): string[] | null => {
      if (v === undefined) return [];
      if (!Array.isArray(v) || v.length > 50) return null;
      const out: string[] = [];
      for (const a of v) {
        const n = normalizeMailAddress(a);
        if (!n) return null;
        out.push(n);
      }
      return out;
    };
    const toList = norm(input.to), ccList = norm(input.cc);
    if (typeof input.subject === "string") subjectForAudit = input.subject.replace(CTL_ALL, " ").slice(0, 200);
    if (!toList || !ccList || toList.length === 0) return refuse("refused-invalid");
    const to = [...new Set(toList)];
    const cc = [...new Set(ccList)].filter((a) => !to.includes(a));
    const recipients = [...to, ...cc];
    recipientsForAudit = recipients;
    if (typeof input.subject !== "string" || typeof input.text !== "string" || input.subject.trim().length === 0 || input.text.trim().length === 0 || CTL.test(input.subject)) return refuse("refused-invalid");

    // 5. recipient allowlist on NORMALISED addresses: one bad recipient refuses the whole mail (send only; a
    //    draft is never delivered by Loom, the owner reviews it before sending)
    if (kind === "send" && !recipients.every((a) => recipientAllowed(grant, a))) return refuse("refused-recipient");

    // 6. recipient cap, 7. size caps
    if (recipients.length > grant.maxRecipientsPerMail) return refuse("refused-recipients-cap");
    if (input.subject.length > MAIL_SEND_SUBJECT_MAX || input.text.length > MAIL_SEND_TEXT_MAX) return refuse("refused-size");

    // 8. reply target: only a message this session can READ under its pinned folder grant
    let inReplyTo: string | undefined;
    if (input.inReplyTo !== undefined) {
      const r = input.inReplyTo as { account?: unknown; folder?: unknown; id?: unknown } | null;
      if (!r || typeof r !== "object" || (access?.folders.length ?? 0) === 0) return refuse("refused-reply");
      try {
        const m = (await this.deps.mail.read(access, r.account, r.folder, r.id, 500)) as { messageId?: unknown };
        if (!isValidThreadId(m.messageId)) return refuse("refused-reply");
        inReplyTo = m.messageId;
      } catch (e) {
        if (e instanceof MailRefusal) return refuse("refused-reply");
        return refuse("refused-reply");
      }
    }

    let password: string | undefined;
    try { password = (this.deps.getPassword ?? ((id: string) => getMailPasswordForUse(db, id)))(grant.connectionId); } catch { password = undefined; }
    if (!password) return refuse("refused-connection");

    // 9. ATOMIC: duplicate window + rolling-hour caps + the `attempting` row, in one transaction
    const dupKey = createHash("sha256").update(JSON.stringify([grant.connectionId, kind, to, cc, input.subject, input.text, inReplyTo ?? null])).digest("hex");
    const id = randomUUID();
    const reserved = db.reserveMailSend({
      id, now: this.now(), sessionId, profileId, connectionId: grant.connectionId, mode: kind, recipients, subject: input.subject.slice(0, 200), dupKey,
      limits: { perSession: grant.maxPerHour, perProfile: grant.maxPerHourProfile, perConnection: MAIL_CONNECTION_MAX_PER_HOUR, windowMs: WINDOW_MS, dupWindowMs: DUP_WINDOW_MS },
    });
    if (!reserved.ok) {
      if (reserved.reason === "duplicate") {
        const r = refuse("refused-duplicate", `duplicate of a mail sent ${reserved.ageSec}s ago, not sent again`);
        return r;
      }
      return refuse("refused-rate");
    }

    const from = { address: cfg.fromAddress, ...(cfg.fromName ? { name: cfg.fromName } : {}) };
    const mail = { from, to, cc, subject: input.subject, text: input.text, ...(inReplyTo ? { inReplyTo, references: [inReplyTo] } : {}) };
    const finish = (outcome: MailSendOutcome, extra?: { accepted?: number; messageId?: string }) =>
      db.finishMailSend(id, { now: this.now(), outcome, accepted: extra?.accepted, messageId: extra?.messageId });
    const imap = (role: "sent" | "drafts", raw: Buffer): Promise<ImapAppendResult> => (this.deps.append ?? imapAppend)({
      host: resolveImapHost(row.host, cfg), port: cfg.imapPort, user: cfg.user, password, role, message: raw,
      ...(role === "sent" ? (cfg.sentFolder ? { folder: cfg.sentFolder } : {}) : (cfg.draftsFolder ? { folder: cfg.draftsFolder } : {})),
      ...(this.deps.trustedCa ? { trustedCa: this.deps.trustedCa } : {}),
    });

    try {
      if (kind === "draft") {
        let raw: Buffer;
        let messageId: string;
        try {
          const built = await buildMessage(mail);
          raw = built.raw; messageId = built.messageId;
        } catch {
          finish("invalid-message");
          return { ok: false, outcome: "invalid-message", message: TEXT["invalid-message"]! };
        }
        const r = await imap("drafts", raw);
        if (r.ok) {
          finish("drafted", { messageId });
          db.setMailSendCopy(id, "saved");
          return { ok: true, outcome: "drafted", message: TEXT.drafted!, recipients: recipients.length, copy: "saved" };
        }
        finish("draft-failed", { messageId });
        db.setMailSendCopy(id, `failed:${r.code}`);
        return { ok: false, outcome: "draft-failed", message: `${TEXT["draft-failed"]} (${r.code})`, copy: `failed:${r.code}` };
      }

      const result: SmtpResult = await (this.deps.submit ?? submitMail)({
        host: row.host, port: cfg.smtpPort, security: cfg.smtpSecurity, user: cfg.user, password,
        ...(this.deps.trustedCa ? { trustedCa: this.deps.trustedCa } : {}),
        ...(this.deps.smtpTimeoutMs ? { timeoutMs: this.deps.smtpTimeoutMs } : {}),
      }, mail);
      const outcome: MailSendOutcome = result.ok ? "sent" : (result.code as MailSendOutcome);
      const accepted = !result.ok ? result.accepted : undefined;
      const messageId = result.ok ? result.messageId : undefined;
      finish(outcome, { accepted, messageId });
      // A Sent copy is filed only where delivery is known or the message was fully handed over (sent, partial, timeout
      // after DATA). `smtp-error` is counted but gets NO copy: the failure may predate DATA, and an unknown outcome
      // must not look sent in the owner's Sent folder. A copy never changes the outcome.
      const raw = result.raw;
      const possiblyDelivered = outcome === "sent" || outcome === "smtp-partial" || outcome === "smtp-timeout";
      let copy: MailCopyOutcome = "none";
      if (possiblyDelivered && raw && cfg.saveSentCopy) {
        const r = await imap("sent", raw);
        copy = r.ok ? "saved" : `failed:${r.code}`;
        db.setMailSendCopy(id, copy);
      }
      const base = TEXT[outcome] ?? TEXT["smtp-error"]!;
      const message = copy.startsWith("failed:") ? `${base}; the copy in the Sent folder could not be saved (${copy.slice(7)})` : base;
      return {
        ok: outcome === "sent", outcome, message, recipients: recipients.length,
        ...(accepted !== undefined ? { accepted, message: `delivered to ${accepted} of ${recipients.length} recipients; the rest were refused by the mail server` } : {}),
        ...(copy !== "none" ? { copy } : {}),
      };
    } catch {
      // Anything unexpected after the reservation may have happened after submission: possibly sent, counted.
      try { finish("smtp-error"); } catch { /* the row stays `attempting`, which counts, and boot reconciles it */ }
      return { ok: false, outcome: "smtp-error", message: TEXT["smtp-error"]! };
    }
  }
}
