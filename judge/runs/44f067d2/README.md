# 44f067d2: refuse a UNC loopback alias of the real home

Rust sibling of primary `c8986e40` (`bin/lib/agent-session-home.mjs`: `isUncSpelling` 117-120, `fileIdentity` 129-144, `sameIdentity` 147-151, `agentSessionRealHomeHit` 155-175; record `docs/decisions/c8986e40-*.md`). The daemon-side twin is `boot-precheck.ts`, which loads that module.

## What changed

- `crates/loom/src/real_home/identity.rs` (new): `path_identity` (deepest existing ancestor's `{dev, ino}` + the missing tail, tail case-folded on Windows), `PathIdentity::same_directory` (TS rule: same ino and tail; POSIX also same dev; Windows same dev, or either dev 0, or a UNC spelling), `is_unc_spelling` (`\\host\share`, `\\?\UNC\`, `\\.\UNC\`, `\\?\GLOBALROOT\Device\Mup\`; `\\?\C:` and `\\.\C:` stay local).
- `crates/loom/src/real_home.rs`: `refusal` keeps its signature and now runs the identity fallback only after the string compare misses, against both protected homes (account home, `LOOM_DAEMON_HOME`). A UNC spelling whose identity cannot be resolved is refused as `RefusalKind::Ambiguous(AmbiguousReason::UncUnresolvable)` with TS's second message. The ambiguous kind is generic on purpose: card `ec926dbf`, sequenced after this one, adds its POSIX reasons as new `AmbiguousReason` variants (each with its `why` text) without reshaping the API. `check()` is unchanged. The `identity` seam lives on the private `decide` and is test-only.
- `crates/loom-pty/src/sys.rs`: `file_stat` opens with `FILE_FLAG_BACKUP_SEMANTICS`, because Windows cannot open a directory without it (a file is unaffected). This is how the identity of a directory is read.

## Intentional deviations from the approved plan

- **No new `windows-sys` wrapper and no new `unsafe`.** The card's mechanism ruling asked for one in loom-engine. `loom_pty::file_stat` already is that wrapper (`GetFileInformationByHandle`, safe API, existing `// SAFETY:` lines), so the only change is the one flag above. `Cargo.lock` does not change.
- The fix is in `crates/loom` plus `loom-pty`; the Windows request names `["loom", "loom-pty"]`, not `loom-engine`.

## Boundary with card ec926dbf

This card does not touch TS `ambiguousHomeReason` / `physicalHomeResolution` (the POSIX `..`-after-symlink ambiguity, decision `4e026f35`). `AmbiguousReason` has only `UncUnresolvable`; `ec926dbf` adds its reasons and the physical-resolution walk on POSIX. `UncUnresolvable` fires for UNC spellings only (TS: "Only UNC; a plain local path with a stat error behaves as before").

## Decision verdicts

| Record | Verdict |
|---|---|
| TS `c8986e40` (compare file identity, Windows dev leniency, UNC fail-closed) | KEEP, ported as written |
| TS `c8986e40` "Do not compare `dev` strictly on Windows" | KEEP (Rust reads the same serial on this host, but a Node-like runner or another mapping would break a strict compare; mutant M2) |
| TS `c8986e40` "Do not let production pass `canonicalize` or `identityOf`" and test group (7), the source scan | UPDATE: Rust's seam is the private `decide` parameter, the public `refusal`/`check` fix the identity function, so there is nothing for a source scan to protect. Not carried over |
| TS `c8986e40` "Do not use `fileIdentity` for a lock or guard key" | KEEP, and stated in `identity.rs` as `@decision 44f067d2` |
| TS `c8986e40` "Do not widen the fail-closed beyond UNC spellings" | KEEP |
| Rust `18ee9e32` (refuse before `ClaimHome`) | KEEP, untouched |

## Measurements (Windows host, this card)

- `probe-identity.txt` (+ `probe-identity.ps1`, `probe.rs`): raw `GetFileInformationByHandle` gives one serial and one file index for `C:\<tmp>` and every loopback UNC spelling; Node gives dev 0 vs the share serial. `real_home::canonical_home` keeps the UNC form, so the string compare misses all three.
- `probe-lock.txt` (+ `probe-lock.rs`): a loopback UNC alias of a home COLLIDES with the live holder's `daemon.lock` (`WouldBlock`) on this host, because the lock is a whole-file `LockFileEx`. Informational for card `4d5e600a`; **this card does not rely on it**: it fires only while the real daemon is up, and the refusal must also stand with the daemon down.

## Tests

| Test | Where it runs | What it pins |
|---|---|---|
| `real_home::tests::unc::*` (8) | Windows | the `localhost`, `127.0.0.1` and `\\?\UNC\localhost` aliases of the account home, the three on the stamp leg, a real home that does not exist yet, a different directory via UNC passes, no marker / opt-in passes, a nonexistent share is `Ambiguous(UncUnresolvable)`, and a control that the string compare alone misses the alias |
| `real_home::tests::unc::measurement_a_path_and_its_unc_alias_have_one_file_index` | Windows | asserts the file index agrees; the two `dev` values are only printed (`MEASUREMENT local dev=… unc dev=…`), so a runner that behaves like Node stays visible without failing |
| `real_home::identity::tests::the_production_rule_on_windows_is_the_windows_rule` | Windows | the `cfg!(windows)` dispatch of the production `same_directory` (dev 0 vs dev N, UNC); mutant M4 |
| `real_home::tests::a_link_to_the_real_home_is_refused_by_identity_*`, `a_real_home_that_does_not_exist_yet_*`, `a_different_directory_*` | Linux + Windows | the identity fallback through the production `refusal` with a deliberately weak canonicaliser; POSIX uses dev+ino |
| `real_home::identity::tests::*` | any | `same_directory_on(.., windows)` with synthetic devices (kills M2 on Linux), the UNC spelling table, tail and index handling |
| `sys::tests::a_directory_has_an_identity_*` | any | `file_stat` of a directory |

The Windows-only tests skip by name when the loopback admin share is unreachable (every refusal would be vacuous); the Windows cargo job runs with `LOOM_TEST_NO_SKIP=1`, so a skip there fails.

## Mutants (`mutants/*.patch`, applied to a snapshot tree with `git apply --ignore-whitespace`)

| Mutant | Change | Expected to be killed by | Killed |
|---|---|---|---|
| M1 `m1-identity-off` | `refusal` passes no identity function | the link and ancestor tests (Linux) and the `unc_*` refusal tests (Windows) | Linux: yes, see `mutant-m1-*`; Windows: killed by six `unc_*` tests, see `win-r1/m1` |
| M2 `m2-strict-dev-on-windows` | win32 `same_directory_on` compares `dev` strictly | `a_local_path_and_its_unc_alias_are_one_directory_...` (synthetic dev 0 vs N; real UNC tests cannot kill it here because Rust reads equal serials) | Linux: yes, see `mutant-m2-*` |
| M4 `m4-same-directory-dispatch-posix` | `same_directory` passes `false` instead of `cfg!(windows)` | Windows: `the_production_rule_on_windows_is_the_windows_rule` | Windows r2: killed by assertion, see `win-r2/m4` (the Linux twin `the_production_rule_on_posix_...` passes under it, by design) |
| M3 `m3-unresolvable-unc-passes` | an unresolvable UNC home passes | `a_unc_share_that_does_not_exist_is_refused_as_unresolvable` | Windows only: killed, see `win-r1/m3` |

## Windows requests (`request-*.json`)

- `request-clean-a.json` and `request-clean-b.json`: the tip, split because one request may name at most 16 `expectTests` (the first single request named 20). `-a` is the `real_home::tests::` family (13), `-b` the identity unit tests and `sys::tests::` (9). All `expectOses: ["windows"]`.
- `request-m1-m3.json`: judge once on a snapshot with `m1-identity-off.patch` applied, once with `m3-unresolvable-unc-passes.patch`; M1 must fail the first five tests, M3 the last.
- `request-m4.json`: judge on a snapshot with `m4-same-directory-dispatch-posix.patch` (`same_directory` passes `false` instead of `cfg!(windows)`); it must fail `the_production_rule_on_windows_is_the_windows_rule` by assertion.
- `request-m2.json`: M2 on both OSes. **Its Windows run was skipped** on purpose: M2 is killed on Linux by the platform-independent synthetic `same_directory_on(.., true)` test, and the real UNC tests cannot kill it on a runner that reads equal serials.

## Windows round 1 (`win-r1/`, collected with `--snapshot`)

| Run | Source | Result |
|---|---|---|
| clean-a (49656006084) | `26be783a1` | 32 passed, **1 failed**: `unc_alias_of_a_real_home_that_does_not_exist_yet_is_refused`. A TEST bug (code review CR e2c57e82): `reachable()` probed the not-yet-existing alias itself, so it always read "unreachable" and skipped, which `LOOM_TEST_NO_SKIP=1` turns into a failure. Fixed in round 2 by probing the share on the existing ancestor (`alias_of`). Not hidden, not a product bug |
| clean-b (49656169009) | `26be783a1` | 19 passed, 0 failed |
| m1 (49656335289) | Lead mutant commit `433709491` | KILLED: the six `unc_*` refusal tests failed. The Lead applied `m1-identity-off.patch` with `git apply -C1`, because rustfmt had moved its context |
| m3 (49656492718) | mutant `834fb8288` | KILLED by `a_unc_share_that_does_not_exist_is_refused_as_unresolvable`; `unc_alias_of_a_real_home_that_does_not_exist_yet_is_refused` also failed there, which is the round-1 test bug, so it is not evidence of a kill |

## Windows round 2 (`win-r2/`, collected with `--snapshot`)

Each run judged the Lead's trial merge `e245e5b7` (rust-port `b9c6ac3d3` + this branch's tip `40b29ef80`), not the branch tip alone; the m4 run judged a mutant commit on top of it.

| Run | Snapshot | Result |
|---|---|---|
| clean-a (49662645135) | `fa91f2f9b` | `EXIT=0`, 33 passed, 0 failed: all 13 expected tests, including all five `LEG_SPELLINGS` (`localhost`, `127.0.0.1`, `extended`, and `\\<hostname>` and `\\[::1]` against the real share on the runner) and the not-yet-existing alias test that failed in round 1 |
| clean-b (49662796840) | `8b5d1ad99` | `EXIT=0`, 21 passed, 0 failed: the 9 expected identity and `sys::tests::` tests |
| m4 (49662952947) | `3407c83a4` | KILLED by assertion: `real_home::identity::tests::the_production_rule_on_windows_is_the_windows_rule` failed (`identity/tests.rs:24`), `EXIT=101`; the mutant makes `same_directory` pass `false` instead of `cfg!(windows)` |

M1 and M3 stay as judged in round 1 (the mutated code and the tests that kill them did not change). M3's round-1 failure of the not-yet-existing test is explained by the round-1 test bug, so only `a_unc_share_that_does_not_exist_is_refused_as_unresolvable` counts as its kill.

## `file_stat` behaviour change (loom-pty)

`file_stat` now opens with `FILE_FLAG_BACKUP_SEMANTICS`, so a directory at the path can be statted on Windows (before: access denied). Effect on the one other user, `trust_lock` (its only caller passes `require_lock=false`): a directory at the lock path used to read as "cannot be inspected" and wait out the deadline; now it is inspected, a young one times out as busy into known_stuck, and an old one is renamed aside and leaked. `trust_lock`'s logic is unchanged here; card `e77c8572` owns the real fix, and the comment at the stat site says so.

## Box logs (judgebox, Linux; commit in the file name)

| Log | Result |
|---|---|
| `fmt-at-abfa9f0e7.txt`, `clippy-at-abfa9f0e7.txt` | `EXIT=0` on the final tip |
| `control-`, `mutant-m1-`, `mutant-m2-`, `test-`, `xtask-at-148ea6d91.txt` | on `148ea6d91`, which differs from the final tip `abfa9f0e7` only by rustfmt line wrapping (fmt was red there, fixed in `abfa9f0e7`): control `EXIT=0` (30 real_home/sys tests), M1 killed by 2 tests, M2 killed by 1 test, `cargo test --workspace` `EXIT=0`, `cargo xtask ci` `EXIT=0` |

Earlier rounds, not kept: M1 first SURVIVED because the tests called the private `decide` and bypassed `refusal`; they now go through `refusal`. clippy was red once on `clippy::type_complexity` (fixed with a type alias).

## Not covered

- Not probed: `net use` mappings, directory symlinks (privilege), subst (resolves through `canonicalize`, as in TS).
- The volume-root residual is the TS one: every NTFS volume root has one file index, so a protected home that IS a volume root falsely refuses an agent home on another volume (the safe side).
- Linux clippy/test do not compile the `cfg(windows)` code; the Windows request does, and `cargo check` of it ran on the Windows host only.
- `cargo test` has not run on the Windows host (not allowed here); only the Windows cargo request can show the `unc_*` tests green.
