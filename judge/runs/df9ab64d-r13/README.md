# REST B1 round 13 (card df9ab64d): run record

Round file `judge/traceability/b1-rest-round14.tsv` (the card's round 13), 5 rows. Mutants m3976-m3990 and m3992-m3996 (m3976 is the control; m3991 was registered, ran, survived and was removed as equivalent, see below); m3997-m4005 unused.

## NITs from RPR d99f205a
- `b1-rest-r12-companion-commands.mjs`: the /refresh check label now reads "... counted by occurrence in everything typed by the time the ordinary line reached the engine" (149 characters).
- `runs/df9ab64d-r12/README.md` row 3's mutant list now includes m3755.

## Rows
1. usage-samples (REST, upgraded; scenarios `b1-rest-r13-usage-tasks.mjs`, `b1-rest-r13-usage-days-prune.mjs`). Task partition: manager, two tasked workers, a review worker (taskless worker_spawn with reviewOfTaskId) and a plain session; byTask ranked with title and column, the review worker summed into the reviewed task, overhead, unattributed, the sum, bySession role/tokens/ratio (m3977-m3982). Day buckets and prune: samples of six past days planted in the judge-owned DB, sampler set to a 60 s tick and 30-day retention through PATCH /api/platform/config; ascending day buckets, same-day sum, a session without a row still reported, default 30-day window versus a 200-day since, and the first tick's prune (m3983-m3986, m3996).
2. companion-media-out-inapp (WS, upgraded; `b1-rest-r13-media-no-viewer.mjs`): send_media run from a queued owner line after the owner chat socket closed: reported sent, not replayed to a later viewer, not recorded (m3987-m3989).
3. companion-recycle-rest (REST, upgraded; `b1-rest-r13-companion-recycle-race.mjs`): two recycle POSTs together give one 200 and the whole 409 not-exhausted text and one fresh engine (m3990). This is the serialization chain between two recycles; the TS test's reconcile-after-recycle legs stay unasserted.
4. companion-owner-attribution-boundary (WS, upgraded; `b1-rest-r13-companion-term-stdin.mjs`): /ws/term stdin refused for a companion, repaint honoured, a manager written (m3992-m3994).
5. terminal-respawn-subscriber-migration (WS, mutant-only upgrade of the round 11 scenario): m3995 gives the no-exit-after-the-reset check its mutant. This row adds no scenario.

## Mutant results
All of m3977-m3990, m3992-m3996 killed by an assertion and rule-3 confirmed on Windows and on WSL; the control m3976 is green on both (`win-mut-13`, `wsl-mut-1`).
- m3991 (not registered): `projects/repos.js` `comparisonKey` returning `canonicalPath` unfolded on win32, filter the round 8 repos-registry scenario, `platforms: ["win32"]`. It SURVIVED on Windows (`win-mut-10`, 22 checks green). Equivalent for the repos-registry surface only: every registry entry path passes `isGitRepo` before `canonicalizeExistingPath` (repos.ts:190-194), and `canonicalizeExistingPath` is `fs.realpathSync.native`, which returns the on-disk case, so a case-flipped spelling of an existing path already compares equal before the fold. It is NOT equivalent product-wide: `comparisonKey` is also used by projects/vault-path.ts (168, 220-224, 271-282, 316-327) and pty/claude-settings.ts (478), and mcp/attachments.ts:155 and :192 fold a LEXICAL `path.resolve` key with no realpath, so m3991 is killable through the attachments path. That is an MCP-surface candidate for card 58719103, not taken here. No row was built on it.
- ABORTED logs, not cited: `win-mut-4-ABORTED*`, `win-mut-5-ABORTED*` (my 580 s cap cut m3984 before the prune wait was shortened from 150 s to 85 s) and `wsl-mut-6-ABORTED-at-m3996.txt`. Their mutants were re-run in `win-mut-6`/`win-mut-7`/`win-mut-8` and `wsl-mut-7`/`wsl-mut-8`.
- Tips: Windows batches ran at commits before and after the days scenario gained its (2b) bySession check and the 85 s wait; m3983-m3985 (`win-mut-6/7/8`) predate (2b), and every mutant was re-run on WSL at tip `a8524b10` (tree `f35ec763bc1613369358dfb20615bc55f983324e`), which carries all of it. `windows-scenarios.txt` and `win-mut-13` are at that tip too.

## Runs
- RAM was gated by gated-run before every run (first line of each log, raw KB, all above 2621440).
- Windows: `windows-scenarios.txt` 7/7 green, 77 checks (the six round scenarios plus the changed tier2-commands scenario).
- WSL (Ubuntu 22.04): fresh tree `~/df9ab64d-r13/t-1` from `git -c core.autocrlf=false -c core.eol=lf archive a8524b10` (get-tar-commit-id prints a8524b10...), git 2.34.1, node v22.22.1, pnpm 10.6.4, install and build exit 0, whole-tree CR text-file count 7 (install.ps1 and the six spikes corpus .bin files) in `wsl-setup.txt`, `wsl-build.txt`; `wsl-scenarios.txt` 7/7 green, 77 checks; mutant logs `wsl-mut-1..5,7,8,9`, copied from `~/df9ab64d-r13/logs/` outside the tree.

## Candidates read and not taken
- ws-fleet-slow-consumer: a session upsert frame is about 1 KB, but an orchestration event goes to fleet sockets whole (gateway/server.ts:930-933 eventObserver to fleetHub.broadcast; db.ts:8759-8796 toOrchestrationEvent, no truncation), and `worker_report`'s `summary` is an unbounded `z.string()` (mcp/orchestration.ts:2303) stored whole (sessions/service.ts:16469-16478), capped only by Fastify's default 1 MiB body limit. So a ~1 MiB summary makes a ~1 MiB frame and a handful pass the 4 MiB bound (fleet-hub.ts:25) on a paused socket. The real cost is that the kernel socket buffers must fill first before `bufferedAmount` grows, which makes the scenario slow and host-dependent. A round-14 candidate, not taken here.
- detach-after-migration (L144, L152): not observable; the grep is in row 5's note.
- retained-worktree merged leg (L153/L154): a probe showed a hand-landed worker with no merge request is neither finalized nor listed after one restart (TS needs the merge-request path DB round 7 already drives), so no stable check was pinned.
- win32 case fold: equivalent, above.
- CLI rows (cli-foreground-pid-record, cli-start-guard-wiring): both rest on this checkout having no top-level dist/index.js and on in-process exports of bin/loom.mjs; not host-safe through the CLI alone.
- m3741 constructive kill: companion-recycle's existing scenario was not touched; not attempted.

## Not done
- Earlier REST rounds' scenarios were not re-run on an LF tree beyond the ones above.
- No full judge pass, no run_gate, no push.

## Checks run
`--check-finds` (2574, every find unique), check-row-notes (0 incomplete in strict rounds, round 14 anchored), map-b1 and build-matrix regenerated then `--check`, check-label-length, EOL guard (`--fix` converted new files and logs, line endings only), privacy grep over NUL-stripped bytes of every file under this directory.
