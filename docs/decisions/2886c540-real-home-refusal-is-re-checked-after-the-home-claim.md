# 2886c540 — the agent-session home refusal is re-checked after the home claim

Follow-up to `ec926dbf` (its "Residual: check and claim are two steps").

## The window

`boot::prepare` ran `real_home::check` once, then `HomeLock::acquire`, which creates the home (`create_dir_all`) and `daemon.lock`. A missing tail (`LOOM_HOME=<scratch>/x/.loom`, `x` absent) passes the check; an agent that makes `x` a link to a real home between the two steps sends the claim's own writes there. Nothing writes between the check and the claim; the gap is only time.

## The rule

`prepare` runs the WHOLE `real_home::check` again right after `HomeLock::acquire` and before `make_home`, the skill seed, the pre-migration backup and the store open. The order is `mark_home_locked` → re-check → `mark_home_cleared`. The home exists by then, so `canonical_home`, the physical walk and the identity fallback see where it really is. On a refusal the claim drops with the returned error and nothing else is written; the refusal is the same value and text as the first check's.

**Two flags, not one.** `BootProgress::home_locked` is set right after the claim and `home_cleared` only after the re-check passes. The claim and its mark must stay one step (`boot_order.rs`: `at_every_pause_a_probe_is_refused_exactly_when_the_boot_marks_the_home_locked` fails on any await between them, and the re-check is one), while the shutdown marker (`Coordinator::boot`) writes under `Env::home` and must never reach a home the re-check has not cleared; so the marker needs both. A stop during the re-check window, or after a refusal, writes no marker, as a stop before the lock does.

The whole check is rerun, not a part of it: it is one pure filesystem read with no second entry point to keep in step, and every reason (`RealHome`, `Ambiguous`) can appear once the home exists. The first check stays: it is what makes a refusal on a home that is not swapped create nothing (`18ee9e32`).

## Named residuals

- **The claim's own writes are not undone.** On a refusal at the re-check, `acquire` has already created the missing directories and `daemon.lock` at the swapped-to location. If that is a real home its lock file is held only until the process exits. The fix stops everything after the claim, not the claim's own two writes.
- **A swap after the re-check.** A parent directory swapped for a link after the re-check still redirects the database open (`<lock home>/loom.db`, a path string in `db_thread.rs`) and every later write derived from `Env::home`. Closing it needs an open relative to a directory handle the lock holds; SQLite opens by path, so that is a Linux-only `/proc/self/fd` path and breaks the cross-platform rule. Not built. This is a guard against confused boots, not a sandbox: a same-user agent can write the real home directly.
- **A swap onto a LIVE daemon's home** fails at `acquire` with `HomeLocked` (`claiming the home: …`, exit 1) before the re-check runs. Nothing is written.
- **A swap in and back out before the re-check.** The link is in place when the claim runs and gone again when the re-check reads, so the boot proceeds in the scratch home while holding the protected home's `daemon.lock` for its lifetime. The path check cannot see a link that is no longer there; card `9b812231` narrows it by requiring the held lock to be a plain file with the identity of `<home>/daemon.lock` right after the re-check (`9b812231-home-claim-lock-identity-is-bound-to-the-checked-path.md`).
- **TS has the same window** (`packages/daemon/src/index.ts`: `runEarlyBootPrechecks`, then `acquireHomeLock`, no re-check). A sibling primary card, "fix(daemon): re-check the agent-session home refusal after taking the home lock", owns it.

## Verdicts

- `ec926dbf` residual: CLOSED for the claim's following writes; the residuals above stay named.
- `18ee9e32` "do not move the check below `ClaimHome` or `EnsureDirs`": KEEP. The first check is still the first step; the re-check is an addition after the claim, before `EnsureDirs`.

## Tests

`boot.rs`: `a_home_swapped_for_a_link_between_the_check_and_the_claim_is_refused_before_any_store_opens` (a `cfg(test)`-only `prepare_with` hook runs between the check and the claim; the link is a symlink on POSIX and a junction on Windows) and `a_missing_home_created_between_the_check_and_the_claim_still_boots`. The protected home comes only from a scratch `LOOM_DAEMON_HOME` stamp. `stopping.rs`: `a_signal_during_the_recheck_window_writes_no_marker`.

## Do not

- Do not drop the first check or move it below the claim.
- Do not move the re-check above `HomeLock::acquire` (the home is not there yet) or below `make_home`/the store open.
- Do not add a cargo feature for the test seam: `prepare_with` is `cfg(test)`, so a release build has no hook.
- Do not set `home_cleared` before the re-check passes, and do not make the shutdown marker depend on `home_locked` alone.
- Do not use an open-by-handle or a path string as a claim of where the home is: the check stays lexical-identity plus physical ambiguity (`ec926dbf`).
