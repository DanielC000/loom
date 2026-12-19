# Card 587f6103: the orchestration MCP mount (S1) and `wake_me` (S2)

The top-level logs are judgebox (Linux only) runs through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh` (a fresh `git archive` of a named commit, `--locked`). The Windows evidence is in `gh-cargo/` and `gh-scn/` (GitHub runs, below).

## Windows and GitHub runs

The Lead pushed both requests as snapshot branches; each was collected with `judge/ci/collect.mjs <download> <dest> --snapshot <snapshot sha>` (`SUMMARY.txt` in each folder). Every job's provenance names source tip `88b8bc1721ef1b31068593ae71881a28100a6b23` (a request-based cargo collect is refused, hence `--snapshot`).

| Folder | Request | Snapshot | Run | Result |
| --- | --- | --- | --- | --- |
| `gh-cargo/` | `request-cargo.json` | `e0541c92fe693874954e850b0c618da97d388aa6` | 48996833917 | Windows and Linux: EXIT=0, 43 tests passed, 0 failed, 0 ignored; the expectok check gave 6 of 6 on both |
| `gh-scn/` | `request-scenarios.json` | `56877a20112fac6f47a71b1f569999f3a767eea9` | 48996834017 | Windows and Linux: EXIT=0, `mcp-wake-me-echoes-the-server-clock` 1 of 1 green, 0 skipped |

Not covered by these runs: the other scenarios and the mutants (the mutant run, `mutants-1.txt`, is Linux only), and any OS other than the two runners.

## Round 2 (review 8d365ae0), code tip `3bff7fb4f5cc2d3f56a1c150577ae478916dae5a`

- **`wakeAt` (the Major item).** `parse_wake_at` in `wake_me.rs` respells a lowercase `t` or space separator, a lowercase `z` and `+HHMM`, then calls `parse_iso_ms` (unchanged for exhaustion.rs and transcript.rs). Sixteen golden cases hold Node 22 `new Date(s).getTime()` literals; fourteen refusal cases assert the exact text. The Node probe also showed forms V8 itself reads as NaN, which stay refused: a space before the offset in the `T`-separated form (`2027-01-15T08:01:00 +01:00`), `+01`, `+24:00`, `+0160`, and `GMT`/`UTC` suffixes. One form is a documented refusal deviation, not a V8 NaN: V8 accepts `2027-01-15 08:01:00 +0100` (a space separator and a space before the offset, read by its legacy parser, 1799996460000 in Node), and Rust refuses it. Two other documented refusals are the no-zone form and the human formats, above.
- **The deploy request is refuted, and mutant m7132 is withdrawn.** The review asked for a test with `deployCommand` set only on the platform override, so that a mutant passing `None` for the platform layer dies. `PlatformConfigOverride` has no `orchestration` key, in Rust or in TS v0.32.0 (`resolveConfig` reads the platform layer only for its own global keys), so the platform layer cannot change `orchestration.deployCommand` and that mutant is equivalent. The test now pins the opposite: a platform blob carrying `orchestration.deployCommand` leaves `deploy` unlisted. The id m7132 is unused.
- **Peer links**: the test links the manager's project to a second project as project_a and as project_b; m7130 (first side only) and m7131 (second side only) are killed.
- **Nits**: the `supervised` comment in `registry.rs` is true now; the `serverInfo.name` check is exact; one `ORCHESTRATION_ROLES` const feeds the RoleGate and `mounts`; the 30 s and 24 h window checks use `assert_eq!` on `Ok(Planned{..})`, so m7118 now dies on an assertion (`r5-mutants.txt`: left `Err("wake must be at least 30s out ...")`, right `Ok(Planned { wake_at_ms: 1800000030000 ..})`).

| Evidence | Log |
| --- | --- |
| fmt, clippy, `LOOM_TEST_NO_SKIP=1` workspace test (4289 ok, 0 failed), xtask, all EXIT=0 at the tip | `r5-fmt.txt`, `r5-clippy.txt`, `r5-test.txt`, `r5-xtask.txt` |
| mutants m7116-m7118, m7130, m7131, m7133: each KILLED, controls 0 failed (two passes) | `r5-mutants.txt`, `r5-mutants-2.txt` |
| `mcp-wake-me-echoes-the-server-clock` on the Rust binary at the tip: PASS | `r5-scen.txt` |
| the Windows and Linux cargo run of the request | `request-cargo-2.json`; `gh-cargo-2/` (47 passed, expectok 10 of 10) |

Earlier logs of this round: `r3-test.txt` (tip ba591a66f) had two failures. One is mine (the deploy test above, red because its premise is false). The other is `spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child` ("the fixture never wrote its pid"), a test of another card in a file this branch does not change: `r4-test.txt` (the same code, run again) passed it, so it reads as a load-dependent flake, not proven. `r4-test.txt` still carries my deploy-test failure, since r4 ran the old tip after a lock stopped a commit. A first fmt run (tip 3bdb8655a) was red on two rustfmt diffs in my test; I fixed them and its log is not kept.

Final round (Code Review 03350407, READY): a `sess-assistant` row in the 404 sweep pins the assistant gap, so a future assistant tool group flips a visible test; `iso_date.rs` documents the long-fraction gap (V8 `…00.0001234567891Z` is 1800000060123 in Node, 060000 here; checked on this host); and the space-separated `+0100`-after-a-space form is listed above as a refusal deviation. On the box at `b330cf33`: `r6-fmt.txt`, `r6-clippy.txt` EXIT=0 and `r6-filtered.txt` (`loom-gateway orchestration_mount` 8 passed, `loom-contract iso_date` 4 passed, `LOOM_TEST_NO_SKIP=1`) EXIT=0. m7152 (the assistant role added to `ORCHESTRATION_ROLES`) is KILLED in two passes with controls at 0 failed (`r7-mutants-1.txt`, `r7-mutants-2.txt`, left 200, right 404, at `b607c505c`, whose non-record source equals `b330cf33`). `r6-mutants-1.txt` and `r6-mutants-2.txt` ran the same mutant under the wrong id m7134; they are superseded but kept, and m7134 belongs to card cccf796c. Nothing of the final round ran on Windows (a fixture row and doc lines; the Lead waived it).

Windows, round 2 (`gh-cargo-2/`, request `request-cargo-2.json`, run 49003039982, snapshot `08cbeb17fa0c19f2448919e5519316b586936619` of trial merge 8b51e0c1, which contains code tip 3bff7fb4f and records tip 0f83847f8): Windows and Linux both EXIT=0, 47 tests passed, 0 failed, 0 ignored; the expectok check gave 10 of 10 on both, missing 0. Not covered by it: the scenarios (round 1's scenario run, `gh-scn/`, is of the earlier tip) and any OS other than the two runners.

Equivalent mutant, recorded after a try: m7132 (`resolve_config(.., None, ..)` for the platform layer in the deploy-command read) cannot be killed by any test, because `PlatformConfigOverride` carries no `orchestration.deployCommand` in the reference or here; the Lead checked the reference and accepted it. It is not in `mutants.json` and its id stays unused.

Not covered: the `wakeAt` golden literals were computed on this Windows host, whose zone is UTC+1; every accepted form carries an explicit zone, so none depends on it.

## Deviations and gaps (the Lead's rulings, gen 557)

- **Local rendering is UTC.** `local_time_string` renders UTC because no crate knows the host's zone; the reference renders the host's zone. The judge masks those fields. Named deviation.
- **A `wakeAt` with no zone is refused, and so is non-ISO text.** V8 reads a date-time without a zone as host-local time, and the Rust side has no host zone to read it in, so accepting it would silently mean UTC. Human formats (`Sat, 12 Dec 2026 10:00:00 GMT`, `December 12, 2026`) go through V8's legacy parser and are refused too. Both give the error `wakeAt must be a valid ISO timestamp`. Named deviations. Round 2 (below) accepts every ISO form that carries an explicit zone.
- **`null` is treated as absent** for optional `wake_me` arguments. Named deviation.
- **The assistant role gets a 404 on `/mcp-orch`.** The reference mounts it; the Rust registry has no assistant tool group. Named gap.
- **`markMcpSeen` is not wired**; deferred to the resume and idle cards. Named gap.
- **There is no session-not-found check.** Named gap.
- `wake_me`'s companion route (`getActiveTurnOrigin`) is not captured: no companion turn exists yet.

## Scenarios that are not green

- `pty-wake-me-refuses-a-wake-under-thirty-seconds-...` passes its first four checks, then throws at line 44 where it reads `wake_list`. `wake_list` and `wake_cancel` are missing (not part of this card). Not green.
- `mcp-manager-surface` is not green. The recorded manager definitions (`crates/loom-mcp/assets/tools-orchestration-manager.json`) lack `worker_release_modal_hold`, which the reference registers unconditionally and the golden holds (63 of 64 names); that is blocked on follow-up card fb69e110 (re-run `judge/tools/mcp-tool-defs.mjs` against the reference). The scenario also calls `worker_list`, which is not served. Blocked on fb69e110 and on unserved tools.

## Disclosure

The previous worker (9fc2f3c2) slipped by writing a file with a shell heredoc, against the Edit/Write-only rule; it reverted that write (per the card's handoff; not re-verified by this round).

The `final-*.txt` logs are the legs of the code tip named in `final-tip.txt`; the `s1-*`/`s2-*` logs are earlier tips and are kept as the record of the failures they found (`s1-unit.txt`: the 404 test counted a `run` session, which the token guard refuses first; `s2-fmt.txt`: rustfmt).

| Evidence | Log |
| --- | --- |
| `mcp-wake-me-echoes-the-server-clock` on the Rust binary, tip | `scen-rust-tip.txt`: PASS |
| the same scenario at the parent (62de69799) | `scen-rust-parent.txt`: FAIL (`wake_me` is not served) |
| `mcp-manager-surface` at the tip: `c.manager()`'s `orch.init()` and `tools/list` | `scen-mount-tip.txt`: the golden has 63 of 64 names (see below) |
| the same at the parent | `scen-mount-parent.txt`: actual 2 lines (an empty list) |
| mutants m7116-m7118 | `mutants-1.txt`: 3 of 3 KILLED, each crate's control green |

## What is not covered, and findings

- `pty-wake-me-refuses-a-wake-under-thirty-seconds-...` runs on Rust through its seven refusals (its first four checks pass) and then throws at line 44, where it reads `wake_list`; `wake_list` and `wake_cancel` are not part of this card. It is not green.
- `mcp-manager-surface` is not green: the recorded manager definitions (`crates/loom-mcp/assets/tools-orchestration-manager.json`) lack `worker_release_modal_hold`, which the reference registers unconditionally (orchestration.ts:4206) and the golden holds. That is a pre-existing gap in the recorded assets (the parent shows the same file), not a regression of this card; it needs `node judge/tools/mcp-tool-defs.mjs` re-run against the reference. The scenario also calls `worker_list`, which is not served.
- `local_time_string` renders UTC (the host's zone is not known to any crate); the reference renders the host's zone. The judge masks those fields.
- The assistant role mounts `/mcp-orch` in the reference and is refused (404) here: the Rust registry has no assistant tool group.
- `wake_me`'s companion route (`getActiveTurnOrigin`) is not captured: no companion turn exists yet.
- `wakeAt` text is read by `loom_contract::iso_date::parse_iso_ms` (moved from loom-engine, unchanged), which refuses what V8 reads as local time (a date-time with no offset).
