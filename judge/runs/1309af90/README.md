# Line-break checks on Windows (card 1309af90)

Retest of the judge checks that blamed Windows ConPTY for dropping line breaks, now that the fake engine reads stdin raw on win32 (2eaddf4f). Code commit: 9ca9bc14.

Measured on Windows with the normalisation switched off:
- The five `contract-*-text` scenarios and both `contract-responses-orchestration` scenarios pass whole against the goldens recorded on WSL Ubuntu. No golden changed.
- The idle scenarios passed on Windows with the notices cut at the next `[loom:` tag and no line-break fold. A count of 20 manager drains with no `[loom:prompt-mismatch]` notice and 9 multi-notice turns that kept their line breaks was stated here without a recorded output, so it is withdrawn; card b8a7402c replaced it with assertions (`lib/drain.mjs`, the merge-warning checks in `b1-mcp-r6-companion.mjs`).
- Removed: `foldLineBreaksOnWin32`, `winDrop` and the Windows length tripwire in `lib/golden.mjs`, `lib/contract.mjs`, `lib/runner.mjs` and `scenarios/contract-texts.mjs`; `lib/prompt-notice.mjs` and its selftest (nothing raises the notice they read); `flat()` in `b1-pty-r5-context.mjs`.
- Kept: the idle helpers cut each notice at the next `[loom:` tag. A turn can carry several notices on every platform, so that is not a Windows workaround; only their comments changed.
- Not measured: whether a POSIX pty drops the first two characters of a tag. The `withTag` tail-match in `b1-pty-r5-context.mjs` is untouched.

Mutants (ids m2820-m2821), both differ from the golden by line breaks only, both killed by assertion with rule 3 confirmed on both legs:
- m2820 in `mutants/contract-mutants.mjs`: the kickoff separator loses its blank lines; killed by `contract-worker-kickoff-full-text`, golden `kickoff`. On the old Windows fold this passed.
- m2821 in `mutants/pty-r5-mutants.mjs`: the interrupt text shares its tag's line; killed by the interrupt-floor scenario's own-line check.
- `windows-mutants-report.json` and `linux-mutants-report.json` carry `judgeDirty: false`; the Linux one is judgeSha 7e5b78b4, the init commit of the clone below. The control was not run (`--only`).

Linux tree: a `git archive` of 9ca9bc14 (`core.autocrlf=false`, `core.eol=lf`) extracted into a new directory, committed there with `git add -f .` as 7e5b78b4, `pnpm install --frozen-lockfile` and `pnpm build` (both exit 0). Its tree hash f61c834bb4d3de436f363b3698bc78c9b1ca5bcb equals `git rev-parse 9ca9bc14^{tree}` on the Windows side.

Linux scenario runs (`linux-w1`..`w4`), all exit 0: contract text and responses 7/7; the pty context, idle-note and gate-wake group 9/9, of which the emergency-floor scenario is PARTIAL by its one existing POSIX skip (the composer-clear witness), so it is not counted as a full Linux pass; idle scenarios 18/18 and 5/5. The Windows scenario logs (`windows-*-scenarios.txt`) ran on the same content before the commit, with `judge/lib/idle.mjs` since repaired from bare LF to its CRLF policy and the mutant files added; they are not clean-tip evidence. The Windows mutant run is.

Not run: a full judge pass, `run_gate`.
