# e77c8572 — a directory at the Rust trust-lock path is not a lock incarnation

Follow-up to `44f067d2`, which gave `loom_pty::file_stat` `FILE_FLAG_BACKUP_SEMANTICS`, so `stat` of a DIRECTORY at the lock path succeeds on Windows as it already did on POSIX (and as `fs.statSync` does in TS).

## What TS does (this repo's reference copy, `packages/daemon/src/pty/claude-config.ts`)

TS has no deliberate directory handling; the behaviour is an accident of the calls, measured with Node on Windows and Linux (`judge/runs/e77c8572/dir-at-lock*.txt`):

- The exclusive create over a directory fails with `EEXIST` on both OSes (libuv always opens with backup semantics), `statSync` succeeds, `readFileSync` throws `EISDIR`. A young directory therefore has no break verdict (`judgeLockBreak`), waits out the acquire deadline, and lands in `knownStuckIncarnations`.
- An old directory (past the ceiling) gets the verdict `{raw:null}`, is renamed aside by `removeLockIfIncarnation`, and `fs.rmSync(aside, {force:true})` throws `ERR_FS_EISDIR`, which the code swallows: one stray `<lock>.aside-*` directory leaks per occurrence.

## What Rust did before this card

- POSIX: the create fails `AlreadyExists`, so Rust copied TS exactly (young: deadline wait and `known_stuck`; old: renamed aside, `remove_file` fails and is ignored, one aside directory leaked).
- Windows: `std`'s `create_new` has no backup semantics, so a create over a directory fails with `ERROR_ACCESS_DENIED` (`PermissionDenied`), not "exists". `is_transient_fs_error` retried it for about 360 ms (the figure at the default retry limit of 12; it scales with `LOOM_TRANSIENT_FS_RETRY_LIMIT`) and the acquire degraded as "unexpected error (PermissionDenied)". It never reached the stat, the judge or the rename, so nothing leaked there, but the reason was wrong and the retry budget was spent on every call.

## Rust rule

- After a failed create, a directory at the lock path degrades the acquire at once: "trust lock <path> is a directory, not a lock file — <proceeding best-effort | require_lock set, SKIPPING the write>". The closure still runs unless `require_lock`.
- Where it is seen: after a `stat` that says `is_dir` (`FileStat::is_dir`: `isDirectory()` / `FILE_ATTRIBUTE_DIRECTORY`; links are followed, so a symlink to a directory counts), and again after a break's mismatch re-stat, so a directory is never memoised in `known_stuck` at the deadline.
- Deviation from TS on the create error: on Windows the create over a directory is `PermissionDenied`, not `EEXIST`. On the first `PermissionDenied`, before any of the transient budget is spent, the path is stat-ed once; a directory degrades as above, anything else takes the transient retry exactly as before. The create itself is not changed (no backup semantics: that flag can bypass ACL checks for a holder of SeBackup/SeRestore).
- Intentional deviation from TS: a young directory degrades immediately (TS waits the deadline and memoises it as stuck); an old directory is neither renamed nor leaked. A symlink to a directory is refused like the directory.

## Do not

- Do not rename, remove or recurse into a directory found at the lock path. It is not ours: moving it aside is itself the unsafe step, and `remove_dir` would only hide that.
- Do not treat a directory as a lock incarnation: no break verdict, no `remove_if_incarnation`, no `known_stuck` entry.
- Do not turn the degrade into a refusal: the write still runs best-effort, `require_lock` still skips it (decision `1e2bdb9c`).
- Do not drop `FileStat::is_dir` from the Windows stat: without `FILE_ATTRIBUTE_DIRECTORY` the guard never fires there.
- Do not open the lock with backup semantics to get `EEXIST` back, and do not drop the stat on `PermissionDenied`: the Windows create never says "exists" for a directory.

## Verdicts

`5b97da80` KEEP, `1e2bdb9c` KEEP; neither addresses directories.

## Not covered

- The window between a stat that says "file" and the rename of a break, and the release path: a directory placed there by another process is renamed aside like any foreign entry. A pre-existing race Rust shares with TS; this card does not narrow it.
- The late-directory window: the stat on `PermissionDenied` (`trust_lock.rs:266`) runs only while `transient_attempt == 0`, so a directory created at the path AFTER a first transient failure skips it; the remaining retry budget burns and the reason reads "unexpected error (PermissionDenied)". Bounded, never memoised in `known_stuck`, never renamed.
- A Windows directory symlink or junction at the lock path is followed by the stat and refused, but only the POSIX symlink is pinned by a test.
