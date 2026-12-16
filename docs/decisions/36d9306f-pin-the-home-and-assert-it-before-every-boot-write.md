# 36d9306f — pin the claimed home's identity and assert it before every boot write

The home claim (0fc40bfd) and the post-lock re-check (b731a933) both run while an agent-owned path component such as `<scratch>/x` is still a plain directory. `main()` in `index.ts` then runs ~a dozen path-string writes before and during the DB open (crash.log rotation, the watchdog record, `ensureDirs`, the skill seed, the backup and its rotation, `new Db()` and its migrations). A swap of `x` to a link to the account home after the re-check redirected every one of them, `loom.db` included, with no claim collision even while the live daemon was up (its claim is on the real key, ours on the scratch key). Found by the Code Review of b731a933.

## The mechanism

`pinHome(lock, LOOM_HOME_RAW, LOOM_HOME)` (`boot-precheck.ts`) runs right after `recheckHomeAfterLock`, synchronously. It creates the home when absent and records `statSync(home, {bigint:true})` `{dev, ino}` (stat follows links, so a junction swap of `x` reports the real home's inode). It returns `assertHome(stage)`, called before `installCrashHandlers`, `ensureDirs`, `seedGlobalSkills` and `takeBackup`, again after the backup, via `takeBackup`'s `guard` after its `new Database(src)` and before the backup, and via `Db`'s `afterOpen` right after `new Database(file)` and BEFORE any pragma, SCHEMA or migration.

`assertHome` is `homeRefusal` (the SAME predicate `recheckHomeAfterLock` calls: the agent-session real-home refusal plus the claim-endpoint compare) AND a dev/ino compare against the pin, which also catches a swap reverted to a NEW directory of the same name. On refusal it silences crash.log (`suppressCrashlogWrites`, module-local in `crashlog.ts`, its exit hook would otherwise write through the swapped path), releases the claim, prints `[boot] REFUSING to start: ... (before: <stage>)` and exits 1.

## Residuals (a guard against confused boots, not a sandbox)

- A stage's own duration is a window: the skill seed loop, the backup body and its rotation, the DB's own open. A swap during them lands the rest of that stage in the swapped-to home.
- `afterOpen` checks the PATH's identity, not the opened FILE's (better-sqlite3 exposes no fd or file id). The window is therefore "a swap after `assertHome('the DB open')` that is reverted to the same directory before `afterOpen`'s stat", wider than "inside one `open()` call".
- On POSIX, SQLite opens `-wal` and `-shm` BY PATH at the first query (the `journal_mode` pragma right after `afterOpen`). A swap between `afterOpen` and that pragma binds this process to the REAL home's WAL/SHM while its main handle is the scratch DB; with the live daemon up that is a shared-WAL corruption risk. On Windows the OS closes this window (renaming a path component under an open file fails EPERM; the Code Review measured it). The POSIX part is reasoned, not measured.
- On filesystems with unstable inode numbers (FUSE without `use_ino`, cifs `noserverino`, overlayfs `xino=off`) the dev/ino compare can refuse a legitimate boot; the clue is the "different directory than the one the home claim was pinned to" message. DECISION (owner's manager): keep the pin ungated, for the confused-boot-with-stripped-markers case (no agent marker, so no gate on a marker could apply); a false refusal is loud and recoverable, a silent write into the real home is not.
- The open itself may create a 0-byte `loom.db` in the swapped-to home when none existed there.
- On refusal after an open the handle is NOT closed (see Do not); the process exits with it open.
- The pin's own `mkdir` is a write microseconds after the re-check.
- Every path-string open after boot (gateway, spawns, vault) is unguarded; this is a boot guard. The post-DB-open boot writes (boot-reconcile, restart-intent consume, `readAndClearShutdownMarker`'s `unlinkSync`) are named residuals: deleting a marker in a swapped home makes its next boot classify the stop as crash-shaped, the fail-safe direction. `restart-intent.json`'s write is likewise unguarded (own card).
- The shutdown-marker write (boot stub and full teardown) IS guarded since `6fbb1736`: a stop after the last assertion used to plant a clean-stop marker in the swapped-to home. See that record; the non-exiting `assertHome.refusal()` is the same predicate.
- The Rust port has the same window and its own card.

## Do not

- Do not close a handle that was opened through a swapped home on a refusal (neither `Db` nor `takeBackup`'s source). Both handles are unqueried at the check, and an unqueried handle closes without writing, so this is defence in depth: closing the last connection of a WAL database after any query checkpoints it, which would write the real DB while its live owner is down, and a future query added before the check would make that real.
- Do not copy the predicate: `assertHome`, `recheckHomeAfterLock` and any later check go through `homeRefusal`. Do not weaken `recheckHomeAfterLock`'s endpoint assertion or messages.
- Do not move `afterOpen` below a pragma, SCHEMA or migration, or call `assertHome` after the write it guards; do not add an await between the b731a933 re-check and `pinHome`.
- Do not remove `suppressCrashlogWrites()` from the refusal branch: `boot-home-pin.mjs` case (3c) arms the real crash handlers, swaps, takes the real `process.exit(1)` and asserts no `crash.log*` reaches the real home (its control shows the exit hook does write one otherwise).
- Do not let anything but the refused-home path call `suppressCrashlogWrites`, and do not read the real home's crash.log or write a marker on that path.
- Do not make `afterOpen` or `guard` required: every other `new Db(` and `takeBackup(` caller (tests, the pre-restart backup) stays unchanged.

Tests: `packages/daemon/test/boot-home-pin.mjs`, `packages/daemon/test/boot-home-recheck-after-lock.mjs`, `packages/daemon/test/crashlog-suppress.mjs`.
