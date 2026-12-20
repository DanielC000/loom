# 091be55d — `worktree add`'s bound scales with the repo's tracked-file count

## Narrative

`worker_spawn` on a large registered repo (43,895 tracked files) failed four times in one day with `git worktree add exceeded 60000ms (git child killed)`. The 60s bound (`@decision f2c976ea`) was measured on a ~4k-file repo; the checkout cost is per-file, so a fixed bound does not hold across repo sizes.

Measured on the owner's Windows host (`git worktree add --detach <path> HEAD`, 43,895 tracked files, each worktree removed afterwards):

| Scenario | n | min | median | max |
|---|---|---|---|---|
| One add at a time | 5 | 40.8s | 44.0s | 45.1s |
| Two adds started simultaneously | 10 | 43.2s | 48.6s | 62.3s |

Two of the ten parallel samples exceeded 60s. The primary repo has 5,611 tracked files (~7.8x fewer). The dominant factor is the per-file checkout (~1 ms/file, ~1k files/s on NTFS, Defender share not isolated); parallel contention adds 0-40%.

## Decision

`bound = clamp(60s, 30s + N × 3ms, 600s)` with `N` = tracked-file count of the canonical repo's index (`git ls-files -z`, NUL count, through the same bounded canonical runner and ref-op ceiling as `prune`/`branch --list`). A repo of ~10k files or fewer keeps the 60s floor, so the primary repo is unchanged; a 43.9k-file repo gets ~162s (~2.6x its loaded max), and a genuinely wedged add is still killed in under 3 minutes. If the count fails or times out, the 60s floor applies and one log line (no path) is written. The test seam `addWorktreeTimeoutMs` still overrides everything and skips the count.

A timed-out add is unchanged: the child tree is killed and the locked admin entry is recovered inside the same canonical lock (`@decision 1a858805`).

## Do not

- Do not add an agent-writable knob for this bound. A per-repo override, if a host ever needs one, must be a HUMAN-only config key (same trust class as `gateCommand`).
- Do not raise the 3 ms/file constant toward 8 ms: the add holds the canonical index lock, so every queued merge/vault-commit waits behind it, and a bound near 6 minutes makes a wedge slow to detect.
- Do not make a count failure fatal to the cut; it must fall back to the 60s floor.
- Do not lower the floor or ceiling without re-measuring on a large repo.
