// Pure, never-throwing replay of the pty output ring onto a small screen, then a read of claude's composer.
// For display and verification only; it never decides to clear anything, and `readable:false` means "hold".
// @decision 8eb004fb — never read a draft off the keystroke tracker for a discard confirm, and never treat an
// unreadable composer as an empty one.

/** Rows a readable composer may span; a taller one is reported unreadable and gets the fixed unreadable burst. */
export const COMPOSER_MAX_ROWS = 12;
/** A composer read from more than this many characters of ring is cut to the tail first (bounded work). */
export const COMPOSER_SCREEN_MAX_CHARS = 256 * 1024;

export type ComposerUnreadableReason =
  | "no-frame" | "no-prompt" | "unknown-cells" | "too-tall" | "wide-char" | "unsupported-sequence";

export type ComposerRead =
  | { readable: true; /** Composer text, rows joined with "\n", trailing blanks trimmed. "" when empty. */ text: string;
      /** Display rows the composer occupies (>=1). */ rows: number; empty: boolean;
      /** The cursor's row within the composer (0 = first), when the replay knows where the cursor is. */ cursorLine?: number }
  | { readable: false; reason: ComposerUnreadableReason;
      /** The read could not KNOW (a cell it needed was never painted in the rolled ring's window), as opposed to
       *  knowing the box is absent. Only set with `no-prompt`. */ blind?: boolean };

const PROMPT_GLYPH = "❯"; // HEAVY RIGHT-POINTING ANGLE QUOTATION MARK ORNAMENT: claude's prompt marker
const RULE_CHAR = "─"; // BOX DRAWINGS LIGHT HORIZONTAL: the rule above and below claude's input box
const NBSP = " "; // claude pads the prompt glyph with one of these
const MIN_RULE_RUN = 8;
/** Cells after the prompt glyph the numbered-option test can read: a space or NBSP, two digits, ".", a space. */
const NUMBERED_PROBE_CELLS = 6;

interface Screen {
  cols: number; rows: number;
  cells: (string | undefined)[][]; // undefined = unknown; "" = right half of a wide char
  dim: boolean[][]; // parallel to cells: true when the cell was painted under SGR 2 (faint)
  curDim: boolean;
  r: number; c: number; pendingWrap: boolean; cursorKnown: boolean;
  saved: { r: number; c: number } | null;
  tainted: boolean; wide: boolean;
}

function newScreen(cols: number, rows: number, fromStart: boolean): Screen {
  const cells: (string | undefined)[][] = [];
  const dim: boolean[][] = [];
  for (let i = 0; i < rows; i++) { cells.push(new Array<string | undefined>(cols).fill(undefined)); dim.push(new Array<boolean>(cols).fill(false)); }
  return { cols, rows, cells, dim, curDim: false, r: 0, c: 0, pendingWrap: false, cursorKnown: fromStart, saved: null, tainted: false, wide: false };
}

function charWidth(cp: number): 0 | 1 | 2 {
  if (cp < 0x300) return 1;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x20d0 && cp <= 0x20ff)) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}

function blankRow(s: Screen): (string | undefined)[] { return new Array<string | undefined>(s.cols).fill(" "); }
function noDimRow(s: Screen): boolean[] { return new Array<boolean>(s.cols).fill(false); }
function scrollUp(s: Screen, n: number): void {
  for (let i = 0; i < n; i++) { s.cells.shift(); s.cells.push(blankRow(s)); s.dim.shift(); s.dim.push(noDimRow(s)); }
}
function scrollDown(s: Screen, n: number): void {
  for (let i = 0; i < n; i++) { s.cells.pop(); s.cells.unshift(blankRow(s)); s.dim.pop(); s.dim.unshift(noDimRow(s)); }
}
function clampRow(s: Screen, r: number): number { return Math.max(0, Math.min(s.rows - 1, r)); }
function clampCol(s: Screen, c: number): number { return Math.max(0, Math.min(s.cols - 1, c)); }

function lineFeed(s: Screen): void {
  if (!s.cursorKnown) return;
  if (s.r >= s.rows - 1) scrollUp(s, 1); else s.r++;
}

function put(s: Screen, ch: string, width: 0 | 1 | 2): void {
  if (!s.cursorKnown) return;
  if (width === 0) return; // combining marks and joiners: the base cell already stands for them
  if (s.pendingWrap || s.c + width > s.cols) { s.c = 0; lineFeed(s); s.pendingWrap = false; }
  s.cells[s.r]![s.c] = ch; s.dim[s.r]![s.c] = s.curDim;
  if (width === 2) { s.cells[s.r]![s.c + 1] = ""; s.dim[s.r]![s.c + 1] = s.curDim; }
  s.c += width;
  if (s.c >= s.cols) { s.c = s.cols - 1; s.pendingWrap = true; }
}

function eraseRange(s: Screen, r: number, from: number, to: number): void {
  for (let c = Math.max(0, from); c <= Math.min(s.cols - 1, to); c++) { s.cells[r]![c] = " "; s.dim[r]![c] = false; }
}

function csi(s: Screen, params: string, final: string): void {
  if (/^[<=>?]/.test(params)) return; // private modes (bracketed paste, cursor visibility, ...): no effect on the grid
  const p = params.split(";").map((x) => (x === "" ? NaN : Number(x)));
  const n = (i: number, d: number): number => { const v = p[i]; return v === undefined || Number.isNaN(v) || v === 0 ? d : v; };
  switch (final) {
    case "H": case "f":
      s.r = clampRow(s, n(0, 1) - 1); s.c = clampCol(s, n(1, 1) - 1); s.cursorKnown = true; s.pendingWrap = false; return;
    case "A": if (s.cursorKnown) s.r = clampRow(s, s.r - n(0, 1)); s.pendingWrap = false; return;
    case "B": if (s.cursorKnown) s.r = clampRow(s, s.r + n(0, 1)); s.pendingWrap = false; return;
    case "C": if (s.cursorKnown) s.c = clampCol(s, s.c + n(0, 1)); s.pendingWrap = false; return;
    case "D": if (s.cursorKnown) s.c = clampCol(s, s.c - n(0, 1)); s.pendingWrap = false; return;
    case "E": if (s.cursorKnown) { s.r = clampRow(s, s.r + n(0, 1)); s.c = 0; } s.pendingWrap = false; return;
    case "F": if (s.cursorKnown) { s.r = clampRow(s, s.r - n(0, 1)); s.c = 0; } s.pendingWrap = false; return;
    case "G": s.c = clampCol(s, n(0, 1) - 1); s.pendingWrap = false; return;
    case "d": s.r = clampRow(s, n(0, 1) - 1); s.cursorKnown = true; s.pendingWrap = false; return;
    case "J": {
      const mode = Number.isNaN(p[0]!) || p[0] === undefined ? 0 : p[0]!;
      if (mode === 2 || mode === 3) { for (let r = 0; r < s.rows; r++) eraseRange(s, r, 0, s.cols - 1); return; }
      if (!s.cursorKnown) return;
      if (mode === 0) { eraseRange(s, s.r, s.c, s.cols - 1); for (let r = s.r + 1; r < s.rows; r++) eraseRange(s, r, 0, s.cols - 1); }
      else if (mode === 1) { for (let r = 0; r < s.r; r++) eraseRange(s, r, 0, s.cols - 1); eraseRange(s, s.r, 0, s.c); }
      return;
    }
    case "K": {
      if (!s.cursorKnown) return;
      const mode = Number.isNaN(p[0]!) || p[0] === undefined ? 0 : p[0]!;
      if (mode === 0) eraseRange(s, s.r, s.c, s.cols - 1);
      else if (mode === 1) eraseRange(s, s.r, 0, s.c);
      else if (mode === 2) eraseRange(s, s.r, 0, s.cols - 1);
      return;
    }
    case "X": if (s.cursorKnown) eraseRange(s, s.r, s.c, s.c + n(0, 1) - 1); return;
    case "P": { // delete characters: the rest of the row shifts left
      if (!s.cursorKnown) return;
      const row = s.cells[s.r]!; const drow = s.dim[s.r]!; const k = Math.min(n(0, 1), s.cols - s.c);
      row.splice(s.c, k); drow.splice(s.c, k);
      while (row.length < s.cols) { row.push(" "); drow.push(false); } return;
    }
    case "@": { // insert characters: the rest of the row shifts right
      if (!s.cursorKnown) return;
      const row = s.cells[s.r]!; const drow = s.dim[s.r]!; const k = Math.min(n(0, 1), s.cols - s.c);
      row.splice(s.c, 0, ...new Array<string | undefined>(k).fill(" ")); row.length = s.cols;
      drow.splice(s.c, 0, ...new Array<boolean>(k).fill(false)); drow.length = s.cols; return;
    }
    case "L": if (s.cursorKnown) { for (let i = 0; i < n(0, 1); i++) { s.cells.splice(s.r, 0, blankRow(s)); s.cells.pop(); s.dim.splice(s.r, 0, noDimRow(s)); s.dim.pop(); } } return;
    case "M": if (s.cursorKnown) { for (let i = 0; i < n(0, 1); i++) { s.cells.splice(s.r, 1); s.cells.push(blankRow(s)); s.dim.splice(s.r, 1); s.dim.push(noDimRow(s)); } } return;
    case "m": { // SGR: only faint (2) matters, to tell claude's dim Try placeholder from typed words
      if (params === "") { s.curDim = false; return; }
      const parts = params.split(";");
      for (let k = 0; k < parts.length; k++) {
        const part = parts[k]!;
        if (part.includes(":")) continue; // colon-form extended colour: carries its own arguments, never a faint toggle
        const v = part === "" ? 0 : Number(part);
        if (v === 38 || v === 48 || v === 58) { k += parts[k + 1] === "5" ? 2 : parts[k + 1] === "2" ? 4 : 0; continue; } // skip colour arguments
        if (v === 0 || v === 22) s.curDim = false;
        else if (v === 2) s.curDim = true;
      }
      return;
    }
    case "S": scrollUp(s, n(0, 1)); return;
    case "T": scrollDown(s, n(0, 1)); return;
    case "s": s.saved = { r: s.r, c: s.c }; return;
    case "u": if (s.saved) { s.r = s.saved.r; s.c = s.saved.c; s.pendingWrap = false; } return;
    case "r": if (params !== "") s.tainted = true; return; // a scroll region other than the whole screen: not modelled
    default: return; // modes (h/l), device reports, cursor style: no effect on the grid
  }
}

/** Replay `raw` onto a fresh `cols` x `rows` screen. Exported for tests. */
export function replayScreen(raw: string, cols: number, rows: number, fromStart: boolean): Screen {
  const s = newScreen(cols, rows, fromStart);
  const n = raw.length;
  let i = 0;
  while (i < n) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = raw[i + 1];
      if (next === "[") {
        let j = i + 2;
        while (j < n && raw.charCodeAt(j) >= 0x30 && raw.charCodeAt(j) <= 0x3f) j++;
        const params = raw.slice(i + 2, j);
        while (j < n && raw.charCodeAt(j) >= 0x20 && raw.charCodeAt(j) <= 0x2f) j++;
        if (j >= n) break; // a truncated tail sequence
        csi(s, params, raw[j]!);
        i = j + 1;
      } else if (next === "]") { // OSC: skip to BEL or ST
        let j = i + 2;
        while (j < n && raw.charCodeAt(j) !== 0x07 && !(raw.charCodeAt(j) === 0x1b && raw[j + 1] === "\\")) j++;
        i = raw.charCodeAt(j) === 0x07 ? j + 1 : j + 2;
      } else if (next === "(" || next === ")" || next === "*" || next === "+" || next === "#") i += 3;
      else if (next === "7") { s.saved = { r: s.r, c: s.c }; i += 2; }
      else if (next === "8") { if (s.saved) { s.r = s.saved.r; s.c = s.saved.c; s.pendingWrap = false; } i += 2; }
      else if (next === "M") { s.tainted = true; i += 2; } // reverse index
      else i += 2; // = > c and other two-byte escapes
      continue;
    }
    if (code === 0x0d) { s.c = 0; s.pendingWrap = false; i++; continue; }
    if (code === 0x0a) { lineFeed(s); i++; continue; }
    if (code === 0x08) { if (s.cursorKnown) s.c = Math.max(0, s.c - 1); s.pendingWrap = false; i++; continue; }
    if (code === 0x09) { if (s.cursorKnown) s.c = Math.min(s.cols - 1, (Math.floor(s.c / 8) + 1) * 8); i++; continue; }
    if (code < 0x20 || code === 0x7f) { i++; continue; }
    const cp = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const w = charWidth(cp);
    if (w !== 1) s.wide = true;
    put(s, ch, w);
    i += ch.length;
  }
  return s;
}

function rowRuleRun(row: (string | undefined)[]): boolean {
  let run = 0;
  for (const c of row) { if (c === RULE_CHAR) { if (++run >= MIN_RULE_RUN) return true; } else run = 0; }
  return false;
}

function rowText(row: (string | undefined)[]): string {
  let out = "";
  for (const c of row) out += c === undefined ? " " : c;
  return out;
}

/**
 * Read the composer off the ring text. `fromStart` = the ring still holds everything since spawn (nothing
 * rolled off), so an untouched cell is a blank one. `cols`/`rows` are the pty's pinned grid.
 *
 * Only claude's input BOX is a composer: a rule row, the prompt rows (the first opens with the prompt glyph in
 * column 0), then a rule row. A prompt glyph anywhere else (a transcript line, a dialog's selected option) is
 * `no-prompt`, and a caller must not write into it. On a rolled ring (`!fromStart`) every cell of every prompt
 * row, full width, must have been painted or explicitly erased inside the window, else the read is `unknown-cells`.
 */
export function readComposerFromRing(ring: string, cols: number, rows: number, fromStart: boolean): ComposerRead {
  try {
    if (!(cols > 0 && rows > 0)) return { readable: false, reason: "no-frame" };
    const raw = ring.length > COMPOSER_SCREEN_MAX_CHARS ? ring.slice(-COMPOSER_SCREEN_MAX_CHARS) : ring;
    const s = replayScreen(raw, cols, rows, fromStart && ring.length <= COMPOSER_SCREEN_MAX_CHARS);
    if (s.tainted) return { readable: false, reason: "unsupported-sequence" };
    let rule = -1;
    for (let r = rows - 1; r >= 0; r--) if (rowRuleRun(s.cells[r]!)) { rule = r; break; }
    if (rule < 1) return { readable: false, reason: "no-frame" };
    // Walk up from the closing rule to the prompt glyph that opens the box, which must sit directly under a rule row.
    let prompt = -1;
    let stopped = false; // the walk ended on a glyph row or on another rule row, not by running out of rows
    for (let r = rule - 1; r >= 0 && r >= rule - 1 - COMPOSER_MAX_ROWS; r--) {
      if (rowRuleRun(s.cells[r]!)) { stopped = true; break; }
      if (s.cells[r]![0] === PROMPT_GLYPH) { stopped = true; if (r >= 1 && rowRuleRun(s.cells[r - 1]!)) prompt = r; break; }
    }
    // A walk that meets a rule row with no glyph on the way (a bordered dialog) is `no-prompt`; `too-tall` is only
    // for a walk that ran out of rows. Neither establishes the box, so neither may ever be written into.
    if (prompt < 0) return { readable: false, reason: stopped ? "no-prompt" : "too-tall" };
    // A numbered selected option ("❯ 1. Yes") opening a rule-bounded block is a dialog's option list, not a draft.
    // A human whose draft really starts "1. " gets `no-prompt` too, and the discard refuses (the safe direction).
    // On a rolled ring an unpainted cell reads as a space, which would hide the digits: if any cell the test reads
    // (the glyph's neighbours through the "N. ") was never painted, the test cannot run, so the row is NOT a composer.
    if (!fromStart) for (let c = 1; c <= NUMBERED_PROBE_CELLS; c++) if (s.cells[prompt]![c] === undefined) return { readable: false, reason: "no-prompt", blind: true };
    if (/^[\s ]*\d{1,2}\.\s/.test(rowText(s.cells[prompt]!).slice(PROMPT_GLYPH.length))) return { readable: false, reason: "no-prompt" };
    const lines: string[] = [];
    let allDim = true; // every painted non-blank cell of the composer text is faint (claude's own placeholder)
    for (let r = prompt; r < rule; r++) {
      const row = s.cells[r]!;
      let last = -1;
      for (let c = cols - 1; c >= 0; c--) if (row[c] !== undefined && row[c] !== " ") { last = c; break; }
      if (!fromStart) for (let c = 0; c < cols; c++) if (row[c] === undefined) return { readable: false, reason: "unknown-cells" };
      let text = "";
      for (let c = 0; c <= last; c++) {
        const cell = row[c];
        if (cell === undefined) text += " ";
        else {
          text += cell;
          if ((r !== prompt || c > 0) && cell !== " " && cell !== "" && cell !== NBSP && !s.dim[r]![c]) allDim = false;
        }
      }
      text = text.split(NBSP).join(" ");
      if (r === prompt) text = text.slice(PROMPT_GLYPH.length).replace(/^ /, "");
      else text = text.replace(/^ {1,2}/, "");
      lines.push(text);
    }
    // Wide characters shift every later column in a row; a composer that holds one is not read.
    if (lines.some((l) => { for (const ch of l) if (charWidth(ch.codePointAt(0)!) !== 1) return true; return false; })) {
      return { readable: false, reason: "wide-char" };
    }
    while (lines.length > 1 && lines[lines.length - 1]!.trim() === "") lines.pop();
    // claude's placeholder is FAINT text with the cursor parked at its start. The same words typed are a draft, so
    // the text alone never makes it a placeholder.
    const placeholder = lines.length === 1 && /^Try ".*"$/.test(lines[0]!.trim()) && allDim && s.r === prompt && s.c === 2;
    const text = placeholder ? "" : lines.join("\n").replace(/\s+$/, "");
    const cursorLine = s.cursorKnown && s.r >= prompt && s.r < rule ? s.r - prompt : undefined;
    return { readable: true, text, rows: Math.max(1, rule - prompt), empty: text.trim() === "", ...(cursorLine !== undefined ? { cursorLine } : {}) };
  } catch {
    return { readable: false, reason: "no-frame" };
  }
}

/** The fingerprint a screen-read discard confirm sends back. Hashes what the human was SHOWN. */
export function composerReadKey(read: ComposerRead): string {
  return read.readable ? `text:${read.text}` : "unreadable";
}
