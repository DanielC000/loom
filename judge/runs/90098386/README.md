# Card 90098386, sub-card D: the agent validators and the agent REST routes with the one-closure connection grant

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed `.txt`, earlier red rounds are kept under their own names.

| Log | What it shows |
| --- | --- |
| `fmt-1.txt`, `clippy-1.txt` | fmt EXIT=0; clippy RED: `large_enum_variant` on the delete outcome (boxed in the next commit). |
| `clippy-2.txt`, `test-1.txt` | clippy EXIT=0; `cargo test --workspace --locked` RED, 4 tests: the fixture database already holds agents and a seeded setup home, a roleless-to-role bind is itself a role widening, a test question row needed its project and session (all TEST errors, fixed). |
| `test-2.txt` | workspace EXIT=0, 1678 passed, 0 failed. |
| `mutants-1.txt`, `mutants-2.txt`, `mutants.json` | 25 crate-local mutants `a01` to `a25`, all KILLED, each by a named test in the log (`mutate.mjs` of `cc7649ae`). |
| `xtask-1.txt` | `cargo xtask ci` EXIT=0 (first `EXIT=` line). |
| `slice-1.txt` | RED: 93 of 96 rows equal; the three differences were real: the reference's own 500 body for a non-text create prompt, and the planted live session (the reference's boot marks a processless live session exited, so it is planted after the start). |
| `slice-2.txt`, `slice-compare.mjs`, `slice.sh` | 96 rows (the two lists and the five writes, raw text) against the TS daemon, all equal; the perturbed control exits 1. Rust binary built IN-TREE. |
| `clippy-3.txt`, `xtask-2.txt`, `test-3.txt` | RED: `result_large_err` on the create decide helpers after the 500 body was added (xtask fails on its clippy step); test EXIT=0, 1678 passed. |
| `fmt-final.txt`, `clippy-final.txt`, `test-final.txt`, `xtask-final.txt` | The last code commit: all four EXIT=0; workspace 1678 passed, 0 failed. |

Scenarios (`scenarios-1.txt`, on the commit before the 500-body fix, which no scenario touches): `rest-agent-crud` PASS (9 checks), `rest-agent-create-and-rename-leave-a-legacy-same-slug-pair-usable` PASS (8 checks); `e2e-profile-grant-reach-and-role` FAIL at its read of `/api/orchestration/events`, a route no card has ported (it now gets past the agent creation that stopped it in the `77a5b637` run). The two setup-home rows of `b1-rest-r4-agents.mjs` need the seeded home (F0) and were not run.

## Fix round 1 (Lead gen 528)

Code commits: `2a9dc0a86` (B1 the delete reads its body first, C1 a foreign-key refusal is the reference's 400, R1 io schema numbers through `js_json_round_trip`, R4 tests), `083d34957` (slice rows, mutants), `3a24e51c4` (fmt), `5f8802d60` (the last CODE commit: the route tests count the agent's own rows), `49571f2b4` (only `mutants.json` changed: the two multi-line mutants match the CRLF archive).

| Log | Commit it ran on | What it shows |
| --- | --- | --- |
| `win-b89e1a2cf/` | `b89e1a2cf` (the tip BEFORE this round), Windows run 47614972213 | The Lead's Windows leg: EXIT=0, 1666 passed, 0 failed, 0 ignored; collected with `--tree`, completeness unchecked. Pre-fix evidence. |
| `fmt-r1.txt` | `083d34957` | RED: rustfmt wanted the new unit test wrapped (kept). |
| `fmt-r2.txt`, `clippy-r2.txt` | `3a24e51c4` | EXIT=0 each. |
| `test-r2.txt` | `3a24e51c4` | RED, 2 TEST errors: the new tests counted every row of a fixture database that already holds an agent and a session (kept). |
| `test-r3.txt` | `5f8802d60` | `cargo test --workspace --locked` EXIT=0, 1686 passed, 0 failed. |
| `xtask-r3.txt` | `5f8802d60` | `cargo xtask ci` EXIT=0 (all of its steps). |
| `mutants-3.txt` | `5f8802d60` | a23 (spec refreshed to the 500 body's text; its old text occurred 0 times), a26, a27, a28 KILLED; a29 and a30 BAD-SPEC (the archive is CRLF; their multi-line text was LF). |
| `mutants-4.txt` | `49571f2b4` | a29, a30 KILLED after the spec fix. |
| `slice-3.txt` | `49571f2b4` | 102 rows equal (the new rows: DELETE with a malformed, an empty and a `text/xml` body, a float `ioSchema` and its list read, a widening rebind that also adds a connection); perturbed control exits 1. |

New mutants and what kills them: `a26` the delete ignores its body refusal (the three `a_delete_with_...` tests), `a27` the foreign-key failure is unmapped (`a_delete_of_an_agent_a_poll_job_trigger_or_webhook_still_names_is_the_foreign_key_400_and_rolls_back`), `a28` the io schema is stored as sent (`an_io_schema_number_is_kept_as_javascript_writes_it`), `a29` the reach is inserted before the note (`a_rebind_that_widens_and_a_grant_that_is_new_answer_the_note_before_the_reach`), `a30` the rebind event is filed after the write (`a_rebind_files_its_event_before_the_write_so_a_refused_write_leaves_the_event_behind`). Scenarios were not re-run. `rest-agent-crud` (`judge/scenarios/rest.mjs:62`) DELETEs through the changed handler with no content-type, so the body reads as `{}`; the new code's coverage there is the slice row "DELETE an idle agent -> 200" (RAW-EQUAL at `49571f2b4`). No scenario reads an io schema number or the response key order; `scenarios-1.txt` stands for the routes it covers.

Mutants `a29` and `a30` carry `\r\n` in their find/replace text: the archive of this host's checkout is CRLF (`core.autocrlf`), so on a host whose archive is LF they are BAD-SPEC.

`win-fix-d6a89145/` (Windows run 47618113862, collected with `--tree 3876699fd7f41d179251dc005f2b6b3862994cc7`, files as downloaded): EXIT=0, 1736 passed, 0 failed, 0 ignored. Its sourceTree is the `rust-port` + `3ad3e0fa9` merge with the cutover-notes conflict left in the tree; `crates/` and `Cargo.lock` equal the landing tree.

What the slice does not compare: `promptWarning` (not produced, cutover-notes); an agent's sessions list; a codex provider bound to a connection.
