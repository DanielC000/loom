# dac52d7d fix round: legs at the code commit 537baa093

Every log ran at commit `537baa093`. The branch's final commit adds only these logs to that tree.

| Log | Where | What |
|---|---|---|
| `prep` | judgebox (linux) | git archive of the commit, `pnpm install --frozen-lockfile`, `pnpm build` |
| `rust` | judgebox | `cargo fmt --check`, `clippy --workspace --all-targets -D warnings`, `xtask ci`, `cargo test --workspace`, `cargo test -p loom-store` (includes `tests/two_process.rs`) |
| `compare` | judgebox | `store-migration-compare.mjs`: four synthetic inputs, 15 probes each, sqlite_master byte for byte |
| `fixtures` | judgebox | the 21 `db-legacy-*` scenarios run against the TS daemon with `JUDGE_CAPTURE_LEGACY_DB`, then the compare over the 43 captured databases |
| `slice` | judgebox | `slice-compare.mjs` against the Rust `loom` binary |
| `mutants-a` | judgebox | the reviewer's eight surviving mutants: each red in the unit tests; the compare is red on seven (the existing-binding mutant needs a unit test: the compare's refused seed has no binding) |
| `mutants-b` | judgebox | mutants for the fixed deviations (agent grants filter, both-sides history, host-keeping webhook mask, JS whitespace both ways) and the lock (`lock-dropped-after-boot`, red in the two-process test) |
| `win` | Windows | `cargo test -j 2 -p loom-store` on the LF tree and on a CRLF `schema.sql`, then the CRLF mutant (normalisation removed), red on `no_stored_schema_text_carries_a_carriage_return` |

`mutants-*` logs carry each mutant's diff (`DIFF` lines) and its red test lines under the `=== MUTANT` header. `COMPARE-FAILING-INPUTS=N` is how many of the four synthetic inputs the compare failed on.

`final-round.txt` is the last fix round (lock moved into the DB thread, vector and tool minors); the logs above predate it and still describe `537baa093`.
