# pty B1 round 8 (card ec1fe86d)

Round file `judge/traceability/b1-pty-round9.tsv` (`b1-pty-round8.tsv` belongs to card c570c086). Scenario code is final at `594bccdc`; later commits add records only. Scenarios: `b1-pty-r8-interrupt.mjs` (3), `b1-pty-r8-answered.mjs` (2), `b1-pty-r8-gate.mjs` (1), `b1-pty-r8-recycle.mjs` (1); the engine's stdin readers (`bareEscapes`, `arrivedBefore`) live in `judge/lib/engine-events.mjs` since fix round 1. Mutants used: m3077-m3089, m3216-m3230 (**m3231-m3235 FREE**).

## Rows

Six: `redirect-worker-context-interrupt`, `pty-interrupt-redirect`, `answered-stuck-watcher`, `answered-stuck-nudge-purge` (pinned), `worker-run-gate-completion-nudge`, and the re-pin of `recycle-purges-stale-context-nudge` (the carried ordering). Four `b1-review.tsv` rows they shadowed were removed. Each row's note accounts every TS assertion site; the Not asserted ones are reasoned there.

## Rule-3 re-runs of round 7 (first items)

Run from a clean tree at `ce2b4da2`, outputs outside `judge/` until committed.

- Windows: m3060-m3065 and m3070-m3073, 10/10 killed, rule 3 confirmed (`windows-rerun-mutants.txt`, `windows-report-rerun-mutants.json`, `windows-rerun-logs/`).
- Linux (WSL Ubuntu-22.04, a copy of an earlier clone with a `git archive` of `ce2b4da2` extracted over it, installed and built): the same 10, 10/10 killed (`linux-rerun-mutants.txt`, `linux-report-rerun-mutants.json`, `linux-rerun-logs/`). The report's `judgeSha` is the clone's own commit, not an object here.

## New scenarios and mutants

- Windows scenarios (`windows-scen.txt`, tip `5ae50c57`): 7/7 green, 91 checks, 0 skipped. Linux (`linux-scen.txt`, archive of `63a79dff`, same scenario code): 7/7 green, 91 checks, 0 skipped.
- Windows mutants (`windows-mutants.txt`, `windows-report-mutants.json`, judge at `638ea755`): 25/26 killed, rule 3 confirmed. **One survivor, m3079** (NOT KILLED, crash/error only): see below. After the fix, `windows-fix1-mutants.txt` (`5ae50c57`): m3078 and m3079 killed by assertion, rule 3 confirmed. The other 24 were confirmed at `638ea755`; the fix changed only the held-direction scenario, which only m3078 and m3079 are filtered on.
- Linux mutants (`linux-mutants.txt`, `linux-report-mutants.json`, `linux-mutant-logs/`): 26/26 killed, rule 3 confirmed. The report's `judgeDirty:true` and `judgeSha` belong to the clone's own older `.git`; the tree is the archive named above.
- Finds: `run-mutants.mjs --check-finds` (all 2186 mutants) unique on Windows; the 26 round mutants unique on Linux.

### Survivor m3079 (investigated, fixed, also in `gaps-round4.tsv`)

With the interrupt queued behind the manager's direction (headInsert false) the direction is written into the sleeping engine at the settle and its Enter goes through the daemon's give-up recovery, so the scenario's hard barrier wait (`afterQueued`) timed out and threw before the order check ran: a crash, not an assertion. The scenario now waits softly for both texts and its barrier is soft; the mutant dies on the order check (direction at offset 491, interrupt at 687).

### Mis-built drafts and fixes made on the way (no mutant affected)

- An Esc scenario first counted ESC bytes on the joined stdin: the lone ESC chunk and the next text read as a key sequence. Counted per chunk now.
- The same scenario redirected before the engine had started sleeping (the Enter of the sleep line was still pending); it now waits for the engine's own `sleep-start`.
- The answered-stuck scenario waited for the stopped manager through the live session list, which no longer holds it; it reads the row including exited ones.
- The gate scenario first set a `gateRetry` key the config does not accept, and spawned more workers than the project's cap; it now sets the cap.

## Reading of the carried items

1. Rule-3 re-runs: done on both platforms (above).
2. The retired-manager check and the purge of the ordinary context nudge and the emergency redirect: an ordering exists (a manager asleep in a long turn, measured at 92 percent mid-turn, the redirect's settle stretched with `LOOM_REDIRECT_SETTLE_MS`); the purge is killed by m3218/m3219 and the retired manager's terminal by m3220/m3221 (the held texts written at once). The retired-manager check for the held worker report of round 6 is a different check: MCP round 11 (card 58719103, not landed when this round was cut) moves it onto `stdin-raw` with m3098; this round did not touch it.
3. Started but unmapped: `redirect-worker-context-interrupt` is mapped; **CARRIED**: `spawn-completion-nudge` remainder, `notify-mcp-silence` (needs over twenty minutes of wall per case), `merge-reuse-idle-nudge-purge`, and the remaining timing-seam rows.
4. Ordering is read on `stdin-raw` arrival, never on the `prompt` event; MCP r11's `rawInputOf`/`rawArrivalIndex` had not landed, so the round first had its own `lib/stdin-order.mjs`; fix round 1 folded it into `lib/engine-events.mjs` and deleted it.

## CARRIED

- The merge-time gate states of the worker interrupt (mid-squash, repo-guard-only, a merge call before admission), the answered-stuck rate-limited and worker-asker cases, the stopping no-op of `interruptForRedirect`.
- Gaps in `gaps-round4.tsv`: none open from this round (the three of the first pass are closed or moved in fix round 1, below).
- Forward-merge of `rust-port` after MCP round 11: done in fix round 1.

Not run: a full judge pass, `run_gate`.

## Fix round 1 (review RPR 450d96ad)

Evidence in `fix1/`: `windows-scen.txt`, `linux-scen.txt` (7/7 green, 93 checks each, 0 skipped), `windows-mutants.txt` + `windows-mutant-logs/`, `linux-mutants.txt` + `linux-mutant-logs/` (28/28 killed, rule 3 confirmed, on both: the 26 round mutants plus m3229 and m3230). Linux: WSL Ubuntu-22.04, a copy of an earlier clone with a `git archive` of `ed416248` extracted over it (the clone's own `.git` is older; the tree is the archive). The scenario code did not change after that commit.

0. **Forward-merge** of `rust-port` (MCP r11): merged, not rebased. Conflicts only in generated or append-only files: `gaps-round4.tsv` keeps both sides, `TRACEABILITY.md`, `b1-tests.tsv` and `row-notes-anchor.json` regenerated by `build-matrix.mjs`/`map-b1.mjs`; the anchor holds both `b1-pty-round9.tsv` and `b1-mcp-round11.tsv`/`b1-fsgit-round9.tsv`.
1. **Pending question** (`gaps-round4.tsv`, `b1-pty-round9.tsv` answered-stuck row): the first reason was false (the scenario backdates `answered_at` of every question, the pending one included). m3229 (reviewer-built) killed on Windows and Linux, rule 3 confirmed; the gap is closed. m3224 also admits the pending question (its SQL drops the state filter), but its kill is explained by the consumed question ("Already pulled?", "Ship it?"; "Still waiting?" appears only in the m3229 logs); m3229 is the only kill attributable to the pending half; m3229 is the mutant aimed at it alone.
2. **Instant gate**: m3230 (the settle's condition replaced with `true`, so the note is filed whatever the verdict handed back) killed by `(fast) ... the worker got no note`, expected [true,0] got [true,1], on both platforms, rule 3 confirmed; the gap is closed.
3. **Stopped manager** (TS L183): moved to Not asserted in the row note, with the reasons (the scan skips a manager with no live pty, idle-watcher.ts L966, where getLiveSessionForAgent returns only process_state='live' rows, then L968; a text queued to a dead session records nothing, host.ts L11301, the queued:false return). No read could show a nudge, so the scenario no longer holds a stopped manager: its setup, its two checks and the `rowOf` import are gone, and the scenario id lost its `-or-an-exited-one` tail (renamed in the mutants file and the round tsv). The gap entry stays, status `not asserted`.
4. **Purge scenario**: the "never told to pull afterwards" absence now follows `afterQueued` on the manager's own engine.
5. **Interrupt scenario**: `afterQueued` is no longer swallowed; its outcome is a `(setup)` check, so a lost barrier is a red check on the order read, not an unanchored pass.
6. **Held managers**: an `afterQueued` marker per snoozed, paused and done manager precedes their absence read (it worked on the paused one: a typed marker is delivered to a paused manager).
7. **Gate label**: the manager check runs before the fourth (instant) gate, so it now says "none of the three slow gates' results".
8. **Consolidation**: `lib/stdin-order.mjs` deleted; `stdinOf` is `rawInputOf(c.eventsOfBoot(c.bootOf(id)))`; `arrivedBefore(events, needle, ev)` is `rawArrivalIndex(...)` against the event's index, -1 on either side being false; `bareEscapes(events)` lives in `engine-events.mjs` and counts a chunk-final ESC sharing its chunk as part of a key sequence when the next chunk opens with `[` (an ESC alone in its chunk stays bare, because the daemon writes the interrupt ESC alone; the next text opens with `[loom:` on Windows, where ConPTY drops the paste marker, while on Linux the next chunk opens with ESC, the separate paste-start ptyWrite at host.ts L13260). `rawArrivalIndex` keeps its eight-character head: the only head compared here is `REDIRBUS`, a unique token of one worker. Known-bad proof in `tools/engine-events-selftest.mjs` (5 new checks): `bareEscapes` using the in-chunk `[` only fails the split-sequence check, `arrivedBefore` without the `>= 0` guards fails its check; both restored. Every scenario that used the helpers re-ran green on both platforms and the escape mutants m3089, m3216, m3217 and the order mutant m3226 re-killed.

Not covered: the absence checks of items 4 and 6 have no mutant of their own beyond those already killing their scenario (m3084 for the purge); a marker proves the engine took earlier texts, not that the daemon queued nothing later. No full judge, no `run_gate`.

Process notes: the Linux dist was built from `87f5d197`, whose packages are identical to `ed416248` (`git diff 87f5d197 ed416248 -- packages/ judge/fixtures` is empty), and the `judge/` tree matched a fresh archive exactly. Two whole-file rewrites slipped in (a one-off `node -e` rewrite of `b1-pty-r8-interrupt.mjs`, content and CRLF preserved, and a `sed -i` on this README's one line, LF file); the mutants file m3229/m3230 lines and the round tsv were edited with Edit, and two trailing tabs the tool dropped in the tsv were restored before the regeneration. The Windows mutant run started before the tsv/gap edits finished; its verdicts are assertion kills with rule 3 confirmed, and the regenerated files were re-checked after (`map-b1 --check`, `build-matrix --check`, `check-row-notes`: 0 incomplete in strict rounds, `--check-finds` all 2258 mutants unique).
