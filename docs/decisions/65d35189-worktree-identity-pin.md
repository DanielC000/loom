# 65d35189 — pin each worker worktree's identity before a daemon-side git write

Extends `9300bb11-worktree-registry-entry-must-point-back.md` (read it, `3a5c5d4a-canonical-git-commondir-trust.md` and `356538ef-canonical-git-isolation.md` first: same trust boundary, same "not a sandbox" model).

## The gap

9300bb11 stops a NAIVE repoint of a worktree's `.git` at a sibling's entry. Two variants still passed every check, because nothing tied a daemon-side git call to the worktree Loom actually cut for that worker:

1. **V1, the directory swapped for a link.** `mv wa wa.old && ln -s ../wb wa` (win32: a junction). `<repoPath>/.git` then realpaths to WB's own `.git`, which is consistent with WB's entry, so git "in" A acted on B's branch. `checkCommondirTrust` never lstat-ed `repoPath` and deliberately allows aliased ANCESTORS.
2. **V2, a consistent pair.** A's `.git` AND B's entry `gitdir` rewritten together (the shared `.git` is worker-writable). Every pairwise check agrees.
3. **V2a, the two entry DIRECTORIES swapped by rename.** `.git/worktrees/wa` <-> `wb` renamed over each other and each entry's `gitdir` fixed back. Every name and every worktree-side id is unchanged, and git "in" A acts on B's branch (found by the Code Review of the first version). Only the rename-swap of the directories is closed: moving the entries' CONTENTS (HEAD, index, logs) between the two directories keeps every inode and is not (see Limits).

## The fix (two layers, both inside `checkCommondirTrust`, so no call site changed)

- **Root link refusal (no record needed).** For a FILE-shaped `.git` with a `trustedMainRoot`, `repoPath` itself is lstat-ed (bigint) and a symlink/junction is refused (`kind:"redirect"`). Ancestors stay allowed. Measured: node's `lstat` reports a win32 junction as `isSymbolicLink() === true` (test (4)).
- **Cut-time identity record.** A `worktree_identity` table (keyed by `worktreeIdentityKey(path)`; dev/ino are TEXT because a 64-bit NTFS file id does not survive a JS number) holds `{adminEntryName, rootDev, rootIno, gitFileIno, entryIno}`. It is re-checked at the end of every passing walk: a different admin entry name (V2), a different root directory id or `.git` file id (a recreated directory carrying a copied pointer), or a different registry-ENTRY-directory id (V2a: a rename keeps inodes, so a rename-swap of two entry directories changes which inode sits under each name) refuses. `entryIno` comes from the walk's existing lstat of the literal entry directory, made bigint.
- **A mismatch is its own refusal kind** (`identityMismatch`, `CanonicalGitWorktreeIdentityRefusal`, a `CanonicalGitCommondirRefusal` subclass so existing consumers still match). Its reason and `canonicalFailureMessage`'s branch state the real remedy: a human inspects the worktree, renames its directory aside, and the next spawn fresh-cuts it and reattaches the branch (uncommitted work survives in the aside directory). It never says "remove the planted commondir pointer" (there is none). The store is registered at boot through `registerWorktreeIdentityStore` (same db.ts import-cycle reason as the commondir pin lookup); unregistered means no record is ever found.
- **Identity only WIDENS a refusal.** It is never a pass and never replaces a path comparison (a hardlink is two paths with one identity; see 9300bb11). `rootDev` is enforced on win32 only (a Linux `st_dev` can change across a reboot and would refuse every worktree); ino is enforced everywhere. A recorded `"0"` (a filesystem with no stable ids) is skipped, never refused.
- **Per-call cost.** One extra `lstat` (the root) plus one in-memory/prepared-statement get. The entry name comes from the already computed `realGitdir`, the `.git` ino from the `lstat` the walk already took, so no extra read or realpath. Every new filesystem call goes through the `_fs` seam (`lstat` added).

## Lifecycle (who writes and deletes the record)

Writer: `recordWorktreeIdentity` (`git/bounded.ts`) runs the FULL walk first and stores only on a pass, so a record never blesses a worktree that fails today's checks.

| Path | Action | Where |
| --- | --- | --- |
| fresh cut / reattach of an existing branch | `forgetWorktreeIdentity` before `worktree add`, `pinWorktreeIdentity(...,"cut")` right after it and BEFORE the recut runs git in it | `createWorktree` |
| reuse of a retained worktree | record ONLY if none exists (`"reuse"`); an existing record is never overwritten | `createWorktree` reuse branch |
| recycle in place, re-cut onto main (`reset --hard`), merge main in | none needed: neither changes the `.git` file or the root directory | |
| removal | `forgetWorktreeIdentity` when the directory is gone | `removeWorktree` |
| rename aside (a half-removed orphan) | `forgetWorktreeIdentity` of the original path | `renameWorktreeDirAside` |
| daemon boot | TOFU backfill from `sessions.worktree_path`, recording only worktrees whose full walk passes now | `git/worktree-identity-backfill.ts`, called from `index.ts` |

A stale record must never block a legitimately new worktree: test (7e) found the first version recorded AFTER the recut, so a record that outlived its directory refused the recut's own git call in the fresh worktree. The forget-before-add / record-before-recut order is the fix.

## Limits / residual

- **TOFU: a worktree tampered with before its first record is trusted as found.** The boot backfill (for worktrees cut before this table existed) and a record-less reuse take the worktree as they find it, after the existing full walk passes. A record-less worktree behaves exactly as before this card (no new pass, no new refusal).
- **A reuse whose record disagrees with the disk blocks until a human renames the directory aside.** The record is kept and the daemon-side git calls on that worktree fail closed (createWorktree throws); the refusal text names the remedy (see above). Legitimate triggers exist: the worktrees directory moved to another volume behind a junction at the old path, or restored from a backup. The path key is `path.resolve` with NO realpath, so it is unchanged while the ids change. A relocated `LOOM_HOME` WITHOUT a junction changes the path itself, so there the worktree simply has no record and is re-recorded.
- **Rename-aside after a swap must cover the partner too.** Renaming only A aside leaves A's reattach failing "already checked out" until the worktree it was swapped with is renamed aside as well; both texts say so.
- **The primary checkout is a trigger too.** Restoring the primary `.git` from a backup, or moving it to another volume behind a junction, changes every registry-entry inode, so EVERY recorded worktree refuses at once and each needs the manual rename-aside.
- **No forget route this card.** Nothing human-callable clears one record short of the rename-aside above. Follow-up: a human-only "re-record this worktree" action (it would also cut the two cases above down to one click).
- **Follow-up: `pinMismatch`'s label.** `classifiedRefusalKindText` still words a `pinMismatch` as "a redirected commondir" (pre-existing, left alone here); only `identityMismatch` got its own label.
- **NOT closed by identity: anything that changes what A's OWN entry contains** (a `git checkout --ignore-other-worktrees <B's branch>` inside A, a direct HEAD write, moving files such as HEAD/index/logs between two entries and fixing each `gitdir` back). Git in A then acts on B's branch while every identity (names, root/.git/entry inodes) and every pairwise check still passes. Identity cannot see it. The real backstop is the per-call `symbolic-ref HEAD` check at the call sites that must be on a specific branch (e.g. `attemptCodexAutoCommit`'s HEAD check, `git/worktrees.ts`, and the post-add verify); a new daemon-side write that does not make such a check is not protected against it.
- **A freed inode can be handed out again** (ext4 and others): a deleted and re-created `.git`, or directory, can then keep its recorded number and pass the identity compare. The entry-name, back-pointer and commondir checks still run.
- **Boot backfill nits (named, not fixed).** It re-logs the same failing worktrees on every boot; records whose directory is gone are never garbage-collected (an orphan row is harmless: the next cut at that path overwrites it); and it runs synchronously at boot, so a worktree path on a dead network share can delay boot by that share's timeout.
- **Batch worktrees.** `createWorktree` also cuts the daemon-only batch worktree, so it gets a record too; this is harmless (no agent session runs in it, nothing repoints it) and the exemption that matters is that nothing ever REQUIRES a record.
- **Still the shared-`.git` write-access model.** An attacker who can write the shared `.git` AND the daemon's DB is out of scope (the DB is not worker-reachable). TOCTOU between the check and git running is the same accepted residual as 3a5c5d4a / 356538ef.
- **Rust port.** The same check lives in the Rust sibling; carried by card 4d8e5643, not here.

## Do not

- Do not add a pass anywhere on the strength of identity (dev/ino equal): it only ever refuses.
- Do not compare `repoPath` to a database worktree path as a string and call it the pin: callers derive `repoPath` from that same row, so it proves nothing. The record plus the root lstat carry the weight.
- Do not record AFTER the recut/merge in `createWorktree`'s fresh path, and do not skip the `forgetWorktreeIdentity` before the add (a stale record then blocks the new worktree's own first git call).
- Do not make a reuse overwrite an existing record (it would launder a tampered worktree), and do not make a missing record a refusal (it would break every live worker across the upgrade).
- Do not enforce `rootDev` off win32, and do not drop the `"0"` skip: a device number that changes across a reboot would refuse every worktree.
- Do not add a new filesystem call to the walk outside the `_fs` seam, and do not echo a worker-controlled value except through `JSON.stringify`.
- Do not render an identity mismatch with the commondir-redirect text ("remove the planted commondir pointer"): there is none; say the inspect-and-rename-aside remedy.
- Do not claim identity closes anything that changes what A's own entry contains (`git checkout --ignore-other-worktrees`, a HEAD write, moving entry contents): it does not (see Limits).
- Do not index `worktree_identity` on a migration-added column or give it a migrate step: it is a brand-new table created by the schema's `CREATE TABLE IF NOT EXISTS`.
