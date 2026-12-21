/**
 * The mail capability's service layer: every tool call reaches the disk ONLY through
 * {@link MailService.resolveAllowed}, which exact-matches the session's pinned allowlist FIRST and only
 * then resolves the folder on disk. A folder that is not allowlisted and a folder that does not exist
 * produce the identical refusal (no probing oracle).
 *
 * @decision dd0f334b — the allowlist is enforced here, server-side, per call; never trust an id, a path
 * or an account string from the agent, and never add a code path that opens a store without resolveAllowed.
 */
import type { MailAccess, MailFolderRef } from "@loom/shared";
import {
  listAccounts, resolveFolder, listFolders, folderPathSegments,
  type MailAccountInfo, type MailStoreType, type ResolvedFolder,
} from "./thunderbird.js";
import {
  scanMbox, scanMaildir, readMboxMessage, readMboxHead, readMaildirMessage, budgetSpent,
  newBudget, MAX_MESSAGE_BYTES, HEADER_READ_BYTES, MailCursorError, MailFolderChangedError, MAIL_CURSOR_MAX, type Budget,
} from "./store.js";
import {
  cleanLine, cleanBody, frameBody, UNTRUSTED_NOTICE, type ParsedHeaders,
} from "./message.js";
// Raw mail is parsed ONLY off the event loop (worker thread + per-message budget); never import parseMessage/parseHeaders here.
import { parseHeadersSafe as parseHeaders, parseMessageSafe as parseMessage } from "./parse-client.js";

export const REFUSED = "that account/folder is not available to this session";

export class MailRefusal extends Error {
  constructor(message = REFUSED) { super(message); }
}

export interface MailServiceDeps {
  /** Resolves the Thunderbird profile dir at call time (null = no profile found). */
  findProfileDir: () => Promise<string | null>;
}

export interface ListedMessage extends Pick<ParsedHeaders, "from" | "to" | "subject" | "date" | "read"> { id: string; size: number; /** The message could not be read/parsed: listed as a placeholder so paging never silently skips it. */ unreadable?: true }

export interface SearchCriteria { from?: string; to?: string; subject?: string; text?: string; since?: string; until?: string }

const LIST_MAX = 50;
const SCAN_BATCH = 25;

/**
 * One call's budget, split so the scan can never starve the per-message work (and vice versa): the same wall-clock
 * deadline, separate byte allowances. Starvation here once made a 45 x 1.7 MB mbox list as empty-and-complete.
 */
function splitBudget(): { scan: Budget; work: Budget } {
  const scan = newBudget({ bytes: 40 * 1024 * 1024 });
  const work = newBudget({ bytes: 24 * 1024 * 1024 });
  work.deadline = scan.deadline;
  return { scan, work };
}

function sameRef(a: MailFolderRef, account: string, folderPath: string): boolean {
  return a.account === account && a.path === folderPath;
}

export class MailService {
  constructor(private deps: MailServiceDeps) {}

  private async account(accountId: string): Promise<MailAccountInfo | null> {
    const dir = await this.deps.findProfileDir();
    if (!dir) return null;
    return (await listAccounts(dir)).find((a) => a.id === accountId) ?? null;
  }

  /** THE chokepoint: allowlist exact-match first, then on-disk resolution. Throws {@link MailRefusal}. */
  async resolveAllowed(access: MailAccess | null, accountId: unknown, folderPath: unknown): Promise<ResolvedFolder> {
    if (!access || typeof accountId !== "string" || typeof folderPath !== "string") throw new MailRefusal();
    if (!access.folders.some((f) => sameRef(f, accountId, folderPath))) throw new MailRefusal();
    if (!folderPathSegments(folderPath)) throw new MailRefusal();
    const acct = await this.account(accountId);
    const resolved = acct ? await resolveFolder(acct, folderPath) : null;
    if (!resolved) throw new MailRefusal();
    return resolved;
  }

  /** Only the allowlisted folders that currently exist on disk. */
  async listAllowedFolders(access: MailAccess | null): Promise<Array<{ account: string; accountName: string; folder: string; storeType: MailStoreType }>> {
    if (!access) return [];
    const out: Array<{ account: string; accountName: string; folder: string; storeType: MailStoreType }> = [];
    for (const ref of access.folders) {
      try {
        const r = await this.resolveAllowed(access, ref.account, ref.path);
        const acct = await this.account(ref.account);
        out.push({ account: ref.account, accountName: cleanLine(acct?.name ?? "", 100), folder: ref.path, storeType: r.storeType });
      } catch { /* an allowlisted folder that no longer exists is simply not listed */ }
    }
    return out;
  }

  private async scan(r: ResolvedFolder, cursor: string | null, budget: Budget, want: number) {
    try {
      return await (r.storeType === "mbox" ? scanMbox(r.target, cursor, budget, want, r.root) : scanMaildir(r.target, cursor, budget, want, r.root));
    } catch (e) {
      // A cursor this folder's store did not issue is a clear error to the agent, never an empty-and-complete page.
      if (e instanceof MailCursorError || e instanceof MailFolderChangedError) throw new MailRefusal(e.message);
      throw e;
    }
  }

  private async head(r: ResolvedFolder, id: string, budget: Budget): Promise<Buffer | null> {
    let buf: Buffer | null;
    if (r.storeType === "mbox") buf = await readMboxHead(r.target, id, HEADER_READ_BYTES, r.root);
    else buf = (await readMaildirMessage(r.target, id, HEADER_READ_BYTES, r.root))?.raw ?? null;
    if (buf) budget.bytesLeft -= buf.length;
    return buf;
  }

  async list(access: MailAccess | null, accountId: unknown, folderPath: unknown, limit: unknown, cursor: unknown) {
    const r = await this.resolveAllowed(access, accountId, folderPath);
    const want = Math.max(1, Math.min(LIST_MAX, typeof limit === "number" ? Math.floor(limit) : 20));
    const { scan, work } = splitBudget();
    let cur: string | null = typeof cursor === "string" ? cursor : null;
    const messages: ListedMessage[] = [];
    let nextCursor: string | null = null;
    let examined = 0;
    // GUARANTEED PROGRESS: every pass examines whole batches (>= 1 message), an unreadable message becomes a
    // placeholder entry (never a gap), and `nextCursor` is null ONLY when the scan reports the folder exhausted.
    while (messages.length < want) {
      const batch = await this.scan(r, cur, scan, Math.min(SCAN_BATCH, want - messages.length));
      if (batch.messages.length === 0) { nextCursor = batch.nextCursor; break; } // exhausted, or budget spent inside one huge message (the cursor carries the scan position)
      const batchCursor = cur;
      let cutAt = -1;
      for (let i = 0; i < batch.messages.length; i++) {
        const m = batch.messages[i];
        if (!m) break;
        // The deadline is checked per MESSAGE (after the first one of the call — guaranteed progress), not per batch:
        // a batch of 25 hostile messages could otherwise hold the serialised parse queue for 25 budgets. Resume at the
        // first unexamined message, like search does.
        if (examined > 0 && budgetSpent(work)) { cutAt = i; break; }
        examined += 1;
        const h = await this.head(r, m.id, work);
        if (!h) { messages.push({ id: m.id, size: m.size, from: [], to: [], subject: "(unreadable)", date: "", read: null, unreadable: true }); continue; }
        const p = await parseHeaders(h);
        if (p.deleted) continue;
        messages.push({ id: m.id, size: m.size, from: p.from, to: p.to, subject: p.subject, date: p.date, read: p.read, ...(p.unreadable ? { unreadable: true as const } : {}) });
      }
      if (cutAt >= 0) {
        const prev = batch.messages[cutAt - 1];
        nextCursor = cutAt === 0 || !prev ? batchCursor : prev.cursorAfter;
        break;
      }
      nextCursor = batch.nextCursor; // every message of the batch was examined, so the scan's own cursor is the exact resume point
      if (nextCursor === null || budgetSpent(scan) || budgetSpent(work)) break;
      cur = nextCursor;
    }
    // Subject/from/to are third-party text too: every result set carries the same untrusted-data notice mail_read does.
    return { untrusted: true, notice: UNTRUSTED_NOTICE, messages, nextCursor };
  }

  async search(access: MailAccess | null, accountId: unknown, folderPath: unknown, crit: SearchCriteria, limit: unknown, cursor: unknown) {
    const r = await this.resolveAllowed(access, accountId, folderPath);
    const want = Math.max(1, Math.min(LIST_MAX, typeof limit === "number" ? Math.floor(limit) : 20));
    const { scan: scanBudget, work: budget } = splitBudget();
    const needle = (s?: string) => (typeof s === "string" && s.trim() ? s.trim().toLowerCase() : null);
    const nFrom = needle(crit.from), nTo = needle(crit.to), nSubj = needle(crit.subject), nText = needle(crit.text);
    const since = crit.since ? Date.parse(crit.since) : NaN;
    const until = crit.until ? Date.parse(crit.until) : NaN;
    const matches: ListedMessage[] = [];
    let cur: string | null = typeof cursor === "string" ? cursor : null;
    let exhausted = false;
    let scannedCount = 0;
    // GUARANTEED PROGRESS: the first batch of a call is always scanned and its first message always examined (an
    // already-spent budget must never hand the caller back its own cursor); `complete` is true ONLY when the scan
    // reports the folder exhausted, and every incomplete result carries a cursor that continues the scan.
    outer: while (scannedCount === 0 || (matches.length < want && !budgetSpent(budget) && !budgetSpent(scanBudget))) {
      const batch = await this.scan(r, cur, scanBudget, 25);
      if (batch.messages.length === 0) { exhausted = batch.nextCursor === null; cur = batch.nextCursor; break; }
      const batchCursor = cur;
      for (let i = 0; i < batch.messages.length; i++) {
        const m = batch.messages[i];
        if (!m) break;
        if (scannedCount > 0 && (matches.length >= want || budgetSpent(budget))) {
          // Stopped mid-batch: resume AT the first unexamined message so nothing is repeated or skipped.
          const prev = batch.messages[i - 1];
          cur = i === 0 || !prev ? batchCursor : prev.cursorAfter;
          break outer;
        }
        scannedCount += 1;
        const h = await this.head(r, m.id, budget);
        if (!h) continue;
        const p = await parseHeaders(h);
        if (p.deleted) continue;
        const hay = (list: Array<{ name: string; address: string }>) => list.map((a) => `${a.name} ${a.address}`).join(" ").toLowerCase();
        if (nFrom && !hay(p.from).includes(nFrom)) continue;
        if (nTo && !`${hay(p.to)} ${hay(p.cc)}`.includes(nTo)) continue;
        if (nSubj && !p.subject.toLowerCase().includes(nSubj)) continue;
        const t = p.date ? Date.parse(p.date) : NaN;
        if (!Number.isNaN(since) && !(t >= since)) continue;
        if (!Number.isNaN(until) && !(t <= until)) continue;
        if (nText) {
          const full = r.storeType === "mbox" ? await readMboxMessage(r.target, m.id, 256 * 1024, r.root) : await readMaildirMessage(r.target, m.id, 256 * 1024, r.root);
          if (!full) continue;
          budget.bytesLeft -= full.raw.length;
          const body = (await parseMessage(full.raw)).bodyText.toLowerCase();
          if (!body.includes(nText) && !p.subject.toLowerCase().includes(nText)) continue;
        }
        matches.push({ id: m.id, size: m.size, from: p.from, to: p.to, subject: p.subject, date: p.date, read: p.read });
      }
      cur = batch.nextCursor;
      if (cur === null) { exhausted = true; break; }
    }
    // `cur` is always the exact resume point: after a fully examined batch it is the scan's own cursor, after a batch
    // cut short it is the `cursorAfter` of the last message examined (mbox: that message's start offset; maildir:
    // its name-based cursor). `exhausted` is true only when the scan itself said there is nothing older.
    return { untrusted: true, notice: UNTRUSTED_NOTICE, matches, scannedCount, complete: exhausted, nextCursor: exhausted ? null : cur };
  }

  async read(access: MailAccess | null, accountId: unknown, folderPath: unknown, id: unknown, maxChars: unknown) {
    const r = await this.resolveAllowed(access, accountId, folderPath);
    if (typeof id !== "string" || id.length > MAIL_CURSOR_MAX) throw new MailRefusal("no such message");
    const full = r.storeType === "mbox" ? await readMboxMessage(r.target, id, MAX_MESSAGE_BYTES, r.root) : await readMaildirMessage(r.target, id, MAX_MESSAGE_BYTES, r.root);
    if (!full) throw new MailRefusal("no such message (the folder may have changed; list it again)");
    const p = await parseMessage(full.raw);
    // Deleted (X-Mozilla-Status 0x0008) messages are hidden from list/search, so they are not readable by id either.
    if (p.deleted) throw new MailRefusal("no such message (the folder may have changed; list it again)");
    const cap = Math.max(500, Math.min(50_000, typeof maxChars === "number" ? Math.floor(maxChars) : 20_000));
    const body = cleanBody(p.bodyText, cap);
    return {
      untrusted: true,
      notice: UNTRUSTED_NOTICE,
      id, account: accountId, folder: folderPath,
      from: p.from, to: p.to, cc: p.cc, subject: p.subject, date: p.date, messageId: p.messageId, read: p.read,
      attachments: p.attachments,
      attachmentsNote: p.attachments.length ? "Attachment contents are never returned." : undefined,
      bodyTruncated: body.truncated || full.truncated,
      body: frameBody(body.text),
    };
  }

  /** For the human-only folder picker (never reachable from an agent session): accounts + all folders. */
  async describeProfile(): Promise<{ profileFound: boolean; accounts: Array<{ id: string; name: string; type: string; storeType: MailStoreType; folders: string[] }> }> {
    const dir = await this.deps.findProfileDir();
    if (!dir) return { profileFound: false, accounts: [] };
    const accounts = await listAccounts(dir);
    const out = [];
    for (const a of accounts) {
      out.push({ id: a.id, name: a.name, type: a.type, storeType: a.storeType, folders: (await listFolders(a)).map((f) => f.path) });
    }
    return { profileFound: true, accounts: out };
  }
}
