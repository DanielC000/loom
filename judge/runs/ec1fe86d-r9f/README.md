# pty B1 round 10, fix round (card ec1fe86d)

Replaces the evidence of `judge/runs/ec1fe86d-r9/` for the scenarios below. Judge code final at `8cd1237c` (tree sha `775393c0bbcbb85751ddf4327e82898ab6c945ea`); later commits add records only. The branch carries the forward merge of `rust-port` (effe30d3); the only conflict was the generated `TRACEABILITY.md`, regenerated with build-matrix.

## What changed

- `SKEW_MS` and `within` are gone from `lib/busy-turn.mjs`: no band remains. Every daemon-stamped time is judged against the daemon's own events or fields, never a judge-side `Date.now()`.
  - Wake (`b1-pty-r10-wake.mjs`): `wakeAt - createdAt` from `wake_list` equals the delay exactly (ten wakes, the explicit ninety seconds, the three due thirty-second wakes); the fired wake's set time equals the listed `createdAt`.
  - Mint-time stamp (`b1-pty-r10-stamp.mjs`): the stamp lies between the newest event the daemon had filed on the manager's timeline before the call and the `message_worker` / `redirect_worker` event the call itself files (same daemon clock, same process). Known limit: that lower bound resolves only to the gap between consecutive judge calls (about 17-18 ms in the logs), so "no band" is not full precision; the reviewer's throwaways m3616 (mint = prior event + 1 ms) and m3617 (mint - 10 ms) survived, and m3618 (a second held message reuses the first one's mint) was killed by only 1 ms and would survive a same-millisecond tie.
  - Peer (`b1-pty-r10-peer.mjs`): both stamps of the drained letter equal the `session_message_delivered` event's `ts` for that letter and are later than its `cross_project_message` queueing event; the letter reaches B's engine only after B's `sleep-end`. The successor's project stamp equals the `ts` of the event the predecessor's live delivery filed.
  - **Not ordered exactly:** the drained letter's delivery time against the engine's own clock (`sleep-end`, `stdin-raw` times). Two processes' clocks are not compared (that was the defect); the order is read from the log index instead. The delivery event's own position after the drain is therefore asserted by its being the delivered marker (not the queueing time) and by the engine-side order, not by a time comparison.
- "Has not reached its engine" now reads `stdin-raw` bytes (wake: the sleeping manager's input holds no byte of the held wake; peer: the queued letter's text is not in B's raw input), and the wake gains a check that its first byte arrives after `sleep-end`. The old `prompt` reads could not fail while the session slept.
- Every check label of the touched files is under 150 characters (`b1-pty-r10-stamp.mjs` had 175, `b1-pty-r8-answered.mjs` 161). `judge/mutants/classify.mjs` is not touched (the Lead is carding it).
- Round 8 row `answered-stuck-watcher` now says the held managers' absence is asserted in part: a nudge delivered once, late, after the release (throwaway m3589) is not caught.
- NIT: the stamp scenario's "as the next turn" wording is gone (the order of turns is not read; the check says "delivered once and carries no stamp").
- Self-check of the trigger and workdir scenarios (the reviewer did not finish them), recorded here:
  - Workdir claimed the directory exists "when the engine boots" but reads it after the boot record: reworded to "once the engine has booted" (a directory created after the boot but before the read is not told apart; m3232 only kills a directory never made).
  - Trigger: a duplicate fire on a LATER tick is not observed (the counts are read once, right after the first fire, and the watermark advance is the only trace); not asserted, named. Every other defect class read (kind filter, project filter, disabled, history, whole-block text, once-for-a-burst, per-target mode) is covered by a check and a kill.
  - "No route" reasons re-grepped in the frozen tree: the fault-knob grep (`LOOM_FAULT|FAULT_INJECT|JUDGE_FAULT` over `packages/daemon/src`) finds 0 and the same shape for `LOOM_WAKE_INTERVAL_MS|LOOM_IDLE_WATCH_INTERVAL_MS` over `packages` finds **12** in three files (the earlier note said 18: corrected); `this.pty.spawn({` has **15** calls in the reference copy's `sessions/service.ts` (the judge's own `packages/daemon/src`; `grep -o 'this.pty.spawn({' ... | wc -l`; the frozen v0.32.0 tree has 16), every one with a `projectId:` property line within 13 lines (a per-call window scan; the earlier fifteen was right for this tree); `wake_me`'s input schema (`mcp/server.ts` L814-L830) has no session argument (the single `sessionId` hit in that range is the handler body at L830); `index.ts` L970-L990 has no `intervalMs`.

## Mutants (new: m3591-m3602, all in `mutants/pty-r10-mutants.mjs`)

m3591/m3592 wakeAt +/-200 ms (refusals scenario), m3593 wakeAt +200 ms (fires scenario), m3594 the wake text's set time +200 ms, m3595/m3596 worker_message mint time +/-200 ms, m3597/m3598 redirect mint time +/-200 ms, m3599 a queued peer letter reports its queueing time (killed first by the crossing-letter check, not by the delivery-event check), m3600 a live letter's stamp +200 ms, m3601 the drain passing `submitGeneration + 1` (the reviewer's m3585 shape), m3602 a drained letter reports its queueing time only once drained (passes the crossing-letter check, killed by the new delivery-event check). Every find matches once (`run-mutants --check-finds`, 2414 mutants, all unique).

## Runs

Every kill below is rule-3 confirmed (`--log-dir`, `--report`; the summary lines end `control NOT green / not run`, as the selected-subset runs of round 9 did). RAM (raw KB, gated immediately before each run, recorded in `windows-ram.txt`, `windows-scen-ram.txt`, `wsl-ram.txt`): Windows scenarios 3270868, mutants 2928852 / 3481936 / m3602 below.

| | Windows | WSL (LF tree) |
|---|---|---|
| the 14 touched scenarios (7 of round 10, 7 of round 8) | 14/14 green, 177 checks (`windows-scen.txt`, at `5b48ae9a`) | 14/14 green, 177 checks (`wsl-scen.txt`) |
| mutants of round 10 touched scenarios (m3481-m3496, m3234, m3232, m3233, m3591-m3601) | 30/30 killed (`windows-mutants.txt`) | 31/31 incl. m3602 (`wsl-mutants.txt`) |
| m3602 | 1/1 killed by the new check, at `8cd1237c` (`windows-m3602.txt`) | in the 31 |
| round 8 answered-stuck mutants (m3080-m3083, m3222, m3224, m3225, m3227, m3229) | 9/9 killed (`windows-r8stuck-mutants.txt`) | 9/9 killed (`wsl-r8stuck-mutants.txt`) |

Windows scenario and mutant runs of A and B were at `5b48ae9a`; the only commits after it change `mutants/pty-r10-mutants.mjs` (m3602) and tracked records, not a scenario or the library. Their reports show `judgeDirty: true` for one reason: this untracked evidence directory sat in the tree. The WSL tree is a `git archive` (no `.git`, so `judgeSha`/`judgeDirty` are null).

WSL: Ubuntu-22.04, a NEW dir `~/ec1fe86d-r9f/t-1` from `git -c core.autocrlf=false -c core.eol=lf archive 8cd1237c` (the tar header names `8cd1237c48cfeea47b67c3905d40341886ddb64a`), node v22.22.1, git 2.34.1, pnpm 10.32.1 launcher (project pnpm 10.6.4), `pnpm install --frozen-lockfile` and `pnpm build` at the tree (`wsl-setup.txt`). Whole-tree CR count before install: 7491 CR bytes. After the build `wsl-cr-files.txt` lists every file holding a CR: binary images, fonts, `loom.db`, terminal captures, turbo cache archives and `install.ps1` (pinned eol=crlf); no text file of `judge/` or `packages/` source.

## Open items (next round's first items, not fixed here)

- `b1-pty-r10-trigger.mjs:70` `sOwn.lastFiredAt !== null` passes for an absent or non-ISO field: use `isIso(...)`, then re-run that scenario and m3497-m3500, m3231, m3235.
- `b1-pty-r8-interrupt.mjs` has a 176-character check label (`classify.mjs` truncates at 200): keep labels under 150.
- `rawInputOf` (`lib/engine-events.mjs:32`) has no selftest of its own.
- The trigger's duplicate fire on a later tick (the named gap) is still not observed.

## Disclosures

- A first Windows scenario run was cut by my own 590 s `timeout` after 9 of 14 scenarios (`windows-scen-ABORTED-by-my-590s-timeout.txt`, exit 124): ABORTED, never cited; the cited run is the whole repeat.
- A first WSL launch refused at the RAM gate (2493552 KB, WSL's own setup had just run) and ran nothing; the cited run waited for memory (3186572 KB).
- A development scenario run before the first commit started at 2870372 KB (above the gate) and is not cited.
- Not run: a full judge pass, `run_gate`. Not covered: the other round-10 mutants (trigger, m3497-m3500, m3231, m3235) were not re-run, their scenarios are untouched.
- Static checks at the tip: `map-b1 --check`, `build-matrix --check`, `check-row-notes` (0 incomplete in strict rounds), `run-mutants --check-finds`, the working-tree EOL guard and a NUL-stripped case-insensitive privacy grep of this directory (0 hits for the owner's name, email and home paths over 104 files) are in the worker report.
