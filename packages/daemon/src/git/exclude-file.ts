/**
 * The ONE bounded, one-handle append to a repo's shared `info/exclude`, used by every Loom writer of it
 * (`skills/inject.ts#hideFromGit`, `pty/codex-doctrine.ts#appendToSharedExclude`). The shared git dir is
 * worker-writable, so a plain `readFileSync` of the exclude blocks the event loop on a planted FIFO, reads a
 * `/dev/zero` symlink without bound, and an append by PATH after the read can be redirected by a swap.
 *
 * The file is opened once through `fs-bounded-read.ts` (lstat, then `O_NOFOLLOW|O_NONBLOCK`, then fstat the
 * same fd: regular file, `nlink` 1, within the cap), read from that fd and appended through it with
 * `O_APPEND`, never reopened by path. A MISSING file is created and read as empty. A non-regular, linked,
 * hard-linked, oversize or unreadable exclude is left UNTOUCHED (the caller logs); nothing is appended.
 *
 * @decision d7b1c969 — never read an exclude with a bare `fs.readFileSync`, and never reopen it by path for
 * the append; route every Loom writer of it through this helper.
 */
import fs from "node:fs";
import path from "node:path";
import { openRegularNoBlockSync, readFdBoundedSync, type RegularFileRefusal } from "../fs-bounded-read.js";

/** The shared `info/exclude` read before the one-handle append (1 MiB; parity with the Rust port). */
export const GIT_EXCLUDE_MAX_BYTES = 1024 * 1024;

export type ExcludeAppendOutcome =
  | { ok: true }
  | { ok: false; why: "refused"; reason: RegularFileRefusal; error?: Error }
  | { ok: false; why: "grew" }
  | { ok: false; why: "write-failed"; error: Error };

/**
 * Append `header` plus every line of `want` not already present as a whole line of `excludePath` (the file
 * `<commonDir>/info/exclude`; its directory is created best-effort). Returns the outcome instead of logging,
 * so each caller keeps its own wording. Never throws.
 */
export function appendMissingExcludeLinesSync(excludePath: string, want: string[], header: string): ExcludeAppendOutcome {
  try { fs.mkdirSync(path.dirname(excludePath), { recursive: true }); } catch { /* best effort */ }
  const opened = openRegularNoBlockSync(excludePath, {
    maxBytes: GIT_EXCLUDE_MAX_BYTES, create: true, mode: 0o644, refuseHardLinks: true,
    access: fs.constants.O_RDWR | fs.constants.O_APPEND,
  });
  if (!opened.ok) return { ok: false, why: "refused", reason: opened.reason, ...(opened.error ? { error: opened.error } : {}) };
  try {
    const bytes = readFdBoundedSync(opened.fd, GIT_EXCLUDE_MAX_BYTES);
    if (bytes === null) return { ok: false, why: "grew" };
    const cur = bytes.toString("utf8");
    const present = new Set(cur.split(/\r?\n/));
    const missing = want.filter((p) => !present.has(p));
    if (missing.length === 0) return { ok: true };
    const prefix = cur === "" || cur.endsWith("\n") ? "" : "\n";
    fs.writeSync(opened.fd, `${prefix}${header}\n${missing.join("\n")}\n`);
    return { ok: true };
  } catch (e) {
    return { ok: false, why: "write-failed", error: e as Error };
  } finally {
    try { fs.closeSync(opened.fd); } catch { /* nothing to do */ }
  }
}
