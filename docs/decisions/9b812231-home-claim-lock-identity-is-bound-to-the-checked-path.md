# 9b812231 — the lock the home claim holds must be a plain file at the checked home path

Follow-up to `2886c540` (its named residual "a swap in and back out before the re-check"). Rust-only: the live primary daemon (`packages/daemon/src/home-lock.ts` there; the frozen v0.32.0 tag has no such file) locks a pipe or socket endpoint, not a file in the home, so it has no such window and there is nothing to port.

## The window

`boot::run` checks the home, claims it (`HomeLock::acquire`, which creates the home and locks `<home>/daemon.lock`), then re-checks the path. A missing tail `LOOM_HOME=<scratch>/x/.loom` passes the first check. If `x` becomes a link to a protected home before the claim, the claim locks the PROTECTED home's `daemon.lock`; if the link is replaced by a plain `x/.loom` before the re-check, the re-check passes, and the boot writes everything into the scratch home while holding the protected home's lock. A Rust daemon on the protected home is then refused (`HomeLocked`) for this process's lifetime, and the scratch home it actually writes to is unlocked.

The code review of the first version found the same hole without any race: a plain home whose `daemon.lock` is a file symlink (or a hard link) to the protected lock. `acquire` followed it and a path stat followed it, so the check agreed with itself.

## The rule

1. **The claim opens the lock file without following a link at its own name** (`O_NOFOLLOW` on Unix; `FILE_FLAG_OPEN_REPARSE_POINT` plus a reparse-attribute check on the handle on Windows). A link there is `StoreError::HomeLockLinked` (`home_lock_linked`), and nothing is locked.
2. **Right after the re-check and before `mark_home_cleared`, `real_home::lock_is_at_home`** refuses, as `RefusalKind::LockNotAtHome(problem)` through the shared `RealHomeRefused` path, when: `<env.home>/daemon.lock` is a link (`Link`); the held file has other hard links (`OtherLinks`, from the held handle's link count); or the identity of the held file (`dev` + `ino` on Unix, volume serial + file index on Windows, read by handle) differs from that of the file the path reaches, or either cannot be read (`Elsewhere`). The refusal text names the cause. The claim drops with the error; `home_cleared` stays false, so no shutdown marker is written; nothing after the claim (`make_home`, skill seed, backup, store open) runs.
3. **Scope, deliberate: the check runs on EVERY boot, agent session or not, with no override.** A hard-linked or symlinked `daemon.lock` has no legitimate use for a daemon home, and an env bypass would be the very hole this closes. The refusal's `marker` is the documented constant `NO_AGENT_MARKER`, since no agent session is behind it.
4. `HomeLock` hands out no file: `held_stat(fn(&File) -> io::Result<T>)` takes a function pointer (it captures nothing) and returns only what that read produced, so a caller cannot unlock or write through the claim. A plain-data accessor would need `loom-store` to depend on `loom-pty` (the by-handle read lives there, and the workspace unsafe allowlist forbids a second copy); the function-pointer form keeps the layering.

Order in `boot::run`: first check, `acquire`, `mark_home_locked`, re-check, lock check, `mark_home_cleared`. This is a different check from the re-check, not a replacement: the re-check proves the home PATH is clean now, this proves the lock held is a plain file that lives in that path.

## Windows facts (measured, not assumed)

- Share mode: `HomeLock` opens with Rust's default share mode (read, write and delete shared); `file_stat` opens the path with `FILE_READ_ATTRIBUTES` only. The positive controls passed on Windows (hosted run 49839166021, 7/7 on windows and linux), so a plain home boots through the check there.
- A handle's and a path's volume serial do NOT differ in Rust: `handle_stat` and `file_stat` both read `GetFileInformationByHandle`. Rust's own test (`the_link_count_follows_a_hard_link_and_an_open_handle_reports_what_the_path_reports`, Windows runs under `judge/runs/eae46e99`) and run 49839166021 show them equal. The older "handle and path `dev` differ on NTFS" comment was a Node fact (`1e2bdb9c`) and is corrected in `loom-pty/src/sys.rs` and `loom-engine/src/trust_lock/removal.rs`.

Round 2 on Windows (hosted run 49861899042, `judge/runs/9b812231/win-r2-clean/`): all 9 expected tests passed on Windows and Linux with `fileSymlink=ok`, so the leaf file symlink and the hard link are refused there. With no-follow dropped (run 49861898638) the leaf-link test failed at its `HomeLockLinked` assertion; with the link-count check dropped (run 49861899399) the hard-link test failed at `unreachable!`.

## Named residuals

- **W1 — a swap after the check.** A parent swapped for a link after the re-check (put back between the re-check and this stat) or after this check still redirects the database open (a path string) and every later write. This is `2886c540`'s residual 2; closing it needs a directory-handle-relative open that SQLite cannot do cross-platform. Not closed.
- **W2 — two swaps around one stat.** The held handle is stable; the path is read by ONE leaf `lstat` and ONE stat. A link in place for the claim, absent for the re-check, back for these reads and absent afterwards would pass. Bound: one stat, two swaps around it.
- **W3 — the claim's own writes are not undone.** `create_dir_all` and `daemon.lock` at the swapped-to location remain after a refusal (`2886c540`'s residual 1); the lock is held only until the process exits.
- **W4 — a swap onto a LIVE daemon's home** still fails earlier with `HomeLocked`, before any check. Unchanged.
- **W5 — a same-identity replacement.** A hard link to the held file is now refused by the link count; the remaining case is a path that names the held file with a link count of 1, which is the held file itself.
- **W6 — this is a guard against confused boots, not a sandbox.** A same-user agent can write the real home directly.
- **A symlink-farm home** (a plain home directory whose entries `loom.db`, `secret.key` and others are links into a real home) is not detected: only `daemon.lock` is inspected, and the claim there is a plain file.
- **`ino` 0.** A filesystem that reports inode 0 for every file reduces the identity compare to "same volume". Not refused: refusing would break every boot on that filesystem; the link-count and link checks still hold.
- **Windows leaf-swap.** A held file cannot be unlinked and replaced by a link on Windows (the name stays pending delete), so the after-the-claim leaf swap test is Unix-only; the at-the-claim leaf link test runs on both when the host allows a file symlink.

## Verdicts

- `2886c540` "do not move the re-check above `acquire` or below `make_home`/the store open", "do not set `home_cleared` before the re-check passes": KEEP; the lock check sits between the re-check and `mark_home_cleared`.
- `2886c540` "do not use an open-by-handle or a path string as a claim of where the home is": KEEP. This check does not decide where the home IS (that stays lexical identity plus physical ambiguity); it checks that the lock agrees with the path the boot will write to, and that the lock is a plain file.
- `ec926dbf` / `18ee9e32` first check: KEEP, unchanged.
- Primary `b731a933` (live primary repo): no Rust-side input; its claim has no file to link.

## Tests

`boot.rs`, positive controls first (`a_plain_home_boots_through_the_lock_identity_check`, `a_home_reached_through_a_link_that_stays_boots`, a parent-directory link that stays); the swap-in-then-out pair (`..._leaves_no_lock_file_is_refused`, which also covers "a stat failure refuses"; `..._leaves_another_lock_file_is_refused`, which pins the held handle over a path-against-path compare); `a_lock_file_that_is_a_link_to_a_protected_lock_is_refused_at_the_claim`, `a_lock_file_that_is_a_hard_link_to_a_protected_lock_is_refused`, and Unix-only `a_lock_file_replaced_by_a_link_after_the_claim_is_refused`. The links are a symlink on Linux and a junction (directory link) or file symlink on Windows; the hooks are `cfg(test)` parameters of `prepare_with`; every reachability gate uses `std::fs` only.

## Do not

- Do not compare the path with itself, or the held handle with a second handle opened by path (on Windows `file_stat` itself opens a second handle by path, which is why only the HELD handle is the claim's side of the compare).
- Do not open the lock file by a followed path, and do not drop the link-count check: identity equality alone is satisfied by a hard link to the protected lock.
- Do not run this above the re-check or set `home_cleared` before it passes.
- Do not make a stat failure on `<home>/daemon.lock` pass: after a successful `acquire` it must exist.
- Do not add a cargo feature or an env bypass for the test seam or the check.
