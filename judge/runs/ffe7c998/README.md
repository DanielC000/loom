# ffe7c998 run records

Card ffe7c998: `McpClient.init` fails on a non-2xx initialize answer, and a full judge can target the Rust daemon.

## Conclusion

- **TS full run: 20/20 chunks green** (run 49092574570, from 45ebe4dc3, snapshot fd033de80). `windows-chunk-8` lost its runner on the first attempt ("The hosted runner lost communication with the server", no verdict); the re-run on the same snapshot (`run=49092574570.2` in its SUMMARY line) is green. No scenario newly fails on TS.
- **Rust blast radius: no new mount gap in 1143 of 1307 scenarios per OS.** Tip run 49097586077 against baseline run 49102634355, chunks 1-7 only: NEW-RED 0, INIT-RED 0, FIXED 0, NEW-PARTIAL 0; Linux 991 red and Windows 996 red in BOTH runs (`red-diff-chunks-1-7.txt`). The reds are the unported daemon, identical with and without the init check.
- **Chunk 0 is unexamined** (164 scenarios per OS): on both runs its runner died after 51 of 164 scenarios on an uncaught `worker_spawn failed: null` (card 9951c833), so red-diff reports it INCOMPLETE (`red-diff-full-dirs.txt`, exit 1). Nothing is claimed about its scenarios.

## Files

- `request-ts-full.json`: the TS full run (judge-run/ffe7-ts-full). Collected into `ts-full/` (`collect-ts-full.txt`), re-downloaded after the chunk-8 re-run (`gh-download-ts-full.txt`).
- `request-rust-full.json`: the Rust full request as first written (10 shards). Its two runs (49093891306, 49093962270) were cancelled before they started.
- `request-rust-full-s8.json`: the same request with 8 shards (16 jobs). The tip run 49097586077 (judge-run/ffe7-rust-full-2, snapshot 0f6e7d6faec1536cd9b412c37c83909dd8689046, from 548082ae) used it; the baseline run 49102634355 (snapshot c495595b5e493a4f0c426892bac8fed8e7579eb3, commit af0de7be3 = 548082ae with the rust-port `client.mjs` and `mcp-init-selftest` unregistered) used the same request.
- `rust-tip/`, `rust-base/`: the two Rust runs as collected (`collect-rust-full.txt`, `collect-rust-base.txt`). Each collect wrote 832 files (about 80 MB, 781 of them `-failure-*` dumps of red scenarios); only the 51 others are kept here per run: SUMMARY, chunk logs, build and preflight logs, provenance. The dumps are not committed.
- `red-diff-full-dirs.txt`, `red-diff-chunks-1-7.txt`: `judge/tools/red-diff.mjs` over both runs, whole and without chunk 0.
- `r2-*`, `r3-*`, `r4-*`: the landing-check logs of the three rounds; `fix*`, `redfirst-*`, `seeded-*`, `final-*`: the red-first logs of each check.
