/**
 * Read-only discovery of a Thunderbird profile's mail accounts and folders, plus the ONE function that
 * turns an (account, folder path) reference into a file on disk ({@link resolveFolder}).
 *
 * Everything here is async (no sync fs on the daemon event loop) and READ-ONLY (no write API is imported).
 * The profile directory is a parameter: production resolves it with {@link findProfileDir} (human-only
 * `LOOM_THUNDERBIRD_PROFILE` override, else profiles.ini auto-detect); tests pass a fixture dir.
 *
 * @decision dd0f334b — folders are resolved by LISTING each directory and exact-matching a listed name,
 * never by joining a caller-supplied string onto a path: that defeats `..`, case/8.3/trailing-dot aliases
 * and UNC tricks structurally, and a realpath containment check backstops junction/symlink escapes.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openRegularFile } from "./safe-open.js";

export type MailStoreType = "mbox" | "maildir";

export interface MailAccountInfo {
  /** Stable identity: `<type>:<user>@<host>`; when several servers share it, ALL of them are `<…>~<serverKey>`. */
  id: string;
  type: "imap" | "pop3" | "none";
  /** Display name from prefs (`mail.server.serverN.name`), falling back to the host. */
  name: string;
  storeType: MailStoreType;
  /** Absolute server directory holding the folder files. Never exposed to the agent. */
  dir: string;
}

export interface MailFolderInfo {
  /** `/`-separated folder path under the account, built from on-disk names. */
  path: string;
  storeType: MailStoreType;
}

const PREFS_MAX_BYTES = 16 * 1024 * 1024;
const PREF_LINE_MAX = 64 * 1024;
const MAX_FOLDER_DEPTH = 8;
const MAX_FOLDERS_PER_ACCOUNT = 2000;
const NON_FOLDER_SUFFIXES = [".msf", ".dat", ".html", ".json", ".sqlite", ".tmp", ".bak", ".lock", ".sbd"];

async function readTextCapped(file: string, cap: number): Promise<string | null> {
  // Regular files only (lstat first, O_NONBLOCK): a planted FIFO/device/link at prefs.js or profiles.ini must
  // never block a threadpool thread or redirect the read — see safe-open.ts.
  const fh = await openRegularFile(file);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    if (st.size > cap) return null;
    return await fh.readFile({ encoding: "utf8" });
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

function thunderbirdBaseDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === "win32") return path.join(env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Thunderbird");
  if (platform === "darwin") return path.join(home, "Library", "Thunderbird");
  return path.join(home, ".thunderbird");
}

/** Parse a simple INI file into sections of key/value pairs (profiles.ini / installs.ini). */
export function parseIni(text: string): Array<{ section: string; values: Record<string, string> }> {
  const out: Array<{ section: string; values: Record<string, string> }> = [];
  let cur: { section: string; values: Record<string, string> } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { cur = { section: sec[1] ?? "", values: {} }; out.push(cur); continue; }
    const eq = line.indexOf("=");
    if (eq > 0 && cur) cur.values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Locate the Thunderbird profile directory. The human-only `LOOM_THUNDERBIRD_PROFILE` env override (also the
 * test seam) wins; otherwise profiles.ini / installs.ini under the platform's Thunderbird base dir.
 * Returns null when nothing usable is found. READ-ONLY.
 */
export async function findProfileDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): Promise<string | null> {
  const override = env.LOOM_THUNDERBIRD_PROFILE;
  if (override) return (await isDir(override)) ? override : null;
  const base = thunderbirdBaseDir(platform, env, home);
  const candidates: string[] = [];
  const profilesIni = await readTextCapped(path.join(base, "profiles.ini"), 1024 * 1024);
  const installsIni = await readTextCapped(path.join(base, "installs.ini"), 1024 * 1024);
  const resolveRel = (p: string, isRel: boolean) => (isRel ? path.join(base, p) : p);
  if (profilesIni) {
    const sections = parseIni(profilesIni);
    for (const s of sections) if (/^Install/i.test(s.section) && s.values.Default) candidates.push(resolveRel(s.values.Default, !path.isAbsolute(s.values.Default)));
  }
  if (installsIni) {
    for (const s of parseIni(installsIni)) if (s.values.Default) candidates.push(resolveRel(s.values.Default, !path.isAbsolute(s.values.Default)));
  }
  if (profilesIni) {
    const profiles = parseIni(profilesIni).filter((s) => /^Profile\d+$/i.test(s.section) && s.values.Path);
    const sorted = [...profiles.filter((p) => p.values.Default === "1"), ...profiles.filter((p) => p.values.Default !== "1")];
    for (const p of sorted) candidates.push(resolveRel(p.values.Path ?? "", p.values.IsRelative !== "0"));
  }
  for (const c of candidates) if (await isDir(c)) return c;
  return null;
}

async function isDir(p: string): Promise<boolean> {
  try { return (await fs.stat(p)).isDirectory(); } catch { return false; }
}

/** Parse `user_pref("name", value);` lines out of prefs.js. Values are JSON literals. */
export function parsePrefs(text: string): Map<string, string | number | boolean> {
  const prefs = new Map<string, string | number | boolean>();
  // Linear, regex-free line parse: the file holds server-influenced strings (IMAP names, paths), and the previous
  // `\s*,\s*(.*?)\s*\)\s*;\s*$` shape backtracked quadratically on a long whitespace run.
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.length > PREF_LINE_MAX) continue;
    const line = rawLine.trim();
    if (!line.startsWith("user_pref(") || !line.endsWith(";")) continue;
    const body = line.slice(0, -1).trimEnd();
    if (!body.endsWith(")")) continue;
    const inner = body.slice("user_pref(".length, -1);
    let i = 0;
    while (i < inner.length && /\s/.test(inner.charAt(i))) i++;
    if (inner.charAt(i) !== '"') continue;
    const keyStart = i;
    i++;
    while (i < inner.length && inner.charAt(i) !== '"') i += inner.charAt(i) === "\\" ? 2 : 1;
    if (i >= inner.length) continue;
    let j = i + 1;
    while (j < inner.length && /\s/.test(inner.charAt(j))) j++;
    if (inner.charAt(j) !== ",") continue;
    try {
      const key = JSON.parse(inner.slice(keyStart, i + 1)) as string;
      const val = JSON.parse(inner.slice(j + 1).trim()) as unknown;
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") prefs.set(key, val);
    } catch { /* an unparseable pref line is skipped, never fatal */ }
  }
  return prefs;
}

/** List the mail accounts (imap / pop3 / Local Folders) of a profile. READ-ONLY; never decrypts credentials. */
export async function listAccounts(profileDir: string): Promise<MailAccountInfo[]> {
  const prefsText = await readTextCapped(path.join(profileDir, "prefs.js"), PREFS_MAX_BYTES);
  if (prefsText === null) return [];
  const prefs = parsePrefs(prefsText);
  const serverKeys = new Set<string>();
  for (const [k, v] of prefs) {
    const m = /^mail\.account\.[^.]+\.server$/.exec(k);
    if (m && typeof v === "string") serverKeys.add(v);
  }
  const out: MailAccountInfo[] = [];
  const pending: Array<Omit<MailAccountInfo, "id"> & { baseId: string; sk: string }> = [];
  const profileReal = await fs.realpath(profileDir).catch(() => null);
  if (!profileReal) return [];
  for (const sk of [...serverKeys].sort()) {
    const get = (f: string) => prefs.get(`mail.server.${sk}.${f}`);
    const type = get("type");
    if (type !== "imap" && type !== "pop3" && type !== "none") continue;
    const host = String(get("hostname") ?? "");
    if (type === "none" && host.toLowerCase() === "smart mailboxes") continue; // virtual folders only
    const user = String(get("userName") ?? "");
    const rel = get("directory-rel");
    let dir: string | null = null;
    if (typeof rel === "string" && rel.startsWith("[ProfD]")) dir = path.join(profileReal, rel.slice("[ProfD]".length));
    else if (typeof get("directory") === "string") dir = String(get("directory"));
    if (!dir) continue;
    const real = await fs.realpath(dir).catch(() => null);
    if (!real || !(await isDir(real))) continue;
    const baseId = type === "none" ? `none:${host || "Local Folders"}` : `${type}:${user}@${host}`;
    const contract = String(get("storeContractID") ?? "");
    pending.push({
      baseId, sk, type, name: String(get("name") ?? (host || baseId)),
      storeType: /maildir/i.test(contract) ? "maildir" : "mbox",
      dir: real,
    });
  }
  // Ids must not depend on discovery order: when several servers share `type:user@host`, EVERY one of them is
  // keyed by its server key (`~serverN`), so adding a later duplicate can never re-point an existing allowlist
  // entry at a different account — the bare id simply stops resolving (fail closed).
  const counts = new Map<string, number>();
  for (const p of pending) counts.set(p.baseId, (counts.get(p.baseId) ?? 0) + 1);
  for (const p of pending) {
    const { baseId, sk, ...rest } = p;
    out.push({ id: (counts.get(baseId) ?? 0) > 1 ? `${baseId}~${sk}` : baseId, ...rest });
  }
  return out;
}

function isFolderFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return !NON_FOLDER_SUFFIXES.some((s) => lower.endsWith(s));
}

/** A maildir folder has REAL `cur` and `new` directories (lstat: a link there is not one, so it is never listed or resolved). */
async function isMaildirFolder(dir: string): Promise<boolean> {
  const real = async (p: string) => { const l = await fs.lstat(p).catch(() => null); return !!l && l.isDirectory() && !l.isSymbolicLink(); };
  return (await real(path.join(dir, "cur"))) && (await real(path.join(dir, "new")));
}

/** Recursively enumerate an account's folders (bounded depth/count, symlinks and junctions skipped). */
export async function listFolders(account: MailAccountInfo): Promise<MailFolderInfo[]> {
  const out: MailFolderInfo[] = [];
  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    if (depth > MAX_FOLDER_DEPTH || out.length >= MAX_FOLDERS_PER_ACCOUNT) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    // An `X.sbd` is recursed into only when the readdir entry (lstat semantics: a link is reported as a link) is a REAL
    // directory — a planted `X.sbd` junction/symlink must not list an outside directory's folder names.
    const sbdByName = new Map(entries.map((e) => [e.name, e]));
    const isRealSbd = (n: string): boolean => { const d = sbdByName.get(n); return !!d && d.isDirectory() && !d.isSymbolicLink(); };
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isSymbolicLink()) continue;
      if (out.length >= MAX_FOLDERS_PER_ACCOUNT) return;
      if (account.storeType === "mbox") {
        if (e.isFile() && isFolderFileName(e.name)) {
          const p = prefix + e.name;
          out.push({ path: p, storeType: "mbox" });
          if (isRealSbd(`${e.name}.sbd`)) await walk(path.join(dir, `${e.name}.sbd`), `${p}/`, depth + 1);
        }
      } else if (e.isDirectory() && !e.name.endsWith(".sbd")) {
        const full = path.join(dir, e.name);
        if (await isMaildirFolder(full)) {
          const p = prefix + e.name;
          out.push({ path: p, storeType: "maildir" });
          if (isRealSbd(`${e.name}.sbd`)) await walk(path.join(dir, `${e.name}.sbd`), `${p}/`, depth + 1);
        }
      }
    }
  }
  await walk(account.dir, "", 0);
  return out;
}

/** Validate a folder path's segments (no traversal shapes). Returns the segments, or null. */
export function folderPathSegments(folderPath: unknown): string[] | null {
  if (typeof folderPath !== "string" || folderPath.length === 0 || folderPath.length > 1024) return null;
  const segs = folderPath.split("/");
  for (const s of segs) {
    if (s.length === 0 || s.length > 255 || s === "." || s === "..") return null;
    if (/[\\\0:*?"<>|]/.test(s) || /[. ]$/.test(s)) return null;
  }
  return segs;
}

export interface ResolvedFolder {
  storeType: MailStoreType;
  /** mbox: the mbox file. maildir: the maildir folder directory (holding cur/ and new/). */
  target: string;
  /** The account directory's realpath: the root every open of `target` must still be inside (see safe-open.ts). */
  root: string;
}

/**
 * Resolve (account, folderPath) to a file/dir on disk. Lists each directory and exact-matches a listed
 * name; the final target must be a real (non-link) file/dir whose realpath stays inside the account's
 * own realpath'd directory. Returns null for ANY failure — the caller must not distinguish reasons.
 */
export async function resolveFolder(account: MailAccountInfo, folderPath: string): Promise<ResolvedFolder | null> {
  const segs = folderPathSegments(folderPath);
  if (!segs) return null;
  try {
    let dir = account.dir;
    for (let i = 0; i < segs.length; i++) {
      const last = i === segs.length - 1;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const want = segs[i];
      if (last) {
        const hit = entries.find((e) => e.name === want);
        if (!hit || hit.isSymbolicLink()) return null;
        const target = path.join(dir, hit.name);
        if (account.storeType === "mbox") {
          if (!hit.isFile() || !isFolderFileName(hit.name)) return null;
        } else if (!hit.isDirectory() || hit.name.endsWith(".sbd") || !(await isMaildirFolder(target))) return null;
        const real = await fs.realpath(target);
        const rel = path.relative(account.dir, real);
        if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
        return { storeType: account.storeType, target: real, root: account.dir };
      }
      const sub = entries.find((e) => e.name === `${want}.sbd`);
      if (!sub || sub.isSymbolicLink() || !sub.isDirectory()) return null;
      dir = path.join(dir, sub.name);
    }
  } catch { /* any fs failure collapses to the single refusal */ }
  return null;
}
