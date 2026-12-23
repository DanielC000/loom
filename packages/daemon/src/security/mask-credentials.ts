/**
 * What text from a child process, a worktree or a package manager loses before it is shown, logged or stored.
 * Masking is best-effort. It started from the Rust port's `provision/mask.rs` and now differs from it: URL
 * userinfo (but the two readable ones below), `_authToken=`, `_auth=` and `_password=` values, and a `token=`,
 * `access_token=`, `private_token=` or `auth_token=` query parameter.
 * NOT recognised: a bare token, an `NPM_TOKEN=`-style variable (ordinary scripts and docs print the name), a
 * `Bearer` header, `--password x`, a JSON key, a `key: value` form, a quoted value holding a space, a scp or
 * proxy form without `//`, a JSON-escaped `https:\/\/`, a percent-encoded URL, userinfo holding a space, a line
 * break, `/`, `?` or `#` (or a quote directly before `,`, `}` or `]`), a key cut from its value, and, in gate
 * output, a colour code inside a key or a URL.
 *
 * @decision e06fa256 — text with no credential must come back byte-identical: gate output is data.
 */

/** Controls, line separators and bidirectional overrides: each can forge or disguise what a line says. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** {@link CONTROLS} but the tab and the line feed, for text that is several lines. */
const CONTROLS_IN_LINES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** A whole CSI or OSC terminal sequence, 7-bit or 8-bit. Neither runs past the end of its line. */
const SEQUENCES = /(?:\u001b\[|\u009b)[ -?]*[@-~]?|(?:\u001b\]|\u009d)[^\n\u0007\u001b\u009c]*(?:\u001b\\?|[\u0007\u009c])?/g;
/** A key, the `=`, and any quote; then the value. `&` ends a token, and may be part of a password. A letter or
 *  digit before `_auth` makes it another word (`needs_auth=true`); `_authToken` and `_password` are keys wherever
 *  they stand (`db_password=`). */
const VALUES = [
  /((?:(?<![A-Za-z0-9])_auth|_authToken|_password)[ \t]*=[ \t"']*)[^\s"']+/gi,
  /([?&](?:token|access_token|private_token|auth_token)[ \t]*=[ \t"']*)[^\s"'&]+/gi,
];
/** Where a URL's authority ends. A quote ends it only before `,`, `}` or `]`, as in compact JSON. */
const AUTHORITY_END = /[\s/?#]|["'](?=[,}\]])/;
/** Userinfo that is no credential: none at all (`//@ts-ignore`), and ssh's plain `git` user. */
const READABLE_USERINFO = new Set(["", "git"]);

/** `//user:pass@host`, with a scheme or without, as `//***@host`: the userinfo is everything before the LAST
 *  `@` of the authority. A quote alone does not end an authority: managers print passwords holding one. */
function maskUserinfo(text: string): string {
  return text.split("//").map((part, at) => {
    if (at === 0) return part;
    const end = part.search(AUTHORITY_END);
    const sign = part.slice(0, end < 0 ? part.length : end).lastIndexOf("@");
    return sign < 0 || READABLE_USERINFO.has(part.slice(0, sign)) ? part : `***${part.slice(sign)}`;
  }).join("//");
}

/** Credentials only: every other byte, terminal sequences and line breaks included, is kept. */
export function maskCredentials(text: string): string {
  return VALUES.reduce((masked, value) => masked.replace(value, "$1***"), maskUserinfo(text));
}

/** One line, such as a file name: no control character, no credential. */
export function scrub(text: string): string {
  return maskCredentials(text.replace(CONTROLS, ""));
}

/** A child's output or an error text: its lines are kept. Sequences and controls go BEFORE the masking, since a
 *  colour code inside a key or a URL would hide it. */
export function scrubLines(text: string): string {
  return maskCredentials(text.replace(SEQUENCES, "").replace(/\r\n?/g, "\n").replace(CONTROLS_IN_LINES, ""));
}

/** A bounded capture that evicted its start has cut its first line, which may have lost the `scheme://` or the key
 *  that marks a secret: that line is dropped, and said so when nothing else is left. Apply before masking. */
export function dropCutLine(text: string, evicted: boolean): string {
  if (!evicted) return text;
  const kept = text.slice(text.indexOf("\n") + 1 || text.length);
  return kept.trim() || !text.trim() ? kept : "(a cut line was withheld)";
}

/** How much of a cut line's start a bounded capture keeps, to judge the rest of that line by. */
const CUT_START_CAP = 4096;

/** A bounded capture dropped `dropped` off its front: what it has now dropped of the line the cut falls in, or
 *  null when that is too long to keep. Pass the previous result back in, starting from `""`. */
export function growCutStart(start: string | null, dropped: string): string | null {
  const at = Math.max(dropped.lastIndexOf("\n"), dropped.lastIndexOf("\r"));
  const before = at < 0 ? start : "";
  if (before === null) return null;
  const grown = before + dropped.slice(at + 1);
  return grown.length > CUT_START_CAP ? null : grown;
}

/** What a fragment of unknown start loses: its first word, then an `=` with its blanks and quotes and the word
 *  after it, since the cut may have fallen between a key and its value. It never reaches the next line. */
const LOST_START = /^([ \t]*)(?=\S)[^\s=]*(?:[ \t"']*=[ \t"']*)?\S*/;

/** Masks `kept`, whose first line lost `start` to a cut: the two are masked JOINED. When that masks nothing the
 *  fragment comes back as it was; otherwise the whole masked line does, `start` included. With the start too long
 *  to keep (null) the fragment loses its {@link LOST_START}.
 *
 * @decision e06fa256 — never mask a cut fragment on its own: it may have lost the `scheme://` or the key. */
export function maskCut(start: string | null, kept: string): string {
  if (start === null) return maskCredentials(kept.replace(LOST_START, "$1***"));
  if (!start) return maskCredentials(kept);
  const end = kept.search(/[\r\n]/);
  const first = end < 0 ? kept : kept.slice(0, end);
  const line = start + first;
  const masked = maskCredentials(line);
  return (masked === line || !first ? first : masked) + maskCredentials(kept.slice(first.length));
}

/** The last `cap` characters of a stream, masked by whole lines however the chunks fell. */
export function createMaskedTail(cap: number): { push(text: string): void; read(): string } {
  let kept = "";
  let start: string | null = "";
  return {
    push(text) {
      kept += text;
      const over = kept.length - cap;
      if (over <= 0) return;
      start = growCutStart(start, kept.slice(0, over));
      kept = kept.slice(over);
    },
    read: () => maskCut(start, kept).slice(-cap),
  };
}

/** A child's output as a log line's continuation: no line of it can start a log line of ours. */
export function quoteLines(text: string): string {
  return text.split("\n").map((line) => `  | ${line}`).join("\n");
}
