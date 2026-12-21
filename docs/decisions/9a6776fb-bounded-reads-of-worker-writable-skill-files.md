# 9a6776fb — skill injection reads worker-writable files bounded, non-following and regular-only

`skills/inject.ts` reads files a worker can write (its own worktree's manifest, fingerprints sidecar, placed skill files, and the shared `info/exclude`), and `pty/claude-config.ts` reads the worktree's `.mcp.json` on the spawn path. All of them used a plain `fs.readFileSync(path)`. A FIFO planted at any of them blocks a synchronous open/read forever, which freezes the daemon's event loop for every project; a sparse multi-GB file is read whole; a symlink is followed. The exclude was also read and then appended to by PATH, a read-then-append TOCTOU.

## What was done

One shared module, `src/fs-bounded-read.ts` (named for general use; a worktree pointer-file reader should reuse it). Its recipe is the one `gateway/loopback-secret.ts` proved (`4c033db7`): `lstat` (refuse link, non-regular, oversize), `open` with `O_NOFOLLOW | O_NONBLOCK` (each `0` on win32), `fstat` the SAME fd (regular; dev/ino equal to the lstat on POSIX), then a chunked read from that fd that stops at cap+1. A sync read is never issued on a non-regular file, so there is nothing to time out. Caps are exported consts (`SKILL_*`, `GIT_EXCLUDE_MAX_BYTES` in `inject.ts`, `MCP_JSON_MAX_BYTES` in `claude-config.ts`) so a parity check against the Rust port can read them.

Failure policies (same as the Rust sibling `c445de9c`): manifest or sidecar refusal reads as EMPTY (keep everything, never delete on unknown); a fingerprint refusal, an over-cap dir, or an over-entry dir is `null` ("cannot verify, keep the copy"); an exclude refusal warns loudly and skips; a `.mcp.json` refusal skips that file; a SKILL.md read refusal in the strip step fails CLOSED (the skill is withheld), as before.

The exclude is read and appended through ONE handle (`O_RDWR | O_APPEND`, vetted by fstat: regular, `nlink` 1, within the cap). The append goes to the inode that was read, so a path swapped after the read cannot redirect it.

The fixed-name tmp files `SKILL.md.loom-frag-tmp` / `.loom-permstrip-tmp` were written with `writeFileSync`, which opens a planted FIFO and blocks. They now go through `writeNewFileExclusiveSync` (unlink a stale non-directory, then `wx`).

`copySkillAtomic` no longer uses `fs.cpSync` into its fixed tmp dir (`<skill>.loom-tmp`, inside the worker-writable skills dir). On Node 22 cpSync ends in `copyFileSync`, which opens the destination `O_WRONLY | O_CREAT`, following links, with no `O_NONBLOCK`: a FIFO planted in the tmp between cpSync's destination check and the copy blocks forever, a link is written through. `copyTreeExclusiveSync` makes the tmp root with a non-recursive `mkdir` and each file with `COPYFILE_EXCL`, so a planted entry throws `EEXIST` and the existing 3-attempt retry then surfaces the failure. The last-resort stub write in `quarantineUndeliverableDest` goes through an exclusive tmp + rename for the same reason.

`listFilesRecursiveSorted` streams with `opendirSync` and stops at `SKILL_DIR_MAX_ENTRIES`; a linked directory child is not descended into (a lstat-typed `Dirent` is neither a directory nor a file).

## Declared residuals

- **`inject` is NOT yet unwedgeable (MAJOR-1, tracked on `d7b1c969`).** `hideFromGit` resolves the shared git dir through `resolveGitDirsSync` (`git/repo-lock.ts`, the worker's `.git` pointer file and the `commondir` file inside the pointed dir), which still does a plain `readFileSync` on those worker-writable files. A FIFO planted there still blocks the event loop on the spawn path, before any of the bounded reads here run. This card does not close it; `d7b1c969` reuses `fs-bounded-read.ts` for it.
- **The exclude DIRECTORY can be steered, on every platform, with no race.** The `.git` pointer -> `gitdir` -> `commondir` chain is worker-writable, and `O_NOFOLLOW` guards only the final path component of the exclude file itself. A worker can therefore make the daemon `mkdir` and append the fixed loom-managed lines at `<any directory it can reach>/info/exclude`. Impact is low for a same-user claude worker (it could write that file itself); it is relevant to a sandboxed codex worker, which cannot. Closing it needs the gitdir resolution itself to be verified (the same `d7b1c969` work), not a change to the exclude open.
- **The copy tmp root's INTERMEDIATE component can be swapped.** Right after Loom's `mkdirSync(tmp)` in `copySkillAtomic`, a worker can rename `tmp` away and plant a junction/symlink at the tmp name; every later exclusive create then lands in the worker-chosen directory, and `renameSync(tmp, dest)` installs that link as `dest` (reproduced on Windows with an unprivileged junction). The creates are create-only (`EEXIST` on an existing name) and never block, so this is strictly better than the `cpSync` it replaced (which unlinked and overwrote), but it is the same class as the exclude-directory steering above and carries the same relevance to a sandboxed codex worker. Not closed here.
- **Symlinks in a copied skill are copied verbatim.** `copyTreeExclusiveSync` recreates a source symlink with its target string unchanged, so a relative link resolves inside the destination; `cpSync` instead rewrote a relative target to an absolute path into the SOURCE. This is a behaviour change from `cpSync`; no shipped skill carries a symlink today.
- **win32 swap residual.** win32 has no `O_NOFOLLOW`: a link swapped in between the lstat and the open is followed. For the exclude that means the fixed lines are appended to any regular, `nlink == 1`, <= 1 MiB file the link points at, or a file is created there; a junction on the `info` directory needs no privilege. The dev/ino identity check is skipped on win32 on purpose (lstat and fstat report a different `dev`), as in `loopback-secret.ts`, so it cannot flag a swap.
- **Named pipes on win32.** A privileged symlink on win32 can target a named pipe. The fstat regular-file refusal is believed to refuse it, but that is UNVERIFIED: no test here exercises it. "win32 has no FIFOs" is not claimed.
- An exclude refusal means that spawn's injected skills are NOT hidden from `git add -A`, reopening for that one spawn the exposure `f452ac4f` closed. Accepted (best effort by policy); the refusal is logged as a `WARNING`.
- The manifest/sidecar writers use `writeJsonAtomic`, whose tmp name is `<file>.<pid>.<uuid>.loom.tmp` (unpredictable, so not pre-plantable) and which renames over the target (a rename never opens a FIFO). They are not changed.

## Do not

- Do not add a bare `fs.readFileSync`/`openSync(path, "r")` on a worker-writable path in `skills/` or on the spawn path; route it through `fs-bounded-read.ts` with a named cap. A sync read cannot be given a deadline.
- Do not drop `O_NONBLOCK` from the open or move the open ahead of the fstat regular-file check: a FIFO swapped in after the lstat would block the open.
- Do not "fix" the skipped dev/ino check on win32 (see `4c033db7`), and do not make the win32 flags differ from `?? 0`.
- Do not reopen the exclude by path for the append, and do not drop the `nlink` refusal: a hard link would let the append modify another file.
- Do not treat a refusal as "empty then overwrite" for the manifest or sidecar in a way that deletes anything: refusal means keep.
- Do not write a fixed-name tmp next to a worker-writable path with a plain `writeFileSync`; use `writeNewFileExclusiveSync`.
- Do not `fs.cpSync` (or any recursive copy that opens its destination by plain `O_CREAT`) into a directory a worker can write; use `copyTreeExclusiveSync`.
- Do not claim `inject` cannot wedge the daemon until `d7b1c969` has bounded the `.git` pointer + `commondir` reads.
- Do not test the FIFO race with a static FIFO alone: the lstat refuses it before the open. Patch `lstat` to report a regular file (see `skills-inject-bounded-reads.mjs`, `fs-bounded-read.mjs`).
