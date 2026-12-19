# Windows leg of the family B2 mutants (card b7a9b32b)

GitHub run 47431356560, snapshot 47c4a6d0e97d20b800a6a2b424a77caef1a09488 of branch commit 6369d782f714168af97e06ea76d934795e791b43, 14/14 jobs, mode mutants, tag b7a9b32b-win.
Downloaded with `gh -R DanielC000/loom run download 47431356560` and collected with `node judge/ci/collect.mjs <dl> <col> --snapshot 47c4a6d0e97d20b800a6a2b424a77caef1a09488` (both in a scratch directory; complete=yes, coverage PARTIAL: the listed mutants only).
The files are copied byte-for-byte (sha256 compared source against copy, 57 files, 0 mismatches, longest path 182 characters). Each artifact directory `judge-windows-<id>` is stored here as `<mNumber>/`.

Result: the control m00 is green and the 13 mutants are each killed, rule-3 confirmed.

This run is of 6369d782f, BEFORE the round-2 checks (exact key sets, the connection-gained check, the all-host-tools sweep, m4386-m4388). Windows does not cover those: a named gap, the Lead's next GitHub run.

| directory | mutant id |
|---|---|
| m00 | m00-control-identity |
| m111 | m111-platform-adopt-tool-renamed |
| m1540 | m1540-daemon-restart-registered-without-dev-mode |
| m1541 | m1541-another-lead-tool-hidden-without-dev-mode |
| m207 | m207-connection-secret-stored-in-plaintext |
| m228 | m228-a-tool-description-grants-a-connection-capability |
| m303 | m303-platform-tool-description-changed |
| m365 | m365-platform-daemon-restart-description-changed |
| m4380 | m4380-lead-host-tools-absent-from-the-non-dev-tool-list |
| m4381 | m4381-lead-host-tools-absent-from-the-dev-tool-list |
| m4382 | m4382-lead-host-tools-absent-from-the-tool-names |
| m4383 | m4383-lead-host-tools-absent-from-the-end-user-surface |
| m4384 | m4384-host-doctor-registered-on-the-manager-and-worker-surface |
| m4385 | m4385-host-create-schema-is-not-strict |
