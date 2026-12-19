# REST/hook B1 mapping, round 9 (card df9ab64d): run record

Round 9 adds `judge/traceability/b1-rest-round9.tsv` (5 rows) and the scenarios `b1-rest-r9-git-identity.mjs`, `b1-rest-r9-companion-home.mjs`, `b1-rest-r9-archived-sessions.mjs` and `b1-rest-r9-setup-singleton.mjs`, with mutants m3140-m3159 in `judge/mutants/rest-r9-mutants.mjs` (m3140 is the control; m3160-m3169 are unused). It also carries the round 8 follow-ups: the unverifiable `.git` pointer of `b1-rest-r8-released-skills.mjs` now names a missing path inside the repo's own directory, `b1-rest-r8-repos-rebind.mjs` compares the whole registry (not its length) after the refused edits and labels the legacy plant "PLANTED", and `b1-rest-r8-retained-redirect.mjs` resolves the gitdir line with `path.resolve`.

The rows: git-identity-warning (pinned), companion-foreign-home-write-refused, all-archived-sessions, setup-session-fork-barred and setup-session-resume-barred (pinned in part; each row's note lists its Asserted and Not asserted lines). State planted rather than written by a product route: none in the new scenarios (the sessions, companions and repos are made through the routes; the bare remotes are made with git).

## Windows

- `windows-scenarios.txt` and `wsl-scenarios.txt` are fresh re-runs at the same tree, captured because the earlier output was not saved.
- Scenarios (`windows-scenarios.txt`): the 7 scenarios of this round and the three changed round 8 ones, 7/7 green, 128 checks, 0 skipped. That run was before the last edit of the archived scenario (its setup wait moved to the per-project list, see below); the archived scenario alone was then re-run green, 20 checks.
- Mutants: `win-mut-a.txt` (m3140-m3148, control green, 8/8 killed and confirmed), `win-mut-b1.txt` (m3149-m3155; its m3149-m3154 lines are SUPERSEDED by `win-mut-arch.txt`, their logs removed), `win-mut-b2.txt` (m3156-m3159, 4/4), `win-mut-arch.txt` (m3149-m3154 against the final archived scenario, 6/6 confirmed), `win-mut-r8.txt` (m3012, m3021, m3022 and m3028, the round 8 mutants of the three changed scenarios, 4/4 confirmed). Every kill is by an assertion, rule-3 confirmed.
- `win-mut-b` was reaped once by the harness for low memory after 7 mutants; the remaining four were restarted after waiting for RAM (`win-mut-b2`).
- Free RAM was read in a loop before every run until it was at least 2621440 KB.

## WSL (Ubuntu 22.04)

- Clone: `git clone --no-checkout` of the repository, then `git -c core.autocrlf=false -c core.eol=lf checkout <sha>` into a private directory (never `~/loom-rust`), `pnpm install --frozen-lockfile` (exit 0) and `pnpm build` (exit 0). The working files were LF: 0 CR bytes in `judge/scenarios/b1-rest-r9-git-identity.mjs`, in `packages/daemon/src/git/writer.ts` and 0 scenario files containing a CR. (Not a `git archive` from Windows, which emits CRLF.)
- Scenarios (`wsl-scenarios.txt`): the same 7, 7/7 green, 128 checks, 1 skipped (the case-flipped spelling of the repos scenario, skipped off Windows on purpose). The archived scenario alone, at the final tip: `wsl-arch-scenario.txt`, green, 20 checks.
- Mutants: `wsl-mut-1.txt` (the first 13 of m3140-m3159, killed and confirmed; the run was reaped for low memory and restarted), `wsl-mut-2.txt` (m3148, m3154-m3159), `wsl-mut-arch.txt` (m3149-m3154 at the final archived scenario, 6/6 confirmed). The m3149-m3154 lines of `wsl-mut-1.txt` and the m3154 line of `wsl-mut-2.txt` are superseded by `wsl-mut-arch.txt`.

## A weak check found and fixed

m3154 (the by-id read serves a live session) was UNCONFIRMED on WSL: the first pass was killed by the (F) check, but the alone-runs were killed by the (A) list check, because the scenario's own setup waited for "session archived" through the very route the mutant changes, so the mutant scrambled the setup instead of only the assertion. The wait now reads the per-project archive list. Re-run on both platforms: m3149-m3154 all killed and confirmed, no check kills through the setup.

## Survivors

None. Nothing is added to `gaps-round4.tsv`.

## Fix round (review RPR 974d7849)

Logs in `fixround/`. Clone tip for the WSL runs: `bd4b2651` (two commits on `24df7cbb`: the scenario, mutant and row changes, then the EOL-independent m3161); the Windows mutant run (`fixround/win-mut/mutant-report.json`) records judgeSha `24df7cbb` with judgeDirty:true (uncommitted edits, including the m3161 find from before `bd4b2651`), and only `win-mut-m3161-rerun` is `bd4b2651` with judgeDirty:false. WSL used the private LF clone (`git -c core.autocrlf=false -c core.eol=lf checkout`), `pnpm install --frozen-lockfile` and `pnpm build` exit 0. Free RAM was read before every run until at least 2621440 KB.

- Scenarios (`windows-scenarios.txt`, `wsl-scenarios.txt`): the archived and companion-home scenarios, 2/2 green on each platform, 37 checks each (23 and 14).
- Mutants (`win-mut.txt` with its per-mutant logs and `mutant-report.json` in `win-mut/`, `wsl-mut.txt`): 13/13 killed by an assertion and rule-3 confirmed on each platform, `--only`, no `--full`. `win-mut-m3161-rerun/` is m3161 alone, re-run on Windows after its find was made EOL-independent (killed, confirmed); the WSL run of m3161 was inside the combined run.
- Killing checks: m3145 (1), m3146 (2a), m3147 (1), m3148 (1) in companion-home; m3149 (A), m3150 (G, limit=0), m3151 (I, role=manager), m3152 (I, unknown role), m3153 (A), m3154 (F), m3160 (B, list rows carry archivedAt), m3161 (I, role filter before the page limit), m3162 (B, by-id read carries archivedAt) in archived-sessions.
- m3161 is a three-edit mutant so its finds avoid the SQL template's line break, which is CRLF in the Windows dist and LF in the WSL dist: the role clause is split off the row query (the count keeps it), and the returned rows are filtered by role after the LIMIT. Each edit matches exactly once on both platforms (`--check-finds`: 2117 unique on both).
- Also run: check-row-notes, `map-b1 --check`, `build-matrix --check`, EOL and a privacy grep over the new logs, all clean.
- Not run: no full judge, no run_gate, no push; no WSL log dir for the mutant run (its output is `wsl-mut.txt` only).

## Not verified

- No full judge pass (not asked for); only the filtered scenarios, every round mutant on both platforms and the round 8 mutants of the three changed scenarios on Windows (the round 8 mutants were not re-run on WSL).
- The dev-install half of setup-session-fork-barred (a platform fork succeeding with LOOM_DEV=1), the 500-row archive clamp and the dispatcher read after a recycle are not driven (named in the rows).
