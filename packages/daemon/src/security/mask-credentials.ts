/**
 * What text from a child process, a worktree or a package manager loses before it is shown, logged or stored.
 * Masking is best-effort: URL userinfo (but the two readable ones below), the {@link ASSIGNMENT} keys and the
 * {@link QUERY_KEYS} parameters. NOT recognised: a bare token, an `NPM_TOKEN=`-style variable (ordinary scripts
 * and docs print the name), a `Bearer` header, `--password x`, a JSON key, a `key: value` form, a quoted value
 * holding a space, a scp or proxy form without `//`, a JSON-escaped `https:\/\/`, a percent-encoded URL,
 * userinfo holding a space, a line break, `/`, `?` or `#` (or a quote directly before `,`, `}` or `]`), a key
 * cut from its value, and, in gate output, a colour code inside a key or a URL.
 *
 * @decision e06fa256 — text with no credential must come back byte-identical: gate output is data.
 * @decision e06fa256 — the Rust port shares these rules: change one only with `test/fixtures/mask-rows.json`.
 */

/** Controls, line separators and bidirectional overrides: each can forge or disguise what a line says. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** {@link CONTROLS} but the tab, the line feed and the carriage return, for text that is several lines. */
const CONTROLS_BUT_RETURNS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** A whole CSI or OSC terminal sequence, 7-bit or 8-bit. Neither runs past the end of its line. */
const SEQUENCES = /(?:\u001b\[|\u009b)[ -?]*[@-~]?|(?:\u001b\]|\u009d)[^\n\u0007\u001b\u009c]*(?:\u001b\\?|[\u0007\u009c])?/g;
/** White space, as `\s` but for the byte-order mark, which a value or a userinfo may hold. */
const SPACE = "\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
/** Put before an `_auth` that is a key while the text still holds what stripping removes, and taken out after the
 *  masking. A noncharacter: it is no part of a word, and a text that holds one of its own loses it. */
const MARK = "\uffff";

/** The codes that may stand in front of a value, or in front of the return that cuts a userinfo: a CSI (`ESC [` or
 *  U+009B, parameters, a final character), an `ESC (` designation, SO and SI (`tput sgr0` writes these). No OSC: its
 *  payload has no bound, and a repeated key would rescan it. */
const CODE = /(?:\u001b\[|\u009b)[0-?]*[@-~]|\u001b[()*+][0-~]|[\u000e\u000f]/y;
/** {@link CODE}, or a {@link CODE_MARKS} character that stands for one. */
const SKIPPED = new RegExp(`${CODE.source}|[\\ufdd0-\\ufdef\\ufffe]`, "y");
/** Noncharacters, one of which stands for a code that stripping takes out ({@link codeRuns}). The first that the
 *  text does not hold is used, so no character of the text's own is ever taken out with it. */
const CODE_MARKS = ["\ufffe", ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(0xfdd0 + i))];

/** The keys of `key=value` wherever they stand, and `_auth` where it does not end a word ({@link inAWord}). */
const ASSIGNMENT = /(_authToken|_auth|_password)[ \t]*=/iy;
/** The parameters masked after a `?`, `&`, `&amp;` or `;`, and only there: elsewhere these are names that
 *  scripts and docs print. */
const QUERY_KEYS = ["token", "access_token", "private_token", "auth_token", "authToken", "api_key",
  "refresh_token", "id_token", "client_secret", "X-Amz-Signature", "X-Amz-Security-Token", "X-Goog-Signature"];
/** After `?`, `&` and `&amp;` blanks may stand around the `=`; `sig` is a key only there: minified code writes
 *  `;sig=`. */
const AFTER_URL_SEPARATOR = new RegExp(`(?:${[...QUERY_KEYS, "sig"].join("|")})[ \\t]*=`, "iy");
/** After `;` no blank stands around the `=`: a URL has none there, and code has (`let a;token = next()`). */
const AFTER_SEMICOLON = new RegExp(`(?:${QUERY_KEYS.join("|")})=`, "iy");
/** The parameters masked where they start a URL's fragment, after `#`. */
const AFTER_HASH = /(?:access_token|id_token)=/iy;

/** Where a value ends. `&` ends a parameter and may be part of a password; `;` may be part of either. */
const ASSIGNED_END = new RegExp(`[${SPACE}"']`, "g");
const QUERIED_END = new RegExp(`[${SPACE}"'&]`, "g");
/** Where a line of output ends: `\r\n`, `\n`, or a lone `\r` that no `@` or `:` stands behind (returns, `remote: ` and
 *  codes between), nor, at the end of what has arrived, may still come to stand behind. A userinfo cut by a return is
 *  judged by what follows it, so whoever masks by lines must split here. The repeats are bounded to keep the
 *  look-ahead linear.
 *
 * @decision e06fa256 — never split a line at every `\r` before masking it: that shows the password in front. */
export const LINE_BREAK = /\r\n|\r(?!(?:[ \t]{0,64}\r){0,8}(?:remote: ?)?(?:\u001b\[[0-?]{0,16}[@-~]){0,8}(?:[@:]|[ \t]{0,64}(?:\u001b(?:\[[0-?]{0,16})?)?$)|(?:[ \t]{0,64}\r){0,8}r(?:e(?:m(?:o(?:t(?:e)?)?)?)?)?$)|\n/;
/** Where a URL's authority ends. A quote ends it only before `,`, `}` or `]`, as in compact JSON. */
const AUTHORITY_END = new RegExp(`[${SPACE}/?#]|["'](?=[,}\\]])`);
/** Userinfo that is no credential: none at all (`//@ts-ignore`), and ssh's plain `git` user. */
const READABLE_USERINFO = new Set(["", "git"]);

type Span = [start: number, end: number];

/** Does the terminal code that ends at `end` close with its letter? A real CSI (`ESC [` or U+009B), or a colour
 *  code written without its ESC (`[31m`). The walk back crosses parameter characters only, never a letter or a
 *  `_`, and starts at a letter before a `_`: no character is crossed twice, so the whole text stays linear. */
function endsInSequence(text: string, end: number): boolean {
  const last = text[end - 1]!;
  if (!/[A-Za-z]/.test(last)) return false;
  let from = end - 1;
  while (from > 0 && text.charCodeAt(from - 1) >= 0x20 && text.charCodeAt(from - 1) <= 0x3f) from--;
  if (text[from - 1] === "\u009b") return true;
  if (text[from - 1] !== "[") return false;
  return text[from - 2] === "\u001b" || (last === "m" && /^[0-9;]*$/.test(text.slice(from, end - 1)));
}

/** A written `\n`-like, octal, `\xHH`, `\uHHHH` or `%HH` escape, `ESC` with one character, or an `ESC (`
 *  designation, at the end of the six characters before `end`; or a terminal sequence. */
function endsInEscape(text: string, end: number): boolean {
  const tail = text.slice(Math.max(0, end - 6), end);
  return /(?:\\(?:[abefnrtv]|[0-7]{1,3}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})|%[0-9a-fA-F]{2}|\u001b[()]?[A-Za-z0-9])$/.test(tail)
    || endsInSequence(text, end);
}

/** Is the `_auth` at `at` the end of a word? A letter or digit that closes an escape is no word. */
function inAWord(text: string, at: number): boolean {
  return /[A-Za-z0-9]/.test(text[at - 1] ?? "") && !endsInEscape(text, at);
}

/** Where `pattern` (sticky) ends when it matches at `at`, or -1. */
function after(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

/** Past everything `code` matches at `at`, one code at a time. */
function pastCodes(text: string, at: number, code = SKIPPED): number {
  for (let next = after(code, text, at); next >= 0; next = after(code, text, at)) at = next;
  return at;
}

/** Past every blank and code at `at`. */
function pastBlanks(text: string, at: number): number {
  for (;;) {
    const next = pastCodes(text, at);
    if (text[next] !== " " && text[next] !== "\t") return next;
    at = next + 1;
  }
}

/** A `remote: ` that git writes in front of each part of a hook's line. */
const REMOTE = /(?:remote: ?)?/y;

/** Past the returns that write over a line from `at`, each with the blanks and codes git pads with in front of it
 *  and `remote: ` and codes behind it; -1 when no return stands there. A line feed is not passed. */
function pastReturns(text: string, at: number): number {
  let end = -1;
  for (;;) {
    const found = pastBlanks(text, end < 0 ? at : end);
    if (text[found] !== "\r") return end;
    end = pastCodes(text, after(REMOTE, text, found + 1));
  }
}

/** A port, with the punctuation a sentence or source text puts behind it. */
const PORT = /^\d{1,5}["'`)\]}>.,;]*$/;
/** An IPv6 address in brackets, with or without a zone name and a port: its colons are no `user:password`. */
const BRACKETED = /^\[[0-9a-fA-F:.]*(?:%[0-9A-Za-z._~%-]*)?\](?::\d{1,5})?["'`)\]}>.,;]*$/;

/** Does `authority`, with no `@` left to say so, look like a `user:password` and not a `host:port`? */
function holdsPassword(authority: string): boolean {
  const bare = authority.replace(SEQUENCES, "");
  const colon = bare.indexOf(":");
  if (colon < 0 || colon === bare.length - 1) return false;
  return !PORT.test(bare.slice(colon + 1)) && !BRACKETED.test(bare);
}

/** Where a `user:password`'s parts end. */
const RUN = new RegExp(`[^${SPACE}/?#]*`, "y");

/** The credentials of an authority that a return cut: `authority` begins at `at` of `text`, and `signed` says it
 *  holds an `@` already, which may be the password's own or an e-mail user name's. It is decided by what stands behind
 *  the return.
 *
 * @decision e06fa256 — a `host:8080` in front of a return stays readable: never mask it for the return alone. */
function cutUserinfo(text: string, at: number, authority: string, signed: boolean): Span[] | null {
  const end = at + authority.length;
  const behind = pastReturns(text, end);
  if (behind < 0) return null;
  // an `@` behind the return: everything in front of it is userinfo
  if (text[behind] === "@") return READABLE_USERINFO.has(authority) ? null : [[at, end]];
  // the return split a user name from its password
  if (text[behind] === ":") {
    const stop = after(RUN, text, behind + 1);
    const past = pastReturns(text, stop);
    const sign = past >= 0 && text[past] === "@" ? stop - behind - 1 : text.slice(behind + 1, stop).lastIndexOf("@");
    if (sign < 0) return null;
    const password: Span = [behind + 1, behind + 1 + sign];
    // a user name with an `@` of its own goes whole
    return signed ? [[at, end], password] : [password];
  }
  // nothing to look at: the text was cut, or its stream closed
  return !signed && pastBlanks(text, behind) === text.length && holdsPassword(authority) ? [[at, end]] : null;
}

/** `//user:pass@host`, with a scheme or without: the userinfo is everything before the LAST `@` of the
 *  authority. A quote alone does not end an authority: managers print passwords holding one. */
function userinfo(text: string): Span[] {
  const found: Span[] = [];
  const parts = text.split("//");
  let at = parts[0]!.length;
  for (const part of parts.slice(1)) {
    at += 2;
    const end = part.search(AUTHORITY_END);
    const sign = part.slice(0, end < 0 ? part.length : end).lastIndexOf("@");
    const cut = end < 0 ? null : cutUserinfo(text, at, part.slice(0, end), sign >= 0);
    if (cut) found.push(...cut);
    else if (sign >= 0 && !READABLE_USERINFO.has(part.slice(0, sign))) found.push([at, at + sign]);
    at += part.length;
  }
  return found;
}

/** Where the value that may follow the `=` ending at `at` starts: past blanks and quotes, each with the codes in
 *  front of it. Codes directly before the value are the value's start. Without `blanks` a blank counts only behind a
 *  code, which no source text has. Walked by hand: one repeating pattern overflows the stack on a long run. */
function valueStart(text: string, at: number, blanks: boolean): number {
  for (let coded = false;;) {
    const next = pastCodes(text, at);
    coded ||= next > at;
    const found = text[next];
    if (!(found === '"' || found === "'" || ((found === " " || found === "\t") && (blanks || coded)))) return at;
    at = next + 1;
  }
}

/** The runs of codes between an `=` and a blank or quote, as `[from, to]`. Stripping would take out what says that a
 *  blank behind a `;token=` is no source text, and would leave an `ESC (B` behind as if it were the value. No run
 *  behind an `=` that is itself inside a sequence: the run's ESC may be what ends an unfinished one there, and its
 *  `=` is stripped with it. Behind any other `=` no sequence is open, so marked and unmarked text are stripped alike.
 *
 * @decision e06fa256 — never mark a run whose `=` a sequence holds: stripping then takes other text, and can SHOW
 * what follows. */
function codeRuns(text: string): Span[] {
  const runs: Span[] = [];
  const sequences = text.matchAll(SEQUENCES);
  let sequence = sequences.next().value;
  for (let at = text.indexOf("="); at >= 0; at = text.indexOf("=", at + 1)) {
    while (sequence && sequence.index + sequence[0].length <= at) sequence = sequences.next().value;
    if (sequence && sequence.index <= at) continue;
    const end = pastCodes(text, at + 1, CODE);
    // nor a run that holds an `@`, a code's final character: the gate's own stripping keeps it, as a userinfo's sign
    if (end > at + 1 && /[ \t"']/.test(text[end] ?? "") && !text.slice(at + 1, end).includes("@")) runs.push([at + 1, end]);
  }
  return runs;
}

/** `text`, which begins at `from` of the text `runs` were found in, with each run replaced by `mark`. */
function withCodeMarks(text: string, runs: Span[], mark: string, from = 0): string {
  let out = "";
  let copied = 0;
  for (const [start, end] of runs) {
    if (end - from <= 0) continue;
    if (start - from >= text.length) break;
    out += text.slice(copied, Math.max(start - from, 0)) + (start >= from ? mark : "");
    copied = end - from;
  }
  return out + text.slice(copied);
}

/** The mark for `text`'s codes, and its runs; no run when the text holds every mark there is. */
function codes(text: string): { mark: string; runs: Span[] } {
  const mark = CODE_MARKS.find((candidate) => !text.includes(candidate));
  return mark ? { mark, runs: codeRuns(text) } : { mark: "", runs: [] };
}

/** Where the value behind `key` (sticky, ending in the `=`) starts when it matches at `at`, or -1. */
function valueOf(key: RegExp, text: string, at: number, blanks: boolean): number {
  const sign = after(key, text, at);
  return sign < 0 ? -1 : valueStart(text, sign, blanks);
}

/** Where the value of the assignment key that starts at `at` begins, or -1. */
function assigned(text: string, at: number): number {
  ASSIGNMENT.lastIndex = at;
  const key = ASSIGNMENT.exec(text);
  return !key || (key[1]!.toLowerCase() === "_auth" && inAWord(text, at)) ? -1 : valueStart(text, ASSIGNMENT.lastIndex, true);
}

/** Where the value of the parameter whose separator stands at `at` begins, or -1. */
function queried(text: string, at: number): number {
  if (text[at] === ";") return valueOf(AFTER_SEMICOLON, text, at + 1, false);
  if (text[at] === "#") return valueOf(AFTER_HASH, text, at + 1, false);
  const amp = text.startsWith("&amp;", at);
  const value = valueOf(AFTER_URL_SEPARATOR, text, at + (amp ? 5 : 1), true);
  // code such as `a&sig==b`: after a plain `&`, a second `=` directly behind the first and no third one
  const compares = text[at] === "&" && !amp && value >= 0 && text[value - 1] === "=" && text[value] === "=" && text[value + 1] !== "=";
  return compares ? -1 : value;
}

/** Where the value at `from` ends. A userinfo that holds the end holds no end: a password may hold one. */
function endOfValue(text: string, from: number, ends: RegExp, held: Span[]): number {
  for (;;) {
    ends.lastIndex = from;
    const end = ends.exec(text)?.index ?? text.length;
    let low = 0;
    let high = held.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (held[middle]![1] <= end) low = middle + 1;
      else high = middle;
    }
    const span = held[low];
    if (!span || span[0] > end) return end;
    from = span[1];
  }
}

/** The values behind the keys that start where `starts` matches. A key inside a value already found is passed
 *  over, or a repeated key would cost the square of the text. */
function values(text: string, starts: RegExp, find: (text: string, at: number) => number, ends: RegExp, held: Span[]): Span[] {
  const found: Span[] = [];
  let copied = 0;
  for (const { index } of text.matchAll(starts)) {
    const start = find(text, index);
    if (start < 0 || start < copied) continue;
    const end = endOfValue(text, start, ends, held);
    if (end > start) {
      found.push([start, end]);
      copied = end;
    }
  }
  return found;
}

/** Where the credentials of `text` are. */
function secrets(text: string): Span[] {
  const held = userinfo(text);
  return [held, values(text, /_/g, assigned, ASSIGNED_END, held), values(text, /[?&;#]/g, queried, QUERIED_END, held)].flat();
}

/** `text` with the union of `spans` masked. */
function masked(text: string, spans: Span[]): string {
  let out = "";
  let copied = 0;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (start >= copied) out += `${text.slice(copied, start)}***`;
    copied = Math.max(copied, end);
  }
  return out + text.slice(copied);
}

/** Credentials only: every other byte, terminal sequences and line breaks included, is kept.
 *
 * @decision e06fa256 — find userinfo, assignment values and query values in the SAME text and mask their union:
 * replaced one after the other, the first can swallow the key of the next and SHOW its value. */
export function maskCredentials(text: string): string {
  return masked(text, secrets(text));
}

/** Where an `_auth` that is a key starts, as the text stands. */
function keyStarts(text: string): number[] {
  return Array.from(text.matchAll(/_(?=auth)/gi), (key) => key.index).filter((at) => !inAWord(text, at));
}

/** `text`, which begins at `from` of the text `keys` were found in, with a {@link MARK} before each of them.
 *  A MARK of its own goes. */
function marked(text: string, keys: number[], from = 0): string {
  const cuts = keys.map((at) => at - from).filter((at) => at >= 0 && at < text.length);
  return [0, ...cuts].map((at, i) => text.slice(at, cuts[i]).replaceAll(MARK, "")).join(MARK);
}

/** Mark, strip, mask, unmark: stripping can join a word to an `_auth` behind it, which then no longer reads as a
 *  key. The mark only adds keys. A text's own MARK leaves only with them, and may have split a key or a URL until
 *  then: mask once more.
 *
 * @decision e06fa256 — never mask the values BEFORE stripping instead: that can cut a sequence or a `//` in two
 * and SHOW what follows. */
function strippedThenMasked(input: string, strip: (marked: string) => string): string {
  const { mark, runs } = codes(input);
  const text = withCodeMarks(input, runs, mark);
  let prepared = "";
  let copied = 0;
  for (const at of keyStarts(text)) {
    prepared += text.slice(copied, at) + MARK;
    copied = at;
  }
  const shown = maskCredentials(maskCredentials(strip(prepared + text.slice(copied))).replaceAll(MARK, ""));
  return runs.length ? shown.replaceAll(mark, "") : shown;
}

/** One line, such as a file name: no control character, no credential. */
export function scrub(text: string): string {
  return strippedThenMasked(text, (t) => t.replace(SEQUENCES, "").replace(CONTROLS, ""));
}

/** A child's output or an error text: its lines are kept. Sequences and controls go BEFORE the masking, since a
 *  colour code inside a key or a URL would hide it.
 *
 * @decision e06fa256 — turn returns into line feeds only AFTER the masking: a userinfo cut by one is judged by it. */
export function scrubLines(text: string): string {
  return strippedThenMasked(text, (t) => t.replace(SEQUENCES, "").replace(CONTROLS_BUT_RETURNS, "")).replace(/\r\n?/g, "\n");
}

/** Where the credentials of `name` are that show once `strips` are taken out of it, as places in `name` itself. */
function secretsStripped(name: string, keys: Set<number>, strips: RegExp[]): Span[] {
  let left = Array.from({ length: name.length }, (_, at) => at);
  let view = name;
  for (const strip of [new RegExp(MARK, "g"), ...strips]) {
    const gone = new Uint8Array(view.length);
    for (const found of view.matchAll(strip)) gone.fill(1, found.index, found.index + found[0].length);
    left = left.filter((_, at) => !gone[at]);
    view = left.map((at) => name[at]).join("");
  }
  let text = "";
  const place: number[] = [];
  for (const at of left) {
    if (keys.has(at)) {
      text += MARK;
      place.push(at);
    }
    text += name[at];
    place.push(at);
  }
  return secrets(text).map(([start, end]): Span => [place[start]!, place[end - 1]! + 1]);
}

/** A repository's own name for something, to be quoted back so that a person can find it: as written, control
 *  characters and all, but for what is a credential as written, without its sequences, without its controls, or
 *  without both.
 *
 * @decision e06fa256 — never show a name stripped: stripping can take the `?` that marks one of its secrets. */
export function maskName(name: string): string {
  const keys = new Set(keyStarts(name));
  const stripped = [[SEQUENCES], [CONTROLS], [SEQUENCES, CONTROLS]].flatMap((strips) => secretsStripped(name, keys, strips));
  return masked(name, [...secrets(name), ...stripped]);
}

/** Of the parts a line was written over in, the last that is not blank. */
const lastWritten = (parts: string[]): string => parts.findLast((part) => part.trim()) ?? "";

/** {@link scrubLines} for a caller that picks ONE line: of a line that a program wrote over (`\r`, a progress
 *  line) only one part is kept, {@link lastWritten} unless the caller picks another. */
export function scrubLastWritten(text: string, pick: (parts: string[]) => string = lastWritten): string {
  const shown = strippedThenMasked(text, (t) => t.replace(SEQUENCES, "").replace(CONTROLS_BUT_RETURNS, ""));
  return shown.split("\n").map((line) => pick(line.split("\r"))).join("\n");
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

const BLANKS = /[ \t]*/y;
const WORD = new RegExp(`[^${SPACE}]+`, "y");
const WORD_TO_SIGN = new RegExp(`[^${SPACE}=]*`, "y");
const SIGN = /[ \t"']*=/y;
/** A colour code, or what a cut left of one: `[36m`, `36m`, `m`. */
const CODE_TAIL = /^(?:\u001b?\[|\u009b)?[0-9;:]*m$/;

/** What a fragment of unknown start loses: its first word, then, as long as an `=` follows, that `=` with its
 *  blanks and quotes and the word after it, since the cut may have fallen between a key and its value. A first word
 *  that is only a code takes the word behind a blank or quote with it: the `=` may be what was cut off. It never
 *  reaches the next line. */
function withoutLostStart(kept: string): string {
  const from = after(BLANKS, kept, 0);
  if (after(WORD, kept, from) < 0) return kept;
  let to = after(WORD_TO_SIGN, kept, from);
  if (to > from && (CODE_TAIL.test(kept.slice(from, to)) || pastCodes(kept, from) === to)) {
    const value = valueStart(kept, to, true);
    if (value > to) to = after(WORD_TO_SIGN, kept, value);
  }
  // stops at an `=`: the next key's, whose value the next turn takes
  for (let sign = after(SIGN, kept, to); sign >= 0; sign = after(SIGN, kept, to)) {
    to = after(WORD_TO_SIGN, kept, valueStart(kept, sign, true));
  }
  return `${kept.slice(0, from)}***${kept.slice(to)}`;
}

/** Masks `kept`, whose first line lost `start` to a cut: the two are masked JOINED. When that masks nothing the
 *  fragment comes back as it was; otherwise the whole masked line does, `start` included. With the start too long
 *  to keep (null) the fragment loses its first word ({@link withoutLostStart}).
 *
 * @decision e06fa256 — never mask a cut fragment on its own: it may have lost the `scheme://` or the key. */
export function maskCut(start: string | null, kept: string): string {
  if (start === null) return maskCredentials(withoutLostStart(kept));
  if (!start) return maskCredentials(kept);
  const end = kept.search(LINE_BREAK);
  const first = end < 0 ? kept : kept.slice(0, end);
  const line = start + first;
  const masked = maskCredentials(line);
  return (masked === line || !first ? first : masked) + maskCredentials(kept.slice(first.length));
}

/** {@link maskCut} for a caller that strips a line itself: the `_auth` keys are marked in the joined line as it
 *  stands, before `strip` can join a word to one. The codes are marked for a `strip` that takes only complete
 *  `ESC [digits;letter` codes, as the gate runner's does: none holds an `=`. Another one may strip other text.
 *
 * @decision e06fa256 — a caller that strips and then masks must use this, never `maskCut(strip(x))`. */
export function maskCutStripped(start: string | null, kept: string, strip: (line: string) => string): string {
  const { mark, runs } = codes((start ?? "") + kept);
  const head = start === null ? null : withCodeMarks(start, runs, mark);
  const rest = withCodeMarks(kept, runs, mark, start?.length ?? 0);
  const keys = keyStarts((head ?? "") + rest);
  const cut = head === null ? null : strip(marked(head, keys));
  const shown = maskCut(cut, strip(marked(rest, keys, head?.length ?? 0))).replaceAll(MARK, "");
  return runs.length ? shown.replaceAll(mark, "") : shown;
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
