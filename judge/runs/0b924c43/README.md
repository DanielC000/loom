# 34 stale mutant finds against the reference copy (card 0b924c43)

Unfiltered `run-mutants --check-finds` exited 2 with 34 non-unique finds (31 matched 0 times and 3 matched twice), identical on Windows and on the Linux box. Cause: source drift, not emit, EOL or tsc. A reference sync moves the source and nothing re-pinned the finds afterwards. The drift began no later than the sync at d4725e8a0 (2026-12-04): the m504 and m1495 finds were already stale against its `claimTaskWorktreeRefusalDetail`. The sync at d7b9b0be9 (2026-12-10, primary 313af381) broke the rest (m87 is the clearest case: `isAlwaysScrubbedEnvKey` replaced the inline `k === "CLAUDECODE"` test).

Result: every find re-pinned, `--check-finds` at 0 non-unique over 3107 mutants. 31 killed on judgebox (`../0b92/`, plus m504's rerun in `../0b9m/`) and 33 on Windows via GitHub (`../0b9w/`): m766 is linux/darwin-only and m765, m1191 and m2101 are win32-only, so every one of the 34 was killed on the OS it runs on, rule-3 confirmed, controls green.

The unfiltered check now runs as the pre-run tool `tools/check-mutant-finds.mjs` of a whole `run.mjs` (see `lib/pre-run.mjs`). One site has no killing mutant (gaps-round4.tsv, the card 0b924c43 row).

`win-request-N.json` are the three Windows requests.
