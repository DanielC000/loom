# pty B1 round 7 (card ec1fe86d)

Code commit `96e53ea9` (fix round 2: scenarios, lib and mutants; earlier code commits `bde22b51` and `56d864a9`). The FINAL runs (the files directly in this directory) are at `96e53ea9`, on top of the `65016a04` forward-merge of `rust-port`. Commits after `96e53ea9` add records only (`judge/traceability/**`, this directory). The runs of the previous round states are kept under `at-bde22b51/` (the first fix round), `at-65016a04/` (final runs of the first review round) and `at-56d864a9/` (before the first merge, including the m3066 survivor run). Scenarios: `b1-pty-r7-fyi.mjs` (4), `b1-pty-r7-spawn.mjs` (2), `b1-pty-r7-busy.mjs` (1). Mutants m3060-m3076 used; **m3077-m3089 FREE**.

Rows: three pinned in part (`fyi-held-notice`, `spawn-completion-nudge` cases 1 and 2, `busy-worker-watcher`) and two reasoned (`notify-mcp-silence`, `idle-watcher-mcp-silence`), see `b1-pty-round7.tsv`.

## What fix round 2 changed (`96e53ea9`)

- `fyi-held-notice` supersede: the edge copy and the re-nudge copy of a wake-parked notice were byte-identical, so one block with one line read the same whether or not a supersede happened, and a re-nudge that enqueued nothing (m3076) survived. The worker now schedules a second, sooner wake after the edge, so the re-nudge's copy names a different wake time; the scenario asserts the block's one line is still the wake-parked copy, names the second wake's time and does not name the first's. m3076 (the watcher's re-nudge enqueues nothing) is registered; m3075 and m3076 are both killed by assertion on the supersede scenario.
- `spawn-completion-nudge`: the settle wait now has a positive control: the op's placeholder is asserted present in `worker_list` right after the pending answer, before the wait for it to go.
- `busy-worker-watcher`: the long turn is 100 s (manager held 115 s) for slack under load, and the scenario asserts the idle sibling is idle with a last activity older than the one-minute window.
- Row note: L122 is Asserted (now with the distinguishable copy).

### Fix round 2 runs (final, this directory)

Every run started after Windows free memory read at least 2621440 KB, on the committed tree at `96e53ea9` with outputs written outside `judge/` until committed. The first WSL run was reaped by the harness for low memory and restarted from the start after the wait; only the restarted run is recorded.

- Windows: `windows-scen.txt` the seven scenarios, 7/7 green, 75 checks, 0 skipped; `windows-mutants.txt` and `windows-report-mutants.json`: m3066, m3067, m3068, m3069, m3074, m3075, m3076, 7/7 killed by assertion, rule 3 confirmed.
- Linux (WSL Ubuntu-22.04, the same clone as the previous round, a copy of the `bde22b51` tree with the five changed `judge/` files overlaid from `96e53ea9`; no daemon source differs): `linux-scen.txt` 7/7 green, 70 checks, **1 skipped** (the failing-spawn scenario is PARTIAL on POSIX, as before); `linux-mutants.txt` and `linux-report-mutants.json`: m3066, m3074, m3075, m3076, 4/4 killed by assertion, rule 3 confirmed. m3067-m3069 are Windows only and were not run there.
- `linux-report-mutants.json`'s `judgeSha` `3950ffde` is the WSL clone's own HEAD (the overlaid tree), not an object in this repo.
- Not re-run by the author: m3060-m3065 and m3070-m3073 (earlier runs in `at-65016a04/` and `at-bde22b51/`). Their scenarios are not all unchanged. m3070-m3073 filter BUSY, and `b1-pty-r7-busy.mjs` changed in `96e53ea9`; the reviewer (RPR a03ecd40) re-ran m3070-m3073 on Windows at `e8e01357`, first-pass (`--confirm off`, not rule 3), and all 4 were killed on the same labels: m3070 "(off) nothing the second manager received", m3071 "expected 1 got 8", m3072 "(event) ...", m3073 "expected 1 got 0". For m3060-m3065, the fyi file's shared `parked` helper changed in a behaviour-neutral way (it adds only a property), so their scenarios are not byte-unchanged and were not re-run.

The sections below describe the previous round (`bde22b51`); their run files are under `at-bde22b51/`.

## What the first fix round changed

- `fyi-held-notice`: a fourth scenario builds the same-tag supersede (TS L122), which an earlier note called unreachable over the wire. It is reachable: the idle watcher's periodic re-nudge re-enqueues the same `fyi:worker-idle:<id>` tag for a still-idle wake-parked worker. The scenario runs on an own daemon (`LOOM_IDLE_WATCH_INTERVAL_MS=5000`, a one-minute `idleWorkerMinutes`), waits for the watcher's own re-nudge log line, and reads one block counting one notice with the worker's line once. Mutant m3075 breaks the supersede in `holdFyi` and is killed. A check that could never fail (the sleeping turn carried no notice, read from a turn that began before the notice existed) was replaced by a check of the POST's own queued result.
- `spawn-completion-nudge`: the marker is sent only after the op has settled (worker_list's pending placeholder for the op is gone), not when the worker booted, so a settle notice cannot land after it. The success case is its own scenario and runs on POSIX; the failing case stays Windows only.
- `busy-worker-watcher`: the scenario runs on an own daemon with the watcher tick at its 5 s floor and shorter turns (90 s long turn, 105 s manager), instead of the 60 s tick with 190 s turns. The other project's manager is now read through its own marker. Mutant m3074 removes the idle skip and is killed.

## Windows

Every run started after Windows free memory read at least 2621440 KB, on a clean committed tree at `bde22b51` with outputs written outside `judge/` until committed.

- `windows-scen.txt`: the seven scenarios, 7/7 green, 70 checks, 0 skipped.
- `windows-m3074.txt` (m3064, m3074, m3075), `windows-m3066.txt` (m3066-m3069), `windows-m3070.txt` (m3070-m3073), and the matching `windows-report-*.json`: all 11 killed by assertion with rule 3 confirmed. m3066 is now killed by the new success scenario (expected 0 got 1).
- Not re-run on Windows at `bde22b51`: m3060-m3063 and m3065, whose scenarios and mutants did not change (their runs at `65016a04` are in `at-65016a04/windows-m3060.txt`, `windows-m3062.txt` and `windows-m3064.txt`). The fyi file gained a scenario and an import, and only its drain scenario's checks changed (which is why m3064 was re-run); the scenarios those five mutants are killed by are byte-identical to `65016a04`.

## Linux (WSL Ubuntu-22.04)

A fresh `git archive` of `bde22b51` (`core.eol=lf`, `core.autocrlf=false`) extracted into an empty directory, `git init`, `git add -f .`, one commit, then `pnpm install --frozen-lockfile` and `pnpm build` (both exit 0). Tree equivalence: the clone's tree and `git rev-parse bde22b51^{tree}` are both 4ad37cb1c76820e20fbd417120621262987fa9d9, and both hold 8797 paths (`git ls-files` in the clone, `git ls-tree -r bde22b51` here); equal trees mean every blob hashes identically.

- `linux-scen.txt`: the seven scenarios, 7/7 green with **1 skipped**, 65 checks. The failing-spawn scenario is **PARTIAL, not a pass**: on POSIX a missing engine binary fails in the forked child, so it skips its checks (the same seam as `b1-db-r6-spawnfail`). The succeeding-spawn scenario passes.
- `linux-m3066.txt` (m3066-m3069, m3074, m3075): m3066, m3074 and m3075 killed by assertion (rule 3 confirmed); m3067-m3069 SKIPPED (platform), never counted as killed on Linux.
- `linux-m3064.txt` (m3064, m3070) and `linux-m3071.txt` (m3071-m3073): all 5 killed by assertion (rule 3 confirmed).
- `linux-report-*.json`: the matching rule-3 reports.

Not run: a full judge pass, `run_gate`.
