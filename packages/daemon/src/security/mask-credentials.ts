/**
 * What text from a child process, a worktree or a package manager loses before it is shown, logged or stored.
 * Masking is best-effort: URL userinfo (but the two readable ones below), the {@link ASSIGNMENT} keys and the
 * {@link QUERY_KEYS} parameters. NOT recognised: a bare token, an `NPM_TOKEN=`-style variable (ordinary scripts
 * and docs print the name), a `Bearer` header, `--password x`, a JSON key, a `key: value` form, a quoted value
 * holding a space, a scp or proxy form without `//`, a JSON-escaped `https:\/\/`, a percent-encoded URL,
 * userinfo holding a space, a line break, `/`, `?` or `#` (or a quote directly before `,`, `}` or `]`), and a key
 * cut from its value.
 *
 * @decision e06fa256 — text with no credential must come back byte-identical: gate output is data.
 * @decision e06fa256 — the Rust port shares these rules: change one only with `test/fixtures/mask-rows.json`.
 */

import { CODE_BODIES, COMPLETE_CODES, DESIGNATIONS, INVISIBLE_CHARS, TERMINAL_CODES, TERMINAL_SEQUENCES as SEQUENCES, UNSEEN_AT, VANISHING_CHARS } from "./invisible.js";

/** Controls, line separators and bidirectional overrides: each can forge or disguise what a line says. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** {@link CONTROLS} but the tab, the line feed and the carriage return, for text that is several lines. */
const CONTROLS_BUT_RETURNS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** White space, as `\s` but for the byte-order mark, which a value or a userinfo may hold. */
const SPACE = "\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
/** Put before an `_auth` that is a key while the text still holds what stripping removes, and taken out after the
 *  masking. A noncharacter: it is no part of a word, and a text that holds one of its own loses it. */
const MARK = "\uffff";

/** The codes that may stand in front of a value, or in front of the return that cuts a userinfo: a CSI (`ESC [` or
 *  U+009B, parameters, a final character), an `ESC (` designation, SO and SI (`tput sgr0` writes these). No OSC: its
 *  payload has no bound, and a repeated key would rescan it. */
export const CODE = /(?:\u001b\[|\u009b)[0-?]*[@-~]|\u001b[()*+][0-~]|[\u000e\u000f]/y;
/** {@link CODE}, or a {@link CODE_MARKS} character that stands for one. */
export const SKIPPED = new RegExp(`${CODE.source}|[\\ufdd0-\\ufdef\\ufffe]`, "y");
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

/** A credential's place, and where the key or the `//` that says it is one stands. A span without that is what a code
 *  holds. */
type Span = [start: number, end: number, key?: number];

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
    if (cut) found.push(...cut.map(([start, end]): Span => [start, end, at - 2]));
    else if (sign >= 0 && !READABLE_USERINFO.has(part.slice(0, sign))) found.push([at, at + sign, at - 2]);
    at += part.length;
  }
  return found;
}

/** A CSI with more parameters than this is no colour code: a mask of the value behind it does not cover it. */
const PARAMETERS = 16;
/** Parameters as a program writes them: at most {@link PARAMETERS} characters, no number of them over three digits.
 *  Anything else behind a key may be the value, and is masked inside its code. */
const ORDINARY_PARAMETERS = /^(?!.{17})[<=>?]?\d{0,3}(?:[;:]\d{0,3})*[ !"#$']?$/;

/** White space, at which a value is empty. */
const AT_SPACE = new RegExp(`[${SPACE}]`);
/** What would end a value. */
const IN_A_CODE = new RegExp(`[${SPACE}"']`);

/** What a code of {@link UNSEEN_AT} holds, by its groups: a title's text, a device string's body, or parameters that
 *  are not {@link ORDINARY_PARAMETERS}; "" for every other. */
function heldBy(params?: string, title?: string, body?: string): string {
  return params === undefined ? title ?? body ?? "" : ORDINARY_PARAMETERS.test(params) ? "" : params;
}

/** What a walk of {@link valueStart} came to: where it stopped, and the last place it set the value's start to. */
type Walk = { end: number; from: number };

/** What the walks over ONE text share: what some of them came to, by places they stood at (twice the place, and one
 *  more where it passed a blank there), what the codes they went through hold, and the places of {@link IN_A_CODE}. */
type Walks = { seen: Map<number, Walk>; hidden: Span[]; held: Set<number>; stops?: number[] };

const walksOver = (): Walks => ({ seen: new Map(), hidden: [], held: new Set() });

/** A walk is remembered at every this many of the places where another can come to it, so one that joins goes at most
 *  that far again, and a long text leaves few entries: a `Map` has a limit, which 16 MiB of places went over. */
const JOIN_EVERY = 16;

/** Is there what would end a value from `from` up to `end`? Asked by places, for the whole text once: the walks that
 *  join would each read the same stretch again. */
function endsWithin(text: string, from: number, end: number, walks: Walks): boolean {
  if (from >= end) return false;
  walks.stops ??= Array.from(text.matchAll(new RegExp(IN_A_CODE, "g")), (found) => found.index);
  return (walks.stops[upTo(walks.stops, end - 1) - 1] ?? -1) >= from;
}

/** Where the value that may follow the `=` ending at `at` starts: past blanks and quotes, each with what shows
 *  nothing in front of it. That is the value's start where something visible follows it, but for a code that was not
 *  ended, a title, a DCS-like string or a long CSI: there the value starts behind the introducer or the whole of it,
 *  so that a step which takes the sequence out takes the mask along. What such a code holds, and a CSI's parameters
 *  that are not {@link ORDINARY_PARAMETERS}, are put into `walks.hidden`: a step that takes single characters out shows
 *  them. Without `blanks` a blank counts only behind a code, which no source text has. Walked by hand: one repeating
 *  pattern overflows the stack on a long run.
 *
 *  What is left of a walk depends only on where it stands and on whether it passes a blank there, so a walk that comes
 *  to where another stood takes the rest from it: the same end, and the same start where that one set it further on.
 *  The answer is that of walking the whole way. A walk comes into a run of blanks and quotes only at its start (an `=`
 *  or a code stands in front), so nothing is asked or remembered inside one.
 *
 * @decision 9a7fe016 — what shows nothing is no value: masked, its `***` stands for one, and the real value behind a
 * blank or a line break is shown.
 * @decision 9a7fe016 — never pass a key over on the argument that its walk would end where another did: join the walks,
 * or a worker who chooses the text either shows a value or makes the cost the square of it. */
function valueStart(text: string, at: number, blanks: boolean, walks: Walks): number {
  let from = at;
  let next = at;
  const stood: number[] = [];
  let places = 0;
  for (let coded = false, inRun = false;;) {
    if (!inRun) {
      const state = next * 2 + (blanks || coded ? 1 : 0);
      const joined = walks.seen.get(state);
      if (joined) {
        if (joined.from > next) from = joined.from;
        next = joined.end;
        break;
      }
      if (++places % JOIN_EVERY === 0) stood.push(state);
    }
    inRun = false;
    UNSEEN_AT.lastIndex = next;
    const code = UNSEEN_AT.exec(text);
    if (code) {
      const { csi, params, final, osc, title, end, str, body, stop } = code.groups!;
      const intro = csi ?? osc ?? str;
      // what stripping and the runner's own marks stand for, as {@link SKIPPED} has it
      coded ||= csi ? final !== undefined : after(SKIPPED, text, next) >= 0;
      if (intro && (csi ? final : end ?? stop) === undefined) {
        next += intro.length;
        from = next;
        continue;
      }
      const inner = heldBy(params, title, body);
      // once for each code: what it holds is decided by where it stands
      if (inner && !walks.held.has(next)) {
        walks.held.add(next);
        walks.hidden.push([next + intro!.length, next + intro!.length + inner.length]);
      }
      next += code[0].length;
      if (osc || str || (csi && inner.length > PARAMETERS)) from = next;
      continue;
    }
    const mark = after(SKIPPED, text, next);
    if (mark >= 0) {
      coded = true;
      next = mark;
      continue;
    }
    const found = text[next];
    if (found === '"' || found === "'" || ((found === " " || found === "\t") && (blanks || coded))) {
      from = next += 1;
      inRun = true;
      continue;
    }
    break;
  }
  const walk = { end: next, from };
  for (const state of stood) walks.seen.set(state, walk);
  const found = text[next];
  // A stepped code may hold a blank or a quote (a CSI's intermediate): the value's end would be found there.
  return found === undefined || AT_SPACE.test(found) || endsWithin(text, from, next, walks) ? next : from;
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
    // In front of a line break only a run with an `ESC (`: stripping takes its ESC alone and leaves a `(B` that reads
    // as a value, with the real one behind the break.
    const run = text.slice(at + 1, end);
    if (run && !run.includes("@") && (/[ \t"']/.test(text[end] ?? "") || (/[\r\n]/.test(text[end] ?? "") && /\u001b[()*+]/.test(run)))) runs.push([at + 1, end]);
    // A walk never starts inside a run that was walked: a designation may end in `=`, and a chain of them would be
    // walked from each.
    at = Math.max(at, end - 1);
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
function valueOf(key: RegExp, text: string, at: number, blanks: boolean, walks: Walks): number {
  const sign = after(key, text, at);
  return sign < 0 ? -1 : valueStart(text, sign, blanks, walks);
}

/** Where the value of the assignment key that starts at `at` begins, or -1. */
function assigned(text: string, at: number, walks: Walks): number {
  ASSIGNMENT.lastIndex = at;
  const key = ASSIGNMENT.exec(text);
  return !key || (key[1]!.toLowerCase() === "_auth" && inAWord(text, at)) ? -1 : valueStart(text, ASSIGNMENT.lastIndex, true, walks);
}

/** Where the value of the parameter whose separator stands at `at` begins, or -1. Behind a `;` or a `#` no blank
 *  stands around the `=`, so that walk stops at a plain blank. */
function queried(text: string, at: number, walks: Walks): number {
  if (text[at] === ";" || text[at] === "#") return valueOf(text[at] === ";" ? AFTER_SEMICOLON : AFTER_HASH, text, at + 1, false, walks);
  const amp = text.startsWith("&amp;", at);
  const value = valueOf(AFTER_URL_SEPARATOR, text, at + (amp ? 5 : 1), true, walks);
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
      found.push([start, end, index]);
      copied = end;
    }
  }
  return found;
}

/** Where the credentials of `text` are, as it stands. */
function secretsAsWritten(text: string): Span[] {
  const held = userinfo(text);
  const walks = walksOver();
  const assignments = values(text, /_/g, (t, at) => assigned(t, at, walks), ASSIGNED_END, held);
  const queries = values(text, /[?&;#]/g, (t, at) => queried(t, at, walks), QUERIED_END, held);
  return [held, assignments, queries, walks.hidden].flat();
}

/** Is there anything in a text that a view takes out? Not global, so `test` keeps no place. */
const HOLDS_VANISHING = new RegExp(VANISHING_CHARS.source, "u");

/** What a view takes out as a terminal reads it, in three readings: without the sequences, which leaves what follows
 *  a lone ESC to be part of a key; without every whole code; and without the complete codes, which leaves what a
 *  title without an end holds. Each finds what the others cannot. */
const READINGS = [SEQUENCES, TERMINAL_CODES, COMPLETE_CODES].map((codes) => [codes, DESIGNATIONS, VANISHING_CHARS]);
/** Is there anything only the second reading takes out, and a title for the third to read otherwise? */
const HOLDS_MORE_CODES = /\u001b|[\u0090\u0098\u009e\u009f]/;
const HOLDS_TITLE = /\u001b\]|\u009d/;
const readings = (text: string): RegExp[][] => READINGS.slice(0, HOLDS_TITLE.test(text) ? 3 : HOLDS_MORE_CODES.test(text) ? 2 : 1);

/** The controls that stand alone: none is white space, ends or starts a code, or ends a title. Taken out, they leave
 *  every code whole, so a key split by one is read while what a title behind it holds is still in its title. */
const LONE_CONTROLS = /[\u0000-\u0006\u0008\u000e-\u001a\u001c-\u001f\u0080-\u008f\u0091-\u0097\u0099\u009a]/g;
const HOLDS_LONE = new RegExp(LONE_CONTROLS.source);
/** The views that keep the codes: without what nobody sees, and without the lone controls too. */
const invisibly = (text: string): RegExp[][] => HOLDS_LONE.test(text) ? [[INVISIBLE_CHARS], [INVISIBLE_CHARS, LONE_CONTROLS]] : [[INVISIBLE_CHARS]];

/** Where the credentials of `text` are. Beside the text itself it looks at it without the characters nobody sees
 *  and, unless the caller has stripped it, without what a terminal reads as well. A control character is never taken
 *  out ALONE: the rest of its sequence would then read as part of a value or a port, and text with no credential
 *  would change.
 *
 * @decision 9a7fe016 — what a later step removes hides no credential: look through all of it, and mask the ORIGINAL
 * text, never the view.
 * @decision 9a7fe016 — never take sequences out of a view of stripped text: what a strip left of one, or a code's
 * mark, then reads as another, and hiding depends on the mark. Exported for the row that counts the spans. */
export function secrets(text: string, stripped = false): Span[] {
  const written = secretsAsWritten(text);
  if (!HOLDS_VANISHING.test(text)) return written;
  const keys = new Set(keyStarts(text));
  const views = stripped ? [[INVISIBLE_CHARS]] : [...invisibly(text), ...readings(text)];
  // as written only: a view is not looked through again, or one that keeps an ESC would never end
  const found = views.flatMap((strips) => secretsStripped(text, keys, strips, secretsAsWritten));
  return written.concat(outsideCodes(text, found), stripped ? [] : inBodies(text));
}

/** The credentials a title or a device string holds whose key only reads once what nobody sees and the controls are
 *  gone from it: each such body is judged by itself, or no view that takes the code out whole would look at it. */
function inBodies(text: string): Span[] {
  return [...text.matchAll(CODE_BODIES)].flatMap((code) => {
    const body = code[1]!;
    // every credential a body can hold has a `=` or an `@`
    if (!/[=@]/.test(body) || !HOLDS_VANISHING.test(body)) return [];
    const from = code.index + code[0].length - body.length;
    return secretsStripped(body, new Set(keyStarts(body)), [VANISHING_CHARS], secretsAsWritten)
      .map(([start, end]): Span => [from + start, from + end]);
  });
}

/** `spans`, but one that lies wholly inside a complete code with its key in front of that code is what the code holds,
 *  or nothing: a view that took only the ESC out reads the rest of the code as a value.
 *
 * @decision 9a7fe016 — never drop a find whose key stands in the code with it, and never drop what the code holds: a
 * key split by what only a view reads through is found by nothing else. */
function outsideCodes(text: string, spans: Span[]): Span[] {
  const codes = [...text.matchAll(COMPLETE_CODES)];
  if (!codes.length) return spans;
  const starts = codes.map((code) => code.index);
  return spans.flatMap((span): Span[] => {
    const [start, end, key] = span;
    const code = codes[upTo(starts, start) - 1];
    if (!code || end > code.index + code[0].length || key === undefined || key >= code.index) return [span];
    // What the code holds is read by the pattern that found it: a second one can end earlier and leave the rest.
    const { params, title, body } = code.groups!;
    const inner = heldBy(params, title, body);
    // behind the introducer, of two characters from ESC and of one in 8 bits
    const from = code.index + (code[0][0] === "\u001b" ? 2 : 1);
    return inner ? [[from, from + inner.length]] : [];
  });
}

/** {@link maskCredentials} for a text the caller has stripped. */
const maskStripped = (text: string): string => masked(text, secrets(text, true));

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

/** A text with some of its characters taken out or marks put in, and where each of its places stands in the text it
 *  was made from. */
type View = { text: string; place: (at: number) => number };

/** How many of the ascending `places` are at most `at`. */
function upTo(places: number[], at: number): number {
  let low = 0;
  let high = places.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (places[middle]! <= at) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** `view` without what `strip` matches. It copies the slices between and remembers only where something went, so the
 *  cost does not grow with one entry for each character. */
function without(view: View, strip: RegExp): View {
  const { text, place } = view;
  const parts: string[] = [];
  const cuts: number[] = [];
  const gone = [0];
  let copied = 0;
  let length = 0;
  for (const found of text.matchAll(strip)) {
    parts.push(text.slice(copied, found.index));
    length += found.index - copied;
    copied = found.index + found[0].length;
    cuts.push(length);
    gone.push(gone[gone.length - 1]! + found[0].length);
  }
  if (!cuts.length) return view;
  parts.push(text.slice(copied));
  return { text: parts.join(""), place: (at) => place(at + gone[upTo(cuts, at)]!) };
}

/** `text` without what `strips` match, one after the other. */
const viewOf = (text: string, strips: RegExp[]): View => strips.reduce(without, { text, place: (at: number) => at });

/** `view` with a {@link MARK} before each `_` that stands at one of `keys` in the text. */
function withKeyMarks(view: View, keys: Set<number>): View {
  const { text, place } = view;
  const marks: number[] = [];
  let out = "";
  let copied = 0;
  for (let at = text.indexOf("_"); at >= 0; at = text.indexOf("_", at + 1)) {
    if (!keys.has(place(at))) continue;
    out += text.slice(copied, at);
    marks.push(out.length);
    out += MARK;
    copied = at;
  }
  if (!marks.length) return view;
  return { text: out + text.slice(copied), place: (at) => place(at - upTo(marks, at - 1)) };
}

/** Where an `_auth` that is a key starts: in the text, and in what each remover leaves of it, with its place in the
 *  text. There it is judged whether it ends a word.
 *
 * @decision 9a7fe016 — never look for a key with a pattern that skips between its letters: a worker chooses the text,
 * and such a pattern held the daemon for minutes. Look for plain `_auth` in views. */
function keyStarts(text: string): number[] {
  const found = new Set<number>();
  for (const strips of HOLDS_VANISHING.test(text) ? [[], [VANISHING_CHARS], ...readings(text)] : [[]]) {
    const view = viewOf(text, strips);
    for (const key of view.text.matchAll(/_auth/gi)) {
      const at = view.place(key.index);
      if (!inAWord(text, at)) found.add(at);
    }
  }
  return [...found].sort((a, b) => a - b);
}

/** `text`, which begins at `from` of the text `keys` were found in, with a {@link MARK} before each of them.
 *  A MARK of its own goes. */
function marked(text: string, keys: number[], from = 0): string {
  const cuts = keys.map((at) => at - from).filter((at) => at >= 0 && at < text.length);
  return [0, ...cuts].map((at, i) => text.slice(at, cuts[i]).replaceAll(MARK, "")).join(MARK);
}

/** `text` without its codes and `controls`, masked: for every text that is shown or stored. It is judged twice, as
 *  written and as it then stands, and both finds are masked in what stands: a code can hold a character of a key or
 *  of a `//`, and taking it out can make one. A find that was nothing but code leaves no `***`. `joins` matches the
 *  single breaks a caller goes on to make blanks, or to pick a part behind: both are judged with those as blanks too,
 *  while a key that a code holds is still there to be found.
 *
 * @decision 9a7fe016 — never mask only what is left of a text, nor only what was written: map both finds onto what
 * stands, and take out whole codes only, so that no later step meets a part of one.
 * @decision e06fa256 — never mask the values BEFORE stripping instead: that can cut a sequence or a `//` in two
 * and SHOW what follows. */
function cleanedAndMasked(input: string, controls: RegExp, joins?: RegExp): string {
  // Stripping can join a word to an `_auth` behind it, which then no longer reads as a key: a mark keeps it one.
  const view = withKeyMarks(viewOf(input, [new RegExp(MARK, "g"), TERMINAL_CODES, controls]), new Set(keyStarts(input)));
  /** How much of the view lies in front of the place `at` of the text. */
  const inView = (at: number): number => {
    let low = 0;
    let high = view.text.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (view.place(middle) < at) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  /** As it stands and, where asked and there is one, with a blank for each break of `joins`. Both are of one length,
   *  so the places are the same. */
  const judged = (text: string, find: (text: string) => Span[]): Span[] => {
    const joined = joins ? text.replace(joins, " ") : text;
    return joined === text ? find(text) : find(text).concat(find(joined));
  };
  const written = judged(input, secrets).map(([start, end]): Span => [inView(start), inView(end)]);
  const spans = written.filter(([start, end]) => end > start).concat(judged(view.text, (t) => secrets(t, true)));
  // A text's own MARK leaves with the marks, and may have split a key or a URL until then: mask once more.
  return maskStripped(masked(view.text, spans).replaceAll(MARK, ""));
}

/** One line, such as a file name: no control character, no credential. */
export function scrub(text: string): string {
  return cleanedAndMasked(text, CONTROLS);
}

/** {@link scrubLines} with the returns left as they are, for a caller that has still to take a line out of the text. */
export function scrubKeepingReturns(text: string, joins?: RegExp): string {
  return cleanedAndMasked(text, CONTROLS_BUT_RETURNS, joins);
}

/** A child's output or an error text: its lines are kept. Codes and controls go, since a colour code inside a key or
 *  a URL would hide it.
 *
 * @decision e06fa256 — turn returns into line feeds only AFTER the masking: a userinfo cut by one is judged by it. */
export function scrubLines(text: string): string {
  return scrubKeepingReturns(text).replace(/\r\n?/g, "\n");
}

/** Where the credentials of `name` are that show once `strips` are taken out of it, as places in `name` itself. */
function secretsStripped(name: string, keys: Set<number>, strips: RegExp[], find = secrets): Span[] {
  const view = withKeyMarks(viewOf(name, [new RegExp(MARK, "g"), ...strips]), keys);
  return find(view.text).filter(([start, end]) => end > start)
    .map(([start, end, key]): Span => [view.place(start), view.place(end - 1) + 1, key === undefined ? undefined : view.place(key)]);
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
  return cleanedAndMasked(text, CONTROLS_BUT_RETURNS, /\r(?!\n)/g).split("\n").map((line) => pick(line.split("\r"))).join("\n");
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
 *  null when that is too long to keep. Pass the previous result back in, starting from `""`.
 *
 *  The line starts behind a line FEED: a title may hold a return, with the key in front of it. Only a line too long
 *  to keep starts behind its last return, as a progress line writes itself over.
 *
 * @decision 9a7fe016 — never drop what stands in front of a lone return while it still fits: the cut behind it then
 * showed what a title held. */
export function growCutStart(start: string | null, dropped: string): string | null {
  const feed = dropped.lastIndexOf("\n");
  const before = feed < 0 ? start : "";
  const grown = (before ?? "") + dropped.slice(feed + 1);
  if (before !== null && grown.length <= CUT_START_CAP) return grown;
  // the last return may stand in what was kept before, not in what was just dropped
  const back = grown.lastIndexOf("\r");
  if (back < 0) return null;
  const rest = grown.slice(back + 1);
  return rest.length > CUT_START_CAP ? null : rest;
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
  // joined, so that an `=` inside a code a walk went through does not walk the rest of it again
  const walks = walksOver();
  if (to > from && (CODE_TAIL.test(kept.slice(from, to)) || pastCodes(kept, from) === to)) {
    // what `valueStart` would set aside to be masked lies in front of the value, which is left out whole here
    const value = valueStart(kept, to, true, walks);
    if (value > to) to = after(WORD_TO_SIGN, kept, value);
  }
  // stops at an `=`: the next key's, whose value the next turn takes
  for (let sign = after(SIGN, kept, to); sign >= 0; sign = after(SIGN, kept, to)) {
    to = after(WORD_TO_SIGN, kept, valueStart(kept, sign, true, walks));
  }
  return `${kept.slice(0, from)}***${kept.slice(to)}`;
}

/** Masks `kept`, whose first line lost `start` to a cut: the two are masked JOINED. When that masks nothing the
 *  fragment comes back as it was; otherwise the whole masked line does, `start` included. With the start too long
 *  to keep (null) the fragment loses its first word ({@link withoutLostStart}).
 *
 * @decision e06fa256 — never mask a cut fragment on its own: it may have lost the `scheme://` or the key. */
export function maskCut(start: string | null, kept: string): string {
  return maskCutWith(maskCredentials, start, kept);
}

function maskCutWith(mask: (text: string) => string, start: string | null, kept: string): string {
  if (start === null) return mask(withoutLostStart(kept));
  if (!start) return mask(kept);
  const end = kept.search(LINE_BREAK);
  const first = end < 0 ? kept : kept.slice(0, end);
  const line = start + first;
  const masked = mask(line);
  return (masked === line || !first ? first : masked) + mask(kept.slice(first.length));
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
  const shown = maskCutWith(maskStripped, cut, strip(marked(rest, keys, head?.length ?? 0))).replaceAll(MARK, "");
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
