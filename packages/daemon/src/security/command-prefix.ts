/**
 * Keeps a turn Loom writes from opening the CLI composer's shell mode: a text pasted into an empty prompt
 * that starts with `!` runs on the host, with no model, classifier or disallow list in between.
 *
 * @decision 4050bdf1 — apply only at the `submit()`/`submitCodex()` chokepoint, after the control-byte strip
 * (and after codex's ASCII fold); never at a producer.
 *
 * Deliberately wider than the CLI's own rule: leading white space, control, format, combining and
 * default-ignorable code points are skipped, and the next one counts if its NFKC form starts with `!`.
 *
 * Pure + db/fs-free, like `control-chars.ts`.
 */

/** Put in front of the untouched original. Not a `[loom:` tag, so nothing classifies it as a Loom frame. */
export const NOT_A_COMMAND_PREFIX = "[not run as a command, sent as text] ";

const SKIPPED_LEAD_RE = /^[\s\p{C}\p{M}\p{Default_Ignorable_Code_Point}\u2800]*/u;

export function opensShellMode(text: string): boolean {
  const lead = SKIPPED_LEAD_RE.exec(text)![0].length;
  const first = text.codePointAt(lead);
  return first !== undefined && String.fromCodePoint(first).normalize("NFKC").startsWith("!");
}

/** `text` unchanged unless it would open shell mode. Idempotent. */
export function guardCommandPrefix(text: string): string {
  return opensShellMode(text) ? NOT_A_COMMAND_PREFIX + text : text;
}
