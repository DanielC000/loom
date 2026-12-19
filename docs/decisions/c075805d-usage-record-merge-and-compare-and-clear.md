# c075805d: the usage-record merge, the reader rule and the compare-and-clear in Rust

Rust port of three primary fixes to `packages/daemon/src/orchestration/usage-awareness.ts` (and its callers), read from the primary repo, not from this tree's reference copy:

| Primary card | Landed | What |
|---|---|---|
| 0c871994 | 991fc98c8 | The watcher's resume clears the global record only by compare-and-clear (`clearClaudeRateLimitIfResolved`, `OWN_HIT_SLACK_MS`, the cap's `now` stamped on the record). |
| db96cfe2 | 71f33c042 | The writer keeps the LATER of a still-future reset and a new one and drops a passed or unparseable one; `bindingReset` ignores a reset older than the hit; every reader and the clear route through it. |
| 66a904b1 | 002172660 | `limitedUntil` = max(binding reset, hit + window) for every reader; the clear's `window-ahead` keep with the own-hit exemption; the 8-day `MAX_PLAUSIBLE_RESET_MS` drop at the writer and in `resolveResumeReset` before the max; the spawn-park give-up anchored to `retryAfter`. |

**The judge's reference copy is still pinned at primary `313af381` (`judge/reference.json`), so it does NOT contain these rules.** The reference sync is its own card; this port is parity with primary main, not with the reference, the same arrangement as `da35d18d`. No judge scenario or mutant was edited, and none was run for this card.

## Where it lives

All of `usage-awareness.ts`'s record logic is one Rust file, `crates/loom-engine/src/claude_usage.rs`:

| TS (at 002172660) | Rust |
|---|---|
| `recordClaudeRateLimit` (:72) | `ClaudeUsageFile::record` + `merged_reset` + `prior_reset`; returns the stored reset, whole epoch seconds |
| `MAX_PLAUSIBLE_RESET_MS` (:62), `OWN_HIT_SLACK_MS` (:116) | the same-named consts, `f64` ms |
| `bindingReset` (:42) | `binding_reset(hit, reset)` over the `Stamp` of each member |
| `limitedUntil` (:215), `isLikelyNearClaudeUsageLimit` (:198), `getClaudeUsageLimitRetryAfter` (:257), `isUsageHoldArmed` (:239) | `limited_until` -> `near_usage_limit` / `retry_after_of` / `Snapshot::is_hold_armed` |
| `clearClaudeRateLimitIfResolved` (:140) | `ClaudeUsageFile::clear_if_resolved` + pure `resolve_clear` |
| `RateLimitWatcher.resume` (rate-limit-watcher.ts:87) | `crates/loom/src/rate_limit/watcher.rs` `resume` + `clear_usage_record` |
| `getClaudeExpectedResetAt` (:176) | NOT ported: it has no caller at 002172660 (66a904b1 removed the spawn-park's import of it) |

Store: no new accessor. `session_loop_breaker_state(..).last_cap_at` (the TS `getRateLimitLoopBreakerState(s.id)?.lastCapAt`) already existed. The watcher gained one constructor argument, an `EnvLayer`, to resolve `recencyWindowMs` from `platform_config_view()` the way TS does with `resolveConfig(undefined, db.getPlatformConfig())`.

## Decision verdicts

- 2110726d (a known reset is never capped back down to the recency window): KEEP. The new rule is max(reset, hit + window), so a reset beyond the window is still never shortened; the module doc now says the window can also outlast a passed reset.
- 43808cfa's "a hit with no reset keeps the old reset; every other member of an old record is kept": UPDATE. Primary 71f33c042 writes `{lastRateLimitAt, lastResetsAt?}` and spreads nothing, so an unknown member is dropped; only a still-future earlier reset (within the ceiling) survives.
- 43808cfa's "a reset beyond the ECMAScript range is refused (`InvalidInput`)": OBSOLETE for a reset. A reset past `now + 8d` is ignored (so also one past the range). A `now_ms` beyond the range is still refused (`toISOString` throws on it). A reset the range cannot hold with a `now` at the range's edge is dropped, as TS's invalid merged `Date` is.
- 43808cfa's Held-record and symlink rules: KEEP and extended to the new clear (below).
- TS `usage_latch_cleared` filed on every resume: UPDATE, filed only when the compare-and-clear cleared (TS 991fc98c8).

## Deliberate deviations from TS

1. **`clear_if_resolved` keeps a held record** (unreadable, a link on Windows, oversize, not a regular file) with reason `held`. TS also keeps a directory (its read throws, so `unparseable`) and an oversize file that is not JSON. The outcome differs only for a Windows symlink (TS follows it and can clear its target's record), a FIFO (TS's read would block) and an oversize file of valid JSON (TS reads it whole and clears the session's own hit). A record that cannot be read within bounds could carry a reset a resume must not clear: same fail-closed direction as 43808cfa's read. Tests `a_record_that_cannot_be_read_within_bounds_is_kept_never_cleared` (an oversize valid-JSON record, so TS's outcome differs) and, on Windows, `a_symlink_at_the_path_is_kept_by_the_compare_and_clear_and_its_target_untouched`; mutant m13, killed at an assertion.
2. **The watcher reads before it clears.** `resume` reads the recency window and the session's `last_cap_at` BEFORE it clears the park; TS reads them after. A read that fails after the clear would lose the held turn (the next tick no longer finds the park). Test `a_failed_read_before_the_resume_leaves_the_park_in_place_so_the_next_tick_retries`; mutant m20.
3. A clear that fails (an I/O error) counts as not cleared in the watcher: no `usage_latch_cleared` event and an error log. TS `clearClaudeRateLimit` swallowed every failure and reported cleared. The 43808cfa code filed the event after an error too; that was unconditional and is not kept.
4. `ClearReason` has a ninth value, `Held`, that TS does not have.
5. The record write stays one atomic, locked read-modify-write (43808cfa); TS's is neither.
6. `clear_if_resolved` takes the same write lock as `record` and `clear`, so a hit recorded between its read and its remove cannot be removed. TS has no such guard.
7. A TS number-valued `lastResetsAt` is `unparseable` to the clear (TS: `typeof` is not string) but a usable instant to the readers (`new Date(number)`); both are ported as they are. Neither is reachable from this daemon's own writes.

## Interaction with 43808cfa's own deviations

A held record is limited and armed for every reader (unchanged) and now also kept by the resume. `record` still refuses over an unreadable or symlink record and replaces a directory, FIFO or oversize file (a lost reset there is the named residual, unchanged).

## SPEC for 4deac1f1 (the producer): not ported here

These exist only in the primary tree and the Rust port has no code for them yet. Port them with the primary tests as the spec (all in `packages/daemon/test/` at 002172660):

1. `resolveResumeReset` (`usage-limit.ts:230`): a hook reset beyond `now + MAX_PLAUSIBLE_RESET_MS` is ignored BEFORE it can win the max against the status reset; dropping it afterwards would leave a weekly-capped account on the 6h window. Tests `usage-limit-hold-window-merge.mjs` H1 (bogus hook reset ignored, the status weekly reset wins), H2 (bogus hook, no status: no reset, default source), H3 (control: a plausible 7d hook reset still wins the max), H4 (`decideRateLimitPark`: global reset AND the per-session park follow the weekly status reset).
2. `decideRateLimitPark` (`usage-limit.ts:353`, :369): `globalResetsAtSeconds` is the resolved reset only when it is `>= now + recencyWindowMs` AND `<= now + MAX_PLAUSIBLE_RESET_MS`, else `undefined`. Test C5 (a 9d reset: no global reset; a 7d reset: kept).
3. `handleRateLimitedCap` (`rate-limit-cap.ts:53`): `merged = record(now, decision.globalResetsAtSeconds)`, and the `usage_latch_armed` event detail carries `{resetsAtSeconds, mergedResetsAtSeconds}`. `record` here returns `io::Result<Option<i64>>`: the merged reset in whole epoch seconds as an INTEGER, so the event serialises `1797336000`, never `1797336000.0` (TS's `Math.floor` gives an integer number). Test E1 (first arm: own and merged reset both the weekly; a no-reset hit: own undefined, merged the kept weekly).
   - **An absent value OMITS its key, never `null`:** TS builds the detail with `undefined` members and `JSON.stringify` drops them. A no-reset hit files `{ "mergedResetsAtSeconds": <kept> }` or `{}`; the producer must not write `"resetsAtSeconds": null`.
   - **When `record` returns `Err`** (the record is unreadable or a Windows symlink, so it refused and wrote nothing; or the write failed): TS swallows the failure and still returns the reset it computed. The Rust producer must log the error (the `io::ErrorKind` and the message, never record content), still file `usage_latch_armed` (the cap happened and the session is parked), and OMIT `mergedResetsAtSeconds`, because the record holds whatever it held and the merged value is unknown. It must not retry `record` in a loop, and must not treat the `Err` as a reason to skip the park.
4. The spawn-park give-up (`sessions/service.ts:11407`): `rateLimitDeadline(Math.floor(Date.parse(retryAfter) / 1000), usageNow, rl)`, not anchored to the expected reset: the deadline hangs off the same instant the park resumes at, because the watcher checks the deadline first. Test `usage-limit-spawn-wake.mjs`.
5. The producer stamps `record(now_ms, ..)` and the session's `last_cap_at` from ONE instant (one `now` read once per cap, as TS's `handleRateLimitedCap` threads its injected `now` into both): the compare-and-clear's own-hit rule (`OWN_HIT_SLACK_MS`) depends on it, and two clock reads would make a session's own hit look foreign once they straddle the slack. Tests S7 (A's own record at its cap instant is cleared by its own resume, one `usage_latch_cleared`) and S8 (B's later cap, past `OWN_HIT_SLACK_MS`, survives A's resume, none filed), `usage-limit-resume-keeps-newer-record.mjs`.

## Judge scenarios that encode the OLD reader rule (for the reference sync, card 8bf430cf; NOT edited here)

The judge compares against the reference copy, which still has the old rule, so these two stay as they are until the sync re-pins them:

- `judge/scenarios/b1-rest-r3-serve.mjs:85`: the row "a fresh hit whose known reset has already passed" expects `usageHoldArmed: false`. Under 002172660 a fresh hit holds to hit + window, so it is `true`.
- `judge/scenarios/b1-rest-r3-usage.mjs:17-27` (line 20): a hit now with a reset 90 minutes ahead expects the usage-blocked spawn's `retryAfter` and the park to be that reset. Under 002172660 it is max(reset, hit + window), the window end.

## Tests and what each check does not cover

Rust tests, each over an injected clock (`record`'s `now_ms`, the pure `resolve_clear`, the watcher's `tick(now_ms)`):

- `claude_usage/tests.rs`: the writer merge (A1-A4, B1-B4, C1-C4, the range edge, the whole-second return), the readers (G1, G2, L0-L4, U1, N1-N2, F2) and the compare-and-clear matrix (S1-S6, L5-L7, G3-G5, W2, F1, held).
- `rate_limit/tests.rs`: the watcher over a real store and a real record: S1, S2, S3 (positive control), S4 (the slack at +5000 ms and +5001 ms), W1 (window-ahead, an unknown cap instant, the own session), the held record.
- `usage/tests.rs`: four assertions that held the old rule (a passed reset releasing a fresh hit) are re-stated for the new one, now with a hit whose own window has ended where the old test used a fresh hit.

Not covered: S7 and S8 and E1 (they need the producer); Windows is covered only by the collected runs named under Evidence; the TS-vs-Rust `Date` parse gaps already named in `claude_usage::stamp`; a real second process writing the same home.

## Evidence (judgebox, Linux, rustc 1.99.0)

Logs in `judge/runs/c075805d/`: `test-engine-*`, `test-loom-*`, `mutants/mutant-*` (22 mutations, every panic line read). 21 were killed on the first run: m13 through the `Err` of removing a directory (the held record the clear tried to remove), the other 20 by an assertion naming the rule. m19 SURVIVED the engine tests (`mutants/mutant-m19-unusable-hit-drops-reset.txt`: `test result: ok`); a new test, `an_unusable_hit_leaves_a_binding_reset_deciding_alone`, kills it (`mutant-m19-unusable-hit-drops-reset-r2.txt`). m19 had been caught only by the `loom` crate's `usage::` test, which the engine-filtered run does not include.

Fix round (review 332ce4cc), `mutants2/`, each read to its panic line: m13 re-killed at an ASSERTION (`an oversize record is held, not read and cleared`; the first round's kill was the `Err` of removing a directory), m16 (`record` returns the ceiling, not the floor, of the whole seconds; the first round's m16 was the unfloored float, which no longer type-checks now that the return is an `i64`) killed at the floored-seconds assertion, and m20 (the watcher clears the park before its two reads) killed at `the park is NOT cleared: the held turn is not lost`. Mutants: shorten a future reset (m01), keep a passed prior (m02), skip the ceiling on the new reset (m03a) and on the prior (m03b), exclusive ceiling (m04), binding ignores a newer hit (m05), no max in `limited_until` (m06), both boundary inclusivities (m07a/b), clear a future reset (m08), no window-ahead (m09), no own-hit exemption (m10), the slack boundary in both clauses (m11a/b), unknown park instant clears (m12), held record cleared (m13), watcher clears unconditionally (m14), files the event always (m15), return ceiled instead of floored (m16; an unfloored float in the first round), watcher ignores the cap instant (m17), window zero (m18), unusable hit drops its reset (m19), watcher clears the park before its two reads (m20).

Windows (GitHub-hosted runners, collected by `collect.mjs` into `judge/runs/c075805d/`): the FIX-ROUND tip passed. `w-cargo-2/`: run 49921026966, request `c075805d-cargo-2`, snapshot c456fe889, source merge 255727508 (rust-port f3d448a52 + a92a4d9cb): windows 9/9 expectTests ok, including the new symlink and watcher tests, 98 passed 0 failed; linux ok, 102 passed (the 3 Windows-only tests are absent there by design). `w-cargo-1/` is run 49913997424 on the first-round tip (windows 7/7, 96 passed): superseded.
