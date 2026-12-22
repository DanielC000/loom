/**
 * SMTP submission over nodemailer (card 20eee6b2). The ONLY place this daemon talks SMTP. It is a transport,
 * not a policy: who may be mailed, how often, and from which connection are decided by the caller before
 * `submitMail` is reached.
 *
 * Hard rules enforced HERE (they hold for every caller):
 *  - TLS is mandatory: implicit TLS (`tls`) or STARTTLS that must succeed (`requireTLS`); there is no
 *    plaintext path and certificate verification is never switched off. `trustedCa` only ADDS a trust anchor
 *    (a test seam); nothing can reach this from REST or an agent.
 *  - The envelope sender and the From header are both `from.address`; the message is built from structured
 *    fields only (no caller-supplied headers, no attachments, text/plain only), then submitted as RAW bytes
 *    with an explicit envelope, so nothing in the body or headers can add a recipient or change the sender.
 *  - Failures are reported as a CLASSIFIED code. A server's reply text (which can echo addresses) and a
 *    library error message are never returned or logged.
 *
 * @decision 20eee6b2 — keep TLS mandatory and submit raw bytes with an explicit envelope; do not pass caller
 * headers, an `attachments` array or `html` through, and do not return server reply text.
 */
import { randomUUID } from "node:crypto";
import net from "node:net";
import { createTransport } from "nodemailer";
import type { MailConnectionSecurity } from "@loom/shared";
import { normalizeMailAddress } from "../connections/mailConfig.js";

export interface SmtpEndpoint {
  host: string;
  port: number;
  security: MailConnectionSecurity;
  user: string;
  password: string;
  /** TEST SEAM: an extra PEM trust anchor. Verification stays on. */
  trustedCa?: string | Buffer;
  /** Overall wall-clock bound for the whole submission (default 45s). */
  timeoutMs?: number;
}

export interface OutgoingMail {
  from: { address: string; name?: string };
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  /** A Message-ID of the message being answered, `<id@host>` form. */
  inReplyTo?: string;
  references?: string[];
}

/** `smtp-partial` is the one failure in which mail WAS delivered: SMTP is not atomic across recipients, so when
 *  the server refuses some RCPTs it still accepts the message for the rest. It is reported as a failure so a
 *  caller can never treat it as a clean send, and the accepted count lets the audit say what really happened. */
export type SmtpFailCode = "invalid-message" | "smtp-connect" | "smtp-tls" | "smtp-auth" | "smtp-rejected" | "smtp-partial" | "smtp-timeout" | "smtp-error";
export type SmtpResult =
  | { ok: true; messageId: string; raw: Buffer; recipients: string[] }
  | { ok: false; code: SmtpFailCode; /** The built message, present once it was built (for a Drafts copy). */ raw?: Buffer; /** Set only for `smtp-partial`: how many recipients the server accepted. */ accepted?: number };

const OVERALL_TIMEOUT_MS = 45_000;
const MAX_RAW_BYTES = 1_000_000;
// eslint-disable-next-line no-control-regex
const HAS_CTL = /[\x00-\x1f\x7f]/;
const MSG_ID = /^<[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9.-]+>$/;
/** The one threading-id check (shape and length) `buildMessage` applies, exported so a caller can refuse early. */
export const isValidThreadId = (s: unknown): s is string => typeof s === "string" && s.length <= MAX_MSG_ID_CHARS && MSG_ID.test(s);

/** Checked BEFORE nodemailer touches the text, so an oversized input is never encoded. */
const MAX_TEXT_CHARS = 200_000;
const MAX_SUBJECT_CHARS = 500;
const MAX_RECIPIENTS = 50;
const MAX_MSG_ID_CHARS = 200;
const MAX_REFERENCES = 20;

/** Build the RFC 5322 bytes WITHOUT sending (also the Drafts payload). Throws on an invalid message. Every
 *  address passes the strict connection-config validator and is normalised (domain lower-cased, duplicates
 *  across To/Cc collapsed), and the headers are built from those same objects, so the To/Cc header and the
 *  envelope list exactly the same recipients. */
export async function buildMessage(m: OutgoingMail): Promise<{ raw: Buffer; messageId: string; recipients: string[]; from: string }> {
  if (typeof m.text !== "string" || m.text.length > MAX_TEXT_CHARS) throw new Error("text too long");
  if (typeof m.subject !== "string" || m.subject.length > MAX_SUBJECT_CHARS) throw new Error("subject too long");
  if (m.to.length + (m.cc?.length ?? 0) > MAX_RECIPIENTS) throw new Error("too many recipients");
  const from = normalizeMailAddress(m.from.address);
  if (!from) throw new Error("bad address");
  const seen = new Set<string>();
  const norm = (list: string[]) => list.flatMap((a) => {
    const n = normalizeMailAddress(a);
    if (!n) throw new Error("bad address");
    if (seen.has(n)) return [];
    seen.add(n);
    return [n];
  });
  const to = norm(m.to);
  const cc = norm(m.cc ?? []);
  const recipients = [...to, ...cc];
  if (recipients.length === 0) throw new Error("no recipients");
  if (HAS_CTL.test(m.subject) || (m.from.name !== undefined && (m.from.name.length > 100 || HAS_CTL.test(m.from.name)))) throw new Error("bad header text");
  if (m.inReplyTo !== undefined && !(m.inReplyTo.length <= MAX_MSG_ID_CHARS && MSG_ID.test(m.inReplyTo))) throw new Error("bad in-reply-to");
  if ((m.references?.length ?? 0) > MAX_REFERENCES) throw new Error("too many references");
  for (const r of m.references ?? []) if (!(r.length <= MAX_MSG_ID_CHARS && MSG_ID.test(r))) throw new Error("bad references");
  const domain = from.slice(from.lastIndexOf("@") + 1);
  const messageId = `<${randomUUID()}@${domain}>`;
  const builder = createTransport({ streamTransport: true, buffer: true, newline: "windows" });
  const info = (await builder.sendMail({
    from: { name: m.from.name ?? "", address: from },
    // Objects, not strings: an {address} is used verbatim and never re-parsed as an address list.
    to: to.map((address) => ({ name: "", address })),
    cc: cc.map((address) => ({ name: "", address })),
    subject: m.subject,
    text: m.text,
    messageId,
    inReplyTo: m.inReplyTo,
    references: m.references,
    // Nothing to fetch or read from disk, whatever a field contains.
    disableFileAccess: true,
    disableUrlAccess: true,
  })) as unknown as { message: Buffer };
  if (info.message.length > MAX_RAW_BYTES) throw new Error("message too large");
  return { raw: info.message, messageId, recipients, from };
}

/** Classify by STAGE, not by error code alone: nodemailer reports a connection lost AFTER the message was written
 *  (while waiting for the final 250) with the same ECONNECTION/ESOCKET codes as a refused connection, so the code
 *  cannot tell "never connected" from "maybe delivered". `connected` is true once the session was established; only
 *  a failure BEFORE that (DNS, refused, a TLS handshake that never completed) is a definite non-delivery. Once
 *  connected, only an explicit server answer (auth failure, a 5xx reply, an envelope refusal) is definite; every
 *  other failure is `smtp-error` = delivery unknown, which is COUNTED. */
export function classifySmtpFailure(e: unknown, connected: boolean): SmtpFailCode {
  const err = e as { code?: string; originalCode?: string; responseCode?: number };
  const code = typeof err?.code === "string" ? err.code : "";
  // nodemailer wraps a socket-level failure as ESOCKET and keeps the underlying Node/OpenSSL code separately.
  const orig = typeof err?.originalCode === "string" ? err.originalCode : "";
  if (code === "EAUTH") return "smtp-auth";
  if (code === "ETIMEDOUT" || orig === "ETIMEDOUT") return "smtp-timeout";
  if (code === "EENVELOPE" || code === "EMESSAGE" || (typeof err?.responseCode === "number" && err.responseCode >= 500)) return "smtp-rejected";
  // A certificate verification failure, or a failed STARTTLS upgrade (ETLS), happens only during a handshake, before
  // AUTH or DATA, so it is a definite non-delivery even though a STARTTLS session is already "connected" then.
  const handshake = /^(ERR_TLS_CERT|CERT_|DEPTH_ZERO|UNABLE_TO|SELF_SIGNED|HOSTNAME_MISMATCH)/;
  if (code === "ETLS" || handshake.test(code) || handshake.test(orig)) return "smtp-tls";
  // POSITIVE list of failures that can only happen before a connection exists. Independent of the log marker:
  // every other ECONNECTION/ESOCKET/ECONNRESET (a connection lost mid-session, possibly after DATA) is smtp-error.
  const PRE_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH"]);
  if (code === "EDNS" || PRE_CONNECTION.has(code) || PRE_CONNECTION.has(orig)) return "smtp-connect";  // A generic TLS-stack code is a handshake failure only while no session was established.
  if (!connected && (/^(ERR_TLS|ERR_SSL|ERR_OSSL)/.test(code) || /^(ERR_TLS|ERR_SSL|ERR_OSSL)/.test(orig))) return "smtp-tls";
  return "smtp-error";
}

/** Submit one message. Never throws; returns a classified result. */
export async function submitMail(ep: SmtpEndpoint, m: OutgoingMail): Promise<SmtpResult> {
  let built: Awaited<ReturnType<typeof buildMessage>>;
  try {
    built = await buildMessage(m);
  } catch {
    return { ok: false, code: "invalid-message" };
  }
  // The only thing taken from nodemailer's log stream is the "connection established" event (the stage marker);
  // nothing is stored or forwarded, so no server text can reach a log.
  let connected = false;
  const noop = () => undefined;
  const stageLogger = {
    level: noop, trace: noop, debug: noop, warn: noop, error: noop, fatal: noop,
    info: (entry: unknown, msg?: unknown) => {
      if ((entry as { tnx?: string } | null)?.tnx === "network" && typeof msg === "string" && msg.includes("established to")) connected = true;
    },
  };
  const transport = createTransport({
    logger: stageLogger,
    host: ep.host,
    port: ep.port,
    secure: ep.security === "tls",
    requireTLS: ep.security === "starttls",
    ignoreTLS: false,
    auth: { user: ep.user, pass: ep.password },
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true, ...(ep.trustedCa ? { ca: ep.trustedCa } : {}), ...(net.isIP(ep.host) ? {} : { servername: ep.host }) },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  // `transport.close()` does not close a connection that is mid-delivery, so a server that drip-feeds replies
  // (resetting the idle socket timeout forever) could outlive the deadline. The AbortSignal makes nodemailer fail
  // the send AND close that connection, so no further SMTP command is sent after the deadline. A message whose DATA
  // was already fully written may still be delivered (the server can accept it after we stop listening), and
  // nodemailer's graceful close may take up to 5 s to give up (`socketCloseTimeout`, default 5 s): smtp-timeout
  // therefore means DELIVERY UNKNOWN.
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; abort.abort(); }, ep.timeoutMs ?? OVERALL_TIMEOUT_MS);
  try {
    const info = (await transport.sendMail({
      envelope: { from: built.from, to: built.recipients },
      raw: built.raw,
      signal: abort.signal,
    } as never)) as { accepted?: unknown[]; rejected?: unknown[] };
    const accepted = info.accepted?.length ?? 0;
    if ((info.rejected?.length ?? 0) > 0 || accepted !== built.recipients.length) {
      return accepted > 0 ? { ok: false, code: "smtp-partial", raw: built.raw, accepted } : { ok: false, code: "smtp-rejected", raw: built.raw };
    }
    return { ok: true, messageId: built.messageId, raw: built.raw, recipients: built.recipients };
  } catch (e) {
    // After an abort the message may or may not have been accepted: delivery is UNKNOWN, which is what smtp-timeout means.
    return { ok: false, code: timedOut ? "smtp-timeout" : classifySmtpFailure(e, connected), raw: built.raw };
  } finally {
    clearTimeout(timer);
    transport.close();
  }
}
