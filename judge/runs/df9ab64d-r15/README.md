# REST, WS, CLI and hook B1 mapping, round 15 (card df9ab64d): run record

The round file is `judge/traceability/b1-rest-round15.tsv` (5 rows, all pinned in part): ws-fleet-slow-consumer, cli-start-guard-wiring, start-guard-symlinked-ancestor-key, start-guard-8dot3-key, start-guard-race (its independence leg only). Scenarios are in `judge/scenarios/b1-rest-r15-ws-fleet-slow.mjs` and `b1-rest-r15-cli-start-guard.mjs`, mutants m7496-m7506 in `judge/mutants/rest-r15-mutants.mjs` (m7507-m7525 are free), and the shared start-guard helper is `judge/lib/start-guard.mjs`. `judge/lib/cli.mjs` `runCli` gained an optional `guardRoot` (default: the home), so a scenario can keep the npm stand-in outside the home.

## Which evidence counts

| Folder | What | Status |
| --- | --- | --- |
| `win-m7496-8.txt`, `win-m7496-8/` | first pass on Windows, tip 3a6d1b3e6, m7496-m7498 | SUPERSEDED (restored byte-for-byte from cb76b9c52 after 082c8910b deleted it; kept, never cite) |
| `win.txt`, `win/`, `box-mut/` | review pass, tip 8d664211b, m7496-m7505 | SUPERSEDED by the fix round (the start guard scenarios were rewritten) |
| `winfix.txt`, `winfix/` | fix round on Windows, tip 1fdcd45af, m7496-m7506 | counts for m7496-m7505; its m7506 ran under the long id `m7506-start-guard-home-walk-stops-at-the-first-missing-path`, whose failure logs broke the 200-character path cap on the box, so m7506 is re-run below under its short id |
| `win7506.txt`, `win7506/` | Windows, tip 056ff580e, m7496 control + m7506 | counts for m7506 |
| `boxfix/` | judgebox, tip 056ff580e, m7496-m7502 and m7504-m7506 plus m00 | counts; m7503 is win32-only and does not run there |
| `checks/` | the landing-check set, each check's log | counts |

Every mutant is killed by an assertion with rule 3 confirmed on both legs, the controls are green, and the control filter includes `cli-` so the other consumers of the changed `lib/cli.mjs` ran unmutated on both legs.

## Fix round (RPR eafdd5c8: 1 Critical, 4 Majors)

1. **No scenario can launch a daemon.** A stand-in answers `/api/version` on the port in every start guard scenario, so a launcher that gets past the guard stops at its already-running probe, before any spawn. The not-refused legs assert only the absence of the refusal line and an empty home; nothing asserts the reference layout's missing daemon entry.
2. **The home is really absent.** The npm stand-in is outside the home; the absent-home leg asserts the refused launch did not create the home. m7506 (`if (false)` on the ENOENT walk of `canonical-home.mjs`) and m7502 die on that leg.
3. **The pipe or socket name and the key format are pinned deliberately**, as an interop contract between TS and Rust launchers: both on one host must exclude each other for the same home and port (the same direction as card 6d60de67 for the home lock). m7500 and m7501 change the key format and die on the same-home leg; the independence legs are discriminated only by m7505, which is now listed on the race row.
4. The deleted first-pass evidence is restored (table above).
5. The L124 check is labelled timing-dependent (20 s window against ws's 30 s close timeout) and the row note says m7504 is a timing-dependent kill.
Minors: L58 moved to Not asserted (the 1013 code is read only if the close frame arrives); the `got < FRAMES` label no longer claims why; every start guard leg reads the whole home (`homeEntries` is `[]`); the judge's `canonicalHome` falls back to the resolved path on a non-ENOENT error, as the product does.

## Kept decisions

- `docs/decisions/4e026f35-start-guard-os-released-primitive.md` (OS-released guard, no reclaim or staleness logic): KEEP; the scenarios pin its observable half (a held guard refuses, another key does not, the key is the canonical home).
- Card cfd1fe04 has no record under `docs/decisions` or `docs/adr`, so it is not cited. The behaviour it covered (a /ws/fleet client over the buffered-bytes bound is closed 1013 and then terminated after the grace) is KEPT and pinned by m7497, m7498 and m7504.

## Known caveats

- The `checks/` logs ran at tip 056ff580e; the later commits change only `judge/runs/**` and the records named in the records-only fix (the row notes, one scenario header comment, this README).
- Past the guard, this checkout's launch exits 1 at `resolveDaemonEntry` (bin/loom.mjs:525), before the probe. A correct packaged or Rust launcher stops at the `fetchVersion` probe (:529), which the stand-in answers; that acceptance is known from reading `fetchVersion` (:297-310), not from a run. Residual window: `fetchVersion` times out after 1.5 s (:299), so on a stalled host a correct launcher could miss the stand-in and spawn; that daemon would fail to bind the held port and leave files in the temp home. Accepted and disclosed.
- The `checks/*-fwd.txt` logs ran at the forward merge 0e3d76071 of rust-port into this branch (generated files regenerated, not hand-merged; docs/port-order.md P8-7 count 490); no scenario, mutant or row changed, so the legs above stand. The privacy grep over the folder finds only two lines of `checks/scrub-selftest-fwd.txt`, the selftest's own case names about an upper-case `C:\USERS` placeholder path, which name no real user.
- The `checks/*-fwd2.txt` logs ran at the second forward merge 9e98dfca8, after card 31ab000b landed on rust-port (5fb14b25f); they supersede the `*-fwd.txt` logs, which stay as run. Generated files were regenerated again, not hand-merged.
- A `d655c1ed6..tip` deletion check lists 082c8910b's original deletion of `win-m7496-8*`; those files are restored byte-for-byte (0aed8aee5).
- Known gap: the symlink scenario's present-home refused leg (2) has no home read of its own.

- `judgeDirty:true` in the mutant reports comes from untracked run output in the tree at run time (confirm.mjs:87), not from edited sources; the legs ran at the committed tips named above.
- The kept failure dumps (`*-failure-*.txt`) are misattributed to the wrong mutant in some files: pre-existing, fix card cbc2bb1e.
- Privacy: a NUL-stripped grep of this folder and the round's new files for the host user name, mail address, private addresses and Windows home path found nothing.

## Still deferred

Round-14 FIRST items 2-4 (zero-viewer done, detach-after-migration, merged-branch L153/L154, the m3741 constructive kill); companion-proactive-tagging (a fixture edit is needed for framed prompts); git-log-locale-pin; companion-cross-session-route-ownership (its header claim is unverified); cli-foreground-pid-record (needs a root dist); tolerant-loom-trailer-discovery (1594 lines).
