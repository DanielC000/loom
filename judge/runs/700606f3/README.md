# 700606f3: the project-memory digest in a Rust fresh-start kickoff

Record: `docs/decisions/700606f3-project-memory-digest-in-rust.md` (placement, intentional changes, verdicts on the TS records, named gaps). Goldens: `crates/loom-contract/src/project_memory/golden/` (`gen.mjs` calls the reference's own functions from this tree's built `packages/daemon/dist/sessions/`; its README lists the cases).

## Evidence index

Every log is the tool's own output, never edited. Box legs are `sh leg.sh <commit> <leg>` through `judge/tools/gated-run.mjs --remote judgebox`.

| Log | Commit | Result |
|---|---|---|
| `judgebox-{fmt,clippy,test,mutants}.txt` | 696971a46 | green; `mutants`: 11 of 12 killed, m7177 SURVIVED (no case-twin in the rotation golden) |
| `judgebox-{fmt,clippy,test,mutants}-2.txt` | 08083c866 | green; 12 of 12 killed (before the assertion named its golden case) |
| `judgebox-{fmt,clippy,test,mutants}-3.txt` | d357bd930 | green; 12 of 12 killed, each failing case named in the log |
| `gh-49018653155-cargo/` | e9ce9870b | hosted Windows and Linux cargo run, 18 passed on each; this is the tip BEFORE the fix round |
| `judgebox-{fmt,clippy,test,xtask}-4.txt` | 6d3428f26 | fix round: green |
| `judgebox-mutants-4.txt` | 6d3428f26 | m7169-m7180: control ran=12 failed=0, all 12 killed |
| `judgebox-mutants-fix-4.txt` | 6d3428f26 | m7199-m7202 (spec `mutants-fix.json`): controls ran=19 / ran=12 failed=0, all 4 killed |
| `gh-49026172192-cargo/` | c38b974fa (the Lead's trial merge of the fix tip; snapshot 4652c6cc) | hosted Windows and Linux, `request-cargo-contract.json`: 15 passed on each |
| `gh-49026171943-cargo/` | c38b974fa (snapshot 6ac88260) | hosted Windows and Linux, `request-cargo-loom.json`: 8 passed on each |

Fix-round mutants and what kills each: m7199 (recall and touch before the refusals) by the 409 and barred tests and the delivery test's retrieval count; m7200 (no rollback on a failed recall or stamp) by the memory-read and stamp failure tests; m7201 (key rendered raw) by the forged-key test; m7202 (notes never marked retrieved) by the delivery test and the 409 test's retrieval baseline.

Windows requests for the fix tip: `request-cargo-contract.json` (loom-contract, 15 expected tests) and `request-cargo-loom.json` (loom, 8 expected tests). `request-cargo.json` is the earlier request (run 49018653155).

## Not covered

No judge scenario exists for this surface and none changed, so the landing-check set and the harness scenarios were not run. The box is Linux; Windows is the hosted runs above. Follow-up card 5a3901c2 holds what this card leaves open: whole-text failure asserts (M2), per-site forged keys on dropped entries (M3), the order of compose after recall, the full kickoff filter on Windows, and N2.
