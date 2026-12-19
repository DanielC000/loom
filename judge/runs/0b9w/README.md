# Windows mutant runs of the re-pinned finds (card 0b924c43)

Three GitHub `windows-2025` mutant runs of source tip 9c5f96ea488e49f5cea0de3acc9bc0135099298d (tree a5a5c04ed7b1202997db0a6f80026a70a536f47b), requests in `../0b924c43/win-request-N.json`:

| folder | request tag | snapshot |
|---|---|---|
| w1 | finds-repin-1 | 7cd63fa033230093ab19c11edc05e34a3851d9f0 |
| w2 | finds-repin-2 | 410cd36657e999907b59c29060956933d9323b04 |
| w3 | finds-repin-3 | d1c15373e31c4dcdd421ba9b16046bd596610327 |

All 33 Windows-runnable mutants are killed and rule-3 confirmed (m766 is linux/darwin-only; m765, m1191 and m2101 are win32-only), and the m00 control is green in each run.

The logs were collected outside the repository (`collect.mjs --snapshot`, through gated-run) and re-homed byte for byte under `<w>/m<num>/` because collect refuses the original paths (over 200 characters). `map-sha.tsv` maps every original name to its copy with the sha256 of both; they are equal for every row. Both sha256 columns are of the collected LF bytes (what git stores); a Windows working tree with `core.autocrlf` shows the same files with CRLF endings, so hash `git cat-file blob HEAD:<path>` there. Per mutant: `verdict.txt` (the job log), `report.json`, `provenance.txt`, `logs/mutant-m<num>.txt`, `failure-<timestamp>.txt`.

- Only `report.json` carries a verdict.
- The `failure-*.txt` dumps are NOT attributed to the job they are named after. They are filed under whichever job finishes first into run-job.mjs's shared `<out>-kept-failures` folder, so a dump under one mutant (or under m00) can belong to a job running in parallel. No job retried anything. The fix is card cbc2bb1e.
- The provenance files name the GitHub repository the runs came from; that is the public run origin, not a host path.
