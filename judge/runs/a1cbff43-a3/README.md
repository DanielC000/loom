# Card a1cbff43 (A3): the remote and proxy listeners, TLS, timeouts and the remote origin gate

Every leg ran on judgebox (Linux) through `node judge/tools/gated-run.mjs --remote judgebox`, each in a FRESH `~/loom-judge/r-a1cbff43-<id>` made from a `git archive` of a committed sha (`git init -q && git add -A`), `nice -n 10`, `-j 4`, `MemAvailable` at least 6815744 kB (each log header names the command, source sha and tree). `--locked` is on every cargo leg. Windows was NOT run (see below). The box wrapper `judge/runs/7c4234d3/r3/leg.sh` wrote the logs; the mutant, build, judge and crate-absence legs ran a box-side script that is not committed (it holds box paths): `mut.sh` applies each diff of `mutants/` with `git apply`, runs `cargo test -p loom-gateway --lib listener::`, and reverts it with `git apply -R`; `build.sh` is `pnpm install --frozen-lockfile`, `pnpm build`, `cargo build --locked -p loom`; `judge.sh` is `node judge/run.mjs --scenario-id <ids> --skip-notes-check` with `JUDGE_TARGET=rust` and `JUDGE_DAEMON_CMD` the built binary.

## Round 3 (a fix-range review finding; logs in `r3/`)

Round 3 fixes a regression the round-2 first-byte clock introduced: the stamp was never cleared, so the next request on a kept-alive connection inherited the previous request's first-byte time and could be cut early. `response_finished` now clears it (`a_second_request_on_a_kept_alive_connection_gets_its_own_30_seconds`, which reproduces the review's two-POST case on a paused clock and expects the close at 62 s, not ~32 s; mutant `m28` drops the reset and is RED). `max_buf_size` is replaced by hyper's `max_header_size(16 KB)` (`m21`, re-pointed) and `max_headers` is set to Node's 2000 (`more_than_100_headers_are_served`, `m29`).

Final logs for `a17f1457c` (code final at `0a0b0290e`; later commits are mutant diffs, docs and logs): `leg-fmt`, `leg-clippy` (`-D warnings`), `leg-test` (`--workspace --locked`, 961 passed, 0 failed), `leg-xtask`, `crates-absent`, `judge-p82` (the 5 P8-2 scenarios, 5/5 green, 44 checks) and `mutants.txt`: **all 29 mutants RED by a named test, none a compile error** (`m07` was regenerated into `r3/mutants/`; `r3/mutants/` overrides `r2/mutants/`, which overrides `mutants/`, by file name).

**The three `AM` lines at the end of `r2/mutants.txt` are a line-ending effect, not a content change.** The archive's files are CRLF, the mutant diffs are LF, and `git apply -R` rewrites a touched file with LF only. On the round-2 run dir only the files the mutants touched showed `AM`, `git diff --stat` and `git diff --ignore-cr-at-eol --stat` were both empty, and those files had no CR left. In round 3 `mut.sh` (a box-side script in the scratch dir, not committed: it holds box paths) backs each mutant's files up and copies them back byte for byte instead of `git apply -R`, and prints a checksum of the tree before and after: `r3/mutants.txt` ends `TREE RESTORED BYTE FOR BYTE`. The mutant diffs were made from `git show HEAD:<path>` copies in scratch, never by editing the worktree.

## Round 2 (review fixes; logs in `r2/`)

Round 2 ran on judgebox the same way, one FRESH `~/loom-judge/r-a1cbff43-<rand>` per commit. **The logs at the top of `r2/` are the final ones, for `34b150f86`** (the tip whose code is final; later commits change only docs and logs): `leg-fmt.txt`, `leg-clippy.txt` (`--workspace --all-targets --locked -D warnings`), `leg-test.txt` (`--workspace --locked`: 959 passed, 0 failed, `EXIT=0`), `leg-xtask.txt`, `crates-absent.txt`, `mutants.txt` and `judge-p82.txt` (the 5 P8-2 scenarios against the Rust binary, 5/5 green, 44 checks). Each log header names the source sha and tree; each file ends `EXIT=0` twice (the leg's own and the wrapper's).

**Earlier round-2 commits are kept as superseded evidence, in `r2/<sha>/`, because each caught a real defect of the round's own tests (no code defect):** `f1cc72982` and `a44221c51` (`leg-test.txt` RED: the new WebSocket in `close_destroys_every_socket_and_frees_the_port` was refused 403 because a remote listener marks every request remote-class and the test router has no wall) and `77c6aed9c` (`leg-test.txt` RED: the first fix used `axum::routing` outside the tier module, which `no_source_file_registers_a_route_outside_the_tier_module` forbids; the test now drives the real `live()` listener and its fleet WebSocket, `shutting_down_closes_a_live_remote_websocket_and_frees_the_port`). Their fmt, clippy and xtask logs were green. `mutants.txt` on `77c6aed9c` showed six `PATCH-FAILED` (`m01`, `m06`, `m07`, `m08`, `m15`, `m16`: their context had moved); they were regenerated into `r2/mutants/` (same file names, which override the round-1 ones) and the final run applies all 27.

**Round-2 mutants (`r2/mutants/`, final `mutants.txt`: all 27 RED by a named test, none a compile error):**

| Mutant | Failing test |
| --- | --- |
| `m19` an IPv6 bind is v6-only | `an_ipv6_bind_host_is_dual_stack_so_an_ipv4_client_reaches_it` (reads `IPV6_V6ONLY` back; on Linux the OS default is already dual-stack, so removing the `set_only_v6(false)` call is NOT caught here) |
| `m20` an upgraded socket outlives close | `shutting_down_closes_a_live_remote_websocket_and_frees_the_port` |
| `m21` no header size limit | `a_head_over_16_kb_is_refused_with_431_and_one_under_it_is_served` |
| `m22` the request limit counts from the end of the headers | `the_request_limit_counts_from_the_first_byte_not_from_the_end_of_the_headers` |
| `m23` a fractional proxy port is truncated | `a_fractional_or_out_of_range_proxy_port_is_refused_not_truncated` |
| `m24` no all-interfaces warning | `a_wildcard_bind_warns_that_it_is_reachable_from_the_network_and_a_specific_one_does_not` |
| `m25` no remote-refusal warning | `a_refused_remote_listener_only_warns_and_the_daemon_stays_loopback_only` and `the_proxy_refusal_is_logged_before_the_remote_refusal_as_in_ts` |
| `m26` the TLS read warning does not name the file | `a_remote_bind_that_cannot_be_served_is_refused_with_its_reasons_and_never_opened_as_plain_http` |
| `m27` the remote refusal is logged before the proxy line | `the_proxy_refusal_is_logged_before_the_remote_refusal_as_in_ts` |

The round-1 mutants `m01`-`m18` were all re-run on the final tree (their contexts changed) and each is RED by a named test (the lists are in `r2/mutants.txt`).

## Round 1: which commit each log is for

| Log | What | Source |
| --- | --- | --- |
| `leg-fmt.txt`, `leg-clippy.txt` (`--workspace --all-targets --locked -D warnings`), `leg-test.txt` (`--workspace --locked`, no FAILED), `leg-xtask.txt` (`cargo xtask check`) | each `EXIT=0` | `9cbc8c1a9` (the code and test tip) |
| `mutant-m13.txt` | the baseline green, then `m13` RED | `9cbc8c1a9` |
| `build.txt`, `judge-p82.txt`, `judge-info-only.txt`, `mutants.txt`, `leg-tree.txt`, `crates-absent.txt` | below | `7a1bff853`: identical source to `9cbc8c1a9`; the later commits change only one listener test (`the_wall_reads_the_same_store...` opens a socket with the old secret first) and the `m13` diff |

## Judge scenarios (filtered, `JUDGE_TARGET=rust`, Linux)

- **P8-2 scenarios (the DoD set), `judge-p82.txt`: 5/5 green, 44 checks.** `rest-loopback-port-treats-proxy-shaped-requests-as-forwarded`, `rest-proxy-listener-fails-closed-behind-real-reverse-proxies`, `rest-proxy-listener-opens-only-with-a-token-and-a-valid-config`, `rest-proxy-failed-token-flood-is-throttled-and-never-locks-out-a-valid-token`, `e2e-gateway-per-token-rate-limit`.
- **INFO ONLY, never counted toward the DoD, `judge-info-only.txt`: 0/3, all FAIL.** They belong to other steps and were run to see what stands in the way.
  - `rest-proxy-listener-checks-host-origin-funnel-and-credential` (P8-11): `TypeError ... reading 'includes'` at `b1-rest-r2-proxy.mjs:56`, a response it expects from a route this binary has not ported (`/internal/update`).
  - `rest-proxy-listener-serves-the-shell-publicly-and-only-the-shell` (P8-3): 6 checks fail; the proxy listener answers `403 forbidden` where the scenario expects the web shell (the remote static-shell exemption, `isStaticShellRoute`, is not ported).
  - `e2e-gateway-token-lifecycle-closes-sockets` (P8-10): fails at its first step with 0 checks, `project create failed 404` (the scenario needs `POST /api/projects`, `/api/companion/provision`, `/ws/term/:id` and `/ws/companion/:id`, none ported). **It stays red against Rust until those routes are ported and is never a pass.** The fleet part of it (pause, revoke, rotate and delete each give 1008 and the exact reason; a name edit closes nothing) is proven over a real remote TLS socket by `each_token_change_closes_a_remote_tls_socket_with_1008_and_its_reason_and_an_edit_that_keeps_it_usable_closes_nothing`.

## Mutants (crate-local, each RED by a named failing test, none a compile error)

`mutants.txt` (on `7a1bff853`) and `mutant-m13.txt` (on `9cbc8c1a9`); the diffs are in `mutants/`.

| Mutant | Failing test |
| --- | --- |
| `m01` the proxy binds the bind host | `the_proxy_listener_binds_127_0_0_1_only_and_marks_its_requests` |
| `m02` a failed TLS load counts as loaded | `a_remote_bind_that_cannot_be_served_is_refused_with_its_reasons_and_never_opened_as_plain_http` |
| `m03` the port collision is not refused | the same test |
| `m04` close does not cancel | `close_destroys_every_socket_and_frees_the_port` |
| `m05` the connection runs inside accept | `a_stalled_handshake_does_not_hold_up_the_next_connection` |
| `m06` no handshake deadline | `a_peer_that_never_finishes_the_tls_handshake_is_dropped_after_10_seconds` |
| `m07` no header read timeout | `a_header_block_that_is_not_finished_in_10_seconds_is_cut` |
| `m08` no request deadline | `an_announced_body_that_never_arrives_is_cut_at_30_seconds` |
| `m09` no keep-alive limit | `a_header_block_finished_in_time_is_served_and_the_connection_then_idles_out_after_5_seconds` |
| `m10` an upgraded socket keeps its deadline | `an_idle_upgraded_websocket_is_not_cut_at_60_seconds` |
| `m11` the remote listener does not mark its requests | `every_request_on_the_remote_listener_is_remote_class_even_from_a_loopback_peer` and four more |
| `m12` the proxy listener does not mark its requests | `the_proxy_listener_binds_127_0_0_1_only_and_marks_its_requests` |
| `m13` the wall reads a cached copy of the records | `the_wall_reads_the_same_store_as_the_sockets_so_a_rotated_secret_opens_and_the_old_one_does_not` |
| `m14` `close_slow` ignores the token change | `a_revoked_socket_already_in_the_slow_consumer_path_gets_1008_not_1013` |
| `m15` the wall keeps the configured port, not the bound one | `the_remote_origin_and_host_rules_hold_over_a_real_remote_socket` and five more |
| `m16` a refused remote listener is fatal | `a_refused_remote_listener_only_warns_and_the_daemon_stays_loopback_only` |
| `m17` a refused TLS load reports `httpsActive` | the TLS-refusal test |
| `m18` a remote origin matches on the host alone | `the_remote_origin_and_host_rules_hold_over_a_real_remote_socket` |

**What the first mutant passes taught (those logs were not kept, except as stated):** a first `mutants.txt` run on `3f9ca2d4d` showed `m05` surviving, because the stalled-handshake test timed only the request and not the TLS handshake that waits behind the stalled one; the test now times the whole second connection. It also showed a `m19` (a request body dropped unread ends its deadline) surviving: it is equivalent, because hyper closes the connection of a handler that answers without reading the body (`a_request_body_the_handler_never_read_closes_the_connection_at_once` pins that, so a hyper that drained instead would fail it), and the flag it mutated was removed. `m13`'s history, in the order it happened: it first compiled RED as a missing import (that log, on `3f9ca2d4d`, was deleted with the build log that leaked the box user, so the compile error is not in any committed log); it then survived because no socket had cached the old record before the rotation (**no log of that run exists**: it is stated from the run, not evidenced); it was rewritten as one diff. The committed round-1 `mutants.txt` entry for `m13` is a `PATCH-FAILED` against the later tree and is superseded by `mutant-m13.txt` (baseline green, then `m13` RED on `9cbc8c1a9`); round 2 re-ran it RED.

## TLS crates

`leg-tree.txt` (`cargo tree --locked -p loom -i rustls`): `rustls v0.23.47` is reached from `loom-gateway` and `tokio-rustls v0.26.6`. `crates-absent.txt`: `cargo tree --locked --workspace -i aws-lc-rs`, `-i openssl` and `-i native-tls` each answer "did not match any packages", and the control `-i ring` finds `ring v0.17.14`. `rcgen` is dev-only. **Stronger evidence, round 2 (`r2/crates-absent.txt`):** `Cargo.lock` has no entry named `aws-lc-rs`, `aws-lc-sys`, `openssl`, `openssl-sys` or `native-tls` (counts of 0, beside a control count of 1 for `ring`), which holds for every target, where `cargo tree` answers only for the host's.

## Not covered

- **Windows.** The dual-stack fix exists because Windows' default is `IPV6_V6ONLY` on; the Windows run of `an_ipv6_bind_host_is_dual_stack_so_an_ipv4_client_reaches_it` and the removal-of-the-call mutant were NOT run. The IPv6 tests skip with a message on a host with no `::1`. No committed workflow runs `cargo test` on Windows: `ci.yml` runs `ubuntu-latest` only, and `judge-remote.yml`'s request (`judge/ci/request.mjs`) plans only `full` chunks and `mutants`, so it can neither run the listener tests nor a filtered scenario list. The real-listen tests, which bind `127.0.0.2`, and every scenario above ran on Linux only; "Windows real-listen Rust tests" is a named gap, and no request JSON was written because none of the available modes would run them. The workflow was not edited.
- **A real bind to a `.ts.net` name** (no DNS in a test); a client certificate; per-IP connection caps; TLS version policy beyond rustls's defaults; the kernel's own TCP timers and Node's millisecond edge (the timeout tests run on a paused clock over in-memory pipes, except the handshake one, which uses a real socket under the paused clock).
- `m13` and the other mutants were run on the listener's own tests only (`listener::`), not the whole workspace.
- Boot step 17 is exercised by `serve_listening` in the tests; the `loom` binary's own start-up with a configured remote listener is exercised only through the judge scenarios above (the proxy listener).

## Corrections to the card text

The card's reference cites are stale; the re-verified ones, by the worktree's reference copy, are in `docs/cutover-notes.md` (section "Remote and proxy listeners"): `remote-listener.ts` 49-51, 76-163, 176-219, 240-269; `server.ts` 599, 608-623, 631-688 (origin check 672, host check 686).
