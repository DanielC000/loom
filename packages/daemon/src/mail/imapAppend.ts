/**
 * A minimal APPEND-only IMAP client (card 20eee6b2): connect over implicit TLS, LOGIN, find the Sent/Drafts
 * folder, APPEND one message, LOGOUT. Nothing else — no SELECT, FETCH, SEARCH, STORE or EXPUNGE, so it can
 * add a message and can neither read nor change existing mail. Every server response is untrusted input:
 * lines, literals, total bytes, untagged-response count and wall time are all bounded, parsing is strict, and
 * any violation closes the socket and returns a classified code (never server text).
 *
 * @decision 20eee6b2 — keep this APPEND-only and TLS-only (implicit TLS, verification always on); if it needs
 * another verb or grows past ~250 lines, stop and reconsider the dependency choice instead of extending it.
 */
import net from "node:net";
import tls from "node:tls";
import { MAIL_FOLDER_NAME_MAX } from "../connections/mailConfig.js";

export type ImapFailCode = "imap-connect" | "imap-tls" | "imap-auth" | "imap-no-folder" | "imap-append-refused" | "imap-protocol" | "imap-timeout" | "imap-limit" | "imap-unsupported";
/** Success carries only the ROLE appended to: a folder name came from the server and is never echoed. */
export type ImapAppendResult = { ok: true; role: "sent" | "drafts" } | { ok: false; code: ImapFailCode };

export interface ImapAppendOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  role: "sent" | "drafts";
  /** An explicit mailbox name; when unset the folder is discovered (SPECIAL-USE attribute, then common names). */
  folder?: string;
  message: Buffer;
  /** TEST SEAM: an extra PEM trust anchor. Verification stays on. */
  trustedCa?: string | Buffer;
  /** Whole-call wall-clock bound (default 30s). */
  deadlineMs?: number;
  /** Bound on TCP+TLS establishment (default 10s). */
  connectTimeoutMs?: number;
}

const LIMITS = { line: 8192, total: 262_144, untagged: 1000, literal: 4096, message: 2_000_000 } as const;
const COMMON_NAMES: Record<"sent" | "drafts", string[]> = {
  sent: ["sent", "sent items", "sent mail", "sent messages", "gesendet", "gesendete objekte"],
  drafts: ["drafts", "draft", "entwürfe", "entwuerfe"],
};
const SPECIAL_USE = { sent: "\\sent", drafts: "\\drafts" } as const;

class ImapFail extends Error {
  constructor(readonly code: ImapFailCode) { super(code); }
}

const ascii = (s: string) => /^[\x20-\x7e]*$/.test(s);
/** Printable ASCII, non-empty, bounded: the single gate for an explicit AND a server-discovered folder name. */
const validFolderName = (s: string) => s.length > 0 && s.length <= MAIL_FOLDER_NAME_MAX && ascii(s);
/** An IMAP quoted string. It cannot be asked to carry a control character or a non-ASCII byte: those throw. */
const quote = (s: string) => {
  if (!ascii(s)) throw new ImapFail("imap-unsupported");
  return `"${s.replace(/[\\"]/g, "\\$&")}"`;
};

class Wire {
  private buf = Buffer.alloc(0);
  private total = 0;
  private err: ImapFail | null = null;
  private wake: (() => void) | null = null;
  constructor(readonly sock: tls.TLSSocket) {
    sock.on("data", (d: Buffer) => {
      this.total += d.length;
      if (this.total > LIMITS.total) return this.fail("imap-limit");
      this.buf = Buffer.concat([this.buf, d]);
      this.wake?.();
    });
    sock.on("error", () => this.fail("imap-connect"));
    sock.on("close", () => this.fail("imap-protocol"));
  }
  fail(code: ImapFailCode): void {
    this.err ??= new ImapFail(code);
    this.sock.destroy();
    this.wake?.();
  }
  private async until<T>(get: () => T | undefined): Promise<T> {
    for (;;) {
      if (this.err) throw this.err;
      const v = get();
      if (v !== undefined) return v;
      await new Promise<void>((r) => { this.wake = r; });
      this.wake = null;
    }
  }
  private rawLine(): Promise<string> {
    return this.until(() => {
      const i = this.buf.indexOf("\r\n");
      if (i < 0 || i > LIMITS.line) {
        if (this.buf.length > LIMITS.line) throw new ImapFail("imap-limit");
        return undefined;
      }
      const s = this.buf.subarray(0, i).toString("latin1");
      this.buf = this.buf.subarray(i + 2);
      return s;
    });
  }
  /** One logical response line; a server literal `{n}` is inlined (bounded) as a JSON-quoted string. */
  async response(): Promise<string> {
    let line = await this.rawLine();
    for (let literals = 0; ; literals++) {
      const m = /\{(\d{1,15})\}$/.exec(line); // any width, so a huge announced size is refused rather than ignored
      if (!m) return line;
      const n = Number(m[1]);
      if (n > LIMITS.literal || literals >= 8) throw new ImapFail("imap-limit");
      const bytes = await this.until(() => (this.buf.length >= n ? this.buf.subarray(0, n) : undefined));
      const text = bytes.toString("latin1");
      this.buf = this.buf.subarray(n);
      // A literal carrying a control byte must never be rewritten into a printable look-alike (JSON escaping turns
      // `A<LF>B` into `A\nB`, which the quoted-string reader would read back as `AnB`). It is inlined as a marker
      // no LIST row pattern accepts, so the row is dropped.
      // eslint-disable-next-line no-control-regex
      const inlined = /[\x00-\x1f\x7f]/.test(text) ? "{!}" : JSON.stringify(text);
      line = line.slice(0, m.index) + inlined + (await this.rawLine());
    }
  }
  /** Run one command (optionally followed by one synchronising literal); returns the tagged status + untagged lines. */
  async cmd(tag: string, text: string, literal?: Buffer): Promise<{ status: "OK" | "NO" | "BAD"; untagged: string[] }> {
    this.sock.write(`${tag} ${text}\r\n`);
    let pending = literal;
    const untagged: string[] = [];
    for (;;) {
      const l = await this.response();
      if (l.startsWith(`${tag} `)) {
        const st = l.slice(tag.length + 1).split(" ", 1)[0];
        // A tagged OK while the literal was never requested (no `+`) means the server "completed" an APPEND it
        // never received: never a success. A tagged NO/BAD is a legitimate early refusal.
        if (st === "OK" && pending !== undefined) throw new ImapFail("imap-protocol");
        return { status: st === "OK" ? "OK" : st === "NO" ? "NO" : "BAD", untagged };
      }
      if (l.startsWith("+") && pending) {
        this.sock.write(Buffer.concat([pending, Buffer.from("\r\n")]));
        pending = undefined;
      } else if (l.startsWith("* ")) {
        if (untagged.push(l) > LIMITS.untagged) throw new ImapFail("imap-limit");
      } else {
        throw new ImapFail("imap-protocol");
      }
    }
  }
}

/** Pick the mailbox for `role` from `LIST` untagged lines: the SPECIAL-USE attribute first, then common names. */
function pickFolder(untagged: string[], role: "sent" | "drafts"): string | undefined {
  const rows: { attrs: string[]; name: string }[] = [];
  for (const l of untagged) {
    const m = /^\* LIST \(([^)]*)\) (?:NIL|"(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|[^\s"{}()]+)$/.exec(l);
    if (!m) continue;
    const raw = m[2]!;
    const name = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
    rows.push({ attrs: m[1]!.toLowerCase().split(/\s+/), name });
  }
  const bySpecial = rows.find((r) => r.attrs.includes(SPECIAL_USE[role]) && !r.attrs.includes("\\noselect"));
  const chosen = bySpecial ?? rows.find((r) => !r.attrs.includes("\\noselect") && COMMON_NAMES[role].includes(r.name.split(/[/.]/).pop()!.toLowerCase()));
  // A name the SERVER chose goes back onto the wire, so it is gated exactly like one a human typed.
  return chosen && validFolderName(chosen.name) ? chosen.name : undefined;
}

/** The socket is created HERE and handed back through `hold` synchronously, so the caller can destroy it no
 *  matter how (or whether) this promise settles — a peer that never completes the handshake must not own it. */
function connect(o: ImapAppendOptions, hold: { s?: tls.TLSSocket }): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({
      host: o.host, port: o.port, minVersion: "TLSv1.2", rejectUnauthorized: true,
      ...(net.isIP(o.host) ? {} : { servername: o.host }), ...(o.trustedCa ? { ca: o.trustedCa } : {}),
    });
    hold.s = s;
    s.once("secureConnect", () => resolve(s));
    s.once("close", () => reject(new ImapFail("imap-connect"))); // a destroy before the handshake ends must settle us too
    s.once("error", (e: NodeJS.ErrnoException) => reject(new ImapFail(/^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO|SELF_SIGNED|ERR_OSSL)/.test(e.code ?? "") ? "imap-tls" : "imap-connect")));
  });
}

/**
 * Append `message` to the account's Sent or Drafts folder. Never throws; never returns server text or a folder
 * name (only the ROLE it appended to). Time bounds: a peer that never completes the handshake costs at most
 * `connectTimeoutMs` (default 10s), and the whole call at most `deadlineMs` (default 30s); the socket is destroyed
 * on every exit path.
 */
export async function imapAppend(o: ImapAppendOptions): Promise<ImapAppendResult> {
  if (o.message.length > LIMITS.message) return { ok: false, code: "imap-limit" };
  // A quoted string is 7-bit; non-ASCII credentials/folder names would need literals or modified UTF-7.
  if (!ascii(o.user) || !ascii(o.password) || (o.folder !== undefined && !validFolderName(o.folder))) return { ok: false, code: "imap-unsupported" };
  const hold: { s?: tls.TLSSocket } = {};
  let wire: Wire | undefined;
  let timedOut = false;
  const expire = () => { timedOut = true; hold.s?.destroy(); wire?.fail("imap-timeout"); };
  const overall = setTimeout(expire, o.deadlineMs ?? 30_000);
  const connectTimer = setTimeout(expire, o.connectTimeoutMs ?? 10_000);
  try {
    wire = new Wire(await connect(o, hold));
    clearTimeout(connectTimer);
    const w = wire;
    if (!/^\* (OK|PREAUTH)\b/.test(await w.response())) throw new ImapFail("imap-protocol");
    if ((await w.cmd("a1", `LOGIN ${quote(o.user)} ${quote(o.password)}`)).status !== "OK") throw new ImapFail("imap-auth");
    let folder = o.folder;
    if (!folder) {
      const list = await w.cmd("a2", 'LIST "" "*"');
      if (list.status !== "OK") throw new ImapFail("imap-protocol");
      folder = pickFolder(list.untagged, o.role);
      if (!folder) throw new ImapFail("imap-no-folder");
    }
    const flags = o.role === "drafts" ? "\\Draft \\Seen" : "\\Seen";
    if ((await w.cmd("a3", `APPEND ${quote(folder)} (${flags}) {${o.message.length}}`, o.message)).status !== "OK") throw new ImapFail("imap-append-refused");
    await w.cmd("a4", "LOGOUT").catch(() => undefined);
    return { ok: true, role: o.role };
  } catch (e) {
    return { ok: false, code: timedOut ? "imap-timeout" : e instanceof ImapFail ? e.code : "imap-protocol" };
  } finally {
    clearTimeout(overall);
    clearTimeout(connectTimer);
    hold.s?.destroy();
  }
}
