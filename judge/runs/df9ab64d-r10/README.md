# REST B1 mapping, round 10 (card df9ab64d): run record

Round 10 adds `judge/traceability/b1-rest-round10.tsv` (5 rows), the scenarios `b1-rest-r10-companion.mjs` (3 scenarios) and `b1-rest-r10-repokey.mjs`, and mutants m3163-m3164 and m3256-m3270 in `judge/mutants/rest-r10-mutants.mjs` (m3270 is the control). The tip the final runs used is `8192f660`.

## Rows

companion-refusal-cause-message-branching (provision legs), companion-unbind-reconcile (home legs), companion-owner-attribution-boundary (REST leg), repokey-taskkey-collision (registry legs), git-log-unborn-head-quiet-resolve (mapped onto the existing round 3 scenarios with their mutants m2005 and m2006). Each row's note lists its Asserted and Not asserted lines. State PLANTED in the judge-owned DB: only the grandfathered twelve-hex repo key of the repokey scenario.

## First items

1. Archived sessions: `b1-rest-r9-archived-sessions.mjs` now checks that every row's `archivedAt` lies between the stop request and the read that saw the session archived (and that each session was created before its stop request, so a `createdAt` stamp cannot pass), that the order is non-increasing, and that the by-id read equals the list's value. m3163 (list rows carry `createdAt` as `archivedAt`, the reviewer's m3167 shape) is killed by the window check (B).
2. Companion home: `b1-rest-r9-companion-home.mjs` clears the stored home first (DELETE /api/companion/home), checks it differs from the own-chat home, and the own-home POST then visibly changes it. m3164 (POST config validates but never stores the home, the reviewer's m3166 shape) is killed by (2a control).
3. Candidates taken from the list: none of the listed ones (usage-samples, reply-status, fleet slow consumer, the CLI rows, released-skills L132, vault-only L79, win32 case-fold, merged-branch leg); the five rows above were chosen instead as REST-reachable not-yet rows. Those candidates stay open.

## Windows

- `windows-scenarios.txt`: the 8 scenarios (the two changed round 9 ones, the four new ones, and the two round 3 git-log ones), 8/8 green, 91 checks, 0 skipped.
- `win-mut.txt` (+ `win-mut/`): m3163, m3164, m3256-m3269, m2005, m2006 and the control m3270: 18/18 killed, rule-3 confirmed, control green. `win-mut-r9.txt` (+ `win-mut-r9/`): the round 9 mutants of the two changed scenarios (m3145-m3148, m3149-m3154, m3160-m3162), 13/13 killed and confirmed.
- Free RAM was read in a loop before every run until at least 2621440 KB.

## WSL (Ubuntu 22.04, git 2.34)

- Private clone from the main repository, `git -c core.autocrlf=false -c core.eol=lf checkout 8192f660` into `~/r10`, `pnpm install --frozen-lockfile` and `pnpm build` exit 0; 0 CR bytes in the new scenario file.
- `wsl-scenarios.txt`: the same 8 scenarios, 8/8 green, 91 checks, 0 skipped.
- `wsl-mut.txt`: all 31 mutants above plus the control (m3163-m3164, m3256-m3269, m2005, m2006, m3145-m3162 set), 31/31 killed, rule-3 confirmed, control green. WSL has 7.9 GB, so no RAM wait was needed beyond a free-memory read.

## Survivors and a mis-built mutant

No survivor remains; nothing is added to `gaps-round4.tsv`. One first-pass survivor is recorded here: m3262 as first written patched `companionRouteBlockReason`'s `live` line, but the reconcile route clears homes through `hasLiveCompanionBinding`, so the edit never ran on that path (SURVIVED in 3 s, a wrong site, not a weak check). It was rebuilt on `hasLiveCompanionBinding`'s in-app exemption and is killed by the (4) check. The first-pass log is in the git history of this directory (commit before the final runs); the superseded WIP logs of m3163/m3164 and m3262 were removed.

## Checks run

`--check-finds` over all 2196 mutants (every find unique), check-row-notes (5 new rows strict-clean, anchored), `map-b1`, `build-matrix` and `build-matrix --check` (regenerated and unchanged), EOL (no CR bytes in the new files) and a privacy grep over this directory (clean).

## Not verified

- No full judge pass, no run_gate, no push.
- The round 8 mutants were not re-run this round.
- The WebSocket stdin legs, the reminder and event legs and the flag-only binding legs of the mapped TS tests are not driven (named in each row).

## Fix round (review b6b53ef0: 1 major, 3 minor)

Logs are under `fixround/` (`windows-scenarios.txt`, `wsl-scenarios.txt`, `win-mut.txt` + `win-mut/`, `wsl-mut.txt` + `wsl-mut/`). The tip they ran on is the commit that introduces the changes below (`594fc5b6`); the Windows checkout is CRLF-smudged, the WSL one an LF checkout (0 CR bytes in the new scenario file).

1. **Major, companion-unbind-reconcile events.** The row note said the durable events have no read route; they do: `GET /api/orchestration/events?managerId=<session>` returns the reader the TS test uses. The scenario now counts `companion_home_cleared` events as a delta around each step: none after a fresh companion, none after (8) and its control, exactly one naming the cleared route after the re-bind (7) and after the per-channel unbind (1), none after the no-op unbind (3) and the full unbind with an in-app home (4). L123, L159, L185 and L240 moved to Asserted. L356 stays Not asserted (it needs a group-scope binding with its own pairing). The reminder lines L129/L131/L161/L187 are unreachable: a reminder with a telegram route cannot be created (no REST create route, and MCP `reminder_create` captures the origin route of the turn). Mutants m3275 (event never written), m3276 (filed under the reminder kind) and m3277 (names the session, not the chat) are killed on Windows and WSL with rule-3.
2. **Minor, companion stdin absence.** The check could not fail: the reviewer's m3271 (enqueue to the companion before the 403) survived. The companion is now waited idle, the refusal made, then a line sent through the owner chat socket (`/ws/companion/:sid`, via `lib/companion.mjs`'s `rig`) is waited for on the companion's own stdin, and only then is the refused text checked absent. m3278 (the same shape as the reviewer's mutant, mutated here against the dist) is killed by that check on both platforms.
3. **Minor, archivedAt window.** No cheap discriminator exists: no REST route moves `last_activity` on an archived plain session (the one writer that is routable, the companion lead-mode PUT, is companion-only), so the reviewer's m3272 (`archivedAt` := `last_activity`, which the exit's process-state write moves inside the window) still survives. Named as a residual in the scenario and here; no mutant is registered for it and none is claimed killed.
4. **Minor, legs 3a/3b.** Driven by a new scenario `rest-companion-status-and-home-put-refuse-a-home-on-a-binding-flagged-non-private-by-plant`: a companion with a bound telegram home reads `homeRouteRefused` false and accepts the same home PUT (controls), then `companion_bindings.flagged_non_private` is PLANTED to 1 in the judge-owned DB (no route sets the flag), after which the status read is true and the same PUT is a 400 with the whole flagged-non-private text. L176, L177, L185, L187 of the provision-refusal row moved to Asserted. State PLANTED: this flag, plus the round's twelve-hex repo key. m3279 (the flag no longer blocks a route) and m3280 (the flagged PUT gets the no-live-binding text) are killed on both platforms.
5. **Nits.** `b1-rest-r9-companion-home.mjs`: the cleared-home expectation is now `null`, not the value read back. `b1-rest-r10-companion.mjs`: the (8) check asserts the home read is exactly `null` (an `{error}` body no longer passes). `b1-rest-r10-repokey.mjs`: the vault directory comes from `lib/daemon.mjs` `tempDir`.
6. **Original find of m3262.** The first draft of m3262 patched `companionRouteBlockReason`'s `live` line, but the unbind route clears homes through `hasLiveCompanionBinding`, so the edit never ran on that path and the mutant SURVIVED in 3 s (a wrong site, not a weak check); this was the author's own first-pass find, recorded above and fixed by moving the edit to `hasLiveCompanionBinding`.

Runs: Windows scenarios 7/7 green, 100 checks, 0 skipped; WSL (Ubuntu 22.04) the same 7/7, 100 checks. Mutants (the ones whose killing scenario changed, m3145-m3148, m3164, m3260-m3269, control m3270, m3275-m3280): 21/21 killed, rule-3 confirmed, control green, on Windows and on WSL. Free RAM was read before every Windows run (at least 2621440 KB) and WSL had 6.5 GB free. A first WSL mutant start was doubled by mistake (two of my own runs sharing one clone); I killed exactly those two PIDs and their leftover daemon, removed the leftover mutant directories, and re-ran once, so the logs are of the single clean run. Checks: `--check-finds` (2202 mutants, every find unique), check-row-notes (5 rows, 0 incomplete), `map-b1` and `build-matrix` regenerated, `--check` unchanged, privacy grep clean. Not done: no full judge, no run_gate, no push; the r9 archived mutants were not re-run (that scenario changed only by a comment).

## Fix round 2 (review 0f734416: 1 major, 1 minor, 1 nit)

Logs are under `fixround2/` (`windows-scenarios.txt`, `wsl-scenarios.txt`, `win-mut.txt` + `win-mut/`, `wsl-mut.txt` + `wsl-mut/`). The tip they ran on is `160bdefc` (Windows CRLF-smudged checkout; WSL an LF clone under a card-unique directory, 0 CR bytes in the scenario file).

1. **Major, companion-unbind-reconcile case 11.** The previous round said the group-scope `@handle` home needs a group binding with its own pairing; that was wrong. `POST /api/companion/bindings` accepts scope `group` with chatId `@ourgrouphandle`, `PUT /api/companion/home` then passes (the route check exempts a group binding), and `DELETE ?channel=telegram` clears the home and files the event. The unbind scenario now drives it: bind group `@ourgrouphandle` (201, scope group), set it as the home (200), no home-cleared event after setting, unbind (200), home read `null`, exactly one new event naming the `@handle`. L353, L355 and L356 moved to Asserted with their right labels (L353 the unbind call, L355 the `@handle` home cleared, L356 the event); the old "L353 a group-scope @handle binding" Not-asserted entry is gone. New mutants: m3284 (the group exemption dropped from `companionRouteBlockReason`, so the `@handle` home PUT is refused) killed by the (11 setup) check, and m3285 (an `@` route counts as live in `hasLiveCompanionBinding`, so the home survives the unbind) killed by the (11) check.
2. **Minor, refusal row.** The companion-refusal-cause-message-branching row's routes and row_scenarios now name the plant scenario and its routes (POST /api/companion/bindings, PUT /api/companion/home, GET /api/companion/status/:sessionId); `b1-tests.tsv` regenerated.
3. **Nit.** The duplicated "Mutants killed by an assertion on Windows." sentence is gone from the unbind row, and the unbind, refusal and owner-attribution rows say "Windows and WSL".

Runs: the unbind scenario 1/1 green, 32 checks, on Windows and on WSL (Ubuntu 22.04). Mutants whose killing scenario is the unbind scenario (m3260-m3262, m3275-m3277, m3284, m3285) plus control m3270: 8/8 killed, rule-3 confirmed, control green, on both. Free RAM was read before the Windows runs: 2614488 KB before the scenario run and the first (superseded) mutant run, which is 6952 KB under the 2621440 KB floor (a named gap: those two runs started without waiting for the floor), and 2656096 KB before the final mutant run in `win-mut.txt`. WSL had 5.7 GB free.

A first-pass survivor, recorded: m3285 as first written edited the `.some` callback in `hasLiveCompanionBinding`, which never runs once the unbind has deleted the binding rows (SURVIVED in 2 s, a wrong site, not a weak check). It was rebuilt on the function's in-app exemption line and is killed; the survivor's log was removed, so the logs here are of the final run.

Checks: `--check-finds` over all 2204 mutants (every find matches exactly once), `check-row-notes` (the round file 5 rows, 0 incomplete; overall 0 incomplete in strict rounds), `map-b1` and `build-matrix` regenerated (only `b1-tests.tsv` changed) and `build-matrix --check` clean, EOL and a privacy grep over `fixround2/` clean. Not done: no full judge, no run_gate, no push; the earlier mutants of the other round 10 scenarios were not re-run (those scenarios did not change).
