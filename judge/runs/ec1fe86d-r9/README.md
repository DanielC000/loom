# pty B1 round 10 (card ec1fe86d)

Round file `judge/traceability/b1-pty-round10.tsv` (`b1-pty-round9.tsv` is round 8). Judge code of THIS round was superseded by the fix round recorded in `judge/runs/ec1fe86d-r9f/README.md` (the clock-skew band `SKEW_MS` described below was removed there; the run records below are the earlier round's and are not the evidence for the current scenarios). Scenarios: `b1-pty-r10-stamp.mjs` (1), `b1-pty-r10-peer.mjs` (2), `b1-pty-r10-wake.mjs` (2), `b1-pty-r10-trigger.mjs` (1), `b1-pty-r10-workdir.mjs` (1), new lib `lib/busy-turn.mjs` (`sleepBusy`, `turnsWith`, `isIso`, `within`). `lib/engine-events.mjs` is untouched (card 58719103 owns it this round). One round-8 scenario file changed: `b1-pty-r8-answered.mjs`. Mutants used: m3481-m3500 and m3231-m3235 (all of them; **none free**).

## Rows (5, all pinned in part)

`mint-time-stamp` (m3481-m3485), `peer-message-inbound-stamp` (m3486-m3489), `wake` (m3490-m3496, m3234), `event-trigger-dispatch` (m3497-m3500, m3231), `pty-claude-spawn-env` (m3232, m3233). Five `b1-review.tsv` rows they shadowed were removed. Every TS assertion site is accounted in the row note; the Not asserted ones carry their reason. Reachability claims: `wake_me` has no session argument (its input schema, `mcp/server.ts` L814-L830); a database fault knob is absent: `grep -rn "LOOM_FAULT\|FAULT_INJECT\|JUDGE_FAULT" packages/daemon/src` finds 0 lines, while the same search for `LOOM_WAKE_INTERVAL_MS\|LOOM_IDLE_WATCH_INTERVAL_MS` over `packages` finds 12 (three files: the daemon's own read in `index.ts`, the shared config and one test); the event-trigger service is built with no interval (`index.ts` L975-L984 holds no `intervalMs`, 0 hits), so its 60 s floor equals its tick; every one of the 15 `this.pty.spawn({` calls in the reference copy's `sessions/service.ts` has a `projectId:` property line within its next 13 lines (a per-call window scan).

## Mutants

- Windows (`windows-mutants.txt`, `windows-report-mutants.json`, `windows-mutant-logs/`, judge at `f8beddc4`, clean tree): 25/25 killed, rule 3 confirmed. RAM before the run 5041040 KB.
- Windows round-8 answered-stuck mutants against the changed scenario (`windows-r8stuck-*`): 9/9 killed, rule 3 confirmed (m3080-m3083, m3222, m3224, m3225, m3227, m3229). RAM 4518224 KB.
- m3235 (a consumed question's re-nudge queued again after the pull purged it, the card's purge-escape item): killed by `the manager was never told to pull the question after it had`, expected 0 got 9.
- m3482 (`currentGen < mintedAtGen`) is killed by the first-write check, because that mutation stamps the immediate and the one-turn-held message alike; the held-behind-one-turn no-stamp check has no mutant of its own that separates it.
- Mutants carry `file` edits of the built `dist`, never hand-edited output; every find is unique (`--check-finds`).

## Scenarios

Windows `windows-scen.txt`: 14/14 green, 173 checks (the 7 new and the 7 of round 8), RAM 2953164 KB (below the 4 GB gate raised mid-round; the run was before that instruction). WSL: `wsl-scen.txt`, 14/14 green, 173 checks (setup log `wsl-setup.txt`).

## WSL on an LF tree (first item)

Round 8's "Linux green" ran on CRLF trees. Here: WSL Ubuntu-22.04, a NEW dir `~/ec1fe86d-r9/t-1` from `git -c core.autocrlf=false -c core.eol=lf archive f8beddc4` (tree sha `07021b743cc7d190abccbfae47f1f126ce0abef4`; the tar header names commit `f8beddc4e1bab8df5ede6d6a41659b69545892f2`), node v22.22.1, git 2.34.1, pnpm install --frozen-lockfile and pnpm build at the tree. Whole-tree CR count before install: 7491 CR bytes in 7 files, all genuine: six binary terminal captures `spikes/pty-host/corpus/*.bin` and `install.ps1` (pinned eol=crlf); nothing under `judge/` or `packages/`. The archive has no `.git`, so the reports show `judgeSha`/`judgeDirty` null.

- Round 8's mutants m3077-m3089 and m3216-m3230 (the run's stdout summary was lost in the wsl pipe, so the evidence is the report `wsl-report-r8.json` and the per-mutant logs `wsl-r8-logs/`, RAM 4689924 KB): 28/28 killed, rule 3 confirmed, 0 unconfirmed. This includes the 9 answered-stuck mutants against the edited scenario.
- WSL mutants of this round (`wsl-mutants.txt`, `wsl-report-mutants.json`, `wsl-mutant-logs/`, RAM 4579060 KB): 25/25 killed, rule 3 confirmed, 0 unconfirmed.

## FIRST items

1. rawArrivalIndex (card 248330eb): moot, landed; not touched.
2. RPR a1a37afc residuals: the purge-escape mutant is built and killed (m3235). Held-manager absence: `b1-pty-r8-answered.mjs` now types a fresh barrier into each of the snoozed, paused and done managers directly before its own release and reads zero nudges then (three new checks). **Not closed:** a nudge that arrives later than the release and only once (delayed, content identical to the legitimate one, no re-nudge because the question is marked nudged) cannot be told from the legitimate nudge by content; only arrival against the release could, and a delay shorter than the barrier plus a tick is invisible. No mutant for it was run, so nothing is claimed killed.
3. Carried and NOT done this round: spawn-completion-nudge remainder, notify-mcp-silence (over twenty minutes of wall per case), merge-reuse-idle-nudge-purge, the other timing-seam rows, the worker interrupt's merge-time gate states, the answered-stuck rate-limited and worker-asker cases, interruptForRedirect's stopping no-op. Next round's first items.

## Process disclosures

- A first Windows mutant run at `cdc303cc` had m3486 reported NOT KILLED (crash): the scenario's ISO check threw on `none`; it is now `isIso`, which never throws. I stopped that run with a tree kill and its logs are not cited. A later full run at `cdc303cc` found m3491 UNCONFIRMED: a window check on the ten wakes failed once at a bound; fixed then by widening every daemon-stamped-time window by 250 ms (`SKEW_MS`); that band hid real defects and was removed in the fix round (`ec1fe86d-r9f`), where the checks anchor on the daemon's own event times instead. Those logs are not cited.
- A development scenario run (not cited) started at 2370920 KB, under the 2621440 gate.
- A first WSL round-8 mutant run was cut by the Lead's interrupt after 11 mutants: ABORTED, set aside in `~/ec1fe86d-r9/aborted/`, never cited. The cited WSL run was repeated whole.
- Not run: a full judge pass, `run_gate`.
- Static checks at the final tip: map-b1 --check, build-matrix --check, check-row-notes (0 incomplete in strict rounds), run-mutants --check-finds over all mutants, the working-tree EOL guard and the privacy grep of this directory (0 hits for the owner's name, email and home paths) are recorded in the worker report.
