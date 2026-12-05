# MCP B1 round 10 runs (card 58719103)

Tip run of the first batch: commit d739161e (`git log` subject "test(daemon): map MCP B1 round 10 notify-lead row and fix the refusal-repeat mutant ..."). The first batch's evidence (`windows-scenarios.txt`, `wsl-scenarios.txt`, `windows-mutants/`, `windows-mutants-rerun/`, `windows-mutants-m2963-fixed/`, `wsl-mutants/`, `wsl-mutants-2/`) ran against that tree; what changed after it is listed under "Review fix round" below (the busy-manager scenario's check, the memory-expiry scenario's check, the m3094 mutant and the row notes).

Rows (6, all pinned in part, `b1-mcp-round10.tsv`): project-memory-expiry, directive-status, end-me, worker-report-refusal-preview, question-answer-nudge-purge, notify-lead. Mutants m2943-m2945, m2947-m2969 (m2946 is a recorded survivor, see below).

- `windows-scenarios.txt`: the 8 new scenarios (3 memory-expiry, directive, end-me, refusal, answer-nudge, notify-lead) and the three delivery scenarios of round 8/9, 11/11 green, 129 checks (Windows, after the free-RAM loop).
- `wsl-scenarios.txt`: the same 11, 11/11 green, 129 checks (WSL Ubuntu-22.04).
- `windows-mutants/`: m2943-m2966, one lane, free-RAM loop before each. All killed (rule-3 confirmed) except m2946 (survived, below) and m2963 (UNCONFIRMED, below). Its `summary.txt` is the first batch.
- `windows-mutants-rerun/`: m2963, m2959-m2962, m2964, m2967-m2969 re-run after the refusal scenario's sleep was lengthened to 120 s (the sleep was a guess at the cause of m2963's flake, which it was not). m2959-m2962, m2964 and m2967-m2969 killed (rule-3 confirmed). m2967 is the two-layer kickoff mutant that pins what m2946 does not. m2963 UNCONFIRMED again.
- `windows-mutants-m2963-fixed/`: m2963's real cause was the mutant, not the scenario: its edit left the original `priorMsgIds.every(...)` clause in place, so whether the mutant worded a changed set as "again" depended on how random message ids sort (killed on some runs, surviving on others). The mutant now replaces the whole `isRepeat` expression; killed (rule-3 confirmed).
- `wsl-mutants/`: m2943-m2945 and m2947-m2964 (m2946 not in the list), all killed (rule-3 confirmed) on WSL. Claude Code stopped that WSL run for low host memory after m2964.
- `wsl-mutants-2/`: m2965-m2969 run on WSL afterwards, the manager having asked for it; all five killed (rule-3 confirmed), in the same WSL tree as above.
- WSL tree (all of the above WSL runs): `git archive` (core.eol=lf) of d739161e extracted into a fresh directory, `git add -f .`, `pnpm install --frozen-lockfile && pnpm build` exit 0. It is the committed tip's tree, not a hash-compared one.

## Survivor

m2946 (the pinned kickoff SQL read stops excluding an expired note) SURVIVED one run on Windows (`windows-mutants/m2946.txt`). Recorded with its exact text and the reason in `judge/traceability/gaps-round4.tsv` ("recorded after a try"), not in `mutants.mjs`: the digest composer filters expired notes again itself, so at the black box the SQL filter is redundant. m2967 removes both layers and is killed (rule-3 confirmed) on Windows, so the behaviour is pinned.

## Items from the round 9 triage

- Item 1: `(2) the queued report reaches the manager only after its sleeping turn has ended` now reads the manager's boot events and asserts the report prompt comes after `sleep-end`; no mutant was made for it in the first batch. That check read the engine's `prompt` event, which is logged at turn start and so always follows `sleep-end`; the review fix round below moves it to `stdin-raw` and adds m3094 as its mutant.
- Item 2: `nudgesOf =(` spacing fixed; the round 9 README now says "the two delivery scenarios, the busy-manager scenario and the mismatch scenario".
- Carried items not done: dangling-placeholder lineage after a manager recycle, the fake channel adapter for companion rows, the parked-and-busy report (L122-126), the unconfirmed-delivery give-up, worker-mismatch-pasted-content-wrap-replay-signal, m2675, the watcher-tick lines.

## Review fix round (RPR 6190f727)

- The busy-manager ordering check (`b1-mcp-r8-delivery.mjs`, "(2) the queued report's bytes reach the manager's terminal only after its sleeping turn has ended") now reads the fake engine's `stdin-raw` events, logged when bytes arrive, not the `prompt` event, which the engine logs inside its serialized turn chain and so always after `sleep-end`. m3094 (`pty/host.js`, the held report is also written into the busy manager's terminal at once) is the check's mutant: killed (rule-3 confirmed) on Windows (`windows-mutants-fix/`) and WSL (`wsl-fix/m3094.txt`) by that check.
- `windows-fix-scenarios.txt` and `wsl-fix/wsl-fix-scenarios.txt`: the two changed scenarios (the busy-manager one and the memory-expiry write rules), 2/2 green, 21 checks, on each platform. The WSL tree for this leg is a `git archive` of d6a984e7. The memory-expiry mutants and the round 9 busy-manager mutants (m2941) were not re-run: their killing checks did not change.
- The project-memory-expiry row moves L154 to Not asserted with m2946 as the reason; the gaps record for m2946 states that m2967 ran and is killed; the row note names m2967 once; the memory-expiry scenario's "no expiryStatus" check now also requires no `error` and the written key.
