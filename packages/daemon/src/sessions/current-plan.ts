import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { KICKOFF_PLAN_MAX_CHARS, resolveConfig } from "@loom/shared";
import type { Project } from "@loom/shared";
import { canonicalGit } from "../git/bounded.js";
import { readHeadShaAndBranch } from "../git/mainline-watch.js";
import { resolveRepoByKey } from "../projects/resolve-repo.js";
import { neutraliseLoomFrames, neutraliseOneLineText, sliceByCodePoints } from "./neutralise-frames.js";
import { stripEscapeAndControlChars } from "../security/control-chars.js";

/**
 * The opt-in per-project "current plan" block (`orchestration.kickoffPlanFile`): a file in the PRIMARY repo's
 * canonical checkout WORKING TREE, read at send time, injected at session-START boundaries only. The field's
 * own doc (`OrchestrationConfig.kickoffPlanFile`, shared/config.ts) is the contract; this module is the
 * read-time half of its trust model — the path is read INTO an agent prompt, so it is confined here.
 *
 * Never throws and never blocks a spawn: every refusal becomes a one-line `unavailable: <class>` note.
 * Unset (the default) returns `null`, so every caller's text stays byte-identical to before this existed.
 */

/** Refusal classes a read can end in (the one-line note names exactly one). */
export type CurrentPlanUnavailableClass = "missing" | "outside-repo" | "ignored" | "not-a-file" | "hardlinked" | "unreadable";

/** Bound on bytes read from disk before the char cap is applied (a huge file is never slurped whole). */
const READ_CAP_BYTES = 1024 * 1024;
/** Per-git-call bound (ms) for the ignored-check and the HEAD read. */
const GIT_OP_MS = 10_000;

/** Zero-width / bidi / format characters: invisible in a diff review, so none may appear in a configured path nor
 *  survive in an injected plan body (U+200B-200F, U+202A-202E, U+2060-2064, U+2066-2069, U+FEFF). */
const INVISIBLE_FORMAT_CHARS = "\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff";

/** Control chars (C0, DEL, C1, line/paragraph separators), invisible/bidi format chars and `]` — none may appear in
 *  a configured path, since the path is echoed into the `[loom:current-plan <path> …]` stamp (a `]` would close it
 *  early, a newline would start a forged line, a format char would hide). A ` · ` (the stamp's own field
 *  separator) is rejected separately. */
const UNSAFE_PATH_CHARS_RE = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029${INVISIBLE_FORMAT_CHARS}\\]]`);
const STAMP_SEPARATOR = " \u00b7 ";
const hasUnsafePathChars = (s: string): boolean => UNSAFE_PATH_CHARS_RE.test(s) || s.includes(STAMP_SEPARATOR);

/**
 * Syntactic problem with a configured path, or `null` when it is acceptable. Used by the human config
 * validator; the REAL confinement (realpath, regular file, not ignored) runs at read time, because a
 * syntactically-fine path can still be a symlink out of the repo.
 */
export function kickoffPlanFilePathProblem(raw: string): string | null {
  if (hasUnsafePathChars(raw)) return "must not contain control, invisible/bidi format or ` · ` characters, or a `]`";
  if (raw.trim() !== raw || raw.trim() === "") return "must be a non-blank path without leading/trailing whitespace";
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw) || path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    return "must be repo-relative (an absolute or drive-qualified path is not allowed)";
  }
  const segs = raw.split(/[\\/]+/);
  if (segs.some((s) => s === "..")) return "must not contain a `..` segment";
  if (segs.some((s) => s.toLowerCase() === ".git")) return "must not point into the .git directory";
  if (raw.length > 512) return "is too long (max 512 chars)";
  return null;
}

/**
 * Is `rel` git-ignored in the repo at `repoPath`? Uses the NON-quiet `git check-ignore -- <rel>` (prints the
 * path when ignored, nothing otherwise): simple-git cannot tell a quiet exit 0 from exit 1, so `-q` would
 * answer nothing. A tracked file is never reported ignored (no `--no-index`). Throws on a git failure so the
 * caller can fail closed.
 */
export async function isPathGitIgnored(repoPath: string, rel: string, timeoutMs = GIT_OP_MS): Promise<boolean> {
  const out = await canonicalGit(repoPath, timeoutMs).raw(["check-ignore", "--", rel.split(path.sep).join("/")]);
  return out.trim().length > 0;
}

function isInside(root: string, target: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const r = norm(root);
  const t = norm(target);
  if (t === r) return true;
  const withSep = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(withSep);
}

function unavailable(rel: string, cls: CurrentPlanUnavailableClass): string {
  // A raw path is never echoed unless it is safe to show: a hand-edited config row could carry a newline or `]`.
  const shown = hasUnsafePathChars(rel) ? "<unprintable path>" : rel;
  return `[loom:current-plan ${shown} unavailable: ${cls}]`;
}

/** Closing marker of the fenced plan body. */
export const CURRENT_PLAN_CLOSE = "[/loom:current-plan]";

/** The neutraliser lives in a leaf of its own; this stays its public name. */
export { neutraliseLoomFrames, neutraliseOneLineText, sliceByCodePoints };

/** @decision de614802 — a note title, description or body is agent-authored DATA inside a markdown digest: backslash-
 *  escape a `##`/`###` line (0-3 leading spaces) so it cannot forge a digest section or a note header. Leaves `#` and
 *  `####+` headings alone (the digests never emit those). Call AFTER `neutraliseLoomFrames`. */
export function escapeForgedDigestHeadings(s: string): string {
  return s.replace(/^( {0,3})(#{2,3}[ \t])/gm, "$1\\$2");
}

/** Same stat identity (device + inode)? Used to refuse a path swapped between stat and open.
 *
 *  Windows RESIDUAL, stated plainly: a by-PATH stat reports dev 0 while a by-HANDLE stat reports the real volume
 *  serial, so dev is compared only when both sides carry one — on Windows the identity therefore rests on the NTFS
 *  file reference (`ino`) alone. A cross-volume junction whose target has a colliding file reference, or an SMB
 *  share with synthesized ids, could pass this check. Exploiting that needs same-user filesystem access to the
 *  checkout anyway, so it is accepted rather than closed. */
export function sameFileIdentity(a: { dev: bigint | number; ino: bigint | number }, b: { dev: bigint | number; ino: bigint | number }): boolean {
  const [ad, bd] = [BigInt(a.dev), BigInt(b.dev)];
  return (ad === 0n || bd === 0n || ad === bd) && BigInt(a.ino) === BigInt(b.ino);
}

/** The framing prose under the stamp (shared by every delivery boundary). */
export const CURRENT_PLAN_FRAME =
  "This is the project's CURRENT plan, read live from the primary checkout. Authority order: hard limits " +
  "(the project's CLAUDE.md, your brief) > this plan > project memory notes. If a memory note conflicts with " +
  "this plan, follow the plan and name the conflict in your report.";

/**
 * Resolve the framed current-plan block for `project`, or `null` when `orchestration.kickoffPlanFile` is
 * unset. ALWAYS the PRIMARY repo (`resolveRepoByKey(project, null)`), never a session's own repo or worktree.
 * Async on purpose (fs.promises + git): callers must await it BEFORE their synchronous spawn windows.
 */
export async function resolveCurrentPlanBlock(project: Project): Promise<string | null> {
  return (await resolveCurrentPlan(project))?.block ?? null;
}

/** What an injected plan looked like to the agent: the configured path and a hash of the body it was shown
 *  (after strip, cap and neutralise — the stamp's mtime/HEAD are deliberately NOT part of it). */
export interface CurrentPlanIdentity { path: string; hash: string }

/** {@link resolveCurrentPlanBlock} plus the identity of a SUCCESSFULLY read plan. `identity` is `null` for a
 *  refusal note (`unavailable: <class>`), which is never treated as "unchanged". */
export async function resolveCurrentPlan(project: Project): Promise<{ block: string; identity: CurrentPlanIdentity | null } | null> {
  let rel: string;
  try {
    rel = resolveConfig(project.config).orchestration.kickoffPlanFile;
  } catch {
    return null;
  }
  if (typeof rel !== "string" || rel === "") return null;
  try {
    return await readPlanBlock(resolveRepoByKey(project, null).path, rel);
  } catch {
    return { block: unavailable(rel, "unreadable"), identity: null };
  }
}

async function readPlanBlock(repoPath: string, rel: string): Promise<{ block: string; identity: CurrentPlanIdentity | null }> {
  const r = await readConfinedRepoFile(repoPath, rel);
  if (typeof r === "string") return { block: r, identity: null };
  const text = r.text;
  let body = text;
  if (text.length > KICKOFF_PLAN_MAX_CHARS || r.oversize) {
    const kept = sliceByCodePoints(text, KICKOFF_PLAN_MAX_CHARS);
    body = `${kept}\n[truncated: showing ${kept.length} of ${text.length}${r.oversize ? "+" : ""} chars]`;
  }
  body = neutraliseLoomFrames(body); // text is already stripped by the reader (strip → cap → neutralise); the re-strip is an idempotent no-op
  const head = await readHeadShaAndBranch(canonicalGit(r.rootReal, GIT_OP_MS), GIT_OP_MS, "git rev-parse HEAD (current-plan stamp)");
  const sha = head ? head.sha.slice(0, 8) : "unknown";
  return {
    block: `[loom:current-plan ${rel} · mtime ${r.mtime.toISOString()} · HEAD ${sha}] ${CURRENT_PLAN_FRAME}\n\n${body}\n${CURRENT_PLAN_CLOSE}`,
    identity: { path: rel, hash: createHash("sha256").update(body).digest("hex") },
  };
}

/** A successfully read, confined repo file: stripped of ESC/control chars and EOL-normalised, NOT yet capped or neutralised. */
export interface ConfinedRepoFile { text: string; oversize: boolean; mtime: Date; rootReal: string }

/** The `unavailable: <class>` of a refusal note produced by {@link readConfinedRepoFile}. */
export function unavailableClassOf(note: string): string {
  return /unavailable: ([a-z-]+)\]$/.exec(note)?.[1] ?? "unreadable";
}

/**
 * THE one confined reader for a repo file that is read INTO an agent prompt (the current-plan block and the trigger-checklist
 * playbook): realpath confinement to the repo root, no `.git`, regular file, not hardlinked, not git-ignored, identity re-check
 * through the open handle, byte-bounded read, strip, EOL normalise. Returns the one-line `unavailable: <class>` refusal note
 * (a string) on any refusal; never throws. The caller owns the char cap and `neutraliseLoomFrames` (strip → cap → neutralise).
 */
export async function readConfinedRepoFile(repoPath: string, rel: string): Promise<string | ConfinedRepoFile> {
  if (kickoffPlanFilePathProblem(rel)) return unavailable(rel, "outside-repo");
  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(repoPath);
  } catch {
    return unavailable(rel, "unreadable");
  }
  const joined = path.resolve(rootReal, rel);
  if (!isInside(rootReal, joined)) return unavailable(rel, "outside-repo");
  let fileReal: string;
  try {
    fileReal = await fs.promises.realpath(joined);
  } catch (e) {
    return unavailable(rel, (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable");
  }
  if (!isInside(rootReal, fileReal)) return unavailable(rel, "outside-repo");
  const relReal = path.relative(rootReal, fileReal);
  if (relReal.split(path.sep).some((s) => s.toLowerCase() === ".git")) return unavailable(rel, "outside-repo");
  let st: fs.BigIntStats;
  try {
    st = await fs.promises.stat(fileReal, { bigint: true });
  } catch {
    return unavailable(rel, "unreadable");
  }
  if (!st.isFile()) return unavailable(rel, "not-a-file");
  // A hardlink can alias a file outside the repo (or an ignored one) under an in-repo name: refuse any link count > 1.
  if (st.nlink > 1n) return unavailable(rel, "hardlinked");
  try {
    if (await isPathGitIgnored(rootReal, relReal)) return unavailable(rel, "ignored");
  } catch {
    return unavailable(rel, "unreadable"); // fail closed: an unverifiable ignore state is never read
  }
  let text: string;
  let oversize = false;
  try {
    const fh = await fs.promises.open(fileReal, "r");
    try {
      // Re-check identity through the OPEN handle: a path swapped between the stat above and this open is refused.
      const hst = await fh.stat({ bigint: true });
      if (!hst.isFile() || !sameFileIdentity(st, hst) || hst.nlink > 1n) return unavailable(rel, "hardlinked");
      const total = Number(hst.size);
      const len = Math.min(total, READ_CAP_BYTES);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      text = buf.subarray(0, bytesRead).toString("utf8");
      oversize = total > READ_CAP_BYTES;
      // The byte cut can land inside a multi-byte sequence: that decodes to a trailing U+FFFD — drop it.
      if (oversize && text.endsWith(String.fromCharCode(0xfffd))) text = text.slice(0, -1);
    } finally {
      await fh.close();
    }
  } catch {
    return unavailable(rel, "unreadable");
  }
  // Strip, THEN normalize EOLs (`\r\n` and a lone `\r` → `\n`): the strip keeps `\r`, and the engine's paste wrap
  // reports a multi-line kickoff without its `\r`s, so a CRLF plan file made every kickoff/nudge carrying the block
  // fail the wrap recogniser (lenDelta = 58 - CR count) and raise a false prompt-mismatch.
  text = stripEscapeAndControlChars(text).text.replace(/\r\n?/g, "\n");
  return { text, oversize, mtime: st.mtime, rootReal };
}
