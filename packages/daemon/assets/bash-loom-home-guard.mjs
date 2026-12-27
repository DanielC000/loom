#!/usr/bin/env node
// PreToolUse guard on the shell tools (SHELL_GUARD_TOOLS in pty/claude-settings.ts) for Loom-driven agent roles: refuse a shell command that NAMES the real
// LOOM_HOME's database, its backups, or its secret key (decision record: docs/decisions/da1a4a1b-*.md).
//
// Standalone asset (invoked as `node bash-loom-home-guard.mjs <realLoomHome>`), zero imports from the
// daemon's dist — same shipping shape as decision-records.mjs. The pure matcher is exported for the test;
// the stdin/exit-code wrapper only runs when this file is the entry script.
//
// STRING-BASED, defense in depth only: it stops accidents and the casual "open the DB from a node
// script" path. It does NOT stop a path assembled at runtime, a symlink, or a script file that reads the
// path from its own env. See the record for the residual list.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SENSITIVE = [
  "loom.db", "loom.db-wal", "loom.db-shm", "secret.key",
  "gateway-loopback.key", // the human-REST bearer secret
  ".env", // daemon environment file (may carry provider keys)
  "backups", // DB snapshots
  "tmp/settings", // per-session settings + mcp-config files: hook tokens and MCP capability secrets
];
const DIR_ENTRIES = new Set(["backups", "tmp/settings"]);
// Bare tokens that, combined with the home DIRECTORY appearing in the command (e.g. `cd ~/.loom && sqlite3
// loom.db`), also count. `backups` is excluded here: too common a word to key on without a slash.
// Exact names only: "any suffix" on a bare name would refuse every project's `.env.example`.
const BARE_TOKENS = ["loom.db", "loom.db-wal", "loom.db-shm", "secret.key", "gateway-loopback.key", ".env"];
// What may also stand right before / after a guarded name (`-Path:.env`, `@<name>`, `file:loom.db?mode=ro`,
// `{gc <name>}`, `cp loom.db* x`, `connect('loom.db')`, `loom.db{,-wal}`). One place for the bare-name, split and
// `../` patterns.
const NAME_BEFORE = ":@,(";
const NAME_AFTER = "?},`*{";
const AFTER = "$|[\\s\"';&|<>)" + NAME_AFTER + "]";
// The two guarded FOLDERS reached through `../`. No quantifier over `../`: a long chain would cost its square.
// `settings` is too common a word (an import of "../../settings"), so it needs two steps AND a slash followed by
// nothing, `*` or a `.json` file.
const DIR_CLIMBS = [
  ["backups", new RegExp("\\.\\./backups(?=/|" + AFTER + ")")],
  ["tmp/settings", new RegExp("\\.\\./tmp/settings(?=/|" + AFTER + ")")],
  ["tmp/settings", new RegExp("\\.\\./\\.\\./settings/(?=" + AFTER + "|[^\\s/;&|<>()]{0,128}\\.json)")],
];

function norm(s, win) {
  let out = String(s).replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (win) out = out.toLowerCase();
  return out;
}

/** Commands longer than this fail CLOSED: bounds work per call and refuses a pathological input outright. */
export const MAX_COMMAND_CHARS = 65536;
export const TOO_LONG_REASON = "command too long for the Loom Bash guard";

/**
 * Single-pass lexical `.`/`..` collapse of ONE path token (already `/`-normalised). Linear in its length.
 * With `keepUnknown`, a `..` never cancels a segment that holds a `$` or ends in `..` (`$V`, `a,..`): what it
 * expands to may be several levels, or not a folder name at all.
 */
function collapseToken(tok, keepUnknown = false) {
  if (!tok.includes("/")) return tok;
  const segs = tok.split("/");
  const rooted = segs[0] === "" || /^[a-z]:$/i.test(segs[0]);
  const out = [];
  let trailing = false;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (i === 0) {
      if (rooted || s !== ".") out.push(s);
      continue;
    }
    if (s === "") { if (i === segs.length - 1) trailing = true; continue; }
    if (s === ".") continue;
    if (s === "..") {
      const last = out[out.length - 1];
      if (keepUnknown && last !== undefined && (last.includes("$") || last.endsWith(".."))) out.push("..");
      else if (rooted) { if (out.length > 1) out.pop(); } // `..` right after the root is dropped
      else if (out.length && last !== "..") out.pop();
      else out.push("..");
      continue;
    }
    out.push(s);
  }
  let joined = out.join("/");
  if (rooted && out.length === 1) joined += "/";
  else if (trailing && !joined.endsWith("/")) joined += "/";
  return joined;
}

/** Returns a refusal reason string, or null when the command is allowed. */
export function checkCommand(command, realLoomHome, opts = {}) {
  const win = opts.win32 ?? process.platform === "win32";
  const homedir = opts.homedir ?? os.homedir();
  if (typeof command !== "string" || !command || !realLoomHome) return null;
  // The cap bounds every later pass; over it the caller fails CLOSED (see TOO_LONG_REASON / main()).
  if (command.length > MAX_COMMAND_CHARS) return TOO_LONG_REASON;

  // A drive's admin share on THIS machine (`//localhost/c$/…`) is that drive. Needs `/` slashes, lower case, and
  // `//` not yet collapsed.
  let unshare = (s) => s;
  if (win) {
    const self = (opts.hostname ?? os.hostname()).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Anchored to the START of a slash run: unanchored, a long run costs the square of its length.
    const share = new RegExp("(?<!/)/{2,}(?:\\?/unc/)?(?:localhost|127\\.0\\.0\\.1|" + self + ")/+([a-z])\\$(?=/)", "g");
    unshare = (s) => s.replace(share, "$1:");
  }

  const resolved = (win ? path.win32 : path.posix).resolve(realLoomHome);
  const slashed = resolved.replace(/\\/g, "/");
  // BOTH spellings of a home configured as such a share, either refuses: the command's is rewritten to the drive
  // form, and one the rewrite doesn't reach (`/localhost/c$/…`) must still match the home as configured.
  const homes = new Set([resolved, unshare(win ? slashed.toLowerCase() : slashed)].map((h) => norm(h, win).replace(/\/+$/, "")));
  const userHome = norm(homedir, win).replace(/\/+$/, "");
  for (const home of homes) {
    const reason = judge(command, { home, userHome, win, powershell: opts.powershell, unshare });
    if (reason) return reason;
  }
  return null;
}

/** The rules, for one spelling of the home. */
function judge(command, { home, userHome, win, powershell, unshare }) {
  // NORMALISE ONCE, before ANY rule runs: (a) strip every quote char (approximates bash quote removal, so
  // `cat ../"loom.db"` and `cat ..'/.env'` read as what bash executes), then (b) slashes/case/expansion,
  // then (c) the single-pass path collapse below. Every rule operates on the normalised text only, so a
  // per-rule quote or separator tolerance is no longer the thing that has to be right.
  let cmd = command.replace(/["']/g, "");
  // PowerShell's backtick is an escape (`gate`way` reads `gateway`). NOT for Bash, where it substitutes commands.
  if (powershell) cmd = cmd.replace(/`/g, "");
  cmd = cmd.replace(/\\/g, "/");
  if (win) cmd = cmd.toLowerCase();
  // `${env:NAME}` is the brace spelling of `$env:NAME`.
  cmd = cmd.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gi, "$env:$1");
  cmd = unshare(cmd);

  // No LOOM_HOME-reassignment exemption: bash expands `$LOOM_HOME` BEFORE a prefix assignment applies
  // (`LOOM_HOME=/tmp/x cp $LOOM_HOME/loom.db y` reads the REAL db), so honouring one is a bypass. The
  // hermetic shape `LOOM_HOME=<tmp> node test.mjs` never names `$LOOM_HOME/<sensitive>`, so it passes anyway.
  const L = (t) => (win ? t.toLowerCase() : t);
  const pairs = [
    [/(^|[\s"'=:(<>])~(?=\/|$|\s|["';&|<>)])/g, "$1" + userHome],
    [new RegExp("\\$\\{?" + L("home") + "\\}?", "g"), userHome],
    [/%userprofile%/gi, userHome],
    [/\$\{?userprofile\}?/gi, userHome],
    [/\$env:(userprofile|home)/gi, userHome],
  ];
  // POSIX env var names are case-sensitive; only fold them on win32 (cmd is already lowercased there).
  if (!win) {
    pairs.length = 0;
    pairs.push(
      [/(^|[\s"'=:(<>])~(?=\/|$|\s|["';&|<>)])/g, "$1" + userHome],
      [/\$\{?HOME\}?/g, userHome],
      [/%USERPROFILE%/gi, userHome],
      [/\$\{?USERPROFILE\}?/g, userHome],
      [/\$env:(USERPROFILE|HOME)/gi, userHome],
    );
  }
  pairs.push([/%loom_home%/gi, home], [/\$env:loom_home/gi, home]);
  pairs.push([win ? /\$\{?loom_home\}?/g : /\$\{?LOOM_HOME\}?/g, home]);
  // The other session env vars that point into the home: the daemon's home stamp IS the home; the scratch
  // dir sits three levels below it, so a `../../..` from it climbs back in.
  for (const [name, value] of [["LOOM_DAEMON_HOME", home], ["LOOM_SCRATCH_DIR", home + "/tmp/scratch/_"]]) {
    const n = win ? name.toLowerCase() : name;
    pairs.push(
      [new RegExp("%" + n + "%", "gi"), value],
      [new RegExp("\\$env:" + n, "gi"), value],
      [new RegExp("\\$\\{?" + n + "\\}?", "g"), value],
    );
  }
  for (const [re, rep] of pairs) cmd = cmd.replace(re, rep);
  cmd = cmd.replace(/\/{2,}/g, "/");
  // `/c/Users/x` (Git Bash) and `c:/Users/x` name the same place: normalise to the drive form BEFORE collapsing
  // so a `..` right after the drive root is recognised as a root-climb.
  if (win) cmd = cmd.replace(/(^|[\s=:(<>])\/([a-z])\//g, "$1$2:/");
  // Lexically collapse `.` and `seg/..` per path token (a maximal run of non-separator chars), ONE pass with a
  // segment stack, so it is linear (the previous regex fixpoint loop was quadratic). A `..` right after a root
  // (`/`, `x:`) is dropped, as the OS does. A `..` that climbs out of a RELATIVE start (`cd <home>/tmp && cat
  // ../loom.db`) cannot be collapsed here; the traversal rule below covers it.
  // @decision 8bac2cd7 — judge BOTH collapses, either refuses. The careful one alone would lose the split
  // form below (`$X/../.loom/<name>` no longer collapses to `.loom/<name>`).
  const collapse = (keepUnknown) => cmd.replace(/[^\s;&|<>()=]+/g, (tok) => collapseToken(tok, keepUnknown)).replace(/\/{2,}/g, "/");

  const hays = [...new Set([collapse(false), collapse(true)])];
  const tokRe = (tok, prefix) => new RegExp("(" + prefix + ")" + tok.replace(/\./g, "\\.") + "(" + AFTER + ")");
  for (const hay of hays) {
    for (const name of SENSITIVE) {
      const target = home + "/" + (win ? name.toLowerCase() : name);
      let i = hay.indexOf(target);
      while (i !== -1) {
        const next = hay.charAt(i + target.length);
        // A FILE entry is refused on any suffix (`loom.db.bak`, `.env.local`, `.envrc` all count: sensitive
        // in spirit, and a few false positives are cheaper than a bypass). A DIR entry is refused unless the
        // next char continues a longer NAME (`backups-old`, `tmp/settingsx`); `/` and separators still match.
        if (!DIR_ENTRIES.has(name) || !/[A-Za-z0-9_-]/.test(next)) {
          return `names ${home}/${name}`;
        }
        i = hay.indexOf(target, i + 1);
      }
    }
    // The home directory ITSELF named (end, whitespace, quote, `;&|)`, optionally one trailing `/`) + a bare
    // sensitive token (`cd ~/.loom && sqlite3 loom.db`). A path that DESCENDS further (`<home>/tmp/scratch/…`,
    // `<home>/logs/…`) is not the home dir and must not trigger this rule: the worker's own scratch dir lives there.
    const dirRe = new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/?(?=$|[\\s\"';&|<>)])");
    if (dirRe.test(hay)) {
      for (const tok of BARE_TOKENS) {
        if (tokRe(tok, "^|[\\s\"'/=<>" + NAME_BEFORE + "]").test(hay)) {
          return `names ${home} together with ${tok}`;
        }
      }
      // The two folders as bare words. A listing (`ls backups`) stays open: the word is too common.
      const word = "(^|[\\s\"'=<>" + NAME_BEFORE + "])";
      if (new RegExp(word + "backups/").test(hay)) return `names ${home} together with backups`;
      if (new RegExp(word + "tmp/settings(?=/|" + AFTER + ")").test(hay)) return `names ${home} together with tmp/settings`;
    }
    // The SPLIT form, only when the home is `<user home>/.loom`: the user home named on its own plus a separate
    // relative `.loom/<sensitive>` argument (`Join-Path $HOME .loom\gateway-loopback.key`, `cd ~; cat .loom/…`).
    if (home === userHome + "/.loom") {
      const userDirRe = new RegExp(userHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/?(?=$|[\\s;&|<>)])");
      if (userDirRe.test(hay)) {
        for (const name of SENSITIVE) {
          const rel = ".loom/" + (win ? name.toLowerCase() : name);
          const i = hay.search(new RegExp("(^|[\\s=(<>" + NAME_BEFORE + "])" + rel.replace(/\./g, "\\.") + (DIR_ENTRIES.has(name) ? "(?![A-Za-z0-9_-])" : "")));
          if (i !== -1) return `names ${userHome} together with ${rel}`;
        }
      }
    }
  }
  // A DESCENDANT of the home named (`cd <home>/tmp`, `<home>/logs/x`) plus a guarded name reached through `../`
  // (`cat ../loom.db`, `cp ../../../secret.key x`). Also read on the text BEFORE the collapse: there a climb after
  // `)` or a backtick word (`$(pwd)/../…`) is still visible. That only adds refusals.
  // @decision 8bac2cd7 — NO exception here, for any name (`ls ../.env` beside a scratch write is refused too):
  // how far a `../` really climbs can't be read from the command text.
  const texts = [...hays, cmd];
  if (texts.some((t) => t.includes(home + "/"))) {
    const climbs = [...BARE_TOKENS.map((tok) => [tok, tokRe(tok, "\\.\\./")]), ...DIR_CLIMBS];
    for (const [name, re] of climbs) {
      if (texts.some((t) => re.test(t))) return `names a descendant of ${home} and reaches ${name} through ../`;
    }
  }
  return null;
}

export const REFUSAL_PREFIX =
  "Refused: this command names the real Loom data directory's database, backups or secret key. " +
  "Worker/agent sessions must never open the owner's real loom.db, its backups, secret.key, gateway-loopback.key, .env or session settings (they hold " +
  "credentials and all project data). For a test, use a temp LOOM_HOME of your own. " +
  "To only mention the file (a commit message, a search, a doc), write <LOOM_HOME>/gateway-loopback.key or the " +
  "bare file name, not its real path. If you mean a file of your own (a repo's .env, your temp home's loom.db), " +
  "don't reach it through ../ in a command that also names the Loom data directory (your scratch folder is inside it): " +
  "run the two as separate commands, or give that file by its full path. " +
  "In a search pattern, use the bare file name (a search of that directory itself stays refused). If such a path is only text in a file you are writing, write that " +
  "file with your file-writing tool, not through the shell. Never use either to get around this refusal. ";

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  // Each argument is one SPELLING of the real LOOM_HOME (the configured one, then the resolved one when it
  // differs), plain or `b64:<base64url>` (the daemon passes the latter so no character in the path —
  // backslash, `$`, `%`, quote — can break the hook command's shell quoting).
  // A malformed/missing argument fails CLOSED and visibly (exit 2): a silently-unguarded worker is worse than
  // a loudly-blocked one. Only an unparseable stdin PAYLOAD below fails open.
  const bad = (why) => {
    process.stderr.write(`Loom Bash guard misconfigured: ${why}. Report this to your manager.\n`);
    process.exit(2);
  };
  const decode = (arg) => {
    let home = arg;
    if (arg.startsWith("b64:")) {
      const enc = arg.slice(4);
      home = Buffer.from(enc, "base64url").toString("utf8");
      if (!enc || Buffer.from(home, "utf8").toString("base64url") !== enc) bad("the LOOM_HOME argument is not valid base64url");
    } else if (!arg) {
      bad("no LOOM_HOME argument was given");
    }
    if (!path.win32.isAbsolute(home) && !path.posix.isAbsolute(home)) bad("the LOOM_HOME argument is not an absolute path");
    return home;
  };
  const args = process.argv.slice(2);
  const homes = (args.length ? args : [""]).map(decode);
  let command = "";
  let powershell = false;
  try {
    const payload = JSON.parse(await readStdin());
    command = payload?.tool_input?.command ?? "";
    powershell = payload?.tool_name === "PowerShell";
  } catch {
    process.exit(0); // unparseable payload: fail open (advisory layer; never wedge the session)
  }
  let reason = null;
  for (const home of homes) reason ??= checkCommand(command, home, { powershell });
  if (reason === TOO_LONG_REASON) {
    process.stderr.write(`Refused: ${TOO_LONG_REASON} (over ${MAX_COMMAND_CHARS} characters). Split it into smaller commands or put the script in a file.\n`);
    process.exit(2);
  }
  if (reason) {
    process.stderr.write(REFUSAL_PREFIX + `(${reason})\n`);
    process.exit(2); // exit 2 = block the tool call; stderr is fed back to the model
  }
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
