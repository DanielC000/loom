# d2651e9e — the usage gate holds while the home pin has refused

Follows `c477750e` (the claude-usage record's writers assert the boot's pin), `300fcdd7` (the pin as a shared guard) and `a2a7ad2a` (the claim/share helper). **Rust-only: TS has no home pin and no refusal, so there is no TS behaviour to port or deviate from.**

## The defect

After `c477750e` a refused `ClaudeUsageFile::record` records no cap hit (right: a swapped home's record is never forged). But the daemon's own usage gate, `usage::ClaudeUsage` (read by the schedule runner before it starts a run and by the wake ticker before it resumes a session; it gates those starts and resumes, not a live session's nudges), read `tmp/claude-usage.json` by path through an unguarded file. Under a swap that path leads to the other home. The capped daemon therefore armed no hold for its own hit, and every other start proceeded against a capped account (or against a record that is not this account's).

## Decision

Option A: the gate asks the home first and reads nothing if the answer is a refusal.

- `ClaudeUsage::try_is_limited_at` takes an injected `HomeCheck` (`ClaudeUsage::guarded`; the same type as c477750e's) and asks it as its FIRST statement. A refusal answers `Ok(true)` before the recency window or the record is read, so an unknown window cannot mask it. Held means what a real cap means to the gate's two readers: the schedule runner starts nothing and the wake ticker defers a resume. It holds spawns and resumes; live-session nudges proceed as under a real cap. The share an accepted check hands out lives until the read returns.
- The daemon injects `HomeGuard::gate_check`: the existing `usage_check` (a pin assertion, so a swap no assertion has seen yet is caught, and its refusal runs the pin's own `on_refusal`, which sets `BootProgress::home_refused`), plus a refusal whenever `home_refused()` is already set. That flag is sticky by design (`86dda757`), so a home that was refused and then points home again stays held until a restart, as the stop marker and the store close stay refused.
- A released pin (the store closed at shutdown) refuses through `usage_check` as everywhere and counts as held, and it does not set `home_refused` (`300fcdd7`).

A non-swapped daemon answers exactly what the record and the window say: the check passes and the code after it is unchanged. Cost per gate read: one pin assertion (a few `stat`s) and one claim clone, on the scheduler and wake ticks only, never a hot path. The share is held across the window read and the file read, which are bounded and wait on nothing the share blocks: the share only keeps the home lock from being released, and neither the store's close nor its DB thread waits on it. No mutex is held across either read.

### Why not option B (the record refusal arms an in-memory hold)

It holds only for a cap this daemon itself hit, needs its own clear rules beside the file record, and leaves every other read of the swapped path (another home's record that may say "not limited") open. Option A closes the read side whatever refused.

## Which check the daemon wires: mutant-pinned, not type-pinned

`HomeGuard::usage_check` and `HomeGuard::gate_check` both return `Arc<HomeCheck>`, so the compiler cannot tell them apart. `Orchestration::new` takes `&HomeGuard` and calls `gate_check()` itself, so no caller (`main` included) hands the gate a bare check, and only the test constructor `Orchestration::with_check` takes one. That the right method is called is pinned by mutant m8780 (`new` wires `usage_check`) and by `usage_gate::the_gate_the_orchestration_builds_stays_held_after_a_refused_swap_and_is_open_on_an_untouched_home`, which builds the gate through the real `Orchestration::new`.

## Mutants (m8764 to m8767, m8780)

Patches under `judge/runs/d2651e9e/mutants/`; verdicts in `judge/runs/d2651e9e/README.md`.

| Mutant | Mutation | Killed by |
| --- | --- | --- |
| m8764 | `gate_check` does not ask the flag | `usage_gate::a_refused_cap_record_holds_the_gate_and_the_hold_outlives_the_swap` (the read after the home came back) |
| m8765 | `gate_check` inverts the flag | `usage_gate::an_unswapped_home_...` and the swap tests |
| m8766 | the gate asks the check after the window and the record read | `usage::tests::the_home_check_is_asked_before_the_record_is_read`, `a_refused_home_check_holds_the_gate_before_the_window_or_the_record_is_read` |
| m8767 | `gate_check` skips the guard check (the flag remains) | `usage_gate::a_swap_no_assertion_has_seen_yet_holds_the_gate_and_marks_the_home_refused` |
| m8780 | `Orchestration::new` wires `usage_check` instead of `gate_check` | `usage_gate::the_gate_the_orchestration_builds_stays_held_after_a_refused_swap_...` (the read after the home came back) |

## Do not

- Do not build the daemon's `ClaudeUsage` over an always-`Ok` check outside tests (`usage::open_check` is `cfg(test)`), and do not read the record by path before the home check. Mutants m8766, m8767.
- Do not drop the sticky flag from `gate_check`, or reset `home_refused` so a home that came back reopens the gate. Mutant m8764.
- Do not make a released pin set `home_refused` (`300fcdd7`).
- Do not answer a refusal with the window's error: a refused home holds, whatever the window says.

## Gaps

- A swap between the check and the file read is the `86dda757` residual, as for every runtime write.
- The gate-to-start window: each scheduler or wake pass reads the gate ONCE before its loop, so a flag set mid-pass does not stop the rest of that pass. It is bounded by one pass, and nothing is cached: the next pass asks again.
- `main` itself is not run by a test; it passes `&prepared.home_guard` to `Orchestration::new`, whose signature takes no bare check, and the real `Orchestration::new` is exercised by the wiring test above. The choice of `gate_check` inside it is mutant-pinned (m8780), not type-pinned.
- A stat error in the pin's assertion trips the sticky flag (CR M1 of this card): out of scope, follow-up 4ec20d03.
