# Card c605b94c: the Rust workspace tests on Windows

## Baseline: `gh-47564820573/`

GitHub run 47564820573, a `--workspace` cargo run (`--no-fail-fast`, `LOOM_TEST_NO_SKIP=1`) of rust-port mainline `dcec65d60`, collected byte-for-byte with `collect.mjs --snapshot 9a3088d6a2566ff73dec82746e7ae1952390c593`. `SUMMARY.txt` is the collector's own table.

- linux-cargo: exit 0, 1028 passed, 0 failed.
- windows-cargo: exit 101, 1022 passed, **2 failed**: `fleet::tests::a_frame_over_the_payload_ceiling_ends_the_connection` and `token_sockets::tests::a_rotation_in_the_same_millisecond_as_the_verified_one_is_still_seen`, both in crate `loom-gateway`. They are the only Windows reds in the workspace.
- The test lists differ by cfg, not by skips: I diffed the sorted `ok` names of the two logs. Linux-only: the unix/POSIX tests (`posix::*`, `procfs::*`, the zombie-root test, owner-only file modes, symlink refusals, `env::tests::unix_names_are_case_sensitive`). Windows-only: the job-object and no-console-helper tests, `env::tests::windows_names_are_case_insensitive` and the `vault_guard`/`vault_routes`/`web` tests for reserved device names, 8.3 short names and stream suffixes. The doctest names differ only in `\` against `/`. 1024 Windows tests are the 1022 passed plus the 2 failed.

## The two reds

| red | diagnosis | fix |
| --- | --- | --- |
| fleet payload ceiling | platform semantics exposing a product weakness: the route ended with the oversize frame's payload still unread, the socket was dropped, Windows reset the connection and discarded the 1009 close frame before the client read it (hypothesis: only a Windows run proves it) | `LingerDrain` on every accepted connection (`crates/loom-gateway/src/listener/drain.rs`); decision recorded in `docs/cutover-notes.md`, "Closing with unread data" |
| same-millisecond rotation | test assumption: it needed two SQLite rotations inside one millisecond, which Linux gives by luck and Windows never did in 2000 tries; `admit()` compares the secret's hash, not the stamp, and was correct | the second rotation's stamp is PLANTED equal to the first's by a direct SQL `UPDATE`; no loop, no new dependency, `Cargo.lock` unchanged |

Why not read the websocket again after the Capacity error: tungstenite 0.29 keeps the parsed header (`protocol/frame/mod.rs:173`, set before the size check at 181), so a second read skips the check and buffers the whole declared frame; there is no byte bound and it leans on internals. The raw stream is hidden by axum, so the drain sits at the connection layer.

## Decision verdicts

| TS record or guard | verdict |
| --- | --- |
| `d5e3fa82`: the 8 MiB websocket payload cap closes an oversize frame with 1009 | KEEP (unchanged; the drain is what lets the 1009 arrive on Windows) |
| `d5e3fa82`: the per-socket fleet subscription cap | OBSOLETE in Rust (already marked by card 48987a1d) |
| `3c205fb5`: a token is verified once at upgrade and its sockets are closed on any change | KEEP (`token_sockets.rs`, untouched except the test) |
| TS `ws` finishes the close handshake before dropping the socket | SUPERSEDED by the fix-round record: `ws` drains (resumes the socket, sends close, ends it, 30 s timeout), so the decision is PARITY with tighter bounds (1 s / 9 MiB); see `docs/cutover-notes.md`, "Closing with unread data", for the pinned `ws` 8.21.0 cites |

## Evidence on judgebox (Linux, Rust 1.99.0, tip `0f88405468cc97d1201a10780db96947827841ef`)

- `fix/clippy.txt`: `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings`, both exit 0. `fix/clippy-r1-red.txt` is the first run (two real lints: a deprecated atomic method and a dead test helper), fixed in the next commit.
- `fix/test-workspace.txt`: `cargo test --workspace --no-fail-fast`, 1039 passed, 0 failed (1028 before plus the 11 new drain tests).
- `fix/xtask.txt`: `cargo xtask check` ok on a `git init && git add -A` tree of 17307 files.
- `fix/the-two-reds.txt`: the two named tests pass on Linux.
- `tok/green.txt`, `tok/mutant-red.txt`: the rotation test passes; with `admit()` blind to a rotation once `rotated_at` is set it fails (and so does its sibling `a_token_that_changed_before_the_registration_is_refused_...`; that mutant is broader than a same-stamp-only one, so it proves the test can fail, not that it is the only guard of the same-stamp case).
- `mut/`: crate-local mutants of `drain.rs`, each as (file, find, replace) in its log header, run with `cargo test -p loom-gateway --lib -- listener::drain fleet::`:
  - `time` (no timeout): KILLED by 3 tests (`a_peer_that_never_closes_is_cut_off_at_the_grace`, `a_real_peer_that_never_closes_is_dropped_at_the_grace_and_not_before`, `a_dropped_connection_ends_its_write_side_then_is_let_go_at_the_grace`).
  - `bytes` (budget reset instead of stop): KILLED by `a_peer_that_keeps_sending_is_cut_off_at_the_byte_budget` and `a_real_peer_streaming_past_the_budget_is_dropped_within_the_grace`.
  - `cap` (no cap): KILLED by `the_cap_refuses_a_drain_over_it_and_frees_a_slot_when_one_ends` and `over_the_cap_a_dropped_connection_is_closed_at_once_without_a_drain`.
  - `shutdown` (write side never ended): KILLED by 3 tests including `a_failed_shutdown_is_a_plain_drop_not_a_wait`.
  - `m5140` (loopback wiring removed) and `remote` (remote/proxy wiring removed): **SURVIVE on Linux** (27 passed). Linux cannot see them: Linux delivers the close frame without the drain, which is exactly why the test was green there. Their verdict is the Windows run.

## Windows verdicts (GitHub, windows-2025)

- `gh-ws/` (run 47569849159, snapshot `e6f848154f00b299f3a0ab05db20c2a565272def`, source tip `5e374e75f0d97b6891e2ee48f813ec70fb036d05`, `--workspace --no-fail-fast`, `LOOM_TEST_NO_SKIP=1`, 13 expectTests): **windows-cargo EXIT=0, 1035 passed, 0 failed**; linux-cargo EXIT=0, 1039 passed. Collect accepted it: every expectTest ran. Both former reds pass on Windows.
- `gh-m5140/` (run 47569849530, snapshot `7de84ce39e9d044a7cace57f05af8afed42ff4b2`): mutant commit `7d35afb1a699611786b650bd5d9ea6120261ff90` (parent `5e374e75f`, one line of `crates/loom-gateway/src/listener/mod.rs`). **m5140 is KILLED on Windows**: EXIT=101, `fleet::tests::a_frame_over_the_payload_ceiling_ends_the_connection` FAILED at `fleet.rs:602:9`. With the loopback wiring removed the red returns, with it the test passes: the reset diagnosis holds.
- m5140 spec: file `crates/loom-gateway/src/listener/mod.rs`, find `DrainingListener(listener).tap_io(|_| {})` (one match), replace `listener.tap_io(|_| {})`.

The two sections above (tip `0f8840546`) are the first round. Its "Linux cannot see the wiring" claim was wrong and is superseded by the fix round below.

## Fix round (Code Reviewer 4cb967d8, code tip `29646980048b6485a2227c306f856e9127a66f79`)

The reviewer's MAJOR: Linux also resets a close with unread data (it only keeps already-received data readable), so the wiring is testable there. Measured on judgebox: a server that writes five bytes and drops a socket with 64 KiB or 1 MiB unread makes the peer's `read_to_end` fail with `ConnectionReset`; a pending write on the peer can take that error away, which is why the tests write whole before reading. A plain HTTP request with an unread body does NOT show it (hyper reads the body down itself before it closes: my first two attempts survived the mutants), so the tests drive the upgraded websocket path instead.

Changes: a drain counter per listener (`LOOPBACK_DRAINS`, `REMOTE_DRAINS`, `PROXY_DRAINS`); the shutdown moved inside the 1 s bound and a failed shutdown now keeps reading; new tests (all `loom-gateway`): `listener::tests::an_oversize_frame_on_the_loopback_listener_gets_its_1009_and_ends_without_a_reset`, `..._proxy_...`, `..._remote_tls_...`; `listener::drain::tests::a_failed_shutdown_still_reads_what_the_peer_sends_until_it_closes`, `dropping_a_connection_returns_at_once_and_leaves_the_drain_to_a_detached_task`, `a_runtime_shutting_down_does_not_wait_for_a_drain_that_is_in_progress`; `fleet::tests::a_frame_over_the_payload_ceiling_ends_the_connection` also asserts no `ConnectionReset` after the 1009 (that assertion alone does not kill m5140: the client's own send can take the reset's error); `close_destroys_every_socket_and_frees_the_port` is renamed `close_ends_every_connection_and_frees_the_port`; the rotation test asserts both stamps exist; the doc drift in `listener/mod.rs` and the records are corrected (Node `ws` drains: parity with tighter bounds, pinned `ws` 8.21.0 cites in the cutover notes).

Judgebox, Rust 1.99.0, mutants run at code `bcf8909ca` (the tip differs only by two rustfmt changes in `listener/mod.rs`), logs in `m2/`:
- `m5140` (find now `DrainingListener::new(listener, &LOOPBACK_DRAINS).tap_io(|_| {})`, replace `listener.tap_io(|_| {})`): **KILLED on Linux** by the loopback oversize-frame test.
- `remote` (find `let stream = LingerDrain::new(stream, drains);`, replace `let stream = stream;`): **KILLED on Linux** by the proxy and remote TLS oversize-frame tests.
- `time` (3 tests), `bytes` (2), `cap` (2), `shutdown` (4: the write side never ended), `shutdown-error-stops` (1: a failed shutdown returns without reading): all KILLED, each with its log header carrying find/replace.
- `rotation-stamp`: the wall verifies against `rotated_at` instead of the hash (two edits in `token_sockets.rs`: the test helper `generation` returns the stamp, and `admit` compares the stamp). It kills `a_rotation_in_the_same_millisecond_as_the_verified_one_is_still_seen` while its sibling `a_token_that_changed_before_the_registration_is_refused_with_the_reason_its_route_would_have_sent` PASSES, so it isolates the same-stamp case; it also fails `the_socket_is_registered_before_the_token_is_read_...` (that test passes a hash directly).
- `fix2/`: fmt and clippy (`-D warnings`) exit 0, `cargo xtask check` ok, `cargo test --workspace --no-fail-fast` 1044 passed, 0 failed, all at the final tip. `clippy-r1-fmt-red.txt` is the run that found the two rustfmt diffs.

## Windows verdicts of the fix round (GitHub, windows-2025)

- `r2-ws/` (run 47579538725, source tree `b7ff60d35c5f89f87f19bac218d310ed0576f59f` = the tree of tip `444cf5e711824af61369f95a08337b3bd284868e`, `--workspace --no-fail-fast`, `LOOM_TEST_NO_SKIP=1`, 16 expectTests): **windows-cargo EXIT=0, 1040 passed, 0 failed**; linux-cargo EXIT=0, 1044 passed, 0 failed. The 4-test difference is the cfg'd per-OS tests as in the baseline (more unix-only tests than Windows-only ones); the new tests all run on both. The three first-round drain tests left out of the 16 expectTests (`a_peer_that_closes_ends_the_drain_at_eof`, `a_peer_that_keeps_sending_is_cut_off_at_the_byte_budget`, `a_peer_that_never_closes_is_cut_off_at_the_grace`) show `ok` on both OSes.
- `r2-m5140/` (run 47579539364, mutant commit `df0d3deb37c86a8a063fcc7228582b8b082d5aba`, source tree `570e4920a5b6a970933a5456e05530cf5f2e0012` = tip `444cf5e71` plus the one-line m5140 edit in `crates/loom-gateway/src/listener/mod.rs`, filter = the loopback oversize-frame test): EXIT=101, `listener::tests::an_oversize_frame_on_the_loopback_listener_gets_its_1009_and_ends_without_a_reset` FAILED by assertion at `listener/tests.rs:579` with `ConnectionReset` (os error 10054) instead of `UnexpectedEof`. **m5140 is KILLED on Windows** by the new test.

## Windows verdicts of round 3 (tip `db497f326`, code `dcc94fbb3`)

- `r3-gw/` (run 47581916450, loom-gateway only, source tree `bf6d33c8961ec671398c8bff8c106658c261a0fb` = the tree of tip `db497f326`): **windows-cargo EXIT=0, 313 passed, 0 failed** (lib 301, integration 12). The three oversize-frame tests (loopback, proxy, remote TLS) pass with the stricter write assertion. Windows lib 301 against Linux's 300 (judgebox, `fix3/test-gateway.txt`) is the cfg'd Windows-only tests of the crate.
- `r3-m5140/` (run 47581916188, mutant commit `eca271dc201d4953096ae16889bb9c9d0858bb0b`, source tree `23712a8f09b8b500f0d73f09d710a50fdc2f70a6` = tip `db497f326` plus the one-line m5140 edit): EXIT=101, `listener::tests::an_oversize_frame_on_the_loopback_listener_gets_its_1009_and_ends_without_a_reset` FAILED by assertion at `listener/tests.rs:579` with `ConnectionReset` (os error 10054). **m5140 is KILLED on Windows again** after the stricter assertion. The round-2 workspace run (`r2-ws/`) remains the last full-workspace Windows run; round 3 changed only tests in loom-gateway.

## Windows verdict of the merged tip (mainline plus this fix)

`fwd-ws/` (run 47582968447, source tree `daf08a278430ff158440fd72855657c8cb537560` = the tree of tip `c509b468ec616ce5f6cfaefee0f835269e5a7adb`, which is rust-port `23caf6799` merged with this branch, `--workspace --no-fail-fast`, `LOOM_TEST_NO_SKIP=1`, 8 expectTests): **windows-cargo EXIT=0, 1153 passed, 0 failed; linux-cargo EXIT=0, 1167 passed, 0 failed.** This is the first Windows run of mainline plus this fix with zero failures; the two original reds (`fleet::tests::a_frame_over_the_payload_ceiling_ends_the_connection`, `token_sockets::tests::a_rotation_in_the_same_millisecond_as_the_verified_one_is_still_seen`) read `ok` on Windows. Judgebox at the merge commit `45b6de967` (code identical): fmt and clippy exit 0, 1167 passed, xtask ok (`fwd/`).

The 14-test gap (1167 against 1153) is exactly the difference of the two `test … ok` name sets (backslashes normalised to `/`, sorted, compared with `comm`): 28 tests run only on Linux, 14 only on Windows, nothing else differs. Each is gated by `cfg`:
- Linux only, 28: `env::tests::unix_names_are_case_sensitive`; `envelope::tests::a_created_key_file_is_owner_only` and `an_existing_key_in_a_read_only_directory_still_encrypts_and_decrypts`; `secret::tests::the_secret_file_is_owner_only_not_world_readable` and `an_empty_file_that_was_world_readable_is_tightened_when_it_is_rewritten` (`#[cfg(unix)]`); loom-pty `posix::tests::*` (2), `procfs::tests::*` (2) (modules `#[cfg(unix)]`, `loom-pty/src/lib.rs`), `posix_contains_with_a_process_group` (`#[cfg(unix)]`) and `the_root_stays_a_zombie_holding_its_pid_until_the_session_is_dropped` (`#[cfg(target_os = "linux")]`); xtask `source::tests::a_symlink_is_refused_not_followed_even_when_it_loops` and `targets::tests::a_target_reached_through_a_symlink_that_leaves_the_member_is_refused` (`#[cfg(unix)]`); `vault_guard::tests::a_colon_is_an_ordinary_filename_character_here_and_names_no_stream`, `vault_routes::tests::a_colon_in_a_name_is_served_where_it_is_an_ordinary_character_and_a_stream_suffix_is_a_404`, `vault_routes::tests::head_does_not_open_the_file` (`#[cfg(unix)]`); and 12 of the `project_validate` tests added by card cc7649ae: `lists::tests::a_reference_repo_is_expanded_...`, `lists::tests::another_users_tilde_is_left_as_typed_...`, 7 of `paths::tests::unix::*`, `probe::tests::a_symlinked_dot_git_is_refused`, `rebind::tests::the_filesystem_root_is_an_ancestor_of_the_home`, `vault_path::tests::an_unsafe_form_is_refused_never_skipped` (each `#[cfg(unix)]` or in `mod unix`).
- Windows only, 14: the loom-pty job-object tests (`the_session_is_held_by_a_job_object`, `a_crashed_owner_takes_every_descendant_with_it`, `a_graceful_stop_that_needs_no_escalation_still_takes_the_grandchildren`, `a_hard_kill_takes_grandchildren_that_have_no_console`, `no_console_helper_outlives_its_session_after_a_graceful_or_hard_stop`, from `tests/windows_containment.rs`); `env::tests::windows_names_are_case_insensitive`; `project_validate::paths::tests::windows::a_segment_ending_in_a_dot_or_space_...`; `project_validate::vault_path::tests::a_drive_less_rooted_path_is_refused_on_windows_...` (`#[cfg(windows)]`); the vault tests for reserved device names, stream suffixes, 8.3 short names and Windows case-insensitive trees (`vault_guard::tests::*` 4, `vault_routes::tests::a_stream_suffix_or_a_reserved_device_name_is_a_404_on_both_readers`) and `web::tests::a_windows_short_name_does_not_reach_a_dotfile`.
- Before the merge the gap was 4 (1039 against 1035); cc7649ae's project-validator tests added 10 more Linux-only than Windows-only. The full lists are in `fwd-ws/` (not summarised from the code: from the two logs).

## Not covered

- The wiring of the per-listener counters: NO test covers it. A listener pointed at another listener's counter (say remote at `&LOOPBACK_DRAINS`) passes everything. A distinct-addresses test was written and deleted in the last round because it could not fail; an observable wiring test is carded as a follow-up.
- TLS under the drain is exercised only by the remote oversize-frame test; the drain still skips nothing for a connection whose TLS handshake never finished (per-listener caps bound it).
- The `remote` mutant (remote and proxy wiring removed) was killed on Linux only; it was not run on Windows.
- Windows `cargo test` was never run on this host; Windows verdicts are GitHub runs.
