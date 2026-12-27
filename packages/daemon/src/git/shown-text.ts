/**
 * Git's, a hook's or a file's text on its way into a prompt: bounded, without credentials, without a live `[loom:`
 * frame. Always in this order:
 *
 *  1. MASK what was written. A rewrite can take off the key or the `scheme://` that says a secret is one.
 *  2. REWRITE, where a caller removes, joins or replaces something.
 *  3. MASK again: a rewrite can make a key or an address out of what was none.
 *  4. CUT, by one of the functions here. A cut in front of the masking takes off the `@` or the key the same way.
 *  5. NEUTRALISE. A cut that drops the start can drop the backslash in front of a frame, so it comes before this.
 *
 * A caller hands its rewrite in and never changes a text in front of these. Words of Loom's own go around the result,
 * never into the rewrite. Nothing may cut the START of what these return. A cut of its end is safe.
 *
 * @decision 9a7fe016 — mask, rewrite, mask, cut, neutralise: never rewrite or cut a text these have not masked, and
 * never cut the front of one they have neutralised.
 */
import { maskCredentials, scrubKeepingReturns, scrubLines }from "../security/mask-credentials.js";
import { neutraliseLoomFrames, neutraliseOneLineText, sliceByCodePoints } from "../sessions/neutralise-frames.js";

/** The most that is masked: a child's output has no bound, and masking runs on the daemon's thread. */
const WINDOW = 64 * 1024;

/** What a hook printed, or an error that may hold it: its end says why. */
export const HOOK_OUTPUT_TAIL = 1500;

/** What a caller does to a text between its two masks. It is given at most {@link WINDOW} characters. */
export type Rewrite = (masked: string) => string;

/** Each character of a line break, for a function that puts its text on one line. */
const BREAKS = /[\r\n]/g;

/** Steps 2 and 3, over a text that step 1 has masked. */
const rewritten = (masked: string, rewrite?: Rewrite): string => rewrite ? scrubKeepingReturns(rewrite(masked)) : masked;

/** The end of `raw` that is worth masking. A line the window cut goes whole: it may have lost its `scheme://` or key.
 *  When nothing but that line is there, the answer says what was withheld. */
export function tailWindow(raw: string): string {
  if (raw.length <= WINDOW) return raw;
  const cut = raw.slice(-WINDOW);
  const end = cut.indexOf("\n");
  const kept = end < 0 ? "" : cut.slice(end + 1);
  return kept.trim() ? kept : withheld(raw);
}

/** Loom's own words for a text of which a window holds nothing but a cut line. */
const WITHHELD = "(one line of more than ";
const withheld = (raw: string): string => `${WITHHELD}${WINDOW} characters was withheld, too long to mask: ${raw.length} characters in all)`;

/** Is `line` the note that a line was withheld? */
export const isWithheld = (line: string): boolean => line.startsWith(WITHHELD);

/** The start of `raw` that is masked, masked, its returns kept. `joins` as `scrubKeepingReturns` takes it. A line the
 *  window cut goes whole, as at the end ({@link tailWindow}): the `@` that makes a userinfo one may stand behind the
 *  cut.
 *
 * @decision 9a7fe016 — never show part of a cut line, and never judge where one is safe to cut: a code can take the
 * `//`, and a device string's `/` reads as the end of an address. */
function maskedStart(raw: string, joins?: RegExp): string {
  if (raw.length <= WINDOW) return scrubKeepingReturns(raw, joins);
  const cut = raw.slice(0, WINDOW);
  const kept = cut.slice(0, cut.lastIndexOf("\n") + 1);
  return kept.trim() ? scrubKeepingReturns(kept, joins) : withheld(raw);
}

/** A text too long to mask whole, for a caller that picks a line of it: its start, masked, and the whole lines of its
 *  end. A text that is not too long comes back as it is, so a caller knows that something was left out. */
export function maskableEnds(raw: string, joins?: RegExp): string {
  if (raw.length <= WINDOW) return raw;
  const start = maskedStart(raw, joins);
  const end = tailWindow(raw);
  // One note, not two, when neither window holds a whole line.
  return start === end ? end : `${start}\n${end}`;
}

// For what is NOT put into a prompt (an HTTP answer, a line for a log or an event): masked, nothing neutralised,
// and no byte of a text without a credential changed.

/** The start of `raw`: all of it, or the whole lines of its window. */
export function maskedHead(raw: string): string {
  if (raw.length <= WINDOW) return maskCredentials(raw);
  const cut = raw.slice(0, WINDOW);
  const kept = cut.slice(0, cut.lastIndexOf("\n") + 1);
  return kept.trim() ? maskCredentials(kept) : withheld(raw);
}

/** The end of `raw`, for a caller whose reason stands there; what was left out is said in front. */
export function maskedTail(raw: string): string {
  if (raw.length <= WINDOW) return maskCredentials(raw);
  const kept = tailWindow(raw);
  return `${raw.endsWith(kept) ? `(${raw.length - kept.length} characters left out) ` : ""}${maskCredentials(kept)}`;
}

/** `raw`'s first line, taken out of the masked text and judged as cut: what stood behind it may make it a password. */
export function maskedLine(raw: string): string {
  const masked = maskedHead(raw);
  const end = masked.indexOf("\n");
  if (end < 0 && raw.length <= WINDOW) return masked;
  const line = end < 0 ? masked : masked.slice(0, end).replace(/\r$/, "");
  return maskCredentials(`${line}\r`).slice(0, -1);
}

/** The start of `raw`, its lines kept, `…` behind it when there was more. */
export function shownHead(raw: string, cap: number, rewrite?: Rewrite): string {
  const masked = rewritten(maskedStart(raw), rewrite).replace(/\r\n?/g, "\n");
  const text = sliceByCodePoints(masked, cap);
  return `${neutraliseLoomFrames(text)}${raw.length > WINDOW || text.length < masked.length ? "…" : ""}`;
}

/** The start of `raw`'s first line. The line is taken out of the MASKED text, never masked by itself: what stands
 *  behind its end says whether it holds a password. */
export function shownLine(raw: string, cap: number, rewrite?: Rewrite): string {
  const first = maskedStart(raw, BREAKS);
  // A return that no line feed follows is a blank on the line that is shown, so it is made one here, in front of the
  // second mask: `_authToken=<CR>secret` is a key with its value only then.
  const join = (text: string): string => (rewrite ? rewrite(text) : text).replace(/\r(?!\n)/g, " ");
  const masked = rewritten(first, rewrite || /\r(?!\n)/.test(first) ? join : undefined);
  const end = masked.indexOf("\n");
  let line = end < 0 ? masked : masked.slice(0, end).replace(/\r$/, "");
  // Cut at its end, so judged as cut: a return behind it is what the masker reads that from.
  if (end >= 0 || raw.length > WINDOW) line = maskCredentials(`${line}\r`).slice(0, -1);
  return neutraliseOneLineText(sliceByCodePoints(line, cap));
}

/** The end of `raw`, its lines kept. What was left out is said in front, in Loom's own words (`leftOut`). */
export function shownTail(raw: string, cap: number, rewrite?: Rewrite, leftOut = (count: number): string => `(${count} characters left out) `): string {
  const kept = tailWindow(raw);
  const masked = rewritten(scrubKeepingReturns(kept), rewrite).replace(/\r\n?/g, "\n").trimEnd();
  let from = Math.max(0, masked.length - cap);
  if (/^[\udc00-\udfff]/.test(masked.slice(from, from + 1))) from += 1;
  // A text that is not the end of `raw` is Loom's own word on what was withheld: nothing to count in front of it.
  const left = raw.endsWith(kept) ? raw.length - kept.length + from : from;
  return `${left > 0 ? leftOut(left) : ""}${neutraliseLoomFrames(masked.slice(from))}`;
}

/** A gate's output, which its runner has masked and bounded: whole, its lines and tabs kept, and nothing left in it
 *  that acts on a terminal or ends a paste. The frames are neutralised where it is put into a prompt.
 *
 * @decision 9a7fe016 — never take the line breaks out of it: the lines glue into keys and addresses that were none. */
export function shownOutput(raw: string): string {
  return scrubLines(raw);
}

/** A gate runner whose result may be stored and shown: its two texts are cleaned where the result is received, so
 *  that an event, a verdict, a history row and a prompt hold the same. The fields the retry reads stay raw.
 *
 * @decision 9a7fe016 — never call a gate runner without this: the neutraliser further on takes a control character
 * out alone, which the masker has not looked at. */
export function shownRunner<A extends unknown[], R extends { outputTail?: string; failingTest?: string }>(
  run: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    const result = await run(...args);
    return {
      ...result,
      ...(result.outputTail ? { outputTail: shownOutput(result.outputTail) } : {}),
      ...(result.failingTest ? { failingTest: scrubLines(shownOutput(result.failingTest).replace(/\n+/g, " ")) } : {}),
    };
  };
}

/** A gate's output as a one-line reason:{@link shownOutput} first. The neutraliser takes a control character out
 *  ALONE, which the masker has not looked at, so it never gets a runner's text as it stands. */
export function shownOutputLine(raw: string): string {
  // Its lines are joined in front of a second mask: a key and the value on the next line are one only then.
  return neutraliseOneLineText(scrubLines(scrubKeepingReturns(raw, BREAKS).replace(/[\r\n]+/g, " ")));
}
