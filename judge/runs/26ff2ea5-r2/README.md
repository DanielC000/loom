# 26ff2ea5 round 2

Round 1 is `../26ff2ea5/` (unchanged). Everything here ran at judge source commit `77b3296e0e98079b1a2288b8b8f5f4210902a367`. Host: Windows 11, node 22; every run was admitted by `gated-run` (RAM >= 2621440 KB). Linux was not re-run: this round changes no code a box leg exercises beyond what the selftests cover. No log here holds the box user's real name (NUL-stripped whole-word grep).

What changed:
- Wording: `judge/ci/LINUX-LEG.md` and round 1's README "Not covered" no longer call `JUDGE_SCRUB_BARE_NAMES` a repo secret. `.github/workflows/judge-remote.yml` passes `seal.mjs` and the jobs only `PRIVACY_DENYLIST`, so the bare-name check is inactive on every hosted run, and a local `collect` without `--remote` checks no name unless the variable is set by hand. No secret was wired.
- `isBareName` refuses a name made only of the letters a-f (it would match inside a hex sha); `mangledBareNames` reports it through the same exit-2 path, never echoing it.
- New pins: a name with a regex metacharacter is matched literally (`a.b` keeps `axb`; `j(k` does not throw and is scrubbed), the `--tree` scan refuses a UTF-16LE file, and the hex-only refusal in any case.
- `check-public.mjs` header: `--tree` walks the filesystem, not "files already committed".

| File | What it shows |
|---|---|
| `selftest-scrub.txt`, `selftest-gated-run.txt`, `selftest-ci.txt` | 318, 63 and 162 PASS, 0 FAIL |
| `mutate-harness.txt`, `mutants-m5100-m5104.txt` | Each mutant is built in a scratch copy (the file edited there, the edit printed as a diff), never by restoring sources. m5100 (name matched as a raw pattern): 2 FAIL; m5101 (only a dot escaped): 1 FAIL (`j(k`); m5102 (tree scan reads only UTF-8): 1 FAIL; m5103 (hex-only name accepted): 1 FAIL; m5104 (hex-only refusal case-sensitive): 1 FAIL. All killed by an assertion; the unmutated control is green on both selftests |
| `tree-check-judge-with-allowances.txt` | `check-public --tree judge` with the real name set: exit 0 |

Not covered: as round 1's README, and the `--tree` check still sees only the names configured in the environment.
