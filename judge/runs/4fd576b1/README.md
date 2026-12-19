# Card 4fd576b1: the capability catalogue seed and its three boot migrations

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only; the Windows run is the Lead's.
Code tip for every leg below: `452d9af86`; the commits after it only add logs and this file.

The prewarm of the npm-pinned capabilities (`index.ts` 294 to 304) is NOT in this card: it needs a host process, and moved with the provisioner to card 1c41f979.
The reference keeps no one-shot markers for these migrations; each is idempotent through its exact-shape match, and so are the Rust ports.
The "both `LOOM_DEV` states" test is a no-op proof: nothing in the catalogue is dev-gated, and the test shows the rows are identical in both states.

| Log | What it shows |
| --- | --- |
| `fmt-1-red.txt` | RED: rustfmt diffs in the first commit (fixed by hand from the diff). |
| `fmt-2.txt`, `clippy-1.txt`, `test-1.txt`, `xtask-1.txt`, `unit-1.txt` | Tip `452d9af86`: all EXIT=0. `test-1.txt` 2092 passed, 0 failed; `unit-1.txt` is the 13 new `seed::capabilities` tests plus the existing seed tests (73 passed). |
| `mutants-1.txt`, `mutants-2.txt`, `mutants.json` | 11 mutants `m5520` to `m5530`, each KILLED by a named test; the control (unmutated) ran 13 tests, 0 failed. |
| `scn-1.txt` | `db-seeded-image-gen-capability-has-its-pinned-recipe-and-single-tool-grant` against the Rust binary: PASS (7 checks). |
| `scn-2-parent-red.txt` | The same scenario against the parent `f228545b5`: FAIL, so the scenario goes green because of this card. |
| `scn-3-catalog-crud.txt` | `capability-catalog-crud` (admin-routes): FAIL on `404 not found` for `/api/capabilities`: BLOCKED by the capability catalogue routes, which are not landed. It does not depend on the seed rows (it lists the builtins first and its own row), so it cannot show the seed either way. |

## Fix round 1 (review 07801b1c)

The four capability `[boot]` lines now print in TS order (right after the base-snapshot line, before the setup-home rename line), and each of the three recipe predicates has a negative case whose ROW kind matches but whose RECIPE kind differs (`m5531` to `m5533`). Code tip `c90f2d331`; the commit after it only changes `mutants.json` and adds logs.

| Log | What it shows |
| --- | --- |
| `fmt-3-red.txt` | RED: one rustfmt diff in the new negative cases (fixed). |
| `fmt-4.txt`, `clippy-2.txt`, `test-2.txt`, `xtask-2.txt` | Tip `c90f2d331`: all EXIT=0; `test-2.txt` 2092 passed, 0 failed (the new cases sit inside the existing migration tests). |
| `mutants-3-badspec.txt` | Not a result: `m5531` and `m5532` were BAD-SPEC (`old occurs 0 times`, multi-line patterns do not match the box archive), nothing ran for them. Respecified as single-line patterns. |
| `mutants-4.txt` | `m5531` to `m5533` each KILLED (control: 13 tests, 0 failed). |

## Residual (named, not closed)

`serde_json` rejects a lone-surrogate escape and nesting deeper than 128, where `JSON.parse` accepts them. A legacy-shaped recipe written that way migrates in TS but is left alone in Rust. No such row is known to exist.

`b1-rest-r7-profiles` and `b1-mcp-r4-agents` name no capability row (the first only has profile state, the second only an `capabilities` key set), so they neither need nor prove the seed.

## Forward-merge of rust-port (03baf4ff, b658b1e6, 65acbc2e)

Merge commit `cdbefd5ae`. Conflicts only in the `seed.rs` module doc and `docs/boot-order.md` row 9 (both sides kept, the stale "NOT here (card 03baf4ff)" line dropped). The capability steps still run first in `seed_boot` (after the base snapshots, before the setup-home rename), then 03baf4ff's notice and `retireOperatorRole` where TS has them: no ambiguity.

| Log | What it shows |
| --- | --- |
| `fmt-5.txt`, `clippy-3.txt`, `test-3.txt`, `xtask-3.txt` | Merge tip `cdbefd5ae`: all EXIT=0; `test-3.txt` 2154 passed, 0 failed. They supersede `fmt-4.txt`, `clippy-2.txt`, `test-2.txt` and `xtask-2.txt` as the final legs; the older logs stay. |

## Second forward-merge (fe83bb97, rust-port at 38bf67c9e)

Merge commit `fe7ce76b4`, no conflicts.

| Log | What it shows |
| --- | --- |
| `fmt-6.txt`, `clippy-4.txt`, `test-4.txt`, `xtask-4.txt` | Merge tip `fe7ce76b4`: all EXIT=0; `test-4.txt` 2158 passed, 0 failed. They supersede `fmt-5.txt`, `clippy-3.txt`, `test-3.txt` and `xtask-3.txt` as the final legs; the older logs stay. |

## Third forward-merge (d98098aa, rust-port at 8f9bf601f)

Merge commit `1b85102f7`. One conflict, in the `seed.rs` module list (`mod capabilities;` kept beside `pub(crate) mod homes;`). `seed_boot` and boot-order row 9 are unchanged by it: the capability steps still run after the base snapshots and before the setup-home rename. No process of mine survives on the box.

| Log | What it shows |
| --- | --- |
| `fmt-7.txt`, `clippy-5.txt`, `test-5.txt`, `xtask-5.txt` | Merge tip `1b85102f7`: all EXIT=0; `test-5.txt` 2246 passed, 0 failed. They are the FINAL legs and supersede `fmt-6.txt`, `clippy-4.txt`, `test-4.txt` and `xtask-4.txt` (and the earlier merges' legs); the older logs stay. |
