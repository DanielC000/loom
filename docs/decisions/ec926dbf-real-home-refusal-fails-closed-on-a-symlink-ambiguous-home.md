# ec926dbf — the Rust real-home refusal fails closed on a home a symlink makes ambiguous

Rust port of the FINAL reviewed TS rule of primary `573aedd3` (`bin/lib/agent-session-home.mjs`: `ambiguousHomeReason`, `walkPhysical`; record `4e026f35`, section "POSIX physical `..`"), on top of `2bac6209` (the home is folded once) and `44f067d2` (the generic `RefusalKind::Ambiguous`).

## The rule

Identity stays LEXICAL. `canonical_home` is unchanged, and the daemon derives its database, lock and every other path from `Env::home`, a lexical `resolve` of the raw spelling, so the lock key, the guard key and the database directory all agree. Inside an agent session (a marker set, no human opt-in) on POSIX only, `real_home::decide` first asks `real_home/physical.rs` whether the raw home (`Env::home_raw`, made absolute against the working directory and not folded) is ambiguous, BEFORE the protected-home comparison and whether or not the home names a protected one:

- `PhysicallyUnresolvable`: the kernel cannot resolve a component (ENOTDIR, EACCES, ELOOP; anything but "not found").
- `TailDotDot`: a `..` remains in the missing tail, where the kernel never saw it.
- `Mismatch`: the physical reading differs from `canonical_home` of the same raw input (a symlink followed by `..`).

Windows has no such rule (as in TS): the lexical fold and the identity fallback decide, and a test pins that the rule never fires there.

## Verdicts on the earlier records

- `4e026f35` "POSIX physical `..`": KEEP (lexical identity, an agent-session fail-closed check, a tail `..` refused too).
- `138e159bd` (a physical canonicaliser): OBSOLETE, never ported. A Code Review (primary card `9a38dc3d`) showed it named a different directory than the one the daemon writes to, opening the `$HOME/lnk/../.loom` bypass.

## Where Rust differs from TS, and where it does not

- **The default home is checked on its unfolded spelling (a deliberate, stricter divergence).** TS folds `path.join(homeDir, ".loom")`, so a user home that contains a symlink then `..` is not refused there; Rust walks `user_home.join(".loom")` unfolded (`Env::home_raw`) and refuses it as `Mismatch`. It fails closed, so it is kept.
- **An empty `LOOM_HOME`: no divergence.** Rust's `Env` treats an empty value as unset (`2bac6209`). The TS predicate's `env.LOOM_HOME ?? ...` would keep an empty string, but every TS production caller passes `LOOM_HOME || default` (`paths.ts`, `bin/loom.mjs`), so empty is unset in TS production too. The difference is a test seam of the TS predicate only.
- **An unreadable working directory** (a relative home with no `current_dir`): Rust refuses (`PhysicallyUnresolvable`); the TS walk throws.
- **The source of the rule** is the PRIMARY repo's `bin/lib/agent-session-home.mjs`; this repo's reference copy of the TS lacks it.

## Residual: check and claim are two steps

The check reads the filesystem once, then `HomeLock::acquire` creates the home, so a missing tail swapped for a symlink between the two was not seen. Closed by `2886c540` (the check is re-run right after the claim); its two named residuals (the claim's own writes, a swap after the re-check) are recorded in `2886c540-real-home-refusal-is-re-checked-after-the-home-claim.md`.

## Do not

- Do not make `canonical_home` physical, and do not use `physical::walk` as an identity, a lock key, a guard key or a path.
- Do not fall back to a string comparison when the walk fails: a failure is a refusal.
- Do not move the check below the protected-home comparison or the identity fallback: it also covers a home that names no protected one, and it must win over `RealHome` for the bypass spelling.
- Do not feed it `Env::home` (folded): the fold erases the `..` the check is about.
- Do not let the ambiguity check use the injected `canonical` of `refusal`: it compares against the real `canonical_home`, as TS does with `canonicalLoomHome`.
