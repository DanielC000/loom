# Review counter-probes, round 17 (card df9ab64d, RPR seed 584-b)

Box leg on judgebox at tip f83038955 (tree 90eddcd6), run through `gated-run --remote judgebox` (`box-rpr.txt`) and collected with `collect.mjs --remote judgebox`. Box free disk before the leg: 178042948 KB. The run folder was removed by `ssh-run.mjs` (0 `r-90eddcd6*` folders left).

| Mutant | Edit | Result |
| --- | --- | --- |
| m00 | control, on the union of the two filters | green |
| m8560 | m8493's exact edit (`if (!guard.acquired) {` to `if (true) {`), filter: the symlinked-ancestor scenario alone | killed, rule-3 confirmed, by `(3) once the guard is released, start --detach through the link is no longer refused` (got `[[false,true],[]]`) |
| m8561 | the identity clear also clears every claimant still referencing the kept latch (the widening 189ea483 forbids) | killed, rule-3 confirmed, by `(2) A is no longer listed and O is held` (got `[null,null]`); check `(1)` stayed green |

m8562-m8569 are released, unused. The 8.3 leg of m8493 is win32-only and was not probed.
