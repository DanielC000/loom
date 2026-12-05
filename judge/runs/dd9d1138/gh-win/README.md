# Windows leg of the family B1 mutants (card dd9d1138)

GitHub run 47425569551, snapshot b70027d8c0369dad28aa07a5fe7574958d0af04c of branch commit dc43b6113e09998b5609d4b1377a942ae70e5c7c, 13/13 jobs, mode mutants, tag dd9d1138-win.
Downloaded with `gh -R DanielC000/loom run download 47425569551` and collected with `node judge/ci/collect.mjs <dl> <col> --snapshot b70027d8c0369dad28aa07a5fe7574958d0af04c` (both in a scratch directory).
The files are copied byte-for-byte (sha256 compared source against copy, 53 files identical). Each artifact directory `judge-windows-<id>` is stored here as `<mNumber>/`, the shortened name keeping every path under 200 characters.
`SUMMARY.txt` is the collector's own: complete=yes, coverage PARTIAL (the listed mutants only).

Result: the control m00 is green (`0/0 mutants killed ... control green`) and the 12 mutants are each killed, rule-3 confirmed (`1/1 mutants killed (rule-3 confirmed)`).

| directory | mutant id |
|---|---|
| m00 | m00-control-identity |
| m1587 | m1587-inbox-pull-leaves-the-queue-in-place |
| m1588 | m1588-inbox-pull-reverses-the-queue |
| m302 | m302-orchestration-input-schema-property-renamed |
| m319 | m319-worker-surface-description-changed |
| m325 | m325-only-the-managers-tasks-list-differs |
| m364 | m364-manager-daemon-restart-description-changed |
| m366 | m366-linked-manager-peer-list-description-changed |
| m4310 | m4310-worker-park-me-and-job-tools-are-not-registered |
| m4311 | m4311-worker-park-me-and-job-tools-are-not-registered-inbox-pull |
| m4312 | m4312-manager-park-unpark-resume-tools-are-not-registered |
| m4313 | m4313-platform-host-list-tool-is-not-registered |
| m505 | m505-seq-any-hostname-counts-as-loopback |
