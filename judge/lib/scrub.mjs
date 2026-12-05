// Removes the host's home directory from text a judge writer emits to a committed log: every spelling the path takes in judge output.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DRIVE_HOME = /^([A-Za-z]):[\\/]+Users[\\/]+([^\\/]+)$/;
const WSL_PROFILE = /^\/mnt\/([a-z])\/Users\/([^/]+)$/;
// no path separator, no variable marker, and no control or U+FFFD character (a mis-decoded name must never be taken for a real one)
const SAFE_NAME = /^[^\\/:*?"<>|%\u0000-\u001f\u007f-\u009f�]+$/;

let wslHost;
/** True inside WSL, where the Windows user (whose profile `/mnt/c/Users/<name>` and `C:\Users\<name>` paths name) differs from the Linux one. */
export const isWsl = () => (wslHost ??= process.platform === "linux" && (Boolean(process.env.WSL_DISTRO_NAME) || fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop")));

// `/u` makes cmd.exe write UTF-16LE whatever the console code page, so a non-ASCII name survives the pipe.
export const CMD_ARGS = ["/d", "/u", "/c", "echo %USERNAME%&echo %USERPROFILE%"];

/** UTF-16LE text, or "" for bytes that are not: an even length ending in a CR LF code-unit pair, which OEM or UTF-8 text never does. */
export function decodeCmdOutput(buf) {
  const crlf = [0x0d, 0x00, 0x0a, 0x00];
  const ok = buf.length % 2 === 0 && buf.length >= 4 && crlf.every((b, i) => buf[buf.length - 4 + i] === b);
  return ok ? buf.toString("utf16le").replace(/^﻿/, "") : "";
}

export const askWindows = (spawn = spawnSync) => {
  const r = spawn("cmd.exe", CMD_ARGS, { timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  return r.status === 0 && Buffer.isBuffer(r.stdout) ? decodeCmdOutput(r.stdout) : "";
};

/**
 * The Windows user names and profile drive of a WSL host: from Windows itself (`cmd.exe` via interop), then a WSLENV-passed USERPROFILE, then the
 * explicit `JUDGE_SCRUB_EXTRA_USERS` list (comma separated). An empty `names` means nothing could be derived.
 */
export function wslWindowsIdentity({ run = askWindows, env = process.env } = {}) {
  const names = new Set();
  let drive = "C";
  const add = (n) => { const v = n?.trim(); if (v && SAFE_NAME.test(v)) names.add(v); };
  const [userName, profile] = run().split(/\r?\n/).map((l) => l.trim());
  add(userName);
  for (const p of [profile, env.USERPROFILE]) {
    const m = DRIVE_HOME.exec(p ?? "");
    const w = WSL_PROFILE.exec(p ?? "");
    if (m) { drive = m[1]; add(m[2]); } else if (w) { drive = w[1].toUpperCase(); add(w[2]); }
  }
  for (const n of (env.JUDGE_SCRUB_EXTRA_USERS ?? "").split(",")) add(n);
  return { names: [...names], drive };
}

const LINUX_HOME = /^\/[^\0-\x1f\x7f-\x9f�]*[^\0-\x1f\x7f-\x9f�/]$/;
export const WSL_ARGS = ["-e", "sh", "-c", "id -un; echo $HOME"];

/** The WSL user's output as text: UTF-8 from the Linux side, UTF-16LE when wsl.exe frames it (NULs present). */
export function decodeWslOutput(buf) {
  return (buf.includes(0) ? buf.toString("utf16le") : buf.toString("utf8")).replace(/^﻿/, "");
}

/**
 * The default WSL distro's user and home, asked from Windows. stderr is dropped because wsl.exe's UTF-16 warnings carry the Windows profile path.
 * `state`: "absent" (no wsl.exe: skipped silently), "failed" (present, nothing usable came back) or "ok".
 * Windows ships an inbox `wsl.exe` stub even without WSL installed; it exits non-zero with a localized message, and no exit-code or message shape of it
 * is verified here, so it reads as "failed" and every /home/ mention draws a SCRUB-WARNING. On such a host set `JUDGE_WSL_EXE` to a name that does not
 * exist (e.g. `none` on Windows, an absolute path elsewhere: a PATH search can end in EACCES instead): the spawn then fails with ENOENT, which is "absent".
 */
export function askWsl(spawn = spawnSync, exe = "wsl.exe") {
  const r = spawn(exe, WSL_ARGS, { timeout: 15000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  if (r.error?.code === "ENOENT") return { state: "absent", homes: [] };
  const [user, home] = r.status === 0 && Buffer.isBuffer(r.stdout) ? decodeWslOutput(r.stdout).split(/\r?\n/).map((l) => l.trim()) : [];
  const homes = new Set();
  if (user && SAFE_NAME.test(user)) homes.add(`/home/${user}`);
  if (home && LINUX_HOME.test(home)) homes.add(home);
  return { state: homes.size ? "ok" : "failed", homes: [...homes] };
}

/** The default query: `wsl.exe` on win32, or the executable `JUDGE_WSL_EXE` names (the selftests' seam); nothing elsewhere. */
const askOnWindows = (env) => {
  const exe = env.JUDGE_WSL_EXE ?? (process.platform === "win32" ? "wsl.exe" : null);
  return exe ? () => askWsl(spawnSync, exe) : () => ({ state: "absent", homes: [] });
};

/**
 * A refusal message when `JUDGE_SCRUB_EXTRA_HOMES` holds a value Git Bash's MSYS layer has already rewritten (a drive path such as `C:/Program Files/Git/home/u`, or a
 * backslash form, where a POSIX home was meant): such a value scrubs nothing, silently. Otherwise null.
 */
export function mangledExtraHomes(env = process.env) {
  const bad = (env.JUDGE_SCRUB_EXTRA_HOMES ?? "").split(",").map((h) => h.trim()).filter((h) => /^[A-Za-z]:[\\/]/.test(h) || /\\home\\/i.test(h));
  return bad.length ? `JUDGE_SCRUB_EXTRA_HOMES holds ${bad.length} Windows-style path(s), not shown: Git Bash rewrote a /home/... value before node read it, so it would scrub nothing. Set MSYS2_ENV_CONV_EXCL=JUDGE_SCRUB_EXTRA_HOMES in the same command, or run from PowerShell.` : null;
}

/** The WSL user's home paths: queried (on win32, when `derive`) plus the explicit `JUDGE_SCRUB_EXTRA_HOMES` list (comma separated absolute paths). */
export function linuxHomes({ derive = false, env = process.env, run = askOnWindows(env) } = {}) {
  const asked = derive ? run() : { state: "deferred", homes: [] };
  const extra = (env.JUDGE_SCRUB_EXTRA_HOMES ?? "").split(",").map((h) => h.trim()).filter((h) => LINUX_HOME.test(h));
  return { state: asked.state, homes: [...new Set([...asked.homes, ...extra])] };
}

const HOST_NAME = /^[a-z0-9_]([a-z0-9._-]*[a-z0-9_])?$/i;
const NUMERIC_NOT_IP = /^[0-9.]+$/;
const HEX_PREFIXED = /^0x/i;
/** An IP address or a host name; an all-numeric token that is no IP (`192.0.2.999`, `1.2.3`: a top-level domain is never numeric) or a `0x` one is neither. */
export const isHost = (h) => h.length <= 253 && (net.isIP(h) !== 0 || (!NUMERIC_NOT_IP.test(h) && !HEX_PREFIXED.test(h) && HOST_NAME.test(h)));
const hostEntries = (env) => (env.JUDGE_SCRUB_EXTRA_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);

/**
 * The addresses and names of other machines a log must not name: the explicit `JUDGE_SCRUB_EXTRA_HOSTS` list (comma separated IPv4, IPv6 or host names).
 * `gated-run --remote`, `scrub-log --remote` and `collect --remote` fill it from `ssh -G`, so the laptop's address is never written into a file of this public repo.
 * A bare private-range address pattern was rejected on purpose: committed scenario fixtures and run logs hold 25 such literals, and a refusal ends a whole gated-run leg.
 * An IPv6 address matches only in the spelling it was given: its compressed and expanded forms are not normalised into each other.
 */
export function extraHosts(env = process.env) {
  return [...new Set(hostEntries(env).filter(isHost).map((h) => h.toLowerCase()))];
}

/** A refusal message when `JUDGE_SCRUB_EXTRA_HOSTS` holds an entry that is not an IP address or host name (space separated, `;`): it would scrub nothing, silently. Otherwise null. */
export function mangledExtraHosts(env = process.env) {
  const bad = hostEntries(env).filter((h) => !isHost(h));
  return bad.length ? `JUDGE_SCRUB_EXTRA_HOSTS holds ${bad.length} entr${bad.length === 1 ? "y" : "ies"} that ${bad.length === 1 ? "is" : "are"} not an IP address or host name, not shown (a comma separated list is expected): it would scrub nothing.` : null;
}

const hostSource = (h) => {
  const e = escapeRe(h);
  if (net.isIPv4(h)) return `(?<![0-9])(?<![0-9]\\.)${e}(?![0-9])(?!\\.[0-9])`;
  if (net.isIPv6(h)) return `(?<![0-9a-f:])${e}(?![0-9a-f:])`;
  return `(?<![\\w-])${e}(?![\\w-]|\\.\\w)`;
};

/**
 * A whole-token, case-insensitive match of any of `hosts`; null for none. An IPv4 address is bounded by digits and dots only (`192.0.2.7` is not found inside
 * `192.0.2.70` but is inside `kh_192.0.2.7`), an IPv6 one by hex digits and colons, a name by word characters and hyphens (`box` is not found inside `boxes`).
 */
export const hostRegex = (hosts, global = false) => (hosts.length ? new RegExp(hosts.map(hostSource).join("|"), global ? "gi" : "i") : null);

const bareNameEntries = (env) => (env.JUDGE_SCRUB_BARE_NAMES ?? "").split(",").map((n) => n.trim()).filter(Boolean);
/** A user name worth matching as a word: three or more characters, no list separator, space or path character, and not only the letters a-f (it would match inside every hex sha). */
export const isBareName = (n) => typeof n === "string" && n.length >= 3 && n.length <= 64 && SAFE_NAME.test(n) && !/[\s,;]/.test(n) && !/^[a-f]+$/i.test(n);

/**
 * The user names of other machines a log must not name: the explicit `JUDGE_SCRUB_BARE_NAMES` list (comma separated). `gated-run --remote`, `scrub-log --remote` and
 * `collect --remote` fill it from the host's own `id -un`, so its user name (a common first name) is never written into a file of this public repo.
 */
export const extraBareNames = (env = process.env) => [...new Set(bareNameEntries(env).filter(isBareName).map((n) => n.toLowerCase()))];

/** A refusal message when `JUDGE_SCRUB_BARE_NAMES` holds an entry that is not a usable name (space separated, `;`, under three characters, only the letters a-f): it would scrub nothing, silently. Otherwise null. */
export function mangledBareNames(env = process.env) {
  const bad = bareNameEntries(env).filter((n) => !isBareName(n));
  return bad.length ? `JUDGE_SCRUB_BARE_NAMES holds ${bad.length} entr${bad.length === 1 ? "y" : "ies"} that ${bad.length === 1 ? "is" : "are"} not a usable user name, not shown (a comma separated list of names of three or more characters, not made only of the letters a-f, is expected): it would scrub nothing.` : null;
}

// A name is a whole word when no letter touches it: digits may (a collapsed `ls -l` column glues the owner to its link count).
const wholeName = (n) => `(?<![A-Za-z])${escapeRe(n)}(?![A-Za-z])`;
/** A case-insensitive whole-word match of any of `names`; null for none. */
export const nameRegex = (names, global = false) => (names.length ? new RegExp(names.map(wholeName).join("|"), global ? "gi" : "i") : null);

// ssh prints this line once per host when a known_hosts file is new: with `-o LogLevel=ERROR` it never appears, so any occurrence is a leak or a missing flag
export const KNOWN_HOSTS_WARNING = /Permanently\s+added\b/i;

let wslIdentity;
let linuxMemo;
const memoKey = (env) => JSON.stringify([env.JUDGE_WSL_EXE, env.JUDGE_SCRUB_EXTRA_HOMES]);
const memoLinux = (env) => {
  const key = memoKey(env);
  if (linuxMemo?.key !== key) linuxMemo = { key, value: linuxHomes({ derive: true, env }) };
  return linuxMemo.value;
};

/**
 * Fills every missing scrub option from the host. Tests pass `wsl`/`winUsers` (or a `run` for the cmd.exe query) so no run depends on the machine it is on.
 * The WSL user's homes are queried only when `deriveLinux` is set (by `scrubChecked`, once the bytes mention a home path): `wslRun` replaces the query, `linuxHomes` skips it.
 */
export function resolveScrubOpts(o = {}) {
  const wsl = o.wsl ?? isWsl();
  const ci = o.ci ?? process.platform === "win32";
  const win = o.winUsers ? { names: o.winUsers, drive: o.winDrive ?? "C" } : wsl ? (o.run ? wslWindowsIdentity({ run: o.run, env: o.env }) : (wslIdentity ??= wslWindowsIdentity())) : { names: [], drive: "C" };
  const linux = o.linuxHomes ? { state: o.linuxState ?? "ok", homes: o.linuxHomes } : o.wslRun || !o.deriveLinux ? linuxHomes({ derive: Boolean(o.deriveLinux), run: o.wslRun, env: o.env }) : memoLinux(o.env ?? process.env);
  return { home: o.home ?? os.homedir(), user: o.user ?? os.userInfo().username, ci, short: o.short ?? (ci || wsl), wsl, winUsers: win.names, winDrive: win.drive, linuxHomes: linux.homes, linuxState: linux.state, hosts: o.hosts ?? extraHosts(o.env ?? process.env), bareNames: o.bareNames ?? extraBareNames(o.env ?? process.env) };
}

/** A loud, name-free line for a WSL host whose Windows user could not be derived, because the scrub then covers less than it should. */
export function scrubWarning(opts) {
  const o = resolveScrubOpts(opts);
  return o.wsl && !o.winUsers.length ? "SCRUB-WARNING: WSL host and the Windows user could not be derived (no cmd.exe interop, no USERPROFILE in WSLENV); Windows-side paths are NOT scrubbed. Set JUDGE_SCRUB_EXTRA_USERS=<windows user name>.\n" : null;
}

/** The same for a Windows host whose wsl.exe is present but gave no usable user, once the bytes mention a home path. */
export function linuxScrubWarning(opts) {
  return resolveScrubOpts(opts).linuxState === "failed" ? "SCRUB-WARNING: wsl.exe is present but the WSL user could not be derived; /home/<user> paths from WSL are NOT scrubbed. Set JUDGE_SCRUB_EXTRA_HOMES=<linux home path>.\n" : null;
}

/** Every spelling of one drive-style (`C:\Users\<name>`) or POSIX (`/home/<name>`) path, as plain strings. */
function spellings(native) {
  const fwd = native.replaceAll("\\", "/");
  const out = [native, native.replaceAll("\\", "\\\\"), native.replaceAll("\\", "\\\\\\\\"), fwd];
  for (const p of [native, fwd]) {
    const enc = encodeURIComponent(p);
    out.push(enc, enc.replaceAll("%3A", ":"), enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  }
  return out;
}

function hostNames({ home, user, winUsers, winDrive }) {
  const names = new Set([user, ...winUsers].filter(Boolean));
  const drives = new Set([winDrive]);
  const m = home ? DRIVE_HOME.exec(home) : null;
  if (m) { drives.add(m[1]); names.add(m[2]); }
  else if (home && /^\/(home|Users)\/[^/]+$/.test(home)) names.add(home.split("/")[2]);
  return { names, drives };
}

// Windows names a profile folder that is not 8.3-safe by its short form (`some.owner` -> `SOMEOW~1`); os.tmpdir() can return it.
const PUBLIC_CI_USERS = new Set(["runner"]);
const SHORT = "SHORTNAMEX9";
const SHORT_DRIVE = "Q";
const winRoots = (d) => [`${d}:\\Users\\`, `/${d.toLowerCase()}/Users/`, `/mnt/${d.toLowerCase()}/Users/`];

// One separator: either slash, or either percent-encoded one. A run of them may hold `.` between separators (`/./`), so `/home//n`, `/home/./n`, `\home\n`,
// JSON `\/home\/n` and half-encoded `%2Fhome/n` are all the one path.
const SEP_CHAR = String.raw`(?:[\\/]|%2[fF]|%5[cC])`;
const SEP = `${SEP_CHAR}(?:${SEP_CHAR}|\\.(?=${SEP_CHAR}))*`;
const segmentForms = (s) => { const e = encodeURIComponent(s); return [...new Set([s, e, e.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())])].map(escapeRe).join("|"); };

/** A POSIX absolute path matched segment by segment, whatever separators spell it: for a home whose bare name has no refusal backstop to catch a missed spelling. */
const looseSource = (p) => `${SEP}${p.split("/").filter(Boolean).map((s) => `(?:${segmentForms(s)})`).join(SEP)}`;

/** Regex sources of the Windows-style forms (matched case-insensitively on every platform) and of the POSIX ones (case follows the host). */
function sources(o) {
  const { names, drives } = hostNames(o);
  const win = new Set();
  const posix = new Set();
  const looseWin = new Set(o.linuxHomes);
  const loosePosix = new Set();
  if (o.home) (DRIVE_HOME.test(o.home) ? win : posix).add(o.home);
  if (o.wsl) {
    if (o.home && !DRIVE_HOME.test(o.home)) loosePosix.add(o.home);
    for (const n of names) loosePosix.add(`/home/${n}`);
  }
  for (const n of names) {
    for (const d of drives) for (const root of winRoots(d)) win.add(root + n);
    for (const root of ["/home/", "/Users/"]) posix.add(root + n);
  }
  const forms = (set) => [...new Set([...set].flatMap(spellings))].sort((a, b) => b.length - a.length).map(escapeRe);
  const shorts = [];
  if (o.short) {
    for (const n of names) {
      if (n.length <= 8 && !/[ .]/.test(n)) continue;
      const tilde = `${escapeRe(n.replace(/[ .]/g, "").toUpperCase().slice(0, 6))}~\\d+`;
      for (const root of winRoots(SHORT_DRIVE)) shorts.push(...spellings(root + SHORT).map((s) => escapeRe(s).replaceAll(SHORT_DRIVE, "[A-Za-z]").replaceAll(SHORT_DRIVE.toLowerCase(), "[A-Za-z]").replace(SHORT, tilde)));
    }
  }
  // a bare name is a leak only for the Windows user on WSL: the Linux user's name is a common first name that public fixture text contains
  // the GitHub-hosted Linux user is public and names this repo's own `judge/lib/runner.mjs`: refusing its bare name withheld every stack line that cites that file
  const bare = (o.wsl ? o.winUsers : [...names]).filter((n) => !PUBLIC_CI_USERS.has(n)).map(wholeName);
  return { win: [...forms(win), ...[...looseWin].map(looseSource), ...shorts], posix: [...forms(posix), ...[...loosePosix].map(looseSource)], bare };
}

const compiled = new Map();
/** The path regexes (and the bare-name one) for resolved options; global ones for replacing, plain ones for testing. */
function patterns(o, global) {
  const key = JSON.stringify([o, global]);
  if (!compiled.has(key)) {
    const s = sources(o);
    // the trailing guard keeps `C:\Users\alexandra` from being half-scrubbed for `alex`; a trailing dot counts only when a name character follows it
    const path = (src, ci) => (src.length ? new RegExp(`(?:${src.join("|")})(?![\\w~-]|\\.\\w)`, `${global ? "g" : ""}${ci ? "i" : ""}`) : null);
    const bare = s.bare.length ? new RegExp(s.bare.join("|"), o.ci || o.wsl ? "i" : "") : null;
    compiled.set(key, { paths: [path(s.win, true), path(s.posix, o.ci)].filter(Boolean), bare, host: hostRegex(o.hosts, global), names: nameRegex(o.bareNames, global) });
  }
  return compiled.get(key);
}

/** opts: `home`/`user` override the real ones (tests); `ci` forces POSIX-form case sensitivity and `short` the 8.3 short-name form (both default on for Windows hosts); `wsl`/`winUsers`/`winDrive` name the Windows user of a WSL host. */
export function scrubHome(text, opts) {
  const { paths, host, names } = patterns(resolveScrubOpts(opts), true);
  const scrubbed = paths.reduce((t, re) => t.replace(re, "<home>"), text);
  const hostless = host ? scrubbed.replace(host, "<host>") : scrubbed;
  return names ? hostless.replace(names, "<user>") : hostless;
}

const UTF16_BOM = [0xff, 0xfe];

/**
 * One line of captured bytes. A `0x0a 0x00` at an even offset ends a UTF-16LE line; a bare `0x0a` ends a UTF-8 line; a line that opens with a BOM is
 * UTF-16LE and only ever ends on `0x0a 0x00`, which keeps a character such as U+040A (`0a 04`) from being read as a line end.
 */
function nextLine(buf, start) {
  const bom = buf[start] === UTF16_BOM[0] && buf[start + 1] === UTF16_BOM[1];
  for (let i = buf.indexOf(0x0a, start); i >= 0; i = buf.indexOf(0x0a, i + 1)) {
    if (buf[i + 1] === 0) {
      if ((i - start) % 2 === 0) return { end: i, next: i + 2, utf16: true };
    } else if (!bom) return { end: i, next: i + 1, utf16: false };
  }
  return { end: buf.length, next: -1, utf16: bom };
}

/**
 * Captured bytes to scrubbed UTF-8 text. Windows tools (wsl.exe) emit UTF-16LE, whose NUL-interleaved bytes no path pattern matches, and a log can mix
 * those lines with UTF-8 ones, so each line decodes on its own, classified by its terminator. A UTF-8-classified line loses its NULs, which recovers a
 * UTF-16 stretch inside it and a stray NUL; what that cannot recover is for `scrubChecked` to refuse.
 */
export function scrubBuffer(buf, opts) {
  const lines = [];
  for (let start = 0; ; ) {
    const { end, next, utf16 } = nextLine(buf, start);
    const piece = buf.subarray(start, end);
    lines.push(utf16 ? piece.toString("utf16le").replace(/^\uFEFF/, "") : piece.toString("utf8").replaceAll("\0", "").replace(/^\uFEFF/, ""));
    if (next < 0) break;
    start = next;
  }
  return scrubHome(lines.join("\n"), opts);
}

const swapped = (b) => Buffer.from(b.subarray(0, b.length - (b.length % 2))).swap16();
const stripNul = (b) => b.toString("latin1").replaceAll("\0", "");
const joinLines = (s) => s.replace(/[\r\n]/g, "");

/**
 * True when bytes still carry the host's home path or the Windows user's bare name: raw, NUL-stripped, UTF-16LE at offset 0 and 1, the byte-swapped
 * form of each, and each of those again with CR/LF removed (a path broken across two lines).
 */
const anyView = (buf, test) => [buf, buf.subarray(1)].flatMap((b) => [b.toString("latin1"), stripNul(b), b.toString("utf16le"), swapped(b).toString("utf16le"), stripNul(swapped(b))]).some((v) => test(v) || test(joinLines(v)));

export function leaksHomeBytes(buf, opts) {
  const { paths, bare, host, names } = patterns(resolveScrubOpts(opts), false);
  const res = [...paths, bare, host, names, KNOWN_HOSTS_WARNING].filter(Boolean);
  return anyView(buf, (v) => res.some((re) => re.test(v)));
}

const HOME_MARK = new RegExp(`${SEP}home${SEP}`, "i");

/** True when bytes, in any encoding view, mention a `/home/` path: the only time the WSL user is worth asking wsl.exe for. */
export const mentionsLinuxHome = (buf) => anyView(buf, (v) => HOME_MARK.test(v));

export function leaksHome(text, opts) {
  return [Buffer.from(text, "utf8"), Buffer.from(text, "utf16le"), Buffer.from(text, "utf16le").swap16()].some((b) => leaksHomeBytes(b, opts));
}

/** What survived in `text`, by category and never by value, for the refusal message. */
function leakCategories(text, o) {
  const { paths, bare, host, names } = patterns(o, false);
  const groups = { "the host's home path or user name": [...paths, bare], "another machine's address": [host], "another machine's user name": [names], "ssh's known-hosts warning": [KNOWN_HOSTS_WARNING] };
  const bufs = [Buffer.from(text, "utf8"), Buffer.from(text, "utf16le"), Buffer.from(text, "utf16le").swap16()];
  const found = Object.entries(groups).filter(([, res]) => bufs.some((b) => anyView(b, (v) => res.filter(Boolean).some((re) => re.test(v))))).map(([k]) => k);
  return found.length ? found : ["something that identifies the host"];
}

/** Scrubs captured bytes and fails closed: text that still leaks is withheld and replaced by one marker line. */
export function scrubChecked(buf, opts, { scrub = scrubBuffer, check = leaksHome } = {}) {
  const o = resolveScrubOpts({ ...opts, deriveLinux: opts?.deriveLinux ?? mentionsLinuxHome(buf) });
  const warning = linuxScrubWarning(o);
  const text = scrub(buf, o);
  if (!check(text, o)) return { text, refused: false, warning };
  return { text: `SCRUB-REFUSED: ${leakCategories(text, o).join(" and ")} survived scrubbing; ${buf.length} bytes withheld\n`, refused: true, warning };
}

export const REFUSED_LINE = "[SCRUB-REFUSED line]";

/** One line (its terminator kept) scrubbed; a line that still leaks is dropped to a fixed marker, so a live stream never fails and never carries the leak. */
export function scrubLine(line, opts) {
  const body = line.replace(/\r?\n$/, "");
  const eol = line.slice(body.length);
  const r = scrubChecked(Buffer.from(body, "utf8"), opts, { scrub: (_, o) => scrubHome(body, o) });
  if (r.warning) warnOnce(r.warning);
  return (r.refused ? `${/^\s*(?:[x!✓] )?/u.exec(body)[0]}${REFUSED_LINE}` : r.text) + eol;
}

let warned = false;
const warnOnce = (w) => {
  if (warned) return;
  warned = true;
  process.stderr.write(w);
};

/** Every line of a string through `scrubLine`. */
export const scrubText = (text, opts) => text.split(/(?<=\n)/).map((l) => scrubLine(l, opts)).join("");

/** Copies a readable to `write` one whole line at a time, scrubbed, so a path is never split across two chunks. */
export function pipeScrubbed(readable, write, opts) {
  let pending = "";
  readable.setEncoding("utf8");
  readable.on("data", (d) => {
    pending += d;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const l of lines) write(scrubLine(`${l}\n`, opts));
  });
  return new Promise((resolve) => readable.on("end", () => { if (pending) write(scrubLine(pending, opts)); resolve(); }));
}

/**
 * The one chokepoint for a judge process's own output. Covers every STRING written to stdout/stderr (console.* included) and the fatal
 * uncaught-exception / unhandled-rejection trace, which Node would otherwise print to fd 2 natively. A path split across two separate
 * write() calls is not covered (writers are expected to emit whole lines); Buffer chunks pass through byte-exact and unscrubbed.
 * Idempotent: the first call's opts win.
 */
let ownOutputScrubbed = false;
export function scrubOwnOutput(opts) {
  if (ownOutputScrubbed) return;
  ownOutputScrubbed = true;
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => write(typeof chunk === "string" ? scrubText(chunk, opts) : chunk, ...rest);
  }
  process.on("uncaughtException", (e) => process.stderr.write(`${e?.stack ?? e}\n`, () => process.exit(1)));
}
