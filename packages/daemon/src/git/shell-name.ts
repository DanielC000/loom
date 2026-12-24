/**
 * How a name Loom lists is written behind a command: for Git Bash only, in single quotes, or not at all.
 *
 * @decision a9af877c — never put a listed name into double quotes or a PowerShell command: `$x`, `$(…)` and
 * backticks expand there, and PowerShell reads `[ ] * ?` as a pattern even in single quotes. Both hit another file.
 */
import { neutraliseOneLineText } from "../sessions/current-plan.js";

// What a reader cannot see (or what is not valid), so nobody can check what they are about to run: controls, format
// and ignorable characters, every space but U+0020, the blank U+2800, lone surrogates and U+FFFD.
const UNSEEN_SOURCE = "[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800\\ufffd]|(?! )\\p{Zs}";
const UNSEEN = new RegExp(UNSEEN_SOURCE, "u");
const EVERY_UNSEEN = new RegExp(UNSEEN_SOURCE, "gu");

export const holdsUnseen = (name: string): boolean => UNSEEN.test(name);

/**
 * `text` with every character that cannot be seen written as `\uXXXX` or `\u{XXXXX}`.
 *
 * @decision a9af877c — escape BEFORE neutralising: the neutraliser drops or rewrites such characters, and the reader
 * would then see a neighbour's name.
 */
export const showUnseen = (text: string): string => text.replace(EVERY_UNSEEN, (c) => {
  const code = c.codePointAt(0)!;
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
});

/** `name` as Git Bash takes it (a single quote written `'\''`), or `null` when it gets no command at all. */
export function bashName(name: string): string | null {
  // A name the prompt would rewrite (a forged Loom frame) would not arrive as it is.
  return holdsUnseen(name) || neutraliseOneLineText(name) !== name ? null : `'${name.replaceAll("'", "'\\''")}'`;
}

/** A command as a markdown code span, also when the name holds a backtick. */
export const codeSpan = (command: string): string => (command.includes("`") ? `\`\` ${command} \`\`` : `\`${command}\``);

// The variable stands outside the single quotes: inside them `mv` makes a folder of that literal name in the
// worktree and says nothing. The `/` at the end stops a file from taking a missing folder's name.
const DESTINATION =
  "to the SAME relative path below a new folder, DEST = `\"$LOOM_PROJECT_WORK_DIR\"/<new folder>/'<relative folder>'/` " +
  "(keep the last `/`; a `'` inside a name is written `'\\''`)";

/**
 * Said once by every text that asks for a move, or a copy. Never a bare folder for every name: two files of one name
 * would meet there.
 *
 * @decision a9af877c — no text offers a ready command that moves a name into a folder: `mv` keeps only the base
 * name, so the second of two equal names overwrites the first and exits 0.
 */
export const MOVE_HOW =
  `To MOVE a name, in Git Bash, ${DESTINATION}: \`mkdir -p -- DEST\`, then \`mv -n -- '<relative path>' DEST\`, then check that the original is gone (\`mv -n\` skips silently).`;
export const COPY_HOW =
  `To COPY a name, in Git Bash, ${DESTINATION}: \`mkdir -p -- DEST\`, then \`cp -n -- '<relative path>' DEST\` (a folder: \`cp -rn\`), then \`cmp -- '<relative path>' DEST'<name>'\`, <name> being the last part of the path (a folder: \`diff -r --\` the same two); \`cp -n\` skips silently, so report one that differs or is missing as NOT copied.`;

/**
 * The files at risk are listed whole up to here; above it no text names a checkout or says that files were copied.
 *
 * @decision a9af877c — never cut a list of files to copy: the next step discards the ones not shown.
 */
export const MAX_COPIED = 100;

/** Said wherever a text has a command whose name the reader fills in. */
export const SHELL_NAME_FACT =
  "Run a command that takes a name in Git Bash, not in PowerShell. Only the NAME goes into single quotes, a single quote inside it written `'\\''`. " +
  "A name shown in double quotes or backticks is not what to type. " +
  // @decision a9af877c — Git Bash rewrites `@/x` or `a=/b` for git.exe, which then exits 0 and does nothing. Never
  // before `git commit`: the variable passes on to hooks and filters.
  "Before a git command that takes a name, except `git commit`, write `MSYS_NO_PATHCONV=1 `. " +
  "For a name holding a character that cannot be seen, run no command: leave it and call worker_report with status blocked.";

/** The listed names of a text in the form to type; at most `max`, and a name is never cut. */
export function bashNames(names: readonly string[], max = 20): string {
  const all = names.map(bashName).filter((n): n is string => n !== null);
  const typed = all.slice(0, max);
  const none = names.length - all.length;
  return (typed.length > 0 ? ` As Git Bash takes them: ${typed.map(codeSpan).join(" ")}.` : "") +
    (none > 0 ? ` No command for ${none} of the names listed: leave them and report blocked.` : "");
}
