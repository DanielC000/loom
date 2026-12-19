# Audit: which landed box mutant kills could rest on a stale mutant build (card 9f438792)

Question: a mutant run on the box in a shared target is a false kill if cargo reused an EARLIER mutant's build of an upstream crate (that crate's restored source carried an older mtime than the cached mutated build). Method: for every committed mutant log of a card, ordered by its RAM-GATE time, `audit-mutants.mjs` lists each earlier-mutated crate that the log's test package depends on and the log did NOT recompile (`Compiling <crate>` absent from the log). Such a crate was reused from an earlier mutant's build. Nothing was re-run.

| Card | Restore method | Mutant logs read | Stale-reuse candidates | Hosted Windows run of the same mutants | Verdict |
| --- | --- | --- | --- | --- | --- |
| 743b1d7c | `git apply` then `git checkout --` in one tree (new mtime) | 12 (`audit-743b1d7c.txt`; m8135-m8141, m8245-m8247) | 0 | none: the Windows rounds ran the tests, not the mutants | box-only credit, no reuse found: each downstream mutant's log recompiles the upstream crate an earlier mutant touched (m8137 compiles `loom-session` after m8135's loom run) |
| 4deac1f1 | the same | 92 (`audit-4deac1f1.txt`; m7680-m7714, m7780-m7798, m7940-m7944, m7981-m7984, reruns included) | 0 | only the two Windows-only mutants (`windows-mutants/follow-the-link`, `no-remove-dir-fallback`), which are not in this table | box-only credit, no reuse found. The card itself caught and documented a stale-build failure in a NORMAL leg (`test-loom-session-r50-poisoned-target.txt`), cause the one this card fixes |
| fe83bb97 | each mutant in its own `mut-<name>` copy, edited by `perl -pi` (new mtime), copy deleted | 6 (`m5595`, `m5596`, `m5597` and r3 control/mutant, `README.md`) | 0: every log has `Compiling loom-contract` and `Compiling loom-store` under its own `mut-*` path | none (README: "Windows is not covered here") | no reuse: both crates recompiled in every mutant log |
| 8e8e92ce | `mutants.mjs` writes the file back from its own bytes (new mtime) inside one tree; all six mutants are in `loom-contract` | 1 log (`box-mutants.txt`) | 0: one crate, always rebuilt from the edited file | none in the card | no exposure by construction (same crate, restore is a write) |
| d73f0bd5 | variant legs patch a fresh extract in `$D/target`; each leg re-extracts with `tar -x` | 11 legs | see below | not applicable (xtask only) | no claim rests on a reused build |

Sources that do re-extract with old mtimes into a reused target (the exposure this card fixes): 4deac1f1 and 743b1d7c extract once per round dir (`r-<card>-<round>`) and reuse the mutant target across rounds; fe83bb97 re-extracts `src` each round; d73f0bd5 re-extracts every leg. The logs above show no case where that produced a reuse in a mutant run. The five touch-before-every-leg scripts (070dec1a, 2fe0d8a9, 300fcdd7, 86dda757, f7c02809) are safe by design.

## d73f0bd5 case (1): did a "-final" clean leg reuse a variant build?

Commit times (UTC): `ae53251cc` 02:50:03, `45a4a8148` 03:01:26, `92f2e1a82` 03:08:15. A re-extract is stamped with its commit time, so a leg can only reuse an earlier build if its sha's commit time is OLDER than that build.
- `stale-unlocked` (sha ae53251cc, 02:53:11) built a mutated dev `xtask`. The next clean dev-profile `xtask` leg is `xtask-final` (sha 45a4a8148, 03:04:30), whose commit time 03:01:26 is NEWER than that build, so its sources look changed and cargo rebuilds. `xtask-final2` (sha 92f2e1a82, 03:11:11) is newer again.
- Same-sha pair: `unit-red` (45a4a8148, 03:01:40, mutated test-profile xtask) then `test-final` (same sha, 03:02:52): `test-final.txt` has `Compiling xtask`, so the mutated build was NOT reused.
- Gap: `xtask-final` runs through the `cargo xtask` alias, which is `--quiet`, so its log carries no `Compiling` line to read; the timeline above, not a log line, is what shows its xtask binary was rebuilt. Landed claims resting on the finals: the card's green `*-final2` legs (fmt, clippy, test, xtask) and the two RED variants (`lock-guard-red`, `stale-unlocked-2`, both with `Compiling xtask` in their own logs).

## 39df0ffa (not landed, read-only via its branch)

`legs.sh` extracts once per round dir and restores with `git checkout --`. Per the card, its round r5 baseline reused a mutated build; the inferred cause is a NEW extract (old mtimes) over a target that still held a mutant build (not verified from its logs, which are not in this tree); r6 deletes both targets.

## Limits

Compiling-line evidence needs the log to carry cargo's stderr (every mutant log read here does). A log without it (a `--quiet` run) cannot be classified this way. Rounds whose logs were not committed are unaudited. The crate graph used is the current tree's `Cargo.toml` dependencies, not each commit's.
