# 7fa86dc2 — per-session logs and scratch dirs are age-reclaimed on the worktree-GC timer

Owner report 2026-12-15 ("fix the disk usage permanently"), companion to 69b631b8. Measured on the real host (counts only): `~/.loom/logs` held 13,095 entries (12G), almost all `<sessionId>.log[.1]`, and `~/.loom/tmp/scratch` held 2,037 per-session dirs (~20 GB). The only existing retention was the boot-only scratch sweep (card 9775559c), which reaps a dir only when the session's engine transcript is gone, so it freed almost nothing while the transcript exists.

## What changed

- `sessions/session-files-gc.ts` (new): `sweepSessionLogs` + `runSessionFilesGcPass`. A `<v4-uuid>.log[.1]` is removed when its session row is idle `sessionFileRetentionDays` (default 30) by `lastActivity`; a NO-ROW log is aged out by file mtime. No other `LOGS_DIR` entry is ever considered.
- `sessions/scratch-gc.ts`: a new **age arm** on `sweepUnresumableScratchDirs`. **This is a scoped reversal of 9775559c's "resumable dirs are kept" stance**: a dir whose transcript still exists is now reaped once its row is idle ≥ retention. Why it is acceptable: a resumed session re-creates its dir (`createPty` mkdirs it), and only stale spills/screenshots are lost. What stays exactly as 9775559c ruled: UUID-named dirs only, no-row dirs untouched, the transcript-gone arm and its 7-day grace unchanged.
- One platform-only, human-only `resolveConfig` key, `sessionFileRetentionDays` (0 disables the age arms; max 3650). Not in `ProjectConfigOverride`, rejected by the agent-facing validators.
- Scheduling: the sweep runs inside the existing 30-minute worktree-GC tick (`startWorktreeGcSweeper` → `sweepSessionFilesOnce`, own drop-on-overlap flag), plus once when the sweeper arms after boot reconcile settled. The old call in `reconcileRunsOnBoot` is gone. No second timer.
- Per-pass caps (2000 sessions of logs, 300 scratch dirs); the backlog drains over several ticks. One summary line per pass.

## Do not

- Do not age-reap a scratch dir of a session in `STANDING_ROLES` (`manager`, `platform`, `setup`, `assistant`; use `isStandingRole`) or of a PLAIN `role:null` session (the owner's own interactive terminals): standing sessions are long-lived and may keep durable working files in scratch.
- Do not treat anything but `exited` as idle (`live`, `starting` AND `none` all count as live, as in the worktree sweep), and do not reap a pty-alive session (a live pty overrides an `exited` row, and a human REST shell has NO row at all, so the no-row log arm checks the pty too), a crash-recovery-eligible session, or a parked worker whose card is still open; re-check liveness immediately before each delete, in both scratch arms.
- Do not key the age arm on file mtime for a session that has a row (use `lastActivity`); mtime is only the signal for a no-row `.log`.
- Do not reap a no-row scratch dir, or any non-UUID entry.
- Do not do ANY log-tree fs work (readdir/stat/unlink) on the libuv threadpool: it runs in a killable child process per phase (`runLogChild`, reusing `killRemoveChild`), one bounded timeout each, the daemon only filtering. A hung `fs.promises` call there would pin a threadpool slot forever and a hung enumeration would leave the sweep's running flag set (bd9fc808).
- Do not retry a hung removal (bd9fc808): a path whose removal wedged (a killed log-unlink child's stuck file, a timed-out scratch dir) is remembered for the daemon's lifetime (`markSessionFilePathWedged`) and never offered again in this process. A hung enumeration is retried next tick (it is a killable child, not a leaked slot).
- Do not run the transcript-gone arm every tick: it needs a synchronous `~/.claude/projects` scan, so it runs at most every 6 hours (`TRANSCRIPT_ARM_MIN_INTERVAL_MS`); the age arm needs no transcript lookup.
- Do not add a second timer or a second sweep scheduler.

## Measured effect (2026-12-15, read-only)

Real scratch root by directory mtime age: 23 dirs ≥30d (~0 GB), 1,308 dirs 7–30d (17.8 GB), 706 dirs <7d (2.1 GB). Cumulative: ≥21d 2.1 GB, ≥14d 9.4 GB, ≥10d 15.8 GB, ≥7d 17.8 GB. So a 30-day default frees almost nothing today and bounds the tree at roughly 30 days of growth going forward; a shorter default would reclaim the backlog sooner. The class (role) breakdown needs the live DB and was not read.
