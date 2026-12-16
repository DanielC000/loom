# b731a933 — re-check the agent-session real-home refusal right after the home lock

`runEarlyBootPrechecks(LOOM_HOME_RAW)` is awaited, and `acquireHomeLock(LOOM_HOME)` then awaits a dynamic import of the canonicaliser (the EPIPE install and the crash-log read between them are synchronous). That precheck await plus the import is the window. An agent session whose `LOOM_HOME` has a MISSING component (`<scratch>/x/.loom`, allowed by the precheck) can make `x` a symlink to a real home in it; an EXISTING agent-owned component swapped the same way (rmdir + link) is the same attack, and the re-check covers it. The lock then keys on the canonical (realpath'd) real home, and the daemon would boot on it if the live owner is down. Found by the Code Review of ec926dbf; the Rust sibling is 2886c540.

## The mechanism

`recheckHomeAfterLock(lock, LOOM_HOME_RAW, LOOM_HOME)` (`boot-precheck.ts`) runs the SAME predicate (`checkRealHomeInAgentSession`, file identity and ambiguity rules included) with the same RAW home and live env, synchronously right after the `acquireHomeLock` try/catch in `main()`. It also refuses when the endpoint the lock holds differs from `homeLockEndpoint(canonicalLoomHome(LOOM_HOME))` computed now (same canonicaliser, same home the lock was taken with), which catches a swap reverted before the re-check: the daemon would otherwise hold the REAL home's key for its whole lifetime. On refusal it releases the lock, prints a `[boot] REFUSING to start:` message (a distinct one for the endpoint mismatch) and exits 1. This is the one sanctioned exception to dcc09144's single early-boot call site: it needs the claim, so it can never live in `runEarlyBootPrechecks`. Signal handlers and the shutdown-marker stub are registered later, so a refused boot writes no marker.

## Residuals (a guard against confused boots, not a sandbox)

- The claim writes nothing into the home (it is a pipe/abstract socket keyed on the canonical home; a macOS tmpdir socket aside), so no lock file is left at the swapped location.
- A swapped boot holds the REAL home's endpoint key until the re-check releases it: a legitimate start of the real daemon can get `HomeOwnedError` meanwhile.
- A swap AFTER the re-check (during `ensureDirs`, the backup, `new Db()`) still redirects later path-string opens and opens the REAL `loom.db` with no lock collision, even while the live daemon is up. Pre-existing and NOT closed by this card; follow-up card `36d9306f` tracks it.
- A swap reverted before the re-check IS refused (the endpoint check); one reverted after it is the previous residual.

## Do not

- Do not move the re-check below any boot write, the signal handlers or the shutdown stub, and do not add an await between the claim and it.
- Do not give it a weaker copy of the predicate; it must be the same call path as the first check.
- Do not wrap lock and re-check in a function that replaces the `acquireHomeLock` call in `main()` (0fc40bfd, dcc09144: the lock stays its own awaited call).

Test: `packages/daemon/test/boot-home-recheck-after-lock.mjs`.
