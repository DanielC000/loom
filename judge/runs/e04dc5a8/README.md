# Card e04dc5a8: loom-engine, footer and mode reading and prompt-echo classification (P8-4, loom-engine card 2)

Every box log is a `judge/runs/e04dc5a8/leg.sh <commit> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox` (fresh `git archive`, `--locked`, `nice 10`, `TMPDIR` outside the checkout, box `MemAvailable` at least 6815744 kB). All Linux. The Windows cargo leg is the Lead's: `request-cargo.json` (16 `expectTests`, package `loom-engine`, both OSes). Windows-sensitive tests in it: the BOM/NBSP/NEL whitespace set and CRLF (`text16`, `screen::tests::collapse_uses_the_javascript_whitespace_set`), the recorded ConPTY and POSIX pty bytes (`screen::tests::the_recorded_pty_bytes_read_as_the_ts_reads_them`), the emoji/ZWJ/CJK UTF-16 lengths and hashes (`signature::tests`), the wrap parser with CRLF bodies (`wrap::tests`), the CRLF normalisation (`classify::tests::explained_echoes_are_suppressed`) and the `include_str!` source scan (`signature::tests::only_the_signature_module_formats_raw_excerpt_text`).

## Logs

| Log | Result |
| --- | --- |
| `unit-1.txt` | History: first unit run, 4 RED (two test expectations of mine, and the stale `expected.json` dialog field, see below), kept. |
| `unit-2.txt` | `cargo test -p loom-engine`: 167 passed (96 from card `bd9453de`, 71 new), 0 failed. Tip `dfd828bf7`. |
| `mutants-final.txt` | 30 mutants `m6021` to `m6050`, each KILLED by a failing assertion, a green control of the unmutated tree per test module first. Tip `dfd828bf7`. |
| `clippy-red-1.txt` | History: RED at `63818df1a`, 3 lints in the lib (`is_multiple_of`, `then_some`, an explicit deref), fixed by `84d7930e1`. |
| `fmt-old.txt` | `cargo fmt --all -- --check` EXIT 0 at `63818df1a` (kept). |
| `fmt-final.txt`, `clippy-final.txt`, `test-final.txt`, `xtask-final.txt` | Tip `84d7930e15e23d83e20f07962bdbd5db43d36bec`: fmt EXIT 0; `cargo clippy --workspace --all-targets --locked -D warnings` EXIT 0; `LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast` 37 `test result: ok`, none failing or ignored; `cargo --locked xtask ci` EXIT 0. |

The mutants ran on `dfd828bf7`; the three later code edits are lint-only (`is_multiple_of`, `then_some`, a deref) and touch no mutated line. No local cargo ran except `cargo check -p loom-engine --tests --locked -j 2` (RAM-gated); `unit-2.txt` predates the lint edits, `test-final.txt` covers the final tip.

### Fix round 1 (reviewer verdict NOT READY, rulings in the card)

| Log | Result |
| --- | --- |
| `windows-r1/` | Collected with `node judge/ci/collect.mjs <dl> judge/runs/e04dc5a8/windows-r1 --tree 6e83afd737c94ec4c056d21708c12ea7be752e3a`: GitHub run 47757960658 of the ORIGINAL tip `02d6ef3af`, linux and windows cargo both EXIT 0, 167 passed, 0 failed, 0 ignored. It is evidence for the original tip only, not for the fix. |
| `unit-3.txt` | `cargo test -p loom-engine`, code tip `6e33d97b2`: 176 passed, 0 failed (167 old, 9 new; no old test removed). |
| `mutants-r2.txt` | All 37 mutants run again on `6e33d97b2` (m6021 to m6050 except the retired m6037, and m6074 to m6081), a green control per `(crate, filter)` first, every one KILLED by a failing assertion. |
| `fmt-r2.txt`, `clippy-r2.txt`, `test-r2.txt`, `xtask-r2.txt` | Tip `ba9104b75`, whose code is that of `6e33d97b2` (only docs and logs differ): `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -D warnings`, `LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast`, `cargo --locked xtask ci`; results in each file's `EXIT=` line. |
| `request-cargo-r2.json` | The Lead's Windows and Linux cargo request for the fix (16 expectTests, the new redaction-Debug, lone-surrogate and carve-out tests among them). It carries no `sourceTree`: the Lead adds the tree of the commit it snapshots. |

`test-r2.txt`: 37 `test result: ok`, none failed or ignored, EXIT 0; `xtask-r2.txt`: EXIT 0; `fmt-r2.txt` and `clippy-r2.txt`: EXIT 0. The final commit after those legs changes only the `host.ts:1758` to `1755` cite in a `screen.rs` doc comment, the README and the logs.

### Fix round 3 (fix-range RPR 7ed45c69: MAJOR 3 incomplete)

| Log | Result |
| --- | --- |
| `windows-r2/` | `node judge/ci/collect.mjs <dl> judge/runs/e04dc5a8/windows-r2 --tree 0a73e1121fc626a6cc7354f72ec65ff51d27d707`: GitHub run 47762317266, linux and windows EXIT 0, 176 passed. Proves commit `c33d516e6` ONLY (`sourceTip`), not this round. |
| `unit-4.txt` | `cargo test -p loom-engine`, `d90368595`: 177 passed, 0 failed. |
| `mutants-r3.txt` | All 40 mutants (m6021 to m6050 except m6037, m6074 to m6081, m6096 to m6098) on `d90368595`, a control per `(crate, filter)`, every one KILLED by assertion; m6076 and m6096 now fail BOTH Debug tests. |
| `fmt-r3.txt`, `clippy-r3.txt`, `test-r3.txt`, `xtask-r3.txt` | Box legs at the commit named in each log's first lines (code of `d90368595`); results in each `EXIT=` line. |
| `request-cargo-r3.json` | The Lead's Windows and Linux request for this round (16 expectTests). No `sourceTree`. |

`windows-r3/`: `node judge/ci/collect.mjs <dl> judge/runs/e04dc5a8/windows-r3 --tree d4323be4e7ba23890fafdee95e326596abc72553`, GitHub run 47766314892: linux and windows EXIT 0, 177 passed each, all 16 expectTests of `request-cargo-r3.json` ok. It proves the code of `11918f49e` (code tip `d90368595`; the commits after it are docs and logs).

`test-r3.txt` is RED (the flake is now carded as `dcd9db61`, rust-port, and is not caused by this card): `crates/loom/tests/boot_order.rs:277` `a_boot_that_fails_after_the_claim_frees_the_home` ("a failed boot kept the home"), 30 passed 1 failed, in a crate this round does not touch (`loom-engine` only). Kept as history. The same workspace leg at the same commit `eea2b79f7` ran again as `test-r3b.txt`: 37 `test result: ok`, EXIT 0, that test passing; it also passed in `test-r2.txt` and `windows-r2`/`linux` (176 tests). I did not find the cause: it is a nondeterministic failure I could not reproduce, not shown red at the parent commit, and not fixed here. The `fmt`, `clippy` and `xtask` logs are green.

Changes: the near-miss characters are one-unit `Content` (`NearMisses::single_char_deficit`, `content_divergence`), not `u16`; `Content::display_remainder` is the 80-unit-plus-`…` cut; the Debug test is rebuilt (single-unit marks, remainders of 5 units, counters asserting each field is really populated); the three false records are corrected; the ten missing `*mismatch*` files have rows.

`rustfmt --edition 2021 crates/loom-engine/src/lib.rs` ran locally; the only other local cargo was `cargo check -p loom-engine --tests --locked -j 2` (RAM-gated, 4.2 GB free).

## What is ported, and what is not

Pure only. New modules in `crates/loom-engine/src`: `text16` (UTF-16 view, the JS whitespace set, the CSI and charset escapes), `signature` (FNV-1a, `redacted_excerpt`), `screen` (`collapse_boot`, `collapse_footer`, `detect_permission_mode`, `detect_permission_mode_since`, `mode_unconfirmed_notice`, `next_cycle_action`), `dialog`, `wrap`, `mismatch`, `classify`; `cycles_to_reach_from_accept_edits` in `boot_mode.rs`; `LandedMode::as_str` in `modes.rs`. `corpus` is test-only.

NOT done: the mid-session modal reader (`detectMidSessionModal` and the `MODAL_*` helpers, Lead's ruling: a follow-up card); the notice prose, the rate escalation, the timers, the writes, the `live.*` rings and the durable events (P8-5, card `fcd0fa07`); the lone-surrogate decision at hook ingress (P8-5, in `docs/cutover-notes.md`).

## Decision verdicts (TS records, read in `docs/decisions/`)

Fix round: `16c93a50`/`374c21b2` stay UPDATE (opt-in is a parameter), now built from the typed bool (`ContentLogging::from(bool)`; the second parser is gone) and made structural: `Content`'s `Debug` prints only the redacted form. The census review point moves to the P8-5 actor (`docs/cutover-notes.md`).

KEEP: `8b13a61e` (hash withheld below 8 units; the constant and the display), `d1ac9fed` (record-only allow-list stays positive; the 5-condition small bucket; the `unclassified` arm stays loud; the rate escalation is the actor's), `00b5066e` (insertion is `endsWith`, omission bound 2), `c2c750a9`, `d005f55b` (the diverged-prior candidate, the substring recognizer attributes and confirms nothing, the wrapper deficit is a stale-echo artefact), `fce93534`, `c23e2869` (the bare-tag guard), `a640c110`, `41950a38`, `7c1487c8` and `aeb62a82` (trim and forward escape only, no reverse direction), `37acd59f` (the ambiguity guard sits in `classify`, one echo resolves one lineage), `437daade`, `dc92f4b6`, `1c7a5e12`, `b1cc4f01`, `ff871b77`, `79999395` (the decline carries no content), `dccb6290`, `d0c1e76d` (the `default` mode is the labelled `manualmodeon`; the since-reader fails toward unknown), `44fcf9ba` (the generic footer never ranks as a peer), `e29923e3` (one shared MCP-prompt test), `2b57b5a9` (a control character disqualifies the small bucket), `78e4b3f2` (the tag is idempotent and exactly invertible), `751b81b9` (the cursor read), `3c8db740`, `87d2dc95` (own-notice suppression), `cf2fef73` (suppression only by reconciliation). UPDATE: `4a0af485` (the signature half is here; `ambiguousDispatches` is actor state), `16c93a50` and `374c21b2` (the opt-in is a parameter read once by the caller, not a live env read). OBSOLETE: the `log-message-content-gate.mjs` call-site census (no Rust call sites exist yet; its per-log-line review point MOVES to the P8-5 actor, the Lead records it on `fcd0fa07`). What replaces it here is structural: `Content`'s redacting `Debug` and `classify::tests::debug_of_a_verdict_never_carries_the_text`, plus a source scan that now checks ONLY that no other module builds a `<redacted` display by hand (it does not see a `format!`/`{:?}` of content). What the Debug tests catch is a raw unit in a FORMATTED VERDICT: `classify::tests::debug_of_a_verdict_never_carries_the_text` (rebuilt in round 3 with rings whose `reported` is not an entry, so the unmatched remainders of 5 units and the near-miss single units ☃ ❤ ☺ really appear, and it looks for a single unit, not only a 4-unit window) and `signature::tests::content_debug_prints_the_redacted_form_and_never_the_units`. A deliberate read through `Deref`, `units()` or `lossy` and then a `format!` is NOT caught by anything here. `20ff76de` (mid-session modal): not decided here, the follow-up card owns it.

## The verdict fields and the TS prose that reads them (for the actor card to check nothing is missing)

`replayNote` (`host.ts` 10679), `lossClause` (10967), `positionInfo` (11042), `mismatchText` (11043) and the log lines read:

| TS value | Verdict field |
| --- | --- |
| `i`, `reported.length - i`, `intended.length - i`, `lenDelta` (`positionInfo`, 11042) | `diverges_at`, `reported_len`, `intended_len`, `len_delta` |
| `sigWritten.hash`, `sigReported.hash`, `noticeSignature` (11226) | `written_signature`, `reported_signature` (full fidelity; display them through `redacted_excerpt`) |
| `confirmedFusion.spanGens`, `.sumOfWrittenLens` | `Classified::confirmed_fusion` (`Accumulation`: `span_gens`, `concatenated.len`); the logged and unconfirmed one is `Diagnostics::accumulation` |
| `confirmedDivergedPrior.priorGen`, `.sumOfLens` | `Classified::confirmed_diverged_prior` (the arm's, none for a replay); the RAW candidate the TS logs at 10507 is `Diagnostics::diverged_prior` |
| `confirmedWrapperDeficit.strippedTag.length` | `confirmed_wrapper_deficit_tag_len` |
| `confirmedAnsiStripDeficit.strippedAnsiLen` | `confirmed_ansi_strip_len` |
| `confirmedWrapperAwareFusion.*` | `confirmed_wrapper_aware_fusion` (gen, matched_len, both remainder lengths) |
| `confirmedPastedContentWrapOfPriorWrite`, bare or full | `confirmed_wrap_replay` (gen, matched_len, and the `WrapKind`) |
| `replayedEntry.gen`, `isImmediatePrior` | `Diagnostics::replayed` |
| `identicalContentPriorEntryFull/Bare` (`gen`, `text.length`, `isFull/BareIdenticalImmediatePrior`), `wrapIdLen` | `Diagnostics::identical_full`, `identical_bare` (each with its own `wrap_id_len`) |
| `unmatchedRecognized` (`gen`, `matchedLen`, `leadingRemainder`, `trailingRemainder`) | `Diagnostics::unmatched_recognized` (the remainders are `Content`; show each through `Content::display_remainder(ContentLogging)`, which is host.ts:10584's cut: a remainder over `REMAINDER_EXCERPT_MAX_UNITS` (80) units is cut to 80 and gets `…` BEFORE it is measured, tested on an 81-unit remainder) |
| `bareWrapOfCurrentAmbiguous` / `pastedContentWrapOfCurrentAmbiguous`, `resolvedPriorGen`, the `via a wrapped / a bare` words | `Diagnostics::wrap_of_current_bare` / `wrap_of_current_full` (`WrapOfCurrent::ambiguous()`, `resolved_prior: (gen, ResolvedVia)`); present whether or not the echo is suppressed |
| `isAmbiguousIdenticalText`, `ambiguousIdenticalTextGen` | `Classified::ambiguous_identical_gen` (bare first, then full, as 10671) |
| `priorEntry !== undefined` | `has_prior_entry` |
| `isOffsetInsertion`, `isOffsetOmission` | `offset_insertion`, `offset_omission` |
| `taskNotificationReport` | `Diagnostics::task_notification` |
| the `[prompt-mismatch-unmatched-longer]` condition (10817: `replayedEntry === undefined`, longer, `!accumulation?.confirmed`, `!divergedPriorAccumulation`) | `Classified::unmatched_longer`, a direct field (it needs the RAW diverged prior, which a confirmed one would hide for a replay) |
| `explainedBenign` | `explained_benign` |
| `isUnmatchableMismatch` | `unmatchable` |
| `unaccountedIntended`, `hasDisqualifyingControlChar`, `isSmallUnrecognized`, `isRecordOnlyEligible` | `unaccounted_intended`, `has_disqualifying_control_char`, `small_unrecognized`, `record_only_eligible` (before the exact-repeat check) |
| `pastedContentWrapSingleCharDeficit`, `...SmallExcessCheck`, `...ContentDivergence` | `Diagnostics::near_misses` (none of the three when the echo is a full wrap of the current text). The dropped, diverged and intended characters are one-unit `Content` (never a raw `u16`, as the owner ruling of request 0eb43216 requires): the class labels are `classify_dropped_char(c[0])` and `classify_excess_chars`, the display `Content::display`; the TS's combined `divergedVsIntended` is the actor's concatenation of the two |
| `confirmedWrapperDeficit`/`confirmedAnsiStripDeficit`/`confirmedWrapperAwareFusion`/`pastedContentWrapOfPriorWrite` as LOGGED (10515, 10523, 10538, 10555) | `Diagnostics::wrapper_deficit_tag_len`, `ansi_strip_len`, `wrapper_aware_fusion`, `wrap_replay`: the detector's own result, not gated on the arm precedence |
| `mismatchArm` | `arm` (`Arm::as_str` is the logged name; `awaits_resolution` is the timer-arming condition) |
| suppression (`intendedIsOwnMismatchNotice`, `isBenignWhitespaceRerender`, `isStalePlaceholderPrefix`, `isChunkSeamFormFeed`, the confirmed wrap-of-current) | `Outcome::Suppressed(Suppression)` |
| the adds to `mismatchResolvedGens` | `resolved_marks`, applied by the actor AFTER the call |
| `writeIdentity` (`currentGenFirstWrittenAt`, `giveUpOrigin`), `live.lastMismatch*` | not in the verdict: actor state |

### The always-logged diagnostics (`Verdict::diagnostics`, present on both outcomes)

host.ts logs these before the suppression gate (10786, 10806), so a suppressed echo still logs every one of them. One struct, one field per fact; the doc comment on `classify::Diagnostics` carries the same map.

| TS log tag (`host.ts` line) | `Diagnostics` field |
| --- | --- |
| `[composer-accumulation]` 10490 / `-candidate` 10493 | `accumulation` (`confirmed` tells which) |
| `[composer-accumulation-diverged-prior]` 10507 | `diverged_prior` (raw: logged even for a replay) |
| `[prompt-mismatch-wrapper-deficit]` 10515 | `wrapper_deficit_tag_len` (the stripped tag's content is not carried) |
| `[prompt-mismatch-ansi-strip]` 10523 | `ansi_strip_len` |
| `[prompt-mismatch-task-notification]` 10530 | `task_notification` |
| `[prompt-mismatch-wrapper-aware-fusion]` 10538 | `wrapper_aware_fusion` |
| `[prompt-mismatch-pasted-content-wrap-replay]` 10555 | `wrap_replay` (gen, matched_len, full or bare) |
| `[prompt-mismatch-unmatched-remainder]` 10586 | `unmatched_recognized` |
| `[prompt-mismatch-full-pasted-content-wrap-remainder-replay]` 10618, `[prompt-mismatch-pasted-content-wrap-remainder-replay]` 10622 | `identical_full`, `identical_bare` |
| `[prompt-mismatch-bare-pasted-content-wrap-of-current]` 10639, `[prompt-mismatch-full-pasted-content-wrap-of-current]` 10655 | `wrap_of_current_bare`, `wrap_of_current_full` |
| `[prompt-mismatch-pasted-content-wrap-near-miss]` 10737, `-near-miss-excess` 10750, `-excess-declined` 10761, `-near-miss-divergence` 10775 | `near_misses` |
| the replay facts those lines name (`replayedEntry`) | `replayed` |

Not in the struct, because they are logged on the actor's side of the arm: `[prompt-echo]` (10448), `[prompt-mismatch]` (10483, from `diverges_at`, the two lengths and `len_delta`), `[prompt-mismatch-notice-self-exempt]` (10805, the `OwnNotice` suppression) and `[prompt-mismatch-unmatched-longer]` (10819, `Classified::unmatched_longer`, only for a non-suppressed echo as in the TS).

ORDER. In `host.ts` the reads of the resolved set for the wrap of a prior write (`findRecognizedPastedContentWrapOfPriorWrite` 10547, the bare one 10549) come before the first add (`mismatchResolvedGens.add(replayedEntry.gen)`, 10573). The two identical-entry reads (`identicalContentPriorEntryFull` 10605, `...Bare` 10608) come AFTER that first add, but they are gated on `replayedEntry === undefined` (`identicalContentAmbiguityEligible`, 10603), so the one add that precedes them can never feed them; every later add (10614, 10615, 10647, 10661, 10855 onward) follows the last read. One snapshot is therefore sound, and the verdict returns the adds. A wrap-of-prior-write inner can never equal a whole ring entry. Tested: `classify::tests::the_resolved_set_is_read_as_one_snapshot_and_the_marks_are_returned` (the caller's snapshot is what is read) and `classify::tests::a_replayed_generation_gates_the_identical_entry_reads_in_the_same_tick` (a replayed generation and an entry whose content the echo wraps, in one tick: no identical entry, one mark; the control without the replay finds it; m6077 removes the gate and is killed).

## Where each classifier branch is driven (corpus or hand table, with the TS cite)

The corpus (`spikes/pty-host/corpus`, `include_bytes!`/`include_str!`, no copy) drives: `collapse_boot`, the mode, the dialog name on the six recordings and 14 synthetic screens (`screen::tests`), and the display of the nine echo texts (`signature::tests::the_echo_corpus_shows_what_the_ts_shows`). The corpus has NO sample for: `manualmodeon`, `bypassPermissions` or a real `default` footer (real captures of plan/auto/default come from `packages/daemon/test/fixtures/13ab48c5-*.json`, the real trust dialog from `85ecb523-*.json`, both `include_str!`); `detect_permission_mode_since`, the notice, the cycle step (tables from `resume-mode-detect.mjs`, `pty-mode-default-confirm.mjs`, `resume-mode-feedback.mjs`); every mismatch classifier (hand tables cited per test to `host.ts` lines). The corpus's own `MODE_TOKENS` has FOUR tokens (no `manualmodeon`) against five at `host.ts:1755`: do not "fix" the port to match the spike.

## Sweep: which TS tests reach a pure function (ruling 4)

The first sweep was wrong: its regex saw declaration exports only and missed `export { … }` re-exports (`host.ts` 23 to 29, 4788, 4904, 4907 `transcriptRootReadDenyRules as transcriptRootDenyRules`, 5154, 5158). Redone with `judge/runs/e04dc5a8/sweep.mjs`, which reads declaration exports (`^export (async )?(function|const|class|let|enum|interface|type) NAME`) AND every `export { … }` item, both the local name and the alias, and whole-word matches each in every `*.mjs` under `packages/daemon/test`:

`node judge/runs/e04dc5a8/sweep.mjs packages/daemon/src/pty/host.ts packages/daemon/test --control` (set `NAMES=a,b,c` to print only those names).

Counts: 167 declaration exports + 19 brace-export items (one aliased) = 187 distinct names; 2267 test files scanned. Positive control (the brace re-export alias itself): the script prints `transcriptRootReadDenyRules as transcriptRootDenyRules`, finds both names in the set, and `transcriptRootDenyRules` is hit by `transcript-root-deny-chokepoint.mjs` while `transcriptRootReadDenyRules` is hit by `claude-config-dir-sessionenv-spawn-scrub.mjs` and `claude-config-dir-shared-resolver.mjs`: a name that only a brace re-export carries is found. For the E2 names (`collapseBoot`, `collapseFooter`, the mode, dialog, resume-gate and cycle readers, `classifyDroppedChar`, `classifyExcessChars`, `redactedExcerpt`, `RECORD_ONLY_MISMATCH_ARMS`, `framePossibleDuplicate`, `stripPossibleDuplicateFrame`, `modeAfterCyclesFromAcceptEdits`) 45 test files hit at least one. `collapseFooter`, `fnv1a32`, `fnv1a32Continue`, `textSignature` and `isOpenAiSpawnEnvKey` are used by no test file. Every file is below; a use is a whole-word match anywhere in the file (comments and strings included), so it can over-count and cannot miss a use by name. A TS test that reaches host.ts through a path other than its exported names (a dynamic `import()` of the module's namespace, `PtyHost` internals) is not found: a named gap.

### The prompt-mismatch family and the other files that hit an E2 name

| File | E2 names it uses | Rust test that covers the pure half | The rest |
| --- | --- | --- | --- |
| `pty-prompt-mismatch.mjs` | `classifyDroppedChar`, `classifyExcessChars`, `redactedExcerpt`, `RECORD_ONLY_MISMATCH_ARMS` | `mismatch::tests::a_dropped_unit_is_classified_without_disclosing_it`, `extra_units_are_classified_by_repeat_first_then_by_class`, `signature::tests::the_hash_shows_from_eight_units_not_eight_characters`, `classify::tests::the_arm_names_and_the_record_only_list_are_fixed` | the end-to-end notice and the near-miss log lines are P8-5 |
| `pty-prompt-mismatch-wrapped-remainder-replay.mjs` | `RECORD_ONLY_MISMATCH_ARMS` | `classify::tests::the_arm_names_and_the_record_only_list_are_fixed`, `a_wrapped_echo_of_an_earlier_write_without_a_tag_awaits_resolution` | the actor |
| `prompt-mismatch-notice-giveup-loop-breaker.mjs` | `framePossibleDuplicate`, `stripPossibleDuplicateFrame` | `wrap::tests::the_possible_duplicate_tag_is_idempotent_and_exactly_invertible`; the own-notice suppression is `classify::tests::explained_echoes_are_suppressed` | the loop-breaker (`lastSubmitExemptAsOwnNotice`) is actor state |
| `pty-prompt-mismatch-unresolved.mjs` | `framePossibleDuplicate` | the tag round trip above | the follow-up timer is P8-5 |
| `pty-prompt-mismatch-wrapper-aware-fusion.mjs` | `framePossibleDuplicate` | `mismatch::tests::a_prior_write_joined_to_the_stripped_current_text_is_a_wrapper_aware_fusion`, `classify::tests::the_confirmed_arms_keep_their_precedence` | the notice text is P8-5 |
| `pty-prompt-mismatch-pasted-content-wrap-replay.mjs` | `framePossibleDuplicate` | `mismatch::tests::a_wrapped_prior_write_needs_the_inner_and_the_stripped_current_to_match_one_entry`, `classify::tests::a_wrapped_echo_of_a_prior_write_with_a_tagged_current_is_a_confirmed_wrap_replay` | the notice and the resolved-set writes are P8-5 |
| `worker-mismatch-pasted-content-wrap-replay-signal.mjs` | `framePossibleDuplicate` | the same two | the worker signal is P8-5 |
| `pty-composer-accumulation-diverged-prior.mjs` | `framePossibleDuplicate`, `stripPossibleDuplicateFrame` | `mismatch::tests::a_diverged_prior_is_the_prior_reported_text_joined_to_this_write`, `classify::tests::the_prior_reported_text_plus_this_write_is_a_diverged_prior`, `the_raw_diverged_prior_candidate_is_kept_even_when_a_replay_hides_the_confirmation` | `recentReportedTurns` writes are the actor's |
| `pty-prompt-mismatch-bare-wrap-of-current.mjs`, `pty-prompt-mismatch-full-wrap-of-current.mjs`, `pty-prompt-mismatch-shadowed-substring-ranking.mjs`, `worker-mismatch-generic-signal.mjs` | no exported E2 name: they drive `PtyHost` and name `findRecognizedSubstring`, `isRecognizedPastedContentWrap`, `isRecognizedBarePastedContentWrapOfCurrent` (not exported from `host.ts`: 0 importable hits, comment and fixture-text mentions only) | `mismatch::tests::a_substring_hit_names_the_newest_unless_an_older_one_is_the_framing`, `wrap::tests::a_wrap_is_recognized_for_the_text_trimmed_or_escaped`, `classify::tests::a_wrapped_echo_of_the_current_text_is_confirmed_unless_an_earlier_entry_is_identical`, `an_ambiguity_that_comes_from_a_replay_still_names_full_or_bare` | P8-5 (PtyHost path): the notice, timers and lastMismatch* state |
| `pty-prompt-mismatch-coalesced-notice-exempt.mjs`, `pty-prompt-mismatch-rate-limit-replay-notice.mjs` | `PROMPT_MISMATCH_NOTICE_TAG` (and `PtyHost`) | the own-notice input to the classifier is `classify::tests::explained_echoes_are_suppressed` (`OwnNotice`) | P8-5 (PtyHost path): the tag constants, batch coalescing and the rate-limit replay are actor and queue state |
| `prompt-mismatch-unmatched-push.mjs` | `PROMPT_MISMATCH_UNMATCHED_NOTICE_TAG`, `PROMPT_MISMATCH_UNRESOLVED_NOTICE_TAG` | the capture condition is `classify::tests::an_unmatchable_echo_is_unrecognized_and_small_ones_record_only` (`unmatchable`) | P8-5 (PtyHost path): the push to the sender and the tags |
| `prompt-mismatch-unresolved-excerpt.mjs` | `PROMPT_MISMATCH_EXCERPT_MAX_LEN`, `PROMPT_MISMATCH_RESOLVE_WINDOW_MS` (and `PtyHost`) | none: both constants belong to the unresolved-notice path, not ported | P8-5 (PtyHost path) |
| `worker-mismatch-suppressed-signal.mjs` | `PtyHost` only | none | P8-5 (PtyHost path): `lastMismatchNoticeSuppressed` is actor state |
| `log-message-content-gate.mjs` | `classifyDroppedChar`, `classifyExcessChars`, `redactedExcerpt` | the census is OBSOLETE (verdicts above); the display is `signature::tests` | the review point moves to the P8-5 actor |
| `codex-giveup-screen-tail.mjs`, `worktree-process-reap.mjs` | `redactedExcerpt` | `signature::tests::the_hash_shows_from_eight_units_not_eight_characters`, `a_lone_surrogate_changes_the_hash_and_the_json_escape` | the callers are P8-5 and the codex card |
| `classify-idle-worker-marked-report.mjs`, `directive-status.mjs`, `give-up-exhausted-durable.mjs`, `kickoff-giveup-content-mismatch.mjs`, `kickoff-giveup-exhausted.mjs`, `kickoff-giveup-remint-purge.mjs`, `message-giveup-remint-no-repaste.mjs`, `paste-placeholder-tripwire.mjs`, `peer-message-recycle-inheritance.mjs` (also `stripPossibleDuplicateFrame`), `pty-giveup-exhausted-remint-purge-decline.mjs`, `pty-giveup-marked-idle-nudge-purge.mjs`, `pty-giveup-marked-resend-autojoin.mjs` (strip only), `pty-giveup-requeue.mjs`, `pty-giveup-retired-signature-autojoin-overwrite.mjs`, `pty-giveup-retired-signature-chain-retires.mjs`, `pty-giveup-retired-signature-self-collision.mjs`, `pty-marked-lineage-clean-composer-still-pastes.mjs`, `recycle-purges-stale-context-nudge.mjs`, `redelivery-parked-notice-suppression.mjs`, `worker-report-refusal-preview.mjs` | `framePossibleDuplicate` (and the strip) as a FIXTURE builder | `wrap::tests::the_possible_duplicate_tag_is_idempotent_and_exactly_invertible`, `a_late_echo_matches_by_raw_unwrapped_or_escaped_signature` | what they test (give-up, remint, purge, queue, nudge) is the actor and the message queue: P8-5 and later |
| `pty-mode-convergence.mjs` | `detectPermissionMode`, `modeAfterCyclesFromAcceptEdits` | `screen::tests::the_footer_label_names_the_mode`, `boot_mode::tests` | the press loop is P8-5 |
| `pty-mode-race.mjs`, `resume-mode-detect.mjs` | `detectPermissionMode` (and `detectPermissionModeSince` for the latter) | `screen::tests::the_footer_label_names_the_mode`, `the_since_reader_needs_a_complete_unlabelled_footer_for_default`, `the_since_reader_looks_back_24_units_for_residue` | the race is P8-5 |
| `pty-mode-default-confirm.mjs` | `detectPermissionModeSince`, `modeUnconfirmedNotice` | `screen::tests::the_since_reader_needs_a_complete_unlabelled_footer_for_default`, `the_notice_names_the_direction_of_the_miss` | the confirm loop is P8-5 |
| `boot-mode-direct.mjs`, `resume-mode-feedback.mjs` | `nextCycleAction` (the latter also `modeAfterCyclesFromAcceptEdits`) | `screen::tests::the_cycle_loop_stops_at_the_target_before_it_counts_presses`, `boot_mode::tests` | the press and feedback loop is P8-5 |
| `assistant-mode-pin.mjs`, `resume-mode-cycles.mjs`, `resume-permission-pin-agent-missing.mjs`, `worker-mode-default.mjs` | `modeAfterCyclesFromAcceptEdits` | `boot_mode::tests::cycles_walk_accept_edits_plan_auto_default_and_wrap` (E1's, extended here) | the pins are session state |
| `claude-boot-dialog-stuck.mjs`, `workspace-trust-dialog-signature.mjs` | `collapseBoot`, the two dialog detectors (and `isMcpServerEnableSignature` for the former) | `dialog::tests::*`, `screen::tests::the_recorded_pty_bytes_read_as_the_ts_reads_them` | the alarm and nudge are P8-5 |
| `pty-resume-readiness.mjs` | `collapseBoot`, `isResumeSummaryGate`, `resumeGateCursorOption` | `dialog::tests::the_resume_gate_cursor_is_the_last_numbered_marker` | the readiness wait is P8-5 |
| `_probe-resume-mode.mjs` | `collapseBoot` | a probe script, not a test | none |

Files from the first sweep, kept:

| File | Exported names it uses |
| --- | --- |
| `pty-ready-fallback-ceiling.mjs`, `pty-ready-fallback-race.mjs` | `PtyHost` and the timer constants `READY_FALLBACK_MS`, `READY_FALLBACK_ABSOLUTE_CEILING_MS`, `MODE_CYCLE_FALLBACK_MS`, `MODE_LOG_POLL_MS` only: no pure function. Not E2's; P8-5. |
| `pty-mode-cycle-respawn-identity.mjs`, `pty-mode-heal-retry.mjs` | `PtyHost`, constants, `disallowedToolsForRole` (E1's): no footer or echo function. P8-5. |
| `pty-mode-convergence.mjs` | `detectPermissionMode`, `modeAfterCyclesFromAcceptEdits`, `computeBootMode`, `resolveModeTarget`: the pure names are covered here and in E1; the press loop is P8-5. |
| `pty-mode-race.mjs` | `detectPermissionMode`: pure part here, the race is P8-5. |
| `claude-boot-dialog-stuck.mjs` (and `-no-self-nudge`) | `collapseBoot`, `detectBlockingDialogSignature`, `detectNewestBlockingDialogSignature`, `isMcpServerEnableSignature`: pure part here (rows 137 and 138's screen reading); the alarm, nudge and durable event are P8-5. `-no-self-nudge` uses only `PtyHost` and a constant. |

(Those rows came from the first sweep; the files they name are all in the table above or use no E2 name.)

## Mutants

Spec `mutants.json`, run by `judge/runs/cc7649ae/mutate.mjs` (an `old` that does not occur exactly once is BAD-SPEC: none). Ids granted `m6021` to `m6050` and, for the fix round, `m6074` to `m6081`; one mutation per id. Re-planned after the Lead's ruling: the weakest of the first 30 (the charset-escape tail, `ends_with("on")`, the cursor `rev`, the FNV seed for non-hex, the cycle giveup order) were dropped for classifier mutants and the offset-omission bound.

| Id | Branch | First failing test |
| --- | --- | --- |
| m6021 | JS whitespace set loses the BOM | `text16::tests::js_whitespace_has_the_bom_and_not_the_next_line_character` |
| m6022 | footer collapse keeps charset escapes | `screen::tests::collapse_uses_the_javascript_whitespace_set` |
| m6023 | first label wins instead of last | `screen::tests::a_label_wins_over_the_hint_and_the_last_label_wins` |
| m6024 | `manualmodeon` not recognized | `screen::tests::the_footer_label_names_the_mode` |
| m6025 | cycle hint tolerates 2 dropped chars not 3 | `screen::tests::the_cycle_hint_tolerates_up_to_three_dropped_characters` |
| m6026 | since-reader accepts a hint with nothing before it | `screen::tests::the_since_reader_needs_a_complete_unlabelled_footer_for_default` |
| m6027 | notice says more permissive for an equal mode | `screen::tests::the_notice_names_the_direction_of_the_miss` |
| m6028 | offset-omission bound 3 | `classify::tests::small_offsets_are_benign_and_record_only_but_an_empty_report_is_not` |
| m6029 | press count for an unreachable mode is 1 | `boot_mode::tests::the_press_count_inverts_the_cycle_walk` |
| m6030 | MCP prompt needs one pattern, not both | `dialog::tests::the_mcp_prompt_needs_both_of_its_patterns` |
| m6031 | newest dialog is the earliest | `dialog::tests::the_newest_dialog_wins_by_position_not_priority` |
| m6032 | 2.1.323 trust wording not recognized | `dialog::tests::both_trust_wordings_and_the_priority_order` |
| m6033 | hash over the low byte of each unit | `signature::tests::the_echo_corpus_shows_what_the_ts_shows` |
| m6034 | threshold counts chars, not units | `signature::tests::the_hash_shows_from_eight_units_not_eight_characters` |
| m6035 | threshold 7 | same test |
| m6036 | short excerpt shown raw | `signature::tests::the_default_display_never_carries_the_text` |
| m6037 | RETIRED (fix round): its target, `ContentLogging::from_env_value`, is gone; the opt-in is `From<bool>` over the host's typed flag, killed by m6081 instead. Its original kill is in `mutants-final.txt`. | none |
| m6038 | wrap id takes any graphic char | `wrap::tests::a_late_echo_matches_by_raw_unwrapped_or_escaped_signature` (5 failing) |
| m6039 | closing nested tag not escaped | `wrap::tests::the_escape_puts_a_backslash_after_the_angle_bracket` |
| m6040 | single-char-deficit index off by one | `mismatch::tests::one_dropped_unit_inside_the_wrap_is_named_with_its_place` |
| m6041 | small excess accepts 3 units | `mismatch::tests::one_or_two_extra_units_inside_the_wrap_are_named_or_declined_with_a_reason` |
| m6042 | accumulation confirmed by length alone | `mismatch::tests::accumulation_needs_the_length_sum_and_the_hash` |
| m6043 | framing preference dropped | `mismatch::tests::a_substring_hit_names_the_newest_unless_an_older_one_is_the_framing` |
| m6044 | wrap replay needs no tag | `mismatch::tests::a_wrapped_prior_write_needs_the_inner_and_the_stripped_current_to_match_one_entry` |
| m6045 | unrecognized arm record-only | `classify::tests::a_disqualifying_control_character_or_a_recognized_write_keeps_a_small_echo_loud` (3 failing) |
| m6046 | small bucket ignores the control char | same test |
| m6047 | fusion ignores a verbatim replay | `classify::tests::a_confirmed_accumulation_is_a_fusion_unless_the_text_is_a_replay` |
| m6048 | empty-report omission record-only | `classify::tests::small_offsets_are_benign_and_record_only_but_an_empty_report_is_not` |
| m6049 | stale-placeholder prefix ignores the rest | `classify::tests::explained_echoes_are_suppressed` |
| m6050 | bare-wrap ambiguity ignores an earlier identical entry | `classify::tests::a_wrapped_echo_of_the_current_text_is_confirmed_unless_an_earlier_entry_is_identical`: first run killed by a helper panic (`classified()` on a suppressed echo), now by an explicit `assert_eq!(echo.suppressed(), None)` (`mutants-r2.txt`: `left: Some(ConfirmedBareWrapOfCurrent) right: None`) |
| m6074 | the task-notification diagnostic is dropped when the echo is suppressed (gated on the own-notice flag) | `classify::tests::a_suppressed_echo_still_carries_the_diagnostics_the_ts_logs_before_the_gate` |
| m6075 | the raw diverged-prior candidate is dropped when a replay hides the confirmation | `classify::tests::the_raw_diverged_prior_candidate_is_kept_even_when_a_replay_hides_the_confirmation` (`left: None right: Some(DivergedPrior { prior_gen: 4, sum_of_lens: 2 })`) |
| m6076 | `Content`'s `Debug` prints the units | `signature::tests::content_debug_prints_the_redacted_form_and_never_the_units` (the filter `debug` also runs `classify::tests::debug_of_a_verdict_never_carries_the_text`). Round 2 killed it only through the signature test: the classify test PASSED under it (`mutants-r2.txt`), because its rings never populated the remainders or near-miss units. Round 3 (`mutants-r3.txt`): control passes both, `ran=2 failed=2`, both RED. |
| m6096 | `Content`'s `Debug` shows a ONE-unit content raw (the near-miss characters) | both of the above (`ran=2 failed=2`) |
| m6097 | the unmatched-remainder cut keeps 81 units | `signature::tests::a_remainder_over_eighty_units_is_cut_and_ellipsised_before_it_is_measured` |
| m6098 | the unmatched-remainder cut has no `…` | the same test |
| m6077 | the identical-entry reads ignore the replay gate | `classify::tests::a_replayed_generation_gates_the_identical_entry_reads_in_the_same_tick` (`left: (Some(IdenticalWrapped { gen: 2, .. }), None) right: (None, None)`) |
| m6078 | a wrap-of-current ambiguity that comes from a replay is lost | `classify::tests::an_ambiguity_that_comes_from_a_replay_still_names_full_or_bare` |
| m6079 | the continue seed loses its high bit | `signature::tests::continue_extends_a_hash_without_the_prefix_text` |
| m6080 | the units entry point hashes the lossy text | `signature::tests::a_lone_surrogate_changes_the_hash_and_the_json_escape` (`left: hash=e12c95fe right: hash=2168ccbe`) |
| m6081 | the opt-in bool is inverted | `signature::tests::the_opt_in_is_the_typed_flag` |

Fix round: the specs of m6034, m6036, m6042, m6047 and m6050 were re-anchored on the changed source lines (same mutation); m6075, m6077 and m6078 each change one expression. Every mutated file changed, so ALL of m6021 to m6050 (except m6037) and m6074 to m6081 ran again on `6e33d97b2` (`mutants-r2.txt`: a green control per `(crate, filter)` first, 37 KILLED, none BAD-SPEC, MISBUILT or NO-TESTS-RAN). The carve-out nit in `screen::tests` (the corpus table) has no mutant: it is asserted by construction and was not shown RED; a named gap.

What the mutants do NOT cover (so those tests are green but not shown RED): the cycle-giveup order, `accumulation` span ordering, the chunk-seam multiple and the unaccounted bound of 64 (asserted by tests, no mutant), `classify_excess_chars`/`classify_dropped_char` tables, `parse_hash_hex`'s refusals, the 24-unit lookback, the corpus dialog carve-out table. A reviewer who wants one of these shown RED should name it.

## Findings

1. `spikes/pty-host/corpus/expected.json` is stale for the `dialog` field on the claude 2.1.323 trust wording (written before card `85ecb523`). Not edited. `screen::tests` carves out exactly two cases by name (`recording linux-acceptEdits.bin`, recorded `"enter-esc-footer"`; `synthetic 7`, recorded `null`), asserts the key is present with exactly that stale value, and fails on any other value, a missing key, or a case that gains or loses the wording.
2. Two of my first test expectations were wrong and caught by the first box run (`unit-1.txt`): the non-hex seed of `fnv1a32_continue` was assumed 0 (the seed is now a `u32` and that parse is gone), and `AAhello` after `AA` is a real fusion.
3. `rustfmt --edition 2021` was run locally on the crate files only (no cargo); `cargo check -p loom-engine --tests --locked -j 2` was the only local cargo run.
