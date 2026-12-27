/**
 * What some step between a text and its reader takes out, so that the words around it join up. One set for whoever
 * removes it and whoever has to see through it: a remover that takes anything else opens a way past the masker.
 * The tab, the line feed and the carriage return are not in it: they separate.
 *
 * All are global: use them with `replace` and `matchAll` only, which leave no `lastIndex`.
 */

/** Every Unicode Default_Ignorable_Code_Point and general-category Cf char, and U+007F (property escapes, so the set
 *  tracks the engine's Unicode tables): what a reader does not see. */
export const INVISIBLE_CHARS = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u007f]/gu;

/** {@link INVISIBLE_CHARS}, the C0 and C1 controls but those three, and the Unicode line separators. */
export const VANISHING_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;

/** `ESC (` and its like, which {@link TERMINAL_SEQUENCES} does not hold. */
export const DESIGNATIONS = /\u001b[()*+][0-~]/g;

/** The introducers of the DCS, SOS, PM and APC strings. A string's body holds none, and no ESC and no line break, so
 *  no walk that starts at one reads past the next. */
const STRING_INTRO = "\\u001b[PX^_]|[\\u0090\\u0098\\u009e\\u009f]";
const STRING_BODY = "[^\\n\\r\\u001b\\u0090\\u0098\\u009c\\u009e\\u009f]*";
const STRING_END = "\\u001b\\\\|\\u009c";

/** A designation or a two-character escape (`ESC (B`, `ESC 7`, `ESC M`): an ESC, intermediates, one character. */
const ESCAPE = "\\u001b(?:[ -/]+[0-~]|[0-~])";

/** ONE thing that shows nothing, at `lastIndex`: a CSI (parameters `0-?`, intermediates `space-/`, `final`), a title
 *  code (`title`, `end`), a DCS-like string (`body`, `stop`), an {@link ESCAPE}, or a character of
 *  {@link VANISHING_CHARS}. A code without its `final`, `end` or `stop` still matches: a step takes only its first
 *  characters out, so only those are nothing. Sticky: set `lastIndex` first. */
export const UNSEEN_AT = new RegExp(
  `(?<csi>\\u001b\\[|\\u009b)(?<params>[0-?]*[ -/]*)(?<final>[@-~])?|(?<osc>\\u001b\\]|\\u009d)(?<title>[^\\n\\u0007\\u001b\\u009c\\u009d]*)(?<end>\\u001b\\\\|[\\u0007\\u009c])?|(?<str>${STRING_INTRO})(?<body>${STRING_BODY})(?<stop>${STRING_END})?|${ESCAPE}|${VANISHING_CHARS.source}`,
  "uy",
);

/** A whole CSI or OSC terminal sequence, 7-bit or 8-bit. Neither runs past the end of its line. */
export const TERMINAL_SEQUENCES = /(?:\u001b\[|\u009b)[ -?]*[@-~]?|(?:\u001b\]|\u009d)[^\n\u0007\u001b\u009c]*(?:\u001b\\?|[\u0007\u009c])?/g;

/** Every whole code a terminal reads and does not show: a CSI and a title as {@link TERMINAL_SEQUENCES} has them, a
 *  DCS-like string with its end, and an {@link ESCAPE}, which is also all that goes of a string without one. Unlike
 *  there, a title never takes the ESC of the code behind it: what is left of that code would show. An escape stays where an `_auth=` and
 *  its value follow it directly: `(B_auth=***` is what `test/fixtures/mask-rows.json` shares with the Rust port. */
export const TERMINAL_CODES = new RegExp(
  `(?:${STRING_INTRO})${STRING_BODY}(?:${STRING_END})|(?:\\u001b\\[|\\u009b)[ -?]*[@-~]?|(?:\\u001b\\]|\\u009d)[^\\n\\u0007\\u001b\\u009c]*(?:${STRING_END}|\\u0007)?|${ESCAPE}(?!_auth[A-Za-z]{0,5}=[!-~])`,
  "g",
);

/** Only the codes that have their end: of one without it just the introducer goes, so what stands in it stays. For a
 *  view of the masker's, never for what is shown: a key in a title without an end is read this way alone. No body
 *  holds its own introducer, or each of a run of them would be read to the end for a terminator that must follow.
 *  What a code holds is named as in {@link UNSEEN_AT}: `body`, `params`, `title`. */
export const COMPLETE_CODES = new RegExp(
  `(?:${STRING_INTRO})(?<body>${STRING_BODY})(?:${STRING_END})|(?:\\u001b\\[|\\u009b)(?<params>[0-?]*[ -/]*)[@-~]|(?:\\u001b\\]|\\u009d)(?<title>[^\\n\\u0007\\u001b\\u009c\\u009d]*)(?:${STRING_END}|\\u0007)|${ESCAPE}`,
  "g",
);

/** What a title or a DCS-like string holds, its end there or not: group 1. No body holds an introducer of these, an
 *  ESC or a line feed, so the bodies of a text are apart and judging each by itself stays linear. A return it holds,
 *  as a title does: a key behind one is in the body still. */
export const CODE_BODIES = new RegExp(
  `(?:\\u001b\\]|\\u009d|${STRING_INTRO})([^\\n\\u0007\\u001b\\u0090\\u0098\\u009c\\u009d\\u009e\\u009f]*)`,
  "g",
);
