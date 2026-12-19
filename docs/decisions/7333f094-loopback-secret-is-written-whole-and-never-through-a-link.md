# 7333f094 — the loopback secret is written whole, never through a link, and an unusable key is regenerated

`gateway-loopback.key` guards the human-only `/internal` routes (`crates/loom-gateway/src/secret.rs`). Found by the review of card `cd5d7990`. The TS twin is card `1c50ea7d` (commit `254758a69`, `packages/daemon/src/gateway/loopback-secret.ts`); the two behave the same except for the divergences listed under "TS parity" below.

## What changed

- The key is written to a temp file beside it (`<key>.<pid>.<n>.loom.tmp`, `create_new`, owner-only on Unix), synced, and renamed over the key. A temp name that is already taken (a leftover of a crashed boot, or a planted link) is skipped for a fresh one, at most 8 names, and never opened. The temp is removed on any failure. The directory is not synced (a named gap).
- A link at the key path (file symlink, dangling symlink, hard link) is replaced by the rename and never followed; the old truncating open, which followed links, is gone.
- `read_existing` accepts only a regular file holding exactly 64 lowercase hex characters followed only by trailing white space, in at most 256 bytes. The trailing set is exactly JavaScript `trimEnd`'s: `char::is_whitespace` minus U+0085 (NEL, which Rust counts as white space and JavaScript does not), plus U+FEFF. Leading white space is not trimmed. The file is opened without following a link and without ever waiting on it, through `open_checked`: on Unix `O_NOFOLLOW | O_NONBLOCK` (a FIFO swapped in after the link check cannot block the boot's blocking job), on Windows `FILE_FLAG_OPEN_REPARSE_POINT` with the handle asked whether it is a reparse point (`loom_store::opened_a_link` and `NO_FOLLOW_FLAG`, shared with `HomeLock::acquire`). The handle must be a regular file, and on Unix its device and inode must equal what the link check saw. Anything else is "no usable key".
- `LoopbackSecret::load_or_create(path, retry_limit)` takes the transient-rename retry limit; the boot passes `env.transient_fs_retry_limit`. A test can replace the rename of one key path (`loopback_secret_hooks::inject_rename`, feature `test-hooks`), so both the library's argument and the boot's value are observed through the production entry point.

## Decisions

- **An unusable key is regenerated, not refused (KEEP of the TS choice):** a link, a file that cannot be read (any non-NotFound `lstat`, open or read error), an empty or malformed file, a longer-than-bound file. The TS comment in `getOrCreateLoopbackSecret` records why: refusing makes a file anyone can create (`: > gateway-loopback.key`) a persistent boot failure, and the secret has no recoverability requirement, so a regenerate costs one stale browser or script credential and nothing else. Regenerating needs only write access to the directory. A warning is logged without the content, for every kind, an empty file included.
- **Plain rename-over; no `hard_link` no-clobber create.** `create_new` on the key itself used to give a race loser the winner's secret. Two writers on one home cannot happen: `ClaimHome` excludes a second daemon. A no-clobber create would add code and fail on a filesystem without hard links.
- **TS parity.** The TS writer had the same two gaps (a truncating write that followed a link, and a non-atomic write that accepted any non-empty content) and is fixed by `1c50ea7d`; this twin matches it on the bound (256), the trailing-only trim set, `O_NOFOLLOW` plus the dev/ino check, regenerate-on-unreadable, the retry limit from the environment, and the warning on an empty file. Every divergence from `254758a69`:
  1. **Directory sync:** TS best-effort fsyncs the directory after the rename on POSIX; Rust does not (a named gap: a power loss right after the rename can lose the new key, and the next boot regenerates one).
  2. **A real directory in the key slot:** Rust refuses at once with no retry; TS loops on the win32 EPERM for about a second and then throws (on POSIX it throws at once). Either way nothing is touched.
  3. **Temp names:** Rust `<key>.<pid>.<n>.loom.tmp` (a counter, predictable), created exclusively, a taken name skipped for a fresh one, at most 8; TS `<key>.tmp-<pid>-<4 random bytes>`, created exclusively, one try. A planted link at a predictable name is skipped, never followed, so the predictability gives nothing.
  4. **After a link is removed**, the second rename's error goes back into the transient retry in Rust; TS throws at once. Harmless: the retry is bounded and the link is already gone.
  5. **Windows read side (Rust stronger):** TS has only the `lstat` check and then follows the open, so a link planted between them is read; Rust opens the reparse point itself and refuses a handle that is one. On Windows TS also skips the dev/ino compare (its `dev` differs between `lstat` and `fstat`); Rust has no compare there and needs none.
  6. **Unix read side (Rust stronger):** the open adds `O_NONBLOCK`, so a FIFO swapped in after the link check is refused instead of blocking the boot (the TS sibling is card `4c033db7`).
  7. **Warnings:** Rust logs one content-free, path-free line per kind (malformed, unreadable, not a regular file); TS logs the path and a kind label. The empty file warns in both.
  8. **Creation mode:** Rust creates the temp owner-only (0600); TS creates it 0600 and then `fchmod`s it, which only matters under a umask that widens a create (none does).
- **The trim set was misstated before.** An earlier text said it was `char::is_whitespace` plus U+FEFF. `is_whitespace` includes U+0085, which JavaScript's `trimEnd` does not strip, so a file `<key>` followed by U+0085 was adopted by Rust and regenerated by TS. It now matches TS, with a test (`a key then a next-line character`).
- **A directory symlink or junction at the key path is removed (the link only) and the rename retried.** The link is detected with `symlink_metadata`; on Unix `unlink` removes it, on Windows `remove_file` and then `remove_dir` (junctions and directory symlinks). Never `remove_dir_all`, never followed.
- **A real directory, or any other non-link non-regular object, at the key path is the one deliberate refusal,** and only in the rename path: one content-free error ("the loopback key path is not a regular file or a link: remove it by hand"), never deleted or renamed aside. The read side treats it like any unusable key (a warning, then the write finds the directory and refuses).
- **A transient rename failure (a scanner or indexer holding a handle) is retried with the shared rule and backoff of `loom_contract::atomic_write`** (`is_transient_fs_error`, `retry_backoff`, the new `rename_retrying` split out of `commit_tmp`; the temp name is `unique_tmp_path`). The key write cannot use `commit_tmp` whole because it also syncs the temp and handles links. A link is checked first; a real directory, whose permission error would otherwise look transient, is refused at once and spends no retry.
- **DIVERGENCE from TS:** after a link is removed the second rename's error goes back into the transient retry, where TS throws at once. Harmless: the retry is bounded and the link is already gone.
- **A hand-set custom key is regenerated at the next boot.** Only exactly 64 lowercase hex characters is accepted, so any other value (a longer passphrase, upper-case hex) is replaced.

## Do not

- Do not open the key path for writing in place, or with a truncating open: a link there is followed.
- Do not create the temp without `create_new`, or under one fixed name, and do not remove a temp name that is not ours.
- Do not accept a key that is not exactly what `random_hex` writes, do not trim leading white space, and do not read through a symlink.
- Do not turn an unusable key into a boot refusal. The one exception is a real directory at the key path, refused in the rename path, never touched.
- Do not remove anything at the key path but a link, and never recursively.
- Do not read the sync as tested: no test can see `sync_all`, and a full disk cannot be injected.
- Do not open the key without `O_NONBLOCK` on Unix, nor without the reparse-point flag and the handle check on Windows.

## Not covered

The Windows reparse-point open is proved only by a Windows run: the box is Linux, so `a_link_is_refused_at_the_link_check_before_any_open` and `the_key_is_opened_without_following_a_link` are the tests that fail there without the guard (the Windows mutants request names them). On Windows the opened-link refusal and the regular-file check overlap (a symlink handle is not a regular file), so only dropping both is killed there. A test that needs a symlink returns early where one cannot be made.

A short write is not injectable, so atomicity rests on the temp + rename and on the directory-in-the-slot test (a failed rename leaves no temp). The directory entry is not fsynced, so a power loss right after the rename can lose the new key; the next boot then regenerates one. The retry is tested with injected `PermissionDenied` failures (the shared rule treats that kind as transient on every host); the real Windows codes (5, 32, 33) are the shared helper's own tests. The warning text for a link and for a real directory is not asserted (the empty, malformed and unreadable warnings are).

## Residuals (named, not closed)

- A hard link to an outside file that holds a valid key is adopted as the key: there is no link-count check, and the file is regular. Replacing it needs the content to be invalid first.
- Windows read side: the open lands on a reparse point itself (`FILE_FLAG_OPEN_REPARSE_POINT`) and the handle is refused when it is one, so a link planted between the link check and the open is not read, as `O_NOFOLLOW` does on Unix. This holds only where a symlink can be made (privilege or developer mode); a Windows run without it skips the link tests, which the request names.
- On Windows `remove_dir` (the directory-link fallback) would also remove an EMPTY real directory swapped in between the link check and the removal.
- Between the link check and the rename a link can still be planted; the rename replaces whatever is there, so the window only matters for the link-removal branch.
