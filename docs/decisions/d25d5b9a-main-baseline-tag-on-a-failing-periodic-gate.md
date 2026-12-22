# d25d5b9a — a failing periodic/owed merge gate carries an advisory main-baseline tag

A failing owed/periodic solo merge gate (cadence `interval`/`never`, a real gate that ran) is tagged
`pre-existing-on-main`, `introduced-by-branch` or `unknown`. The tag rides the `[loom:merge-rejected]` text
(a `[loom:main-baseline]` line), `gate_status(opId).gateDetail.mainBaseline` and the `merge_rejected`
event detail (what `gate_history` reads). It is advisory: it never changes pass/fail, `gateOwed` or the
interval counter. Classifier: `orchestration/main-baseline.ts`.

## How it decides (recorded verdicts only; no re-run on main HEAD)

Inputs are the merge-gate ring (`MergeGateState.recent`), each entry's settled op row (coverage) and its
run-summary `failedNames`. Newest first, the first verdict at an ancestor of (or equal to) this gate's main
base that bears on ALL the failing files decides:

- a full-suite gateCommand PASS that covers them: `introduced-by-branch` only when that pass is at main's
  EXACT current sha; otherwise `unknown` (see the deviation below);
- a FAILED gate of a DIFFERENT branch naming all of them: `pre-existing-on-main`;
- anything else, including unidentified failing files: `unknown`.

Coverage: a non-reduced full pass covers every file. Reduced, targeted, skipped, landing-check,
dist-importer and remote-host rows cover nothing. On a pass that needed a retry (`retriedFile`), the
retried files are NOT covered, so a later failure of one of them is `unknown` (they are the flaky-under-load
files).

## What `pre-existing-on-main` does and does not prove

No gate ever runs on main alone. Every recorded red ran on some branch unioned with main. So the evidence is
"a DIFFERENT branch's gate, at a main base that is an ancestor of this merge-base, failed the same file(s)",
and the evidence line says exactly that. The earlier red must come from a different branch (a red with no
recorded branch, such as a batch red, never counts).

## Deviation from the first plan

`introduced-by-branch` requires the covering pass to be at main's exact current sha, not merely an ancestor
of it. With an interval cadence a periodic gate normally fails after several UNGATED landings, which have no
verdict; a pass N landings back says nothing about them, so attributing the red to the branch would be a
guess. That case is `unknown`.

## Do not

- Do not re-run the gate on main HEAD to classify; read recorded verdicts. A re-run is a full gate lane.
- Do not read a `pass` that never ran the file (reduced, targeted, retried, ungated) as proof it passed.
- Do not count the failing gate's own op, or a red from the same branch, as a baseline.
- Do not let the tag feed anything that decides: it is a note, never an input to a verdict, `gateOwed` or the counter.
- Do not fabricate a verdict when the failing files are unknown; that is `unknown`.
- Not covered: batch (`merge_batch`) reds are untagged today; the ring holds only the last few periodic outcomes.
