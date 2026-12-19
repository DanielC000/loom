# e48d4074: a gate run wrote `Microsoft/Windows/PowerShell/ModuleAnalysisCache` at the worktree root

## Outcome (round 3)
The judge env approach was DROPPED. The judge daemon's env is exactly rust-port's again (HOME and USERPROFILE only), `sandbox-env-selftest.mjs` and its `pre-run.mjs` registration are removed, and a committed root `.gitignore` entry `/Microsoft/` is the fix. See "Round 3" below. Everything from "What changed" through "Not covered" describes rounds 1 and 2 and is SUPERSEDED, kept as evidence; the files it names no longer exist on the branch.

## What changed (rounds 1 and 2, SUPERSEDED)
`judge/lib/daemon.mjs` `sandboxProfileEnv(home)` creates `<root>/u/AppData/{Local,Roaming}` (so the known-folder base is never empty under the sandbox `USERPROFILE`) and sets `PSModuleAnalysisCachePath` to ONE per-host file under `os.tmpdir()/loom-judge-ps-cache`, outside every repo and run. `LOCALAPPDATA` and `APPDATA` stay the host's. `startOnce` uses it.
`judge/tools/sandbox-env-selftest.mjs` (run before every judge by `judge/lib/pre-run.mjs`) boots a real `DaemonProcess` with a stub daemon, reads the env the child actually received, and on win32 asks `powershell.exe` under that env for LocalApplicationData.

## Round 2: the first version regressed the full GitHub judge
The first version (tip 7a3ab926b) set `LOCALAPPDATA`, `APPDATA` and a per-run `PSModuleAnalysisCachePath` inside the run's sandbox. Full GitHub run 48454015183 then failed on Windows chunks with `cannot recycle worker ...: its predecessor process (pid N) could not be confirmed dead after a hard stop` (`sessions/service.ts`, from `PtyHost.verifyRootDeadOrForceKill` in `pty/host.ts`, whose survival check queries the process table through `powershell.exe`; `identity: "unreadable"` is what makes `recycleWorker` refuse).
- Cause: NOT verified. On this host both recycle scenarios and `seq-session-lifecycle` pass on the regressed tip (`r2-recycle-scenarios-on-the-regressed-tip.txt`), and a cold cache costs about 50 ms here (fresh cache file 484-569 ms vs 425-448 ms warm for the process query), so the leading hypothesis (a cold per-run cache blowing the probe's timeout) is plausible only for a slower runner with a much larger module set; it was not shown. Daemon logs of the failing chunks were not available.
- Fix chosen on that hypothesis, as ruled by the Lead: inherit the host's `LOCALAPPDATA`/`APPDATA` again and keep one warm per-host cache file. The three scenarios pass after it (`r2-recycle-scenarios-after-fix.txt`); only a full GitHub run can show the regression is gone.
- Selftest RED proofs: `r2-red-appdata-dirs-not-created.txt`, `r2-red-per-run-cache-and-sandbox-localappdata.txt`; GREEN `r2-selftest-green.txt`.

## Hypotheses
- Spawn site: NOT identified. Every `powershell`/`pwsh` spawn in the judge and the reference daemon inherits env and cwd (the daemon's cwd is the repo root, `daemon.mjs`); the file's origin among them stays unknown.
- Empty known-folder base: CONFIRMED as a mechanism. With `USERPROFILE`/`HOME` pointing at an empty dir, Windows PowerShell 5.1 returns `""` for `GetFolderPath(LocalApplicationData)`, because `%USERPROFILE%\AppData\Local` does not exist. With `LOCALAPPDATA` also unset it returns the sandbox `AppData\Local` path.
- The write itself: NOT reproduced. `Get-Command -Module Microsoft.PowerShell.Archive`, an unknown command, and `Get-Module -ListAvailable` under that env (`powershell.exe` and `pwsh`, scratch cwd) left no `Microsoft/` directory. Narrow judge leg `ws-term-resizes-a-host-shell-for-well-formed-sizes-only` also left none, before (`narrow-leg-no-repro.txt`) and after (`narrow-leg-after-fix.txt`) the change.
- So the fix is defence in depth: it removes the one known way the base becomes empty and pins the cache to a fixed file, but it is not proven to be the cause of the original file.

## Proof the selftest bites (win32, all `EXIT=1`)
- `red-localappdata-dropped.txt`: the three vars removed, so the child inherits the host's LOCALAPPDATA.
- `red-appdata-dirs-not-created.txt`: vars set, folders not created.
- `red-cache-path-dropped.txt`: `PSModuleAnalysisCachePath` removed.
- `selftest-green.txt`: the committed version, `EXIT=0`.

## Not covered
- Linux: the PowerShell part is skipped there; the env assertions run but nothing Linux-specific was run.
- Whether `PSModuleAnalysisCachePath` is honoured by every PowerShell edition was not measured.
- (Rounds 1 and 2 added no `.gitignore` entry; round 3 does.)

## Round 3: the env approach is dropped, `/Microsoft/` is ignored
A/B on GitHub Windows over the same 22 scenario ids:
- BASE, rust-port `fa69788f0` (run 48466939787, attempt 2): 22/22 green, 0 FAIL.
- FIX, the trial merge of the round-2 tip `7df5915d3` (run 48467012576): 5/22 green, 17 FAIL, mostly recycle/resume refusals ("its predecessor process ... could not be confirmed dead after a hard stop").
- So even the round-2 shape (sandbox `AppData` dirs created, one shared per-host `PSModuleAnalysisCachePath`, `LOCALAPPDATA` inherited) breaks the reference daemon on GitHub Windows, where the base is green.

The 22 ids: `db-a-landing-retires-a-second-live-session-bound-to-the-same-worktree`, `db-a-peer-message-held-for-a-recycled-manager-reaches-the-successor-labelled-as-inherited`, `db-a-recycle-retires-a-second-live-session-bound-to-the-same-task`, `db-a-resume-that-throws-leaves-the-session-exited-and-keeps-its-archive-state-and-lineage`, `db-a-worker-recycle-that-throws-unlinks-and-archives-its-successor-and-can-be-retried`, `db-halted-recycle-a-halted-successor-cannot-recycle-itself-until-its-predecessor-resolves-the-handoff`, `db-recycled-session-keeps-the-connections-it-was-spawned-with-and-a-fresh-spawn-reads-the-live-grant`, `db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor`, `mcp-a-card-retitled-with-an-html-entity-while-its-gate-runs-is-refused-at-the-squash-and-leaves-main-clean`, `mcp-companion-grant-changes-bind-the-live-companion-and-a-downgrade-cools-its-trust-window`, `mcp-companion-new-conversation-drops-every-outstanding-proposal`, `mcp-companion-rig-reads-each-companions-own-tool-result-while-another-companion-answers-the-same-tool-first`, `merge-batch-holds-a-branch-that-moved-during-the-gate-until-a-real-confirm-lands-it`, `merge-batch-of-a-blocked-and-a-good-candidate-lands-only-the-good-one-and-reports-the-blocked-one-not-started`, `merge-batch-refuses-a-shallow-canonical-repo-before-assembly-and-lands-on-a-full-clone`, `merge-confirm-retry-after-a-landing-is-already-merged-and-an-ungated-landing-warns`, `merge-taskless-guard-judges-the-real-branch-and-its-own-changes`, `orch-worker-recycle-and-revive`, `pty-session-message-to-a-live-session-that-has-a-successor-is-dropped-naming-it-and-nothing-is-delivered-redirected-or-boarded-for-the-lead-and-the-companion`, `pty-worker-session-names-stay-clean-across-a-recycle-and-only-a-real-collision-gets-a-suffix`, `seq-session-lifecycle`, `ws-companion-tier2-commands-ack-in-chat-and-never-become-a-turn-and-help-flags-every-dm-only-command`.

The 17 that FAILED in the FIX run: `db-a-peer-message-held-for-a-recycled-manager-reaches-the-successor-labelled-as-inherited`, `db-a-recycle-retires-a-second-live-session-bound-to-the-same-task`, `db-a-resume-that-throws-leaves-the-session-exited-and-keeps-its-archive-state-and-lineage`, `db-a-worker-recycle-that-throws-unlinks-and-archives-its-successor-and-can-be-retried`, `db-recycled-session-keeps-the-connections-it-was-spawned-with-and-a-fresh-spawn-reads-the-live-grant`, `db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor`, `mcp-a-card-retitled-with-an-html-entity-while-its-gate-runs-is-refused-at-the-squash-and-leaves-main-clean`, `mcp-companion-new-conversation-drops-every-outstanding-proposal`, `merge-batch-holds-a-branch-that-moved-during-the-gate-until-a-real-confirm-lands-it`, `merge-batch-of-a-blocked-and-a-good-candidate-lands-only-the-good-one-and-reports-the-blocked-one-not-started`, `merge-batch-refuses-a-shallow-canonical-repo-before-assembly-and-lands-on-a-full-clone`, `merge-confirm-retry-after-a-landing-is-already-merged-and-an-ungated-landing-warns`, `merge-taskless-guard-judges-the-real-branch-and-its-own-changes`, `orch-worker-recycle-and-revive`, `pty-session-message-to-a-live-session-that-has-a-successor-is-dropped-naming-it-and-nothing-is-delivered-redirected-or-boarded-for-the-lead-and-the-companion`, `pty-worker-session-names-stay-clean-across-a-recycle-and-only-a-real-collision-gets-a-suffix`, `seq-session-lifecycle`.

Decision (card DoD item 3): revert every judge env change and ignore the directory instead.
- The judge daemon's env is back to rust-port's (HOME and USERPROFILE only); `judge/lib` and `judge/tools` match the pre-card tree except that nothing of this card remains in them.
- The root `.gitignore` carries `/Microsoft/`. It is a guard against a gate refusing its own pass through the dirty-tree stamp, not a fix of the write.

Still unknown:
- Which spawn wrote the original file, and why it was relative to the cwd. It was never reproduced here (rounds 1 and 2).
- Why changing the daemon's PowerShell env breaks recycle verification on GitHub Windows while this host passes the same scenarios. Cold cache, a shared cache file and the sandboxed AppData were each only suspected, never shown.
