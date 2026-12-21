/**
 * Bounded, async, READ-ONLY readers for Thunderbird's two on-disk stores (mbox, maildir): enumerate
 * messages NEWEST-FIRST under a per-call {@link Budget} (bytes scanned, messages, wall time) and read one
 * message's raw bytes with a hard size cap.
 *
 * Event-loop discipline: every read is an async positional `FileHandle.read` of a bounded chunk — no
 * sync fs, no whole-file read — so a multi-GB mbox costs bounded time per call. Files are opened "r"
 * only; Node's (libuv's) Windows open shares READ|WRITE|DELETE, so Thunderbird can still append to or
 * rename/compact the file under us (asserted by test/mail-store.mjs). Reads go through the open handle,
 * so a mid-read swap leaves us reading the old, still-consistent file; offsets from a previous call are
 * re-verified by a content hash before use.
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { openRegularFile } from "./safe-open.js";

export interface Budget {
  /** Absolute wall-clock deadline (ms epoch). */
  deadline: number;
  /** Bytes the scan may still read. */
  bytesLeft: number;
  /** Max messages the scan may enumerate. */
  maxMessages: number;
  /** Per-call cap on maildir entries stat'ed (default {@link MAX_MAILDIR_ENTRIES}). */
  maildirEntryCap?: number;
  /** Per-call memo of maildir listings (filled lazily by the scanner; never set by a caller). */
  maildirListings?: Map<string, MaildirEntry[]>;
  /** Per-call memo of each listed folder's `cur`/`new` identities (filled with the listing; re-verified after every read). */
  maildirSubIds?: Map<string, Partial<Record<"cur" | "new", { dev: bigint; ino: bigint }>>>;
}

export function newBudget(o?: Partial<{ wallMs: number; bytes: number; messages: number; maildirEntries: number }>): Budget {
  // Test seam (LOOM_TEST=1 only): a longer default wall deadline, so a test that asserts "one listing covers the folder"
  // measures the code, not the load of the host it runs on.
  const testWall = process.env.LOOM_TEST === "1" ? Number(process.env.LOOM_TEST_MAIL_WALL_MS) : NaN;
  return { deadline: Date.now() + (o?.wallMs ?? (Number.isFinite(testWall) && testWall > 0 ? testWall : 4000)), bytesLeft: o?.bytes ?? 64 * 1024 * 1024, maxMessages: o?.messages ?? 500, maildirEntryCap: o?.maildirEntries };
}

export function budgetSpent(b: Budget): boolean {
  return b.bytesLeft <= 0 || b.maxMessages <= 0 || Date.now() >= b.deadline;
}

/** One stored message: an opaque reference plus its size. */
export interface StoredMessage {
  /** Opaque id, stable while the folder is unchanged: `<locator>.<hash8>`. */
  id: string;
  size: number;
  /** maildir only: file mtime (ms). */
  mtimeMs?: number;
  /** The cursor that resumes the scan strictly AFTER this message (so a caller that stops here pages without gaps or repeats). */
  cursorAfter: string;
}

/**
 * A cursor that is not one this folder's store issued (malformed, an old positional cursor held across a restart, an mbox
 * cursor on a maildir folder or the reverse). It is REFUSED, never read as "empty and complete": a silent empty page would
 * make an agent conclude the folder ended. The caller restarts paging from the top (no cursor).
 */
export class MailCursorError extends Error {
  constructor() { super("that cursor is not valid for this folder; restart paging from the top (omit `cursor`)"); }
}

export interface ScanResult {
  messages: StoredMessage[];
  /** Pass back as `cursor` to continue further back in time; null when the folder is exhausted. */
  nextCursor: string | null;
}

export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
export const HEADER_READ_BYTES = 64 * 1024;

const CHUNK = 256 * 1024;
const OVERLAP = 512;
const DAYS = "Sun|Mon|Tue|Wed|Thu|Fri|Sat";
const MONTHS = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
const FROM_LINE = new RegExp(`^From .*\\b(?:${DAYS}) (?:${MONTHS}) [ 0-9]\\d \\d\\d:\\d\\d:\\d\\d(?: [+-]\\d{4})? \\d{4}\\s*$`);
const FROM_CANDIDATE = /(?:^|\n)(From [^\n]*)/g;
/** Bytes of look-behind a boundary check needs (`\r\n\r\n` before the From_ line). */
const LOOKBEHIND = 4;

/**
 * A From_ line only starts a new message when it is the first line of the file or follows a BLANK line (mbox
 * writers terminate every message with one). Thunderbird escapes body lines that begin with "From " as
 * ">From " (mboxo); requiring the blank line as well means an unescaped body line that merely LOOKS like a
 * separator cannot split a mail — and forge a second message with attacker-chosen headers — unless the
 * attacker also controls a preceding empty line. `idx` indexes the first char of the line in `text`.
 */
function isBoundaryLine(text: string, idx: number, abs: number): boolean {
  if (abs === 0) return true;
  if (idx < 2 || text.charCodeAt(idx - 1) !== 0x0a) return false;
  const b = text.charCodeAt(idx - 2);
  return b === 0x0a || (b === 0x0d && idx >= 3 && text.charCodeAt(idx - 3) === 0x0a);
}

function hash8(buf: Buffer): string {
  return crypto.createHash("sha1").update(buf).digest("hex").slice(0, 8);
}

async function readAt(fh: fs.FileHandle, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === len ? buf : buf.subarray(0, got);
}

/** Read-only handle on a REGULAR file (see safe-open.ts), or null when it is a link/FIFO/device/directory/missing. */
function openRead(file: string, within?: string): Promise<fs.FileHandle | null> {
  return openRegularFile(file, within);
}

// ---------------------------------------------------------------- mbox

/** Content fingerprint of the From_ line + the first bytes of the message, to detect a shifted offset. */
function mboxId(start: number, head: Buffer, size: number): string {
  // The fingerprint covers min(256, message size) bytes: a message shorter than 256 bytes must not hash into its
  // neighbour (the read side re-hashes the same span), so a short message's id carries its own length.
  const len = Math.min(256, size, head.length);
  return len >= 256 ? `${start}.${hash8(head.subarray(0, 256))}` : `${start}.${hash8(head.subarray(0, len))}.${len}`;
}

function parseMboxId(id: string): { start: number; hash: string; len: number } | null {
  const m = /^(\d{1,15})\.([0-9a-f]{8})(?:\.(\d{1,3}))?$/.exec(id);
  if (!m) return null;
  const len = m[3] === undefined ? 256 : Number(m[3]);
  return len >= 1 && len <= 256 ? { start: Number(m[1]), hash: m[2] ?? "", len } : null;
}

/** Newest-first scan: Thunderbird APPENDS, so walking backwards from the end finds recent mail first. */
export async function scanMbox(file: string, cursor: string | null, budget: Budget, wantMessages: number, within?: string): Promise<ScanResult> {
  const fh = await openRead(file, within);
  if (!fh) return { messages: [], nextCursor: null };
  try {
    const size = (await fh.stat()).size;
    // The cursor carries TWO positions: `pos` (how far back the scan has read) and `pendingEnd` (the start of the
    // last message found = the end of the next one). `"<pos>"` means both equal; `"<pos>:<pendingEnd>"` is a scan
    // that ran out of budget in the middle of one big message, so the next call continues reading backwards from
    // `pos` instead of re-reading the same bytes forever.
    let pendingEnd = size;
    let pos = size;
    if (cursor !== null) {
      const c = /^(\d{1,15})(?::(\d{1,15}))?$/.exec(cursor);
      if (!c) throw new MailCursorError();
      pos = Math.min(Number(c[1]), size);
      pendingEnd = c[2] === undefined ? pos : Math.min(Number(c[2]), size);
      if (pos > pendingEnd) pos = pendingEnd;
    }
    const out: StoredMessage[] = [];
    const startPos = pos;
    while (pos > 0 && out.length < wantMessages) {
      // GUARANTEED PROGRESS: the first chunk of a call is always read, even on an already-spent budget.
      if (budgetSpent(budget) && pos !== startPos) return { messages: out, nextCursor: pos === pendingEnd ? String(pendingEnd) : `${pos}:${pendingEnd}` };
      const lo = Math.max(0, pos - CHUNK);
      const readLo = Math.max(0, lo - LOOKBEHIND);
      const readHi = Math.min(size, pos + OVERLAP);
      const buf = await readAt(fh, readLo, readHi - readLo);
      budget.bytesLeft -= buf.length;
      const text = buf.toString("latin1");
      const starts: number[] = [];
      FROM_CANDIDATE.lastIndex = 0;
      for (let m = FROM_CANDIDATE.exec(text); m; m = FROM_CANDIDATE.exec(text)) {
        const lineIdx = m.index + (m[0].startsWith("\n") ? 1 : 0);
        const abs = readLo + lineIdx;
        if (abs < lo || abs >= pos) continue;
        if (!isBoundaryLine(text, lineIdx, abs)) continue;
        if (!FROM_LINE.test(m[1] ?? "")) continue;
        starts.push(abs);
      }
      starts.sort((a, b) => b - a);
      for (const s of starts) {
        if (out.length >= wantMessages || budget.maxMessages <= 0) break;
        if (s >= pendingEnd) continue;
        const head = await readAt(fh, s, Math.min(1024, pendingEnd - s));
        out.push({ id: mboxId(s, head, pendingEnd - s), size: pendingEnd - s, cursorAfter: String(s) });
        budget.maxMessages -= 1;
        pendingEnd = s;
      }
      if (out.length >= wantMessages || budget.maxMessages <= 0) break;
      pos = lo;
    }
    return { messages: out, nextCursor: pendingEnd > 0 && (out.length >= wantMessages || budget.maxMessages <= 0) ? String(pendingEnd) : null };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Read one mbox message's raw bytes (From_ line stripped), at most `cap` bytes. Null if the id no longer matches. */
export async function readMboxMessage(file: string, id: string, cap: number, within?: string): Promise<{ raw: Buffer; truncated: boolean } | null> {
  const parsed = parseMboxId(id);
  if (!parsed) return null;
  const fh = await openRead(file, within);
  if (!fh) return null;
  try {
    const size = (await fh.stat()).size;
    if (parsed.start >= size) return null;
    const head = await readAt(fh, parsed.start, Math.min(1024, size - parsed.start));
    if (head.length < parsed.len || hash8(head.subarray(0, parsed.len)) !== parsed.hash) return null;
    if (!FROM_LINE.test((head.toString("latin1").split("\n")[0] ?? "").replace(/\r$/, ""))) return null;
    // Read forward until the next boundary or the cap.
    const chunks: Buffer[] = [];
    let total = 0;
    let pos = parsed.start;
    let endAt = -1;
    while (pos < size && total < cap + OVERLAP) {
      // This chunk owns the line starts in [pos, pos+want); it is read with LOOKBEHIND bytes before (the blank-line
      // check) and OVERLAP bytes after (a From_ line that straddles the chunk end), so no boundary is missed or truncated.
      const want = Math.min(CHUNK, size - pos);
      const back = Math.min(LOOKBEHIND, pos);
      const buf = await readAt(fh, pos - back, Math.min(back + want + OVERLAP, size - (pos - back)));
      if (buf.length <= back) break;
      const text = buf.toString("latin1");
      FROM_CANDIDATE.lastIndex = 0;
      for (let m = FROM_CANDIDATE.exec(text); m; m = FROM_CANDIDATE.exec(text)) {
        const lineIdx = m.index + (m[0].startsWith("\n") ? 1 : 0);
        const abs = pos - back + lineIdx;
        if (abs <= parsed.start || abs < pos || abs >= pos + want) continue;
        if (!isBoundaryLine(text, lineIdx, abs)) continue;
        if (FROM_LINE.test((m[1] ?? "").replace(/\r$/, ""))) { endAt = abs; break; }
      }
      const owned = Math.min(want, buf.length - back);
      if (endAt >= 0) { chunks.push(buf.subarray(back, back + (endAt - pos))); total += endAt - pos; break; }
      chunks.push(buf.subarray(back, back + owned));
      total += owned;
      pos += owned;
    }
    let raw = Buffer.concat(chunks);
    const nl = raw.indexOf(0x0a);
    raw = nl >= 0 ? raw.subarray(nl + 1) : Buffer.alloc(0);
    const truncated = raw.length > cap;
    return { raw: truncated ? raw.subarray(0, cap) : raw, truncated };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Read just the leading bytes (headers) of one mbox message, From_ line stripped. Null if the id no longer matches. */
export async function readMboxHead(file: string, id: string, cap: number, within?: string): Promise<Buffer | null> {
  const parsed = parseMboxId(id);
  if (!parsed) return null;
  const fh = await openRead(file, within);
  if (!fh) return null;
  try {
    const size = (await fh.stat()).size;
    if (parsed.start >= size) return null;
    const buf = await readAt(fh, parsed.start, Math.min(cap + 1024, size - parsed.start));
    if (buf.length < parsed.len || hash8(buf.subarray(0, parsed.len)) !== parsed.hash) return null;
    const nl = buf.indexOf(0x0a);
    return nl >= 0 ? buf.subarray(nl + 1, nl + 1 + cap) : null;
  } finally {
    await fh.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- maildir

/** A maildir entry is a NAME only; its size / existence is checked lazily, per message actually returned. */
export interface MaildirEntry { sub: "cur" | "new"; name: string }

/** The names of one call's listing window (after its cursor), newest first, and whether more names lie beyond it. */
export interface MaildirListing { all: MaildirEntry[]; start: number; end: number; truncated: boolean }

/**
 * `<dir>/<sub>` iff it is a REAL directory (lstat: a symlink/junction is refused) whose realpath stays inside
 * `dir`'s own realpath. A planted `cur -> elsewhere` link must never make the reader follow it.
 */
async function maildirSub(dir: string, sub: "cur" | "new", realDir: string): Promise<string | null> {
  const p = path.join(dir, sub);
  // The SAME rule the listing uses (subIdentity: non-link directory whose realpath is exactly `dir/sub`), so a sub the
  // listing refuses (e.g. a differently-cased `CUR` on a case-insensitive filesystem) is refused by the read too —
  // list and read can never disagree. The `isInside` test stays as the containment statement for `realDir`.
  if (!(await subIdentity(dir, sub))) return null;
  const real = await fs.realpath(p).catch(() => null);
  if (!real || !isInside(realDir, real)) return null;
  return p;
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Most maildir NAMES one call considers after its cursor; a bigger folder continues from a cursor, never silently drops. */
export const MAX_MAILDIR_ENTRIES = 50_000;

/** Newest-first order: the greater name first (Maildir names lead with a timestamp), then `new` before `cur`. */
function cmpNewestFirst(a: MaildirEntry, b: MaildirEntry): number {
  if (a.name !== b.name) return a.name < b.name ? 1 : -1;
  return a.sub === b.sub ? 0 : a.sub < b.sub ? 1 : -1;
}

function maildirId(e: MaildirEntry): string {
  return `${e.sub}.${Buffer.from(e.name, "utf8").toString("base64url")}`;
}

/** The cursor that resumes strictly AFTER `e`: name-based, so a folder that changes between calls never skips or repeats. */
function maildirCursor(e: MaildirEntry): string {
  return `m.${maildirId(e)}`;
}

/**
 * Longest cursor either store issues. The bound is the longest maildir name: a path segment is at most 255 characters
 * (NTFS: UTF-16 units; ext4: bytes), so at most 255 x 3 = 765 UTF-8 bytes = 1020 base64url chars, plus `m.cur.` (6) = 1026.
 * (The old 400 cap rejected a long non-ASCII name's own cursor.) The agent-facing schema uses the same constant.
 */
export const MAIL_CURSOR_MAX = 1100;

/** The base64url name part of a maildir cursor (`m.cur.` = 6 chars) or id (`cur.` = 4 chars) can be at most this long — one constant, derived from {@link MAIL_CURSOR_MAX}. */
const MAIL_NAME_B64_MAX = MAIL_CURSOR_MAX - 6;
const MAILDIR_CURSOR_RE = new RegExp(`^m\\.(cur|new)\\.([A-Za-z0-9_-]{1,${MAIL_NAME_B64_MAX}})$`);
const MAILDIR_ID_RE = new RegExp(`^(cur|new)\\.([A-Za-z0-9_-]{1,${MAIL_NAME_B64_MAX}})$`);

/**
 * The folder changed identity under us: the maildir folder (or a directory above it) was renamed and replaced since the
 * call resolved it. The call is REFUSED — a swapped folder lists nothing and reads nothing.
 */
export class MailFolderChangedError extends Error {
  constructor() { super("the folder changed while it was being read; list it again"); }
}

/** Identity of one `cur`/`new` directory: what lstat saw (never followed), compared before and after it is read. */
interface SubId { dev: bigint; ino: bigint }
type SubIds = Partial<Record<"cur" | "new", SubId>>;

/**
 * `<dir>/<sub>` as a NON-link directory whose realpath is exactly `path.join(dir, sub)` (`dir` is a realpath), with the
 * identity lstat saw. Null when it is a link, not a directory, or resolves anywhere else.
 */
async function subIdentity(dir: string, sub: "cur" | "new"): Promise<SubId | null> {
  const p = path.join(dir, sub);
  const l = await fs.lstat(p, { bigint: true }).catch(() => null);
  if (!l || l.isSymbolicLink() || !l.isDirectory()) return null;
  const real = await fs.realpath(p).catch(() => null);
  if (real !== p) return null;
  return { dev: l.dev, ino: l.ino };
}

/** Same directory? (Windows lstat can report dev 0, so dev is compared only when both sides carry one.) */
function sameSub(a: SubId, b: SubId): boolean {
  return a.ino === b.ino && (a.dev === 0n || b.dev === 0n || a.dev === b.dev);
}

/**
 * Every `cur`/`new` that was read must STILL be the same non-link directory it was when it was identified. The anchor on
 * `dir` alone does not cover this: swapping `cur` for a junction leaves `realpath(dir)` untouched, and a `readdir`/`lstat`
 * through the live `dir/cur` path then reads the outside directory. Throws {@link MailFolderChangedError}.
 */
async function verifySubs(dir: string, ids: SubIds): Promise<void> {
  for (const sub of ["cur", "new"] as const) {
    const was = ids[sub];
    if (!was) continue;
    const now = await subIdentity(dir, sub);
    if (!now || !sameSub(was, now)) throw new MailFolderChangedError();
  }
}

/**
 * ANCHOR: `dir` is the realpath `resolveFolder` computed when the call began. It is only trusted while it still resolves
 * to itself: if the folder or an `.sbd` above it was renamed and a junction/symlink planted in its place, `realpath(dir)`
 * is the OUTSIDE directory and differs from `dir`. Never re-derive the containment root from the live path — that is
 * what lets one swap redefine "inside". (The optional `within` test is a string sanity check only: once `real === dir`
 * and `dir` came from resolveFolder it cannot fail, so it is not an independent layer.)
 */
async function anchoredFolder(dir: string, within?: string): Promise<boolean> {
  const real = await fs.realpath(dir).catch(() => null);
  if (real === null || real !== dir) return false;
  return within === undefined || isInside(within, real);
}

function parseMaildirCursor(cursor: string): MaildirEntry | null {
  const m = MAILDIR_CURSOR_RE.exec(cursor);
  if (!m) return null;
  return { sub: m[1] as "cur" | "new", name: Buffer.from(m[2] ?? "", "base64url").toString("utf8") };
}

/**
 * The folder's entry NAMES after `after`, newest first, listed ONCE per call (memoised on the call's {@link Budget}: a
 * search scans in batches and must not re-list the whole folder per batch). Only names are listed — no per-entry
 * stat (the old per-entry lstat of up to 100K files flooded the shared libuv pool); a message is stat'ed lazily when
 * it is actually returned. The window is capped at the budget's entry cap: when the cap cuts it, `truncated` is set so
 * the scan hands back a cursor that continues PAST the window instead of reporting the folder complete.
 */
async function listMaildir(dir: string, budget: Budget, after: MaildirEntry | null): Promise<MaildirListing> {
  const memo = (budget.maildirListings ??= new Map());
  const idMemo = (budget.maildirSubIds ??= new Map());
  let all = memo.get(dir);
  if (!all) {
    const named: MaildirEntry[] = [];
    const ids: SubIds = {};
    // `dir` itself is the fixed, resolve-time root (see anchoredFolder) — never a fresh realpath of the live path.
    for (const sub of ["cur", "new"] as const) {
      const pre = await subIdentity(dir, sub);
      if (!pre) continue;
      let dirents;
      try { dirents = await fs.readdir(path.join(dir, sub), { withFileTypes: true }); } catch { continue; }
      // The sub must be the SAME non-link directory after the readdir; otherwise the names came from somewhere else.
      const post = await subIdentity(dir, sub);
      if (!post || !sameSub(pre, post)) throw new MailFolderChangedError();
      ids[sub] = pre;
      for (const d of dirents) if (d.isFile() && !d.name.startsWith(".")) named.push({ sub, name: d.name });
    }
    named.sort(cmpNewestFirst);
    // A folder swapped while it was being listed: discard what was read (no names leave through a swapped directory).
    if (!(await anchoredFolder(dir))) throw new MailFolderChangedError();
    all = named;
    memo.set(dir, all);
    idMemo.set(dir, ids);
  }
  // first index strictly after the cursor entry (binary search over the newest-first order)
  let lo = 0, hi = all.length;
  if (after) {
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cmpNewestFirst(all[mid] as MaildirEntry, after) > 0) hi = mid; else lo = mid + 1;
    }
  }
  const cap = budget.maildirEntryCap ?? MAX_MAILDIR_ENTRIES;
  const end = Math.min(all.length, lo + cap);
  return { all, start: lo, end, truncated: all.length > end };
}

/**
 * GUARANTEED PROGRESS: a call always examines at least one entry however little budget is left, and the returned
 * cursor is null ONLY when the folder is truly exhausted (a window cut by the entry cap hands back a cursor past it).
 */
export async function scanMaildir(dir: string, cursor: string | null, budget: Budget, wantMessages: number, within?: string): Promise<ScanResult> {
  let after: MaildirEntry | null = null;
  if (cursor !== null) {
    after = parseMaildirCursor(cursor);
    if (!after) throw new MailCursorError();
  }
  if (!(await anchoredFolder(dir, within))) throw new MailFolderChangedError();
  const { all, start, end, truncated } = await listMaildir(dir, budget, after);
  const out: StoredMessage[] = [];
  // The cursor advances only over entries that were really stat'ed as files; one that vanished is not trusted as a
  // position (it is re-listed fresh next call). `lastAny` is the fallback only when EVERY examined entry was skipped, so a
  // call still always makes progress.
  let last: MaildirEntry | null = null;
  let lastAny: MaildirEntry | null = null;
  let i = start;
  for (; i < end && out.length < wantMessages; i++) {
    if (i > start && budgetSpent(budget)) break;
    const e = all[i];
    if (!e) break;
    lastAny = e;
    budget.maxMessages -= 1;
    const st = await fs.lstat(path.join(dir, e.sub, e.name)).catch(() => null);
    if (!st || !st.isFile()) continue; // vanished or replaced since the listing: skipped
    last = e;
    out.push({ id: maildirId(e), size: st.size, mtimeMs: st.mtimeMs, cursorAfter: maildirCursor(e) });
  }
  // The listing and the per-message lstat (names, sizes) went through the live `dir/cur|new` paths: the folder AND every
  // sub that was read must still be what they were when identified; otherwise drop it all (nothing is returned).
  if (!(await anchoredFolder(dir, within))) throw new MailFolderChangedError();
  await verifySubs(dir, budget.maildirSubIds?.get(dir) ?? {});
  const windowDone = i >= end;
  const pos = last ?? lastAny;
  return { messages: out, nextCursor: pos && (!windowDone || truncated) ? maildirCursor(pos) : null };
}

/** Resolve a maildir id by LISTING (exact name match) — never by joining the id's decoded name onto a path blindly. */
export async function readMaildirMessage(dir: string, id: string, cap: number, within?: string): Promise<{ raw: Buffer; truncated: boolean } | null> {
  const m = MAILDIR_ID_RE.exec(id);
  if (!m) return null;
  const name = Buffer.from(m[2] ?? "", "base64url").toString("utf8");
  // A single path segment only: no separators, drive/stream colons, NUL, or dot-segments — so the join below
  // cannot leave `<dir>/<cur|new>/` (a per-read readdir would be O(folder size) on every message).
  if (name === "" || name === "." || name === ".." || /[\\/:\0]/.test(name)) return null;
  if (!(await anchoredFolder(dir, within))) return null; // the folder (or an ancestor) was swapped since resolve time
  const realDir = dir; // fixed, resolve-time root — never re-derived from the live path
  const subDir = await maildirSub(dir, (m[1] as "cur" | "new") ?? "cur", realDir);
  if (!subDir) return null; // cur/new is a link or leaves the folder
  const file = path.join(subDir, name);
  const lst = await fs.lstat(file).catch(() => null);
  if (!lst || !lst.isFile()) return null; // a symlink/junction is not a regular file here
  const realFile = await fs.realpath(file).catch(() => null);
  if (!realFile || !isInside(realDir, realFile)) return null;
  // Open the REALPATH'd file (no link left in the path to swap), through the lstat+fstat dev/ino/nlink gate.
  // `within` = the folder's own realpath: the handle must still be inside it after the open (an ancestor swapped
  // between the containment realpath above and this open is caught here; see safe-open.ts for what that does and does not close).
  const fh = await openRead(realFile, realDir);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    const raw = await readAt(fh, 0, Math.min(st.size, cap + 1));
    const truncated = raw.length > cap;
    return { raw: truncated ? raw.subarray(0, cap) : raw, truncated };
  } finally {
    await fh.close().catch(() => {});
  }
}
