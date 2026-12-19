# 2fe0d8a9 — the Rust boot scans the crash-orphaned workers' worktrees for NUL-filled files

Card 2fe0d8a9 (P8-5 P2b-2), split from 579bb935. After an unclean host stop, NTFS delayed writes can leave a worker's uncommitted file at its full size but entirely 0x00. The boot lists each crash-orphaned worker's modified and untracked files, samples each, and hands the result to the executor of 579bb935, which names the files in the recovery notice and files `crash_recovery_nul_filled`. Reference cites are the reference copy `packages/daemon/src`: `git/worktrees.ts` 1101-1248 (`scanWorktreeForNulFilledFiles`, `nulFilledNoticeLine`), 2944-2985 (`parsePorcelainStatusZ`, `filteredWorkEntries`), `orchestration/nul-scan-boot.ts` 41-74, `index.ts` 900-906 and 1972-1976. Rust: `crates/loom/src/recover/nul_scan/{status,sample,scan,prepass}.rs`, `CanonicalGit::worktree_status_z`, `recover::task`, `main.rs`.

## Verdicts on the TS decisions

| Record | Verdict |
|---|---|
| 5643ce01 the scan, its caps, its fail-safe `undefined` | KEEP: 200 files, 256 MiB, 4096-byte head and tail samples, 5 named paths, a whole sample of 0x00 only. A scan that could not run is absent from the map, never an empty finding |
| 5643ce01 the pre-pass: 20 s, 3 lanes, abandon a hung read, never retry | KEEP, with a Rust mechanism (below) |
| the caller condition `!restartIntent && !shutdownMarker && workers > 0` (index.ts:904) | KEEP: `should_scan(marker.is_some(), workers)`; the restart-intent half is P8-11 |
| 1143e6c3 a killed `git status` can leave `index.lock` | KEEP: the status goes through the canonical layer, which pins `GIT_OPTIONAL_LOCKS=0` (d391f809). It covers `status` only, not `diff`; nothing here runs `diff` |
| the TS scan runs `status` through `boundedGit` (worktrees.ts:318), which is `canonicalGit` with `commondirCheck: "advisory-read"` and a 15 s bound (`GIT_OP_TIMEOUT_MS`) | KEEP the canonical layer and the 15 s bound (`loom_setup_host::GIT_TIMEOUT`). UPDATE: add `core.fsmonitor=false` (a worker can write the worktree's config), and refuse a missing `.git` (the one shape check Rust adds: advisory-read waives it, bounded.ts:1790). TS already refuses a symlinked `.git` (bounded.ts:1801) and a directory `.git` with a `commondir` (bounded.ts:1822-1830) before advisory-read applies, so those two Rust refusals match TS and are tested here. A pointer-file `.git` (a linked worktree) is accepted, as in TS (advisory-read, :1855). No pin is consulted: TS consults one whenever it exists (:1763) and none exists for a worker worktree path. Rust also keeps `GIT_CEILING_DIRECTORIES` at the worktree's parent, stricter than TS advisory-read (:2206) |
| the `isInsideRealRoot` test `!back.startsWith("..")` (worktrees.ts:1141-1145) | UPDATE: `is_inside` compares path components, so a file whose NAME starts with two dots (`..foo`) is inside; TS refuses it. A deviation that scans one more file shape |

## Mechanism

- **The budget is a deadline, never a sleep.** `scan_worktrees` takes `tokio::time::Instant::now() + 20 s` once. Each of 3 lanes takes the next candidate from a shared atomic index, starts it as a blocking job and races it with `timeout_at(deadline, job)`. A lane that sees the deadline passed starts nothing more. The runtime thread never runs a scan or a git child.
- **A late scan cannot add to the map.** The map is built from what each lane returned after every lane has ended; an abandoned job's result goes nowhere.
- **Where it sits.** `BOOT_ORDER` step `ScanNulFilled` (boot-order row 14b, `Port::InServe`, the existing phase for a step `main` runs after `prepare`): it STARTS in `main` right after `prepare` returns, before the accept loop, and is AWAITED inside the recovery task after `ready` and after the late reconciles. Nothing before Serve waits on it.
- **A non-clean stop only.** A usable `last-shutdown.json` means a graceful stop: no crash-shaped recovery and no scan (`m6896`). The executor also ignores findings when `Boot::clean_stop` (579bb935).

## Residuals

- **An abandoned blocking job outlives the budget, and the runtime shutdown waits for the blocking pool.** The worst case a job holds a pool thread: the git call's own bound (`STATUS_TIMEOUT`, 15 s, the runner's wall-clock bound over both pipes) plus at most 200 files at one `realpath`, one `open` and two reads of at most 4096 bytes each. A read or `realpath` that a stalled filesystem never answers is NOT bounded by anything here (the same as TS, where it leaks a libuv thread). On unix the file is opened with `O_NONBLOCK` and judged on the HANDLE (`is_file`, then its length), so a FIFO planted by a worker neither blocks the open nor is read, and there is no stat-then-open swap window; Windows opens the file normally after a directory pre-filter. `main` ends the process through `runtime::EXIT_BOUND`, which cuts off the blocking pool, so a stuck job cannot hold the daemon's exit past that bound.
- **The middle of a long file is never read** (a head and a tail sample), as in TS: a file that is zero at both ends and live in the middle reads as NUL-filled, and a file with live bytes only in the middle reads as NUL-filled too.
- **A worker can still reach git through the worktree.** `fsmonitor` is pinned off; a `filter.*.clean` driver (run when `status` re-hashes a stat-stale file) and `diff` or submodule hooks are not, and the commondir-trust check of the canonical layer is not applied to a linked worktree. TS has none of these either. This is the accepted residual of the canonical-git isolation work (decision 356538ef, request b0fb1e26, card 88dedf8c), not a gap this card opens.
- **The unscanned warning.** TS's warning (nul-scan-boot.ts:67-69) fires only for a scan cut off by the budget or never started: a failing scan resolves to `undefined` and is stored (worktrees.ts:1187, nul-scan-boot.ts:57-58), and TS logs nothing for a git failure or an unreadable root. Rust keeps that line with new wording and count ("left X of N unscanned: out of budget", prepass.rs:146; TS says "covered results.size of N") and ADDS a Rust-only "could not run" line (prepass.rs:151-156) for attempts that settled with no result; a candidate with no worktree path is in neither count. Known wording nit, left unchanged: that line says "(git failed or timed out)" but also counts an unreadable root or a panicked job.
- **The candidate's worktree path is read from the pre-update row**, not the live one.
- **`examined`, `skippedOversize` and `fileCapHit` are not carried**; the notice never named them.
- **Windows:** the junction-escape test is the Windows case and the symlink test the unix case; neither is run on both. A `\\?\Volume{GUID}\` path (a volume mounted without a drive letter) resolves through `real_path` like any other and is not special-cased; `fspath`'s own gap for it applies.
- **No judge scenario exercises it on Rust** (the executor's setup scenarios need `session start`, which the Rust daemon does not serve yet, per 579bb935).

## Do not

- Do not scan on a boot that left a clean-stop marker, and do not start the scan after the accept loop: the recovery pass awaits a result that must already be running.
- Do not run a scan, or its git child, on the async runtime's own thread: every scan is a blocking job.
- Do not make the budget a sleep or a per-scan timeout: it is ONE deadline shared by every lane.
- Do not retry or abort an abandoned scan, and do not let its late result into the map.
- Do not read a failed or timed-out status as a clean listing: only exit 0 is an answer, and an unscanned worker is absent, never `NulScan::default()`.
- Do not set `GIT_OPTIONAL_LOCKS` or a canonical `-c` pair at the call site (d391f809, 052e6315); the call goes through `worktree_status_z`.
- Do not follow a link out of the worktree: compare two `real_path` results, never a canonicalised path to a lexical one (a `\\?\` prefix on one side refuses every file).
- Do not name a module or file `nul.rs`: a reserved device name on Windows.
