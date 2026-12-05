# rawArrivalIndex matches the whole needle (card 248330eb)

## Change

`rawArrivalIndex` (`judge/lib/engine-events.mjs`) used to return the first stdin-raw chunk at which the needle's first eight characters had accumulated. It now joins the stdin-raw chunks, finds the first whole occurrence of the needle and returns the index (in `events`, every event counted) of the chunk holding that occurrence's FIRST byte, or -1 when the bytes never hold the whole needle. The start is chosen over the completing chunk because every caller asks about "the needle's first bytes": a needle that starts in a turn and completes after it must still count as written into the turn. `arrivedBefore` uses it unchanged.

Commits: `0ecc4824` selftest cases first, `5d7ba964` implementation, `1131f1da` Windows evidence.

## Selftest

- Old implementation (`selftest-old-impl.txt`): 21 PASS, 7 FAIL: two-chunk split inside the first eight characters, three-chunk split, a sharing tag (`[loom:gate-failed]`) arriving first, a sharing tag alone or only the needle's head (must be -1), the index counting non-stdin events, and both new `arrivedBefore` cases.
- Kept as controls (pass on both): a needle inside one chunk, a split after the eighth character, an absent needle, a repeated needle.
- New implementation (`selftest-new-impl.txt`): all pass. Linux: `linux-selftest.txt`.

## Callers

All four call sites. "Direction": after = the check passes when the index is greater than `sleep-end`; before = `arrivedBefore`. A shared head only helps a "before" check pass falsely (a stray earlier match gives a smaller index). For an "after" check the old index was always at or beyond the true start, so a needle whose first bytes were written into the turn but whose eighth character landed after `sleep-end` could false-pass; a stray earlier match could only false-red.

| Scenario file | Needle | Old 8-char head | Direction | Other tags that scenario can receive sharing the head |
|---|---|---|---|---|
| `b1-db-r5-queued.mjs` (wake held for a busy manager) | `check the deploy` | `check th` | after | none: it receives its sleep line and the wake text only |
| `b1-db-r8-wakes.mjs` (held gate notice) | `[loom:gate-done]` | `[loom:ga` | after | the head is shared by `[loom:gate-failed]`, `-cancelled`, `-orphaned`, `-superseded` (grep of `packages/daemon/src`); this scenario's gate passes, so only `gate-done` is sent. Structurally exposed, not exposed in this scenario's current stream |
| `b1-mcp-r8-delivery.mjs` (report to a busy manager) | `TO THE BUSY MANAGER` | `TO THE B` | after | none: the other reports in the file (`TO THE LIVE MANAGER`, `TO THE STOPPED MANAGER`) go to other managers and have other heads |
| `b1-pty-r8-interrupt.mjs` (redirect to a busy worker) | `REDIRBUSY<uniq>` | `REDIRBUS` | before | none: the idle worker's text is `REDIRIDLE...` and goes to another engine |

An "after" check now proves the whole needle reached the engine, starting no earlier than the sleep's end; a prefix written into the turn and never completed contiguously is ignored. That is deliberate (the selftest pins a lone head as -1), and none of the four caller streams shows such a fragment.

So no check was shown exposed to a shared head in its current stream; the exposure was the split case (head completing after the event while the needle began before it), now closed and pinned by the selftest. The `[loom:gate-` family is the structural risk for any future caller.

## Re-runs

Caller scenarios (filtered, five scenarios, 35 checks) and the ten mutants whose order checks they carry: m3089, m3216, m3217, m3226 (pty r8 escape scenario), m3094 (MCP r10), m3095, m3096 (MCP r11), m2062 (DB r5), m2298, m2301 (DB r8).

- Windows (judge at `1131f1da`): scenarios 5/5 green (`windows-scen.txt`); mutants 10/10 killed, rule 3 confirmed (`windows-mutants.txt`, `windows-report-mutants.json`, `windows-mutant-logs/`).
- Linux (WSL Ubuntu-22.04): fresh tree `~/248330eb-r1/t-1`, made by `git archive 1131f1da | tar -x`, then `pnpm install --frozen-lockfile` and `pnpm build`. Selftest, scenarios 5/5 green (35 checks), mutants 10/10 killed with rule 3 confirmed (`linux-*`). The report's `judgeSha` is null (archive, no `.git`).
- Kill changes: none. Each mutant is killed by the same scenario and the same check as before (m3094/m3095/m3096 by their "first bytes ... only after its sleeping turn has ended" checks, m3226 by the busy worker's "reached its terminal before its sleep ended" check, the others by their existing non-order checks). No survivor, so no order check is shown to have been false-passing on these mutants.
- Not covered: the mutants only prove the checks still kill; they do not exercise a split head, which only the selftest pins. No full judge, no `run_gate`.

## Checks

`check-row-notes` (627 pinned rows checked, 100 incomplete, 0 in strict rounds: unchanged), `map-b1 --check` (regenerates unchanged), `build-matrix --check`, `run-mutants --check-finds` (2263 unique), the EOL guard (27 run-log files written LF were rewritten with its `--fix`), and a grep of this folder for the user name, e-mail and home paths: none. No row note claimed a check blind to this, so no note changed.
