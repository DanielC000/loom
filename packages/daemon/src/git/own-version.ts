/**
 * "Is this file git's own version?", asked in one way by the landing's note, its cleanup and its preflight.
 *
 * @decision cb762c4b — never compare one id only: the path's filtered id OR the bytes' own. git calls a CRLF
 * file under `core.autocrlf` clean although filtering it gives another id.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RawGit } from "./forward-preflight.js";

/** A file's id as its path's filters give it, and of its bytes as they are; each absent when it cannot be read. */
export interface FileIds { id?: string; raw?: string }

/** Whether a file with these ids holds the version `want`. */
export const isVersion = (ids: FileIds, want: string): boolean => ids.id === want || ids.raw === want;

/** A hash in the repository's algorithm (that of `likeId`), begun with a blob's header. */
const blobHash = (size: number, likeId: string) => createHash(likeId.length === 64 ? "sha256" : "sha1").update(`blob ${size}\0`);

export const linkId = (file: string, likeId: string): string => {
  const target = fs.readlinkSync(file, "buffer");
  return blobHash(target.length, likeId).update(target).digest("hex");
};

const PIECE = 1 << 20;

/**
 * A file's id with no filter applied (what `hash-object --no-filters` says), without a git process.
 *
 * @decision cb762c4b — never read a planned file in one synchronous go: it stops the daemon's event loop.
 */
export async function bytesId(file: string, likeId: string): Promise<string | undefined> {
  try {
    const handle = await fs.promises.open(file, "r");
    try {
      const { size } = await handle.stat();
      const hash = blobHash(size, likeId);
      const piece = Buffer.alloc(Math.max(1, Math.min(size, PIECE)));
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(piece, 0, piece.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        hash.update(piece.subarray(0, bytesRead));
      }
      // A file that changed length under the read has no id here.
      return total === size ? hash.digest("hex") : undefined;
    } finally { await handle.close(); }
  } catch { return undefined; }
}

/** Paths per `hash-object` call, and the longest command line they may make (Windows allows 32766). */
const CHUNK = 100;
const CHUNK_CHARS = 8000;

function grouped(paths: string[]): string[][] {
  const groups: string[][] = [];
  let chars = 0;
  for (const p of paths) {
    const group = groups[groups.length - 1];
    if (!group || group.length >= CHUNK || chars + p.length + 3 > CHUNK_CHARS) { groups.push([p]); chars = p.length + 3; }
    else { group.push(p); chars += p.length + 3; }
  }
  return groups;
}

/** Both ids of each of `files` under `root`, keyed by path; `likeId` is any id of the repository's. */
export async function fileVersions(raw: RawGit, root: string, files: ReadonlyArray<{ path: string; likeId: string }>): Promise<Map<string, FileIds>> {
  const ids = new Map<string, string>();
  const ask = async (group: string[]): Promise<void> => {
    try {
      const out = (await raw(["hash-object", "--", ...group])).trim().split("\n");
      if (out.length === group.length) { group.forEach((p, i) => ids.set(p, out[i]!.trim())); return; }
    } catch { /* one unreadable file fails the whole call */ }
    if (group.length > 1) for (const p of group) await ask([p]);
  };
  // @decision cb762c4b — the bytes first, git after: a save in between then differs from `raw`, so whoever
  // compares the bytes again asks git again. The other order would pair git's old id with the saved bytes.
  const bytes = new Map<string, string | undefined>();
  for (const f of files) bytes.set(f.path, await bytesId(path.join(root, f.path), f.likeId));
  for (const group of grouped(files.map((f) => f.path))) await ask(group);
  return new Map(files.map((f) => [f.path, { id: ids.get(f.path), raw: bytes.get(f.path) }]));
}
