import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readBoundedRegularFile } from "../fs-bounded-read.js";
import { scrub } from "./provision-mask.js";
import { PlanStopped, type Read } from "./provision-reads.js";

/**
 * Which yarn settings from outside the worktree are let through. A yarn rc file above it, or a user-level one,
 * can move the install, delete there or choose the program and still exit 0, so only known-harmless settings
 * are accepted.
 *
 * The lists and the line parsing are a copy of the Rust port's (`provision/yarnrc.rs`); the literal table in
 * `test/provision-yarnrc-table.mjs` holds Rust's table and more rows.
 */
// @decision 4339f94a — never turn this into a deny list (one was tried and missed keys that delete another
// project's files), and add a name only once yarn's own source or documentation shows what it does.

/** yarn 1 (`.yarnrc`): registry, proxy and TLS, network, identity, update check, save, init and version
 *  preferences, cache and global folders. */
const YARN1_HARMLESS = [
  "registry", "always-auth", "_authToken", "_auth", "_password", "proxy", "https-proxy", "strict-ssl", "ca",
  "cafile", "cert", "key", "network-timeout", "network-concurrency", "email", "username", "lastUpdateCheck",
  "save-exact", "save-prefix", "init-author-name", "init-author-email", "init-author-url", "init-version",
  "init-license", "init-private", "version-tag-prefix", "version-git-tag", "version-commit-hooks",
  "cache-folder", "global-folder",
];
/** The keys that may follow `//host/path/:`. */
const YARN1_HOST_AUTH = ["_authToken", "_auth", "_password", "username", "email", "always-auth"];
/** Berry (`.yarnrc.yml`), top-level keys: what is nested under one is its own. */
const BERRY_HARMLESS = [
  "npmRegistryServer", "npmScopes", "npmRegistries", "npmAuthToken", "npmAuthIdent", "npmAlwaysAuth",
  "httpProxy", "httpsProxy", "httpTimeout", "httpRetry", "httpsCaFilePath", "httpsCertFilePath",
  "httpsKeyFilePath", "enableStrictSsl", "unsafeHttpWhitelist", "networkConcurrency", "networkSettings",
  "enableTelemetry", "telemetryInterval", "telemetryUserId", "lastUpdateCheck", "cacheFolder", "globalFolder",
  "enableGlobalCache",
];
const MAX_BYTES = 1024 * 1024;
const SHOWN_KEY_CHARS = 60;

/** Unicode `White_Space`, spelled out: JavaScript's `\s` also takes U+FEFF, which would read a line starting
 *  with one as indented and skip it. */
const SPACE = "\\t-\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LEADING_SPACE = new RegExp(`^[${SPACE}]+`);
const ANY_SPACE = new RegExp(`[${SPACE}]`);
const YARN1_KEY_END = new RegExp(`[${SPACE}:,]`);
const trimLead = (text: string): string => text.replace(LEADING_SPACE, "");

/** A leading `"…"` without its quotes, and what follows it. A backslash inside is stepped over, not decoded. */
function quoted(text: string, quote: string): [inner: string, rest: string] | null {
  if (!text.startsWith(quote)) return null;
  let escaped = false;
  for (let at = 1; at < text.length; at++) {
    const c = text[at];
    if (c === quote && !escaped) return [text.slice(1, at), text.slice(at + 1)];
    escaped = c === "\\" && !escaped;
  }
  return null;
}

function endsLine(rest: string): boolean {
  const trimmed = trimLead(rest);
  return trimmed === "" || (trimmed.startsWith("#") && trimmed.length < rest.length);
}

/** The key of a yarn 1 line that is exactly one `key value` or `key: value`. yarn 1 takes a second pair on
 *  the same line, so nothing may follow. */
function yarn1Key(line: string): string | null {
  let key: string;
  let rest: string;
  if (line.startsWith('"')) {
    const q = quoted(line, '"');
    if (!q) return null;
    [key, rest] = q;
  } else {
    const end = line.search(YARN1_KEY_END);
    if (end < 0) return null;
    key = line.slice(0, end);
    rest = line.slice(end);
  }
  let value = rest.startsWith(":") ? rest.slice(1) : rest;
  const spaced = value.startsWith(" ") || value.startsWith("\t");
  value = trimLead(value);
  let after: string;
  if (value.startsWith('"')) {
    const q = quoted(value, '"');
    if (!q) return null;
    after = q[1];
  } else {
    const end = value.search(ANY_SPACE);
    const word = end < 0 ? value : value.slice(0, end);
    if (word === "" || /[:,"]/.test(word)) return null;
    after = value.slice(word.length);
  }
  return spaced && !key.includes("\\") && endsLine(after) ? key : null;
}

/** The key of a top-level `key: value` or `key:` line of YAML. */
function berryKey(line: string): string | null {
  let key: string;
  let rest: string;
  if (line.startsWith('"') || line.startsWith("'")) {
    const q = quoted(line, line[0]!);
    if (!q) return null;
    [key, rest] = q;
  } else {
    const end = line.search(/[^A-Za-z0-9_-]/);
    if (end < 0) return null;
    key = line.slice(0, end);
    rest = line.slice(end);
  }
  if (!rest.startsWith(":")) return null;
  const value = rest.slice(1);
  const spaced = value === "" || value.startsWith(" ") || value.startsWith("\t");
  return key !== "" && !key.includes("\\") && spaced ? key : null;
}

function isYarn1Harmless(key: string): boolean {
  const scoped = key.startsWith("@") && key.endsWith(":registry");
  const hostAuth = key.startsWith("//") && key.includes(":") && YARN1_HOST_AUTH.includes(key.slice(key.lastIndexOf(":") + 1));
  return scoped || hostAuth || YARN1_HARMLESS.includes(key);
}

/** The first line of `text` that is not a harmless setting (`key: null` when it cannot be read as one). */
function firstRefused(text: string, yaml: boolean): { key: string | null } | null {
  let underAKey = false;
  // A byte-order mark would otherwise be part of the first key.
  for (const line of text.replace(/^\ufeff/, "").split(/[\n\r]/)) {
    const content = trimLead(line);
    if (content === "" || content.startsWith("#")) continue;
    if (content.length < line.length) {
      // Nested YAML belongs to the key above it; yarn 1 has no harmless block.
      if (yaml && underAKey) continue;
      return { key: null };
    }
    const key = yaml ? berryKey(line) : yarn1Key(line);
    if (key === null || !(yaml ? BERRY_HARMLESS.includes(key) : isYarn1Harmless(key))) return { key };
    underAKey = true;
  }
  return null;
}

/** A refused key is repository-outside text headed for a log. */
const shown = (key: string): string => scrub(key).slice(0, SHOWN_KEY_CHARS);

const ungated: Read = (_folder, op) => op();

/** What is wrong with the rc file `file`, or `null` when nothing is (or it is not there). `ignoreNonFile`: yarn
 *  reads its user-level paths past a directory, so one standing there refuses nothing. */
async function rcProblem(file: string, yaml: boolean, ignoreNonFile: boolean, gate: Read): Promise<string | null> {
  const folder = path.dirname(file);
  try {
    if (!(await gate(folder, () => fsp.stat(file))).isFile()) return ignoreNonFile ? null : "cannot be read";
  } catch (err) {
    if (err instanceof PlanStopped) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : "cannot be read";
  }
  // yarn follows a link, the bounded reader does not: resolve first.
  const content = await gate(folder, async () => readBoundedRegularFile(await fsp.realpath(file), MAX_BYTES));
  if (!content.ok) return "cannot be read";
  const refused = firstRefused(content.text, yaml);
  if (!refused) return null;
  return refused.key === null
    ? "has a line that cannot be read as one setting"
    : `sets \`${shown(refused.key)}\`, which is not a known-harmless setting`;
}

/** Why the rc files of `dir`, a directory above the worktree, refuse yarn, naming the file and the key and
 *  never a value; `null` when they do not. */
export async function yarnRcRefusal(dir: string, gate: Read = ungated): Promise<string | null> {
  for (const [name, yaml] of [[".yarnrc", false], [".yarnrc.yml", true]] as const) {
    const why = await rcProblem(path.join(dir, name), yaml, false, gate);
    if (why) return `a ${name} above the worktree ${why}`;
  }
  return null;
}

/**
 * The rc files yarn 1 reads wherever it runs, as the CHILD's environment names them: `getRcPaths` (command-line
 * flags such as `--modules-folder`) and the registry's list (settings), which alone reads `<prefix>/etc/yarnrc`.
 * The prefix is taken from this process's node when `PREFIX` is unset.
 */
export function yarnUserRcFiles(
  env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath, uid: number | undefined = process.getuid?.(),
): string[] {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const get = (name: string): string | undefined => {
    const key = win ? Object.keys(env).find((k) => k.toUpperCase() === name) : name;
    return key === undefined ? undefined : env[key] || undefined;
  };
  const home = get(win ? "USERPROFILE" : "HOME");
  // yarn keeps root's own files under /usr/local/share
  const userHome = !win && uid === 0 ? "/usr/local/share" : home ?? os.homedir();
  const fallback = p.join(userHome, ".config", "yarn");
  const localAppData = get("LOCALAPPDATA");
  const xdg = get("XDG_CONFIG_HOME");
  const configDir = win
    ? (localAppData ? p.join(localAppData, "Yarn", "Config") : fallback)
    : (xdg ? p.join(xdg, "yarn") : fallback);
  const nodePrefix = (): string => {
    if (win) return p.dirname(execPath);
    const prefix = p.dirname(p.dirname(execPath));
    const destdir = get("DESTDIR");
    return destdir ? p.join(destdir, prefix) : prefix;
  };
  const files = [
    ...(win ? [] : ["/etc/yarn/config", "/etc/yarnrc"]),
    configDir,
    ...(home
      ? [[".config", "yarn", "config"], [".config", "yarn"], [".yarn", "config"], [".yarnrc"], [".yarnrc.yml"]]
        .map((segments) => p.join(home, ...segments))
      : []),
    p.join(userHome, ".yarnrc"),
    // the registry's list reads `os.homedir()` too, which differs from the above for root with `HOME` unset
    p.join(home ?? os.homedir(), ".yarnrc"),
    p.join(get("PREFIX") ?? nodePrefix(), "etc", "yarnrc"),
  ];
  return [...new Set(files.map((file) => p.resolve(cwd, file)))];
}

/** Why one of `files` (see {@link yarnUserRcFiles}) refuses yarn; `null` when none does. */
export async function yarnUserRcRefusal(files: string[], gate: Read = ungated): Promise<string | null> {
  for (const file of files) {
    const why = await rcProblem(file, file.endsWith(".yml"), true, gate);
    if (why) return `the user-level yarn rc file ${scrub(file)} ${why}`;
  }
  return null;
}

/** yarn reads `YARN_CACHE_FOLDER` as `cacheFolder` or `cache-folder`. */
const plain = (name: string): string => name.replace(/[_-]/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Is the variable `YARN_<rest>` a harmless setting? */
export function isHarmlessYarnVariable(rest: string): boolean {
  const wanted = plain(rest);
  return [...YARN1_HARMLESS, ...BERRY_HARMLESS].some((key) => plain(key) === wanted);
}
