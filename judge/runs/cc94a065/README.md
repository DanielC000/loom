# cc94a065: sync of the TS reference copy to primary 313af3816

Source: primary main `313af381655078fe7b7ad1956e0cdafe2132f7bc` (`packages/**`, `bin/**`, `docs/decisions/**`; pin recorded in `judge/reference.json`). The sync commit is `a544b9fce` (111 paths changed since 12c61c677, none deleted; blob ids compared with primary's `ls-tree`: 0 mismatches beyond the three kept rust-port edits). Procedure: `judge/README.md`, "The reference copy and how it is synced".

Windows legs ran locally, RAM-gated, through `gated-run`; Linux legs on judgebox through `gated-run --remote judgebox`. No cargo ran (this host has none), no full judge ran.

## Windows (local)

- `build.txt`: `pnpm build` of the synced tree, exit 0.
- `extract-inventory.txt`: 305 route registrations, 244 (server,tool) pairs; routes.tsv and tools.tsv gain `GET /api/secret-key`, `POST /api/secret-key/fresh`, `worker_release_modal_hold` and `session_release_modal_hold`, nothing else.
- `sweeps-win.txt`: the five sweeps before any re-pin: four green, `rest-parameterless-reads-answer` RED (a new golden entry). `update-golden-parameterless.txt`: re-pin.
- `batch1-win.txt`: 19 scenarios, six RED (five tool-list goldens and `contract-responses-orchestration-project`, all from the two new tools and the `modal_hold_released` event kind and the parked-message descriptions). `update-goldens-contracts.txt`: re-pin; the golden diff is the new tools and changed descriptions only.
- `batch3-win.txt`: `rest-ssh-connection-refuses-a-pasted-public-key-with-fixed-text` RED (primary 6ad95cfe: 409 SECRET_KEY_UNREADABLE instead of a fixed 500). `ssh-public-key-repinned-win-first-try-RED.txt`: the first re-pin attempt, red on a check of my own (the home's leaf name `h` is a substring of the message); `ssh-public-key-repinned-win.txt`: green.
- `batch2-win.txt`: 38 scenarios of the spawn, credential, identity and session families, all PASS, but the leg was ABORTED by its own `--run-s` cap (`EXIT=124`); its remaining 32 scenarios ran in `batch2-rest-win.txt` (32/32 green) and on judgebox (`linux-B`).
- `repinned-and-sweeps-win.txt`: the 12 re-pinned and sweep scenarios after the re-pins, 12/12 green.
- `orphan-repinned-win.txt`: the two pass-2 orphan scenarios after their re-pin (see below), green.
- `update-golden-conformance.txt`: `mcp-conformance-suite` re-pin (tool counts 60 to 61 and 70 to 71).
- `check-finds.txt`: `run-mutants --check-finds` over ALL mutants: 37 stale or non-unique finds (EXIT 2). Not classified as sync-caused or older (no pre-sync build was made); the ones in the families re-pinned here (m6063, m6223, m6224) are re-anchored, the rest are left for card 0a0d1fd4. m3029 is the one that card already names.
- `mutants-win.txt` (+ `mutants-win/`, `mutants-win-report.json`): 28 existing mutant ids of the re-pinned scenarios: 26 killed (rule-3 confirmed), m336 the recorded no-op, m1129 SURVIVED (see `gaps-round4.tsv`). `mutants-orphan-win.txt` (+ dir and report): m6063, m6064, m6223, m6224 killed, m6062 survived as it did at the fork. `mutants-conf-win.txt`: m4313 killed. No control id ran in these legs (`control NOT green / not run` is that, not a red control).
- Checks: `modes-selftest.txt`, `check-row-notes.txt`, `map-b1-check.txt`, `build-matrix-check.txt`, `check-label-length.txt`, all `EXIT=0`. EOL guard clean after `--fix` (the copy step wrote LF into the working tree). `privacy-grep.txt`: categories only.

## Linux (judgebox)

- `linux-A` (`linux-repinned-and-sweeps.txt`): the 12 re-pinned and sweep scenarios, 12/12 green.
- `linux-B` (`linux-parked-and-spawn-families.txt`): the 32 parked and spawn scenarios, 32/32 green.
- `linux-C` (`linux-merge-quarantine.txt`): `--only merge-quarantine`, 97 scenarios, 93 green and 4 RED at the synced tip. Two (the pass-2 orphan kept-file wording) are sync effects and re-pinned. Two (`...another-repository-is-moved-onto-the-file-its-latch-is-filed-in` and `...armed-at-the-key-of-a-missing-repository-it-records-after-promoting...`) are ALSO red at the parent commit fa69788f0: `linux-parent-D` (`linux-parent-fa69788f0-the-four-reds.txt`) ran the four at the parent: the two orphan-wording scenarios green, those two red. Recorded in `reference-sync.tsv` as known red, not caused by the sync, not diagnosed.
- `lm/` (`linux-mutants.txt`, short folder names because the collected paths were over 200 characters; copied from a collection made in scratch): 33 mutants of the re-pinned scenarios. The same verdicts as Windows (m1129 and m6062 survive, m336 no-op, the rest killed). The control `m00` was RED: `mcp-conformance-suite`'s golden named the old tool counts. That is how the conformance re-pin was found; it is then green on Windows.

## Not run, so not claimed

- Any Windows leg of the merge-quarantine family, and the two ghost-latch scenarios on Windows.
- The rest of the judge (the Lead's GitHub full run, `full-request.json`).
- Mutants of the re-pinned conformance scenario on Linux (m4313), and no mutant re-run for scenarios that were not re-pinned.
- Row notes were re-anchored for the nine TS tests the sync shifted that rows cite; source-line cites into synced `.ts` files (about 224 across docs and judge notes) are NOT re-anchored (card 21505e54).

## Full GitHub judge on 62b1f5982 (run 48485092413), and the fix

- `gh-full/`: the whole download, collected with `collect.mjs --tree 5385775875fcd23b0eb435d588c786c64e1977e2` (completeness UNCHECKED, no request given to the collect). 77 of 81 jobs green. The 4 red jobs are chunks 20 and 21 on both OSes, and they are exactly TWO scenarios, both sync effects my sweeps missed: `mcp-manager-surface` (its golden `manager-tool-names` lacked `worker_release_modal_hold`) and `mcp-platform-surface` (its golden `tool-names` lacked `session_release_modal_hold`; primary 788d35ff0 and f1d55d309). The two Linux ghost-latch scenarios recorded as known red did not fail on GitHub on either OS.
- Fix: `repin2-update-goldens-win.txt` re-pinned both with `--update-goldens` (the diff is one added name in each golden, nothing else). Filtered re-runs at the fixed tip: `repin2-win.txt` (Windows, 2/2 green) and `repin2-linux.txt` with `repin2-linux-collect/` (judgebox, 2/2 green).
- Sweep for other pinned lists: tool-name goldens are the `contract-tools-list-*` ones (re-pinned earlier), `mcp-manager-surface`, `mcp-platform-surface` (re-pinned now); `contract-responses-orchestration-project.events-search` and `rest-parameterless-reads-answer` (re-pinned earlier) are the only other goldens naming a changed tool or route; `/api/secret-key` is named by no scenario. `coverage.json` is a recorded input of the matrix and was not regenerated (it needs a full run).
