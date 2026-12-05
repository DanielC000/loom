# MCP B1 round 9 runs (card 58719103)

Tip run: commit 8335ab91 (`git log` subject "test(daemon): map MCP B1 round 9 orphan-wake row ..."). This directory is the only change after it.

- `windows-scenarios.txt`: the two delivery scenarios, the busy-manager scenario and the mismatch scenario, 4/4 green, 43 checks (Windows).
- `wsl-scenarios.txt`: the same four, 4/4 green, 43 checks (WSL Ubuntu-22.04).
- `windows-m2940.txt` (gated on free RAM, 455 s), `windows-m2941.txt`, `windows-m2942.txt`: killed, rule-3 confirmed. m2941 and m2942 ran at the tip before the scenario's description-only edit and before the commit; the Windows scenarios file above is at the tip. `wsl-mutants.txt`: m2940-m2942 killed, rule-3 confirmed.
- WSL tree: `git archive` (core.eol=lf) of 8335ab91 extracted into a fresh directory, `git add -f .`, `pnpm install --frozen-lockfile && pnpm build` exit 0. It is the committed tip's tree, not a hash-compared one.
- m2941/m2942 on Windows ran without the free-RAM loop before the first run; the m2940 run in `windows-m2940.txt` and all later runs were gated.
