# c477750e — the claude-usage record's writers assert the boot's pin

Row B6 of `d13d92cd`, on the guard `300fcdd7` made reachable and the claim/share shape `a2a7ad2a` built. A swapped home could forge or clear the REAL daemon's account rate-limit hold (`tmp/claude-usage.json`), which gates spawns.

## The contract

- `ClaudeUsageFile::guarded(home, retry_limit, check)` takes a `HomeCheck` (`Fn(&'static str) -> Result<HomeShare, HomeRefusal>`), asked as the first statement of every writer: `record`, `clear_if_resolved` and `clear` (the human clear route, added to the card's scope by the manager's ruling). `ClaudeUsageFile::new` has no check: it is for a reader or a test, and nothing in `main` writes through it.
- The engine cannot depend on `loom-store`, where `HomeAssert` lives (`docs/architecture.md` §2), so the check is injected. `crates/loom/src/home_guard.rs` builds it (`usage_check_of`): it takes `claim()` first and asserts second, exactly the order `run_in_home` uses, and returns the claim as the `HomeShare` the writer holds until it returns. A refusal keeps the runtime wording of `HomeGuard`.
- `boot::prepare` builds ONE guarded file (`Prepared::usage`, next to `home_guard`), so library code owns the wiring and every test that reads `Prepared` gets the guarded file; `main` shares it with `start::build` (the caps), the watcher and the human clear. `start::build` therefore takes `usage` and no longer takes `runtime`: every caller passed `Handle::current()`, and the new parameter would have made eight.
- The callers keep their `spawn_blocking`: the writer takes its own claim inside its blocking body, so there is no per-caller plumbing and no writer a future caller could reach unguarded.

## Fail closed, and what each caller does

- `record` answers `RecordError::HomeRefused` (label `"home"`, kind `PermissionDenied`): nothing was read or written, so the hit is NOT recorded and a swapped home's record is never forged. The cap's one-retry does not retry it (a swapped home stays swapped). The park still goes ahead, and `usage_latch_armed` carries `recordFailed:"home"` with no merged reset.
- `clear_if_resolved` and `clear` answer `Err(PermissionDenied)` wrapping the refusal: nothing was removed, so the hold stands. The watcher logs it, counts the record as not cleared and files no `usage_latch_cleared`; the resume itself goes on, as for any failed clear. The human clear route already fails closed before touching a session, so a refused clear answers an error and lifts no park. That error is shown to the client (the route is on the remote tier), so a home refusal answers the fixed `HOME_REFUSED_TEXT` and never the refusal's own text, which names the home (`is_home_refusal` tells them apart); the log keeps the full text.

## Verdicts

- `d13d92cd` B6 (guard inside `record` and `clear_if_resolved`): DONE, with `clear` added.
- `86dda757`, `070dec1a`, `300fcdd7`, `a2a7ad2a`: KEEP, all honoured (assert the boot's pin, never a fresh one, inside the job; no always-`Ok` guard; the claim lives with the write).
- The runtime wording (triage item 3): already present from `a2a7ad2a` (`RealHomeRefused::at_runtime`); no reword. Added render tests for the two kinds that had none (`RealHome`, `Ambiguous`).
- TS twin: `recordClaudeRateLimit` and the clears write by path with no guard; the refusal is Rust-only.

## Do not

- Do not build the daemon's `ClaudeUsageFile` (the one `boot::prepare` puts in `Prepared::usage`) with `new`, and do not build a second one anywhere a writer can reach. Mutant m8653 (the pin tests and the served-state test read `Prepared::usage`).
- Do not hand the file a check that returns `Ok` outside tests. Mutant m8626.
- Do not drop the check, or move it below the read or the write it guards. Mutants m8620, m8622 and m8624 drop it; m8621 and m8623 move it below the effect. `clear` has no move-below mutant: its order is pinned only by `each_writer_asks_the_home_check_once_before_touching_the_record` (asked while the record still exists).
- Do not drop the share the check hands out before the writer returns (the engine's `let _home` must stay a binding; the check must hand out the real claim). Mutants m8650 (engine, all three writers) and m8652 (the claim, observed through the home lock after the store's close).
- Do not show a client the refusal's own text: it names the home, and the human clear routes are on the remote tier. A home refusal is the fixed `HOME_REFUSED_TEXT` and the log keeps the full text. Mutant m8651.
- Do not retry a refused home, count a refused clear as cleared, or file `usage_latch_cleared` for it. Mutants m8625, m8627.
- Do not render a runtime refusal of `RealHome` or `Ambiguous` with the boot's text. Mutants m8628, m8629.

## Not covered

- A swap that lands between the assertion and the write (the `86dda757` residual).
- The permanent-delete route's refusal text (`a2a7ad2a`) names the home in the same way and is not changed here.
- `crate::usage` reads the record through `new`; a read is not guarded.
- Fail closed is per writer, not for spend as a whole: a refused `record` arms no hold, and `crate::usage` reads the record by path, which under a swap leads to the other home. So the daemon whose session capped is not held for its own hit (the capped session itself is parked), and nothing at spawn reads `BootProgress::home_refused()`. Card `d2651e9e` holds the usage gate while the pin has refused.
- The rename shape runs on POSIX only, as in the other pin tests.
