# 1e2bdb9c — the trust lock is broken and released by INCARNATION, never by path

`pty/claude-config.ts` guards `~/.claude.json` read-modify-writes with an O_EXCL lockfile (`<claude.json>.loom-lock`). Two windows let two processes both believe they hold it; a third defect spins a spawn at 100% CPU. This record is also the spec for the Rust port sibling (card dcae562f, `crates/loom-engine` trust lock).

## The defects (all reproduced, see `test/trust-lock-break-release-race.mjs`, `test/trust-lock-spin-bounded.mjs`)

1. **Break, then rm.** A waiter judged lock L1 abandoned (dead holder pid), then did `rmSync(lockPath)`. Between verdict and delete another process removed L1 and created a live holder's L2; the bare rm deleted L2 and a third lock was created. Two writers, one lost entry.
2. **Unconditional release.** `finally { rmSync(lockPath) }` freed whatever was at the path. A holder whose section outlived the stale ceiling had its lock broken and re-taken; its release then deleted the NEXT holder's lock.
3. **Spin.** An unstattable lock path (a dangling symlink: create says EEXIST, stat says ENOENT) and a stale lock that cannot be removed (a directory at the path, a delete Windows refuses) both took a bare `continue`, skipping the poll sleep and the deadline.

## The design

- **Identity** of a lock file = its inode (`ino`) + its exact raw content. The content carries a random per-acquire `nonce` (`{pid, acquiredAt, nonce}`), so identity is still decided where `ino` is unusable (some filesystems report `0n`; `0n`/unknown is never compared). **An all-unknown identity (no usable ino AND no content) never removes anything**: it matches every file. The release warns and leaves the lock to the stale paths.
- **Remove by rename-aside + verify**: `removeLockIfIncarnation` renames the lock to a unique `<lock>.aside-<pid>-<rand>` name (atomic: nobody else can then be handed it), checks the moved file's identity, and only then deletes it. Used for the break (identity = the stat + raw content the break verdict was reached on) and for the release (identity = the fstat ino + content captured from the fd at create).
- **A BREAK re-runs the abandonment verdict on the aside file itself** — the same two tests `judgeLockBreak` applies, now to the moved file: its own mtime is past the hard ceiling (rename and link keep mtime), or its recorded holder pid is confirmed dead. A fresh lock from a newer holder fails both, on any filesystem, and is put back. **Why the ino + content check alone is insufficient:** the break's expected identity is captured BY PATH after the stat (the ceiling path reads the content without re-statting). If another process breaks L1 and creates L2 in between, that capture is L2's identity. On ext4 (inodes are reused immediately; measured 5/5 in WSL) or an ino-0 filesystem, L2's identity then matches itself and a bare identity check deletes the live L2. The ino + content check stays as an additional guard; the re-verdict is what makes the break safe. (Found by Code Review a40c8b0c.)
- **Mismatch → put back without clobbering.** The set-aside file was a DIFFERENT live holder's lock. `linkSync(aside, lockPath)` restores it atomically, never overwrites (EEXIST when a third process re-created the lock meanwhile) and keeps the inode, so the holder's identity survives. EEXIST → one `console.warn` naming the possible double hold (lock file name + holder pid/ino only), then the set-aside copy is dropped. **Any other link failure: the aside file is LEFT in place** and the same kind of metadata-only warn is emitted (not restored, possible double hold). There is NO rename-back fallback: `rename` clobbers on POSIX and Windows, and an `exists` check before it is check-then-act.
- **Spin paths** go through `sleepSync` + the deadline, then degrade with today's semantics unchanged (best-effort runs `fn`; `requireLock` skips it) and a descriptive `reason`. An unstattable lock backs off 1,2,4..50 ms (a lock that merely vanished retries after ~1 ms); a removal that failed ("could not be removed") waits like any busy lock and feeds the stuck-incarnation memo.
- The same helpers fix the non-blocking `tryTrustLockOnce` / `releaseTrustLockOnce` (the GC prune path).

## Facts the design rests on (measured / read, not assumed)

- **Windows `dev` is not comparable between fstat and stat**: on Node 22/NTFS `fstat(fd).dev` is the volume serial while `stat(path).dev` is `0n` (the first implementation compared them and called its own lock foreign on every release). The owned identity therefore records `ino` + content only; `dev` is compared only between two path stats (the break side), as before.
- **Residual window**: while a MISMATCHED lock sits aside (microseconds) a third process can create a fresh lock; the put-back then hits EEXIST and the warning names it. Strictly narrower than the bare-rm race (which was a guaranteed double hold on a hit), not zero. Eliminating it needs a kernel lock (flock/LockFileEx), a different design.
- **A restored-but-orphaned lock is still recoverable.** If the real holder B releases while its lock is aside, B's rename sees ENOENT ("gone") and our put-back restores a lock nobody holds. That lock is broken by the existing paths in `judgeLockBreak`: a dead holder pid (ESRCH), or age past `staleLockCeilingMs()` (link keeps mtime). Pinned by `(O1)`/`(O2)`.
- **Mixed-version safety**: every older build's parser (`readLockHolderContent` at sha:26bfb8e7) reads only `pid` + `acquiredAt` and ignores other keys, so `{pid, acquiredAt, nonce}` is a valid holder to them. Pinned by `(C1)`/`(C2)`, which run the verbatim old parser logic against the new content.
- **Windows rename/unlink on an open file.** Node/libuv opens with `FILE_SHARE_DELETE`, so a Node holder never blocks a rename. The lock is also only open during create+write+close. A rename that IS refused (EPERM/EBUSY, delete-pending) returns `failed` and takes the spin-safe wait-then-degrade path, never a silent success.
- A directory at the lock path is moved aside by the break (left as a junk `*.aside-*` entry; cleanup is manual) rather than spun on.

## Do not

- Do not `rmSync(lockPath)` on a break or a release; remove only the incarnation you verified, via rename-aside.
- Do not put a set-aside lock back with `renameSync` in ANY form, including as a fallback after a failed link (rename clobbers; an exists-check first is check-then-act); `linkSync` only, leave the aside file on any other failure, and warn on a possible double hold.
- Do not decide a break from an identity captured by path alone; re-run the verdict (ceiling age, dead pid) on the moved-aside file.
- Do not let an all-unknown identity remove a lock.
- Do not compare `fstat(fd).dev` with a path stat's `dev` (Windows differs); do not record `dev` in the owned identity.
- Do not remove or rename `pid`/`acquiredAt` from the holder content, or make `nonce` mandatory to parse: older builds sharing `~/.claude.json` would read an unknown holder.
- Do not `continue` straight back into the acquire after a stat failure or a failed removal; both go through the sleep and the deadline.
- Do not turn the degrade into a refusal: best-effort still runs `fn`, `requireLock` still skips it.

## Rust port (dcae562f) — non-Node opener caveat

Node opens files with `FILE_SHARE_DELETE`, which is why renaming/deleting a lock another Node process has open succeeds. A Rust opener using `std::fs::OpenOptions` on Windows defaults to `FILE_SHARE_READ|WRITE|DELETE` too, but a custom `share_mode` without `FILE_SHARE_DELETE` makes the rename-aside fail with a sharing violation for as long as that handle is open. Keep the lock handle open only across create + write + close (never for the guarded section), and treat a refused rename as `failed` (wait, then degrade) exactly as here. Use the file index (`BY_HANDLE_FILE_INFORMATION` ino) from the create handle plus the nonce'd content as the owned identity; do not compare a handle's volume serial with a path-based `dev`.
