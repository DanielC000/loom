import fs from "node:fs";
import path from "node:path";

/** A transcript file that is there and cannot be read: too large for one string, locked, or not permitted. */
export class TranscriptContentUnreadableError extends Error {
  readonly code: string;
  constructor(file: string, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
    // The file's name is the session id; the folders above it are the owner's.
    super(`the transcript ${path.basename(file)} could not be read (${code}). This is not an empty transcript`);
    this.name = "TranscriptContentUnreadableError";
    this.code = code;
  }
}

/**
 * The whole text of a transcript, or `null` when no such file exists.
 *
 * @decision 7080d68c — never answer a failed read with no turns: callers decide from "no turns" that a
 * session never did anything (a dropped kickoff, a broken spawn).
 */
export function readTranscriptText(file: string): string | null {
  try { return fs.readFileSync(file, "utf8"); }
  catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new TranscriptContentUnreadableError(file, e);
  }
}
