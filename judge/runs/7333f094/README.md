# Card 7333f094: the loopback secret written whole and never through a link

Legs ran on the judge box at the source of commit c0a7a0d6a (`box-*.txt`, first `EXIT-<leg>=` line is the result); `legs.sh` and `box.sh` drive them. `request-windows.json` is the validated GitHub cargo request (`request-validate.txt`); it names tests, no mutant.

Mutants m8630 to m8639 are the card's range. The card's four later mutants were first run as m8640 to m8643, ids that belong to card 2ed7a0d0, and are RENUMBERED:

| Run as | Now | What it breaks |
|---|---|---|
| m8640 | m8675 | a link at the key is not removed before the rename retry |
| m8641 | m8676 | a real directory at the key is removed before the refusal |
| m8642 | m8677 | a transient rename failure is not retried |
| m8643 | m8678 | the link decision follows the link (`metadata` for `symlink_metadata`) |

The files named m8640 to m8643 (`m864*.patch`, `box-mutant-m864*.txt`) are SUPERSEDED: they stay as committed evidence, the m8675 to m8678 files are byte-identical copies, and the log text inside either set still shows the old id of the run.

## History of this folder

Earlier rounds' logs and patches (`box-fmt.txt`, `box-clippy.txt`, `box-test-gateway.txt`, `box-xtask.txt`, `host-cargo-check.txt`, the `box-mutant-m863*.txt`, `m8634`/`m8636` patches and others) were OVERWRITTEN in place in commits 60df4ad2e, 25a3c2508, 5a4e13f56, 2fbe525ae and 95b458330; the earlier versions survive only in git history. From the fix round on, every round writes new files named `*-r2.txt` / `m8679` to `m8686` and never overwrites a committed log or patch; the files without a suffix describe the round before it (source of commit c0a7a0d6a).

## Fix round 2 (mutants m8679 to m8686)

| Id | What it breaks |
|---|---|
| m8679 | the 256-byte read bound is dropped |
| m8680 | the trim strips leading white space as well |
| m8681 | an unreadable key refuses the boot |
| m8682 | the key is opened without `O_NOFOLLOW` |
| m8683 | the device and inode comparison is dropped |
| m8684 | the retry limit is ignored |
| m8685 | a taken temp name is not skipped for a fresh one |
| m8686 | only ASCII white space is trimmed from the end |

Fix round 2 evidence (all `*-r2.txt` / `*-r2b.txt`, new files): the `-r2` fmt, clippy, test, shared-test and xtask logs ran at source 344ae4858 and are SUPERSEDED by the `-r2b` logs at the source of db7d2a520 (the same code plus the injectable rename and sleep seams; `box-fmt-r2-red1.txt` is a red fmt of the first run). The `-r2b` test log was run through the `tests-wide` leg (16 test threads) because the loaded box could not finish the 4-thread leg inside the foreground limit. The mutants `box-mutant-m8679..m8686-r2.txt` ran with the filter `secret::` at source 5c907d2a4 (identical crate code to db7d2a520). The new request is `request-windows-r2.json` (validated in `request-validate-r2.txt`); `request-windows.json` stays as the earlier round's file.

Merged tree (rust-port forward-merged at cce590eb9, cd5d7990): `box-*-merged.txt` ran at source a2e1afee7: fmt, clippy `-D warnings`, `cargo test -p loom-gateway` (`tests-wide`), `cargo test -p loom boot` (110 + 25 boot and pin tests) and `cargo xtask check`. The mutants were not re-run: the merge changes no line of `secret.rs`.

## Final round (Code Review efa07473 of 0b5d6ee09; mutants m8713 to m8728)

Every log here is new (`*-r3*`, `-r4`, `-r5`, `-r6`); no earlier log or patch was overwritten. Legs ran on the judge box; the first `EXIT-<leg>=` line is the result.

### Superseded mutants

The mutant patches m8630 to m8635, m8637, m8639 and m8677 no longer apply to the final code (the read and write paths were rewritten after them). They and their logs stay as committed and are SUPERSEDED by the ports below.

| Superseded | Ported as | What it breaks | Killed by (assertion) |
|---|---|---|---|
| m8630 | m8713 | any non-empty content is a key | `a_file_that_is_not_exactly_a_key_is_replaced_by_a_real_one`, `every_key_that_is_replaced_is_warned_about_without_its_content` |
| m8631 | m8714 | the key length is unchecked | `a_file_that_is_not_exactly_a_key_is_replaced_by_a_real_one` (empty was accepted) |
| m8632 | m8715 | the key charset is unchecked | same test (not hex was accepted) |
| m8633 | m8716 | upper-case hex is accepted | same test (upper case was accepted) |
| m8634 | m8717 | the key is written in place | 11 tests, among them `a_symlink_to_an_outside_file_holding_a_valid_key_is_not_adopted`, `the_retry_limit_handed_to_load_or_create_is_the_one_the_rename_uses` (`box-mutant-m8717-r4.txt` is a RED-UNFINISHED run of the first pipe helper: the in-place open of the planted pipe hung the test binary, the local command timed out, its box processes were killed by pid; superseded by `-r5`) |
| m8635 | m8718 | the temp is not created exclusively | `a_temp_name_that_is_taken_is_skipped_for_a_fresh_one_and_never_written_through` (the secret was written through the link) |
| m8637 | m8719 | the link check follows the link (`metadata` for `symlink_metadata`) | `a_link_is_refused_at_the_link_check_before_any_open` (the warning says "unreadable", not "not a regular file"). On Unix `O_NOFOLLOW` hides the rest of this guard, so only this test sees it |
| m8639 | m8720 | a valid key is always rewritten | `a_second_boot_reuses_the_secret_instead_of_rotating_it`, `a_valid_key_is_used_and_left_byte_for_byte_alone` |
| m8677 | m8721 | a transient rename failure is not retried | `a_transient_failure_is_retried_with_the_shared_backoff_and_then_lands` and two more |

### New mutants

| Id | What it breaks | Killed by (assertion) |
|---|---|---|
| m8722 | `load_or_create` passes `DEFAULT_RETRY_LIMIT` instead of its argument | `the_retry_limit_handed_to_load_or_create_is_the_one_the_rename_uses` (limit 0: left 13) |
| m8723 | the boot passes a constant instead of `env.transient_fs_retry_limit` (`mutant-loom` leg) | `boot::tests::the_key_write_is_retried_as_often_as_the_environments_retry_limit` (left 13, right 4) |
| m8724 | the key is opened without `O_NONBLOCK` | `a_pipe_swapped_in_after_the_check_does_not_block_the_open_and_is_refused`, `a_pipe_is_refused_even_when_it_is_the_file_that_was_checked` ("the call blocked on the pipe", after the 30 s failure bound) |
| m8725 | the opened handle is not checked to be a regular file | `a_pipe_is_refused_even_when_it_is_the_file_that_was_checked` (a pipe was opened as the key) |
| m8726 | the trim strips U+0085 again | `a_file_that_is_not_exactly_a_key_is_replaced_by_a_real_one` (the next-line case) |
| m8727 | the reparse-point refusal and the regular-file check are both dropped | Windows only (see below); on the box it is m8725 plus a no-op, so it is not run there |
| m8728 | the Windows open follows the link (the flag is not set) | Windows only; a no-op on Unix |

Unix kills ran at the source of 4b54777fb (`-r4` logs at fe924677e: the production code is the same, only a test helper's failure path changed); m8717, m8724, m8725 and m8681/m8685 were re-run at 4b54777fb and c8600235a (`-r5`, `-r6`). The read-side link guard is load-bearing on Windows only for the open: the lstat guard (m8719) is killed everywhere by its own warning text.

### Windows

- `request-windows-r5.json`: cargo mode, `loom-gateway` and `loom`, the changed cross-platform tests as full module paths, including `the_key_is_opened_without_following_a_link` (now compiled on Windows too, it needs a symlink there) and the boot retry-limit test. Validated in `request-validate-r5.txt`.
- `windows-mutants-r5-1.patch` (m8719 and m8727, killed by different tests) with `windows-mutants-request-r5-1.json`, and `windows-mutants-r5-2.patch` (m8728, killed by the same open test as m8727, hence its own tree) with `windows-mutants-request-r5-2.json`. Apply with `git apply --ignore-whitespace`. Each request expects the killing tests to show on Windows. The Lead pushes; nothing here was run on Windows (the host `cargo check -j 2 -p loom-gateway -p loom --tests` compiled the Windows arm).
- On Windows the opened-link refusal and the regular-file check overlap (a symlink handle is not a regular file), so m8727 drops both; a Windows run without symlink privilege skips the link tests and kills nothing, which the request cannot distinguish from a pass beyond `expectTests`.

### Nits

- N1: the `PLANTED_EMPTY_KEY` comment in `pin_tests.rs` now says a new key is renamed over the empty file.
- N2: the directory-link test doc now says the link is replaced on every host, as the test asserts.
- N3: m8681 and m8685 were killed by an `unwrap()` panic. `assert_fresh_key` now asserts the key can be read and the temp-name test asserts the write result, so both are killed at an assertion (`box-mutant-m8685-r5.txt`, `box-mutant-m8681-r6.txt`).

### Legs on the final tree

`box-fmt-r5.txt`, `box-clippy-r5.txt`, `box-test-gateway-r5.txt` (731 + 17 passed), `box-test-loom-r5.txt` (`cargo test -p loom boot`: 111 + 25 passed), `box-xtask-r5.txt` ran at 4b54777fb. The last commit (c8600235a) changed only a test assertion: `box-fmt-r6.txt`, `box-clippy-r6.txt`, `box-test-gateway-r6.txt` (731 + 17 passed) and `box-xtask-r6.txt` re-ran at it. `-r3*` logs are earlier red or green runs of the same round (`box-fmt-r3.txt` RED on one rustfmt diff, `box-clippy-r3b.txt` RED on one needless borrow). The contract crate is untouched. `legs.sh` gained a `mutant-loom` leg (the `loom` crate's lib tests) for m8723.

### Windows run of the previous tip

`win-r2/` is the collected GitHub run 50468133166 of `request-windows-r2.json` at 0b5d6ee09 (snapshot e2c68ffe6): windows 36 and linux 42 tests passed, 0 failed, file and directory symlinks and junctions available on both. It is the pre-final-round record and does NOT cover this round.

### Windows runs of the final round (collected with `--snapshot` by the Lead)

| Run | Dir | What ran | Result |
| --- | --- | --- | --- |
| 50475730642 | `gh-win5/` | `request-windows-r5.json` on the final tip dfb65ff08 | windows `EXIT=0` 26 passed, linux `EXIT=0` 33 passed, 0 failed; all 12 expected tests `ok` on both |
| 50475731112 | `gh-wmut1/` | `windows-mutants-r5-1.patch` (m8719 + m8727) applied to dfb65ff08 (mutant tree ac49a8655) | windows `EXIT=101`: `a_link_is_refused_at_the_link_check_before_any_open` and `the_key_is_opened_without_following_a_link` FAILED, so both are killed on Windows |
| 50475731031 | `gh-wmut2/` | `windows-mutants-r5-2.patch` (m8728) applied to dfb65ff08 (mutant tree 7510de4ed) | windows `EXIT=101`: `the_key_is_opened_without_following_a_link` FAILED, so m8728 is killed on Windows |

The mutant trees were built with a temporary git index (the patch applied to the tip's tree, never to a working tree). These close the Windows gap named above for the reparse-point open and its mutants.
