# 6fbb1736 — the shutdown-marker write is guarded by the pinned home

The boot-phase shutdown stub (`f1366911`) and the full teardown both wrote `last-shutdown.json` by a module-level path string (`shutdown-marker.ts`, `LOOM_HOME` joined at import). `36d9306f` asserts the pinned home before every boot WRITE STAGE, but a signal runs only during an await: the first await after the signal handlers go on is `await takeBackup`, and after `Db`'s `afterOpen` no assertion runs again. A swap of an agent-owned path component after the last assertion, then a stop (signal or `POST /internal/shutdown`), planted a marker in the swapped-to home. That home's next boot reads it through `readAndClearShutdownMarker`, classifies the prior stop as clean. That classification is narrower than "skips recovery": the boot skips the NUL-filled-file scan, uses the clean-stop wording instead of the crash-recovered one, and drops the supervisor clause; the crash-orphan resumes run the same either way. A false clean-stop signal is still a planted lie about the prior stop. The Rust port's reviewer found it; the TS side had the same gap.

## The mechanism

`pinHome` (`boot-precheck.ts`) now returns `assertHome` with a `.refusal()` member: the SAME `homeRefusal` + dev/ino check, returning the message ("" = still the pinned home) instead of exiting. `makeGuardedShutdownMarkerWriter` (`boot-shutdown-stub.ts`) wraps `writeShutdownMarker`: on a refusal (or a throwing check) it writes nothing, not even the `mkdirSync` before the write, and logs ONE `[boot] REFUSING to start: ... (shutdown marker NOT written: <reason>)` line. `index.ts` builds one wrapped writer and hands it to BOTH the boot stub and the full teardown's `writeShutdownMarker` step. The stop still logs and exits 0, but on a refusal the stub also skips `closeDb` (the guarded writer returns `false`, the stub reads that one verdict): closing the last connection checkpoints and deletes `loom.db-wal` / `-shm` BY PATH, which after a swap would unlink the REAL home's WAL/SHM and can lose committed frames. It exits with the handle open, the same posture as `36d9306f`.

`writeShutdownMarker` itself writes through `writeJsonAtomic` (tmp file + rename in the same directory) rather than a plain `writeFileSync` of the leaf: a write follows a symlink or hardlink planted at `<home>/last-shutdown.json` (no swap and no race needed, and `.refusal()` reads fine), a rename replaces the link.

## Residuals

- A missing marker makes the next boot of the swapped-to home (and this one) treat the stop as a crash: the fail-safe direction.
- `readAndClearShutdownMarker`'s `unlinkSync` and every other post-DB-open path-string write (boot-reconcile, restart-intent consume) stay unguarded. Deleting a marker in a swapped home makes that home's next boot classify the stop as crash-shaped (NUL scan runs, crash-recovered wording), also fail-safe.
- `restart-intent.json` is written by path with no pin check and is a second, stronger "not a crash" signal. Not covered here; tracked as its own card.
- The check-then-write is not atomic: a swap between `refusal()` and the write lands the marker. Same class as every other residual in `36d9306f`.

## Do not

- Do not call `writeShutdownMarker` directly from `index.ts`; both call sites use the guarded writer.
- Do not make the guarded writer or the stub exit non-zero or throw on refusal, and do not close the DB handle on a refusal.
- Do not go back to a plain `writeFileSync` of `last-shutdown.json`.
- Do not copy the predicate: `.refusal()` is `homeRefusal` plus the pin compare, nothing else.

Tests: `packages/daemon/test/boot-shutdown-marker-home-pin.mjs`, `packages/daemon/test/boot-shutdown-stub.mjs`.
