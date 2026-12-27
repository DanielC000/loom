/**
 * The neutraliser for text that must not forge a Loom frame. A leaf: it imports nothing that reaches git or the
 * database, so the git layer can use it without an import cycle. `current-plan.ts` re-exports it.
 */
import { FRAME_CONFUSABLES } from "./frame-confusables.js";
import { stripEscapeAndControlChars } from "../security/control-chars.js";
import { INVISIBLE_CHARS } from "../security/invisible.js";

const COMBINING_MARK_RE = /^\p{M}$/u;
/** Dropped from the PROJECTION only (never from the output): blanks (spaces, tab, U+2800, LS, PS, CR), so `[ loom:` match.
 *  A real line feed is deliberately kept: it is a genuine break. */
const BLANK_RE = /^[\p{Zs}\p{Zl}\p{Zp}\t\r⠀]$/u;
const NON_ASCII_OPEN_PUNCT_RE = /^[^\x00-\x7f]$/u;
const OPEN_PUNCT_RE = /^\p{Ps}$/u;
/** A Loom frame opener (`[loom:`, `[/loom:`) or the collapsed paste placeholder prefix (`[Pasted text #`). Blanks are
 *  already dropped from the projection, so the spaces of the placeholder are bridged (`pastedtext#`); a real line
 *  feed is kept and still breaks the match. */
const FRAME_RE = /\[(\/?loom:|pastedtext#)/gi;

/** Project ONE code point to what a reader may see it as: "" (dropped), or its folded/confusable form. */
function projectCodePoint(cp: string): string {
  const direct = FRAME_CONFUSABLES.get(cp.codePointAt(0)!);
  if (direct !== undefined) return direct;
  // Non-ASCII opening punctuation (e.g. U+3010 `【`, which UTS #39 does not list) reads as a bracket.
  if (NON_ASCII_OPEN_PUNCT_RE.test(cp) && OPEN_PUNCT_RE.test(cp)) return "[";
  // Table first, THEN drop: some confusable sources are themselves combining marks (e.g. U+0903 `ः` looks like `:`).
  if (COMBINING_MARK_RE.test(cp) || BLANK_RE.test(cp)) return "";
  let r = "";
  for (const u of cp.normalize("NFKD")) {
    if (COMBINING_MARK_RE.test(u) || BLANK_RE.test(u)) continue;
    const c = FRAME_CONFUSABLES.get(u.codePointAt(0)!);
    r += c !== undefined ? c : NON_ASCII_OPEN_PUNCT_RE.test(u) && OPEN_PUNCT_RE.test(u) ? "[" : u;
  }
  return r;
}

/** Make the plan body unable to forge a Loom frame or the closing fence, wherever it sits:
 *  (1) strip every Default_Ignorable / Cf char and U+007F (DEL — the composer models it as a backspace) from the
 *      body, anywhere (U+FEFF BOM included);
 *  (2) MATCH on a projection of the stripped text — per code point: combining marks and horizontal blanks dropped,
 *      a single-code-point UTS #39 confusable of `[ / l o m : p a s t e d x #` (table: `frame-confusables.ts`) or non-ASCII opening
 *      punctuation mapped to its prototype, everything else NFKD-folded — while an index map ties each projected
 *      unit back to its original offset;
 *  (3) ESCAPE in the original: insert a backslash immediately before the original code point that projected to the
 *      `[` of every `[loom:` / `[/loom:` / `[Pasted text #` (case-insensitive, NO line anchor — a mid-line occurrence
 *      counts; card a4e7b72f added the paste-placeholder prefix, whose bare form agents are taught is Loom's own write), unless the
 *      run of backslashes already before it has ODD length (an escape already). An attacker-written `\\[loom:` has an
 *      even run, so it gets a third backslash.
 *  Nothing else is rewritten, so CJK, accents and ligatures survive byte-for-byte — but the stripped invisibles are
 *  gone, which includes VS16 (⚠️ → ⚠) and tag characters (subdivision flags lose their tags); that is deliberate
 *  (bidi overrides and tags can visually reorder text into a frame). Idempotent by the parity rule.
 *  STILL OPEN: multi-code-point confusables (`(l)`, `|o|`; `rn` is covered only as the single code points that share
 *  its skeleton), UTS-listed `m` lookalikes under another prototype (ᴍ U+1D0D, м U+043C → `ʍ`), unlisted bracket and
 *  colon shapes (⎡⎢⎣ ⌜ ┌, ፡ ⦂ ⠆, Pi brackets U+2E02/2E0C/2E1C), unlisted `#` shapes (♯ ⌗ ⴼ ǂ №; `#` has no table
 *  entry, only NFKD folds such as U+FF03), small caps (ᴘᴀꜱᴛᴇᴅ ᴛᴇxᴛ: only ꜱ is caught), Cyrillic т (prototype ᴛ), a lookalike
 *  whose prototype is a different skeleton even after the mark strip (e.g. ᴍ, м, т above), a letter whose prototype is a
 *  NON-target base letter plus a mark, near-placeholders without a `#`
 *  (`[Pasted text 3]`, `[Pasted image #1]`; the `#` is required by ruling), and anything else a font draws alike.
 *
 *  @decision e9e3ed33 — match on the projection, escape in the original; never NFKC-fold and emit the whole body.
 *  @decision a4e7b72f — the `[Pasted text #` prefix rides the same projection; the table gained its letters as targets.
 *  NOT exported: a caller on relayed text must go through `neutraliseLoomFrames` (strip first). */
function neutraliseFramesOnStrippedText(body: string): string {
  const text = body.replace(INVISIBLE_CHARS, ""); // invisible, so none may hide inside a frame prefix
  let proj = "";
  const map: number[] = []; // projected UTF-16 unit index -> original UTF-16 offset
  let off = 0;
  for (const cp of text) {
    const p = projectCodePoint(cp);
    for (let k = 0; k < p.length; k++) map.push(off);
    proj += p;
    off += cp.length;
  }
  let out = "";
  let last = 0;
  for (const m of proj.matchAll(FRAME_RE)) {
    const at = map[m.index ?? 0] ?? 0;
    let run = 0;
    while (at - 1 - run >= 0 && text.charCodeAt(at - 1 - run) === 0x5c) run++;
    out += text.slice(last, at) + (run % 2 === 0 ? "\\" : "");
    last = at;
  }
  return out + text.slice(last);
}

/** THE relay entry: strip ESC/C0(excl. \t\n\r)/C1 FIRST (the same strip `pty/host.ts` applies at submit, which
 *  runs AFTER this), then neutralise. Without the strip, `[\x1bloom:x]` is escaped-free here (ESC splits the
 *  frame) and the submit strip then rejoins it into a LIVE `[loom:x]`; `\\` + ESC + `[loom:` likewise miscounts the
 *  backslash parity. Every relay site calls this; the unstripped matcher above is deliberately not exported.
 *  @decision d1d876f7 — never call the raw neutraliser on relayed text. */
export function neutraliseLoomFrames(body: string): string {
  return neutraliseFramesOnStrippedText(stripEscapeAndControlChars(body).text);
}

/** @decision c78f6574 — one-line untrusted text: collapse line breaks (CR, LF, NEL, VT, FF, LS, PS) to a space BEFORE
 *  `neutraliseLoomFrames` (an LF inside `[\nloom:` would otherwise break the frame match, and a later collapse would
 *  rejoin an unescaped `[ loom:`; the strip would also glue words across NEL/VT/FF). */
const ONE_LINE_BREAKS_RE = new RegExp("[\\r\\n\\v\\f\\u0085\\u2028\\u2029]+", "g");
export function neutraliseOneLineText(s: string): string {
  return neutraliseLoomFrames(s.replace(ONE_LINE_BREAKS_RE, " "));
}

/** Head-truncate to at most `max` UTF-16 units without splitting a surrogate pair. */
export function sliceByCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1; // a high surrogate at the cut: drop it
  return text.slice(0, end);
}
