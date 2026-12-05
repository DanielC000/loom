# pty B1 round 6 (card ec1fe86d)

Scenarios: `b1-pty-r6-recycle.mjs`, `b1-pty-r6-fake.mjs`, `b1-pty-r6-escalation.mjs`. Mutants m2870-m2877 (m2878 added in the fix round below).

Linux leg: WSL Ubuntu-22.04, a fresh extract of `git archive` at code commit 1594128b (`core.autocrlf=false`, `core.eol=lf`, `git add -f .`, `pnpm install --frozen-lockfile` and `pnpm build` both exit 0). Tree equivalence: the Linux commit's tree and `git rev-parse 1594128b^{tree}` are both 1d758ad04e56fad77c2f9b158e64c0c2d00021bc.

- `linux-scen.txt`: the three new scenarios and `b1-pty-r5-broken`'s scenario, 4/4 green. The broken-spawn scenario asserts exactly one broken-spawn note per worker on both platforms (no win32 allowance remains; see its row note).
- `linux-mut-a.txt`, `linux-mut-b.txt`, `linux-mut-c.txt`: m2870-m2877, every one killed by assertion (rule 3 confirmed).
- Windows: `windows-scenarios-final.txt` (the same four, 4/4 green at the final scenario state), `windows-mut-a.txt` (m2870, m2871 killed; the FIRST m2872, `carried.push(m, m)`, survived the first scenario and is re-registered as m2878 in the fix round below, see gaps-round4.tsv), `windows-mut-b.txt` (m2873 and the replacement m2872 killed), `windows-mut-c.txt` (m2874-m2876 killed, m2877 not killed by assertion before the scenario's wait stopped throwing), `windows-mut-d.txt` (m2877 killed by assertion), `windows-mut-e.txt` (m2874-m2876 again after the scenario's wait change). The `windows-r6-*.txt` files are the first single-scenario runs.

## Fix round (review RPR fb5b534e)

Code commit `98e1f91e`. Mutants m2870-m2878 (m2879-m2899 free). The scenario `b1-pty-r6-recycle.mjs` now also holds one human composer line (`POST /api/sessions/:id/input`, a non-durable entry) behind the busy manager and asserts it reaches the successor once and whole: that is TS L117 (the flushed-entry loop). The worker report (a durable record, re-minted from the durable records) is an extra check, killed by m2872. The first m2872 (`carried.push(m);` to `carried.push(m, m);`) is re-registered as m2878 and killed by the composer check; the earlier "equivalent, dropped" row in gaps-round4.tsv is replaced. The retired-manager check now waits for the retired engine to exit before it reads, is labelled as killed by no mutant, and "never" is gone from its label (the scenario id keeps the word as a stable key).

`b1-pty-r6-fake.mjs` runs the fixture on pipes, where `RAW` is false on both platforms. It therefore pins the fixture's own `!RAW` hold, not the win32 raw-mode branch the daemon's ConPTY path takes, and it feeds a POSIX chunk split the canonical pty cannot produce below MAX_CANON. The scenario header and the `fake-claude.mjs` comment say so.

Linux leg: a `git archive` of `98e1f91e` extracted fresh in WSL Ubuntu-22.04 (`core.autocrlf=false`, `core.eol=lf`, `git add -f .`, `pnpm install --frozen-lockfile` and `pnpm build` both exit 0). `git write-tree` of the extract and `git rev-parse 98e1f91e^{tree}` are both 82661ce7bf9c4684b63c40483ddea17a96b3c454.

- `linux-fix-scen.txt`: the three round 6 scenarios, 3/3 green. `linux-fix-mut.txt`: m2870, m2871, m2872, m2878 each killed (rule 3 confirmed, 4/4).
- Windows: `windows-fix-recycle.txt` (the recycle scenario, green, run before a description-only text edit; the rule-3 unmutated runs inside `windows-fix-mut.txt` ran the final text), `windows-fix-mut.txt` (m2870, m2871, m2872, m2878 killed 4/4), `windows-fix-other.txt` (the fake and escalation scenarios, 2/2 green). Every run, mutant runs included, started after Windows free memory read at least 2621440 KB.

Not run: a full judge pass, `run_gate`. Windows mutant runs started while free memory was 1.88 GB for `windows-mut-a.txt`, below the 2.62 GB bar (the loop was not applied to that one run); every later run waited for the bar.
