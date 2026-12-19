# 8192abed: confirm-selftest's "git ignores the baseline copy path" is red on Linux

Root cause: the box tree is a `git archive` (no `.git`), so `git check-ignore` exits 128 there, not 0 or 1. The ignore rule (`.gitignore` `packages/daemon/.judge-mutant-*/`, landed with `58240c9b6` together with the row) is intact. The row was never green on a tree without a repo. Fix: the row now checks the real `.gitignore` bytes in a throwaway `git init` repo under `os.tmpdir()` (removed in a `finally`), with the global gitconfig pinned to an empty file, `GIT_CONFIG_NOSYSTEM=1`, `XDG_CONFIG_HOME` pointed at the temp dir and the repo's `scrubGitEnv` applied. Exit exactly 0 is required, plus a control row (empty `.gitignore`, exit exactly 1).

Every `.txt` is a full, unedited `gated-run` log (box legs with `--remote judgebox`, the tree uploaded by `git archive` of the named commit, run under a `TMPDIR` inside the run folder). Pre-fix = `774dcad1624277ac35502f2c5e1536f39a7048ae`; fix = `c0faca2effab8e5e6822f2da216cff0e80d107b4` (later commits only add logs). EOL: the logs were converted to the tree's CRLF policy with the repo's `working-tree-eol-guard.mjs --fix`.

| log | tree | result |
|---|---|---|
| `box-prefix-confirm-selftest.txt` | pre-fix, judgebox | RED: `has .git dir: false`, `rev-parse-rc=128`, `check-ignore-status=128`, FAIL on the row, EXIT=1 |
| `box-fix-confirm-selftest.txt` | fix, judgebox | GREEN, EXIT=0; `INFO temp repo under the run folder: true`; both rows PASS (the `128` lines there are the same raw probe, now irrelevant to the row) |
| `win-fix-confirm-selftest.txt` | fix, this host | GREEN, EXIT=0 (`temp repo under the run folder: false`: Windows uses `os.tmpdir()`) |
| `win-fix-modes-selftest.txt` | fix, this host | 2 FAILED, both pre-existing and unchanged by this card: `corpus: every id is accepted as a scenarios request` and `corpus: a request of the 48 longest ids validates and plans one job per OS carrying them` (round-25 scenario ids containing `+`; routed to the mapping lane, see `59ad51f4/README.md`) |
| `win-m6267-confirm-selftest.txt` + `m6267-control-leaks-an-ignore.diff.txt` | fix + seeded bug | the control row fed the real ignore text instead of an empty one: RED on `negative control: an empty .gitignore does not ignore it ...`, EXIT=1; the diff is the seed, restored afterwards |

EOL guard (`node packages/daemon/test/working-tree-eol-guard.mjs`) was run through `gated-run` to a scratch path, because a log written into the repo is itself an untracked bare-LF file the guard flags while it runs: it printed `ALL PASS` (0 violations across 20069 files) with these logs present, EXIT=0.

Not covered: the row does not prove the ignore works against the real `packages/daemon` layout (the temp repo has no such folder; `check-ignore` does not need it), and the empty-`.gitignore` control would not catch an ambient ignore that also matches an empty-file case none of the pinned variables reach (a repo-local `core.excludesFile` is not possible in a fresh repo). Windows ran on this host; Linux on judgebox; no other OS.
