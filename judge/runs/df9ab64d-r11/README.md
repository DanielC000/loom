> Superseded in part by the fix round `../df9ab64d-r11f/README.md` (a reviewer found two false "no route" claims; the numbers below are the first pass's and are kept as run).

# REST B1 mapping, round 11 (card df9ab64d): run record

The round file is `judge/traceability/b1-rest-round12.tsv` (5 rows): `b1-rest-round11.tsv` already existed (the "no read route" audit's row), so this round's rows are numbered 12 in the file name; the work is the card's round 11. New scenarios: `b1-rest-r11-commit-trust.mjs`, `-companion-recycle.mjs`, `-terminal-respawn.mjs`, `-companion-new.mjs`, `-companion-media.mjs`, `-archived-fork.mjs`. Mutants `judge/mutants/rest-r11-mutants.mjs`: m3386 (control), m3387-m3405 and m3165. Tip the final runs used: `5a921ddd` (later commits only add this README and the CRLF working-tree copies the EOL guard asked for).

## First items

1. **m3272 residual (archivedAt := last_activity): resolved.** A fork of an archived source whose pinned skills are dropped calls `setSessionCapabilitySurface(src)` (`sessions/service.ts` forkSession, `db.ts` setSessionCapabilitySurface), which writes `last_activity = now`. `b1-rest-r11-archived-fork.mjs` forks a stopped (archived) session and reads the cross-project archived list and the by-id read before and after: the control check shows `lastActivity` moved, `archivedAt` did not. m3387 (list rows carry `lastActivity` as `archivedAt`) is killed. State DRIVEN in fix round 11f (see `../df9ab64d-r11f/README.md`): a setup-role profile with a one-entry skills subset pins the subset on a setup-role session, and the drop is caused by changing that profile's role through `PUT /api/profiles/:id` after the session is archived (the first version of this scenario planted the role and subset in the DB; its "no route" claim was wrong). The by-id read is asserted but has no mutant of its own.
2. **Candidates taken:** git-commit trust prompt, companion recycle REST, /ws/term respawn viewers, companion /new and /reset, companion send_media (all `not yet` rows). Open candidates not taken: usage-samples roles/partition, companion-reply-status disabled/home legs, ws-fleet-slow-consumer, the CLI rows, released-skills L132, vault-only L79, the win32 case-fold mutant, the merged-branch leg L153/L154.
3. **Grep-before-"no route":** every Not asserted reason in the round file that says "no route" or "not reachable" cites its grep: the command menu (superseded in round 11f: the in-app /help ack lists every command, so the menu is observable and is now asserted), the 503 recycle leg (`index.ts:1266` in this tree's reference copy, `index.ts:1241` in the frozen v0.32.0 checkout, passes `companion: companionController` to buildServer unconditionally; `gateway/server.ts:258`). The recycle route's own legs (404, 400, 409, 200) are all driven.
4. **WSL paths** are under `~/df9ab64d-r11/` only.

## Rows

gateway-git-commit-mainline-trust-prompt (pinned; watermark driven by a boot pass in 11f), companion-recycle-rest (in part; exhaustion mark driven through the context watcher in 11f), terminal-respawn-subscriber-migration (in part; driven through a real stop and resume, two viewers), companion-new (in part; one telegram row PLANTED), companion-media-out-inapp (in part; through the real tool and owner chat socket). Each row's note lists Asserted and Not asserted lines (`check-row-notes`: 5 rows strict-clean, anchored at reference 7166e73f).

## Windows

- `windows-scenarios.txt`: the 6 scenarios, 6/6 green, 72 checks (free RAM 2672424 KB before the run; a first run of the same scenarios started at 2518440 KB and was discarded unread, not cited).
- `win-mut.txt` (+ `win-mut/`): FIRST pass of the 20 mutants + control: 19/20 killed, control green, one survivor m3395 (below). `win-mut-fix.txt`: re-run of m3395 and of the media mutants after the recycle and media scenarios changed (m3395 still survived in its first form). `probe-m3395.txt`: the two probe mutants of the survivor analysis. `win-mut-final.txt` (+ `win-mut-final/`): the final pass on the final scenarios and mutants: **20/20 killed (rule-3 confirmed), control green.**
- Free RAM was read before each run and was at least 2621440 KB (3.6 GB for the first pass).

## WSL (Ubuntu 22.04)

- Tree: `git -c core.autocrlf=false -c core.eol=lf archive 5a921ddd` extracted into `~/df9ab64d-r11/t-1`, a new directory. **0 CR bytes** in `judge/scenarios/b1-rest-r11-commit-trust.mjs` and in `judge/lib/runner.mjs`. `pnpm install --frozen-lockfile` and `pnpm build` exit 0.
- `wsl-scenarios.txt`: the 6 scenarios, 6/6 green, 72 checks. `wsl-mut.txt`: control + 20 mutants, **20/20 killed (rule-3 confirmed), control green**.
- The earlier REST rounds' WSL legs before about 15:00Z on 11-29 may have used CRLF trees; this round's scenarios were run only on the LF tree above. The earlier rounds' scenarios were not re-run (only the ones this round touches are: `b1-rest-r9-archived-sessions.mjs` is untouched, the new archived-fork scenario sits beside it).

## Survivor and probes

m3395 as first written removed only the explicit `setContextExhausted(sessionId, null, null)` after the recycle's spawn. It SURVIVED twice (`win-mut.txt`, `win-mut-fix.txt`), also after the scenario read the mark right when the 200 returns. Cause, proven by `probe-m3395.txt` (temporary ids m9990 and m9991, not kept in the mutants file): the spawn's own synchronous busy edge also clears the mark (`pty/host.ts` setBusy(id, true, "spawn-startup-prompt"), then `SessionService.handleBusyEdge` calling `Db.clearContextExhaustedOnResume`; a recycle always passes a startup prompt). m9990 (the busy-edge clear alone made a no-op) SURVIVED and m9991 (both writers removed) was KILLED by the mark check. So the explicit clear is redundant for the REST observer: the original m3395 text, `this.bestEffortPostSpawn("clearing the exhaustion mark", sessionId, () => this.db.setContextExhausted(sessionId, null, null));` replaced by `void 0;`, is an equivalent mutant. The registered m3395 is now the both-writers-removed mutant.

## Not covered

- No mutant for: the TS (6) leg of the respawn row (no exit frame after the reset, the late exit event cannot be ordered), the "/clear never in rows or frames" checks of the /new row (L149-L150), the by-id archived read, the recycle 409 status code (asserted in whole bodies, no status-only mutant), the first-viewer-only respawn (m3399 covers it).
- Not driven: controller serialization of recycle (needs the TS test's delayed seam), the zero-viewer media delivery, detach-after-migration, the in-process command-handler contract.
- Planted state: one telegram message row (round 11f grep: its only writers are the telegram adapter's recorder, which needs a live bot binding, and the `/internal/test/seed` seam). The watermark rows, the companion exhaustion mark and the forked source's role and skills were driven in round 11f.

## Checks run

`--check-finds` over all 2346 mutants (every find unique), `check-row-notes` (650 rows, the 5 new strict-clean and anchored), `map-b1` and `build-matrix` regenerated and `--check` unchanged, EOL guard (`--fix` applied, then 0 violations), privacy grep over the new files (clean). No full judge pass, no `run_gate`, no push. The five shadowed rows were removed from `b1-review.tsv` as the matrix tool demanded.

## WSL environment record

The WSL logs themselves carry no header (a run log is never hand-edited); the record for them is here, taken from the `t-1` tree after the runs: tip tree sha `8b5922d4f8bc8e062679770007d1c8902cd807f1` (`git rev-parse 5a921ddd^{tree}`), whole-tree CR count 0 (0 files with a CR over every .mjs, .js, .ts, .tsx, .json, .md, .tsv and .txt file outside node_modules, dist and .turbo), git 2.34.1, node v22.22.1. Privacy grep over NUL-stripped bytes (`tr -d '\000'`) across every committed file under this directory: the only hits are the companion fixture sentence that names a person copied from the TS test, in the m3402 mutant logs; `wsl-scenarios.txt` and `wsl-mut.txt` contain 0 NUL bytes and no profile path. The WSL runs were captured with wsl.exe's stderr going to the same file as the Linux output and no `.wslconfig` warning line appeared in either.
