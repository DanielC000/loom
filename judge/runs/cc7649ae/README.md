# Evidence index, card cc7649ae (P8-2 5B: project create and PATCH)

All logs are scrubbed by `judge/tools/gated-run.mjs` (box legs) or `judge/ci/collect.mjs` (Windows runs), and were sweep-checked with a NUL-stripped, lowercased `grep -F` for the owner's names, with a positive control, before each commit. The only hit is the public GitHub repository name in the two Windows provenance files.
Box legs run on judgebox through `box.sh` and `legs.sh` (source = `git archive` of the named sha; every log prints the archive's own commit id). Linux (judgebox) and Windows (GitHub runner) are the two platforms run; the Windows run was of an earlier tip (see below).

## Current evidence, fix round (round g2, sha `5baa9f737f20e928150dcd670432a4a7ea128b10`, logs in `r3/`)

| Leg | Log | Result |
| --- | --- | --- |
| fmt | `r3/leg-fmt-final.txt` | EXIT=0 |
| clippy `-D warnings` | `r3/leg-clippy-final.txt` | EXIT=0 |
| `cargo test --workspace` | `r3/leg-test-final.txt` | EXIT=0, 1151 passed, 0 failed |
| `cargo xtask check` | `r3/leg-xtask-final.txt` | EXIT=0 |
| crate-local mutants m120-m123 (`mutants-5bc.json`) | `r3/leg-mutants5c-final.txt` | 4/4 KILLED (archived projects are foreign; trailing-separator home; overlapping path segment; empty-name nudge) |
| scenario-level m5118, m5136 on the tilde scenario (`mutants-scenarios-tilde.json`) | `r3/leg-mutantstilde-final.txt` | 2/2 KILLED |
| slice compare (reference TS vs Rust, 94 rows) | `r3/leg-slice-final.txt` | all equal; the perturbed-body control exits 1. New rows: an archived project's repo and vault are foreign at POST and PATCH (400 on both) |
| judge, 33 candidate scenarios, target rust | `r3/leg-judge-final.txt` | 20/33 pass, 236 checks. The 13 failures are the same ones as before, each blocked by a route another card owns |

`r3/leg-*-wip1.txt` are the first fmt, clippy and test runs of this round at sha `2e988b67e8f368391e07c5528a481e0bb243f714` (same crates; the later commit only adds records).

## Earlier evidence, still current for what it covers

- `r1/ba/leg-mutants.txt`: crate-local mutants m01-m79 at `44258ecec`, 79/79 KILLED. The find-string of every `mutants.json` entry is still unique in the tip's source (checked by a read-only script at the g2 commit), so the kill stays attributable to the same code shapes.
- `r2/leg-mutants5b-final.txt`: crate-local mutants m80-m119 (`mutants-5bb.json`) at `e146e9957`, 40/40 KILLED, m85 killed by `a_vault_only_project_may_be_a_git_repository_itself`. The files these mutants touch are unchanged by the fix round except `project_write_routes.rs` (`foreign_for` only).
- `r2/leg-*-final.txt`: the full legs at `e146e9957`, superseded by the g2 legs above for the same commands.
- `r2/leg-mutants-scenarios-wip2.txt`: the scenario-level run of m5115-m5139 (`mutants-scenarios.json`) at `2705740a2`. The `-wip2` suffix is an artefact of the round it was written in, not a sign of an unfinished run: it is a complete run (25 mutants, control 9/9), kept under its name because the log is never edited. 12 KILLED, 13 SURVIVED.
- `r2/leg-mutants-scenarios-ABORTED-reaped.txt`: a run killed by host-memory pressure before any result. ABORTED, never cited.
- Other `r1/` and `r2/leg-*-wip*.txt` logs are intermediate runs at earlier shas, kept as history.

## The scenario-level survivors

Of the 13 survivors of the first run, m5118 and m5136 are killed by `rest-project-paths-expand-a-leading-tilde-against-the-daemons-home` (b1-rest-r3-bounds.mjs), which already passes at P8-2 and was not in the first spec; `port-steps.json` is deliberately not re-stepped. The other 11 stay as "recorded after a try" rows in `judge/traceability/gaps-round4.tsv`, each naming its killed crate-local twin. The reason they survive is that no scenario reaches the refusal or branch each mutant changes (not an exhaustive search of the corpus); nothing here claims those scenarios protect those behaviours.

## Must-pass scenarios

Linux: all 20 pass in `r3/leg-judge-final.txt`: `project-rename-archive-restore`, `project-links-lifecycle`, `project-purge-archived-only-and-confirmed`, `db-legacy-usage-samples-task-id-column-and-index`, `db-legacy-projects-columns-migrate-in-place`, `db-deleting-a-project-takes-its-mainline-ledger-and-trust-keys`, `db-mainline-ledger-worker-branch-column-and-index-arrive-with-the-migration`, `db-binding-a-project-pins-its-repo-and-deleting-it-retires-the-pin`, `db-backup-c-a-backup-directory-that-cannot-be-made-does-not-stop-the-daemon`, `db-rebinding-a-repo-path-purges-only-that-repos-ledger-rows`, `rest-repos-registry-refuses-a-new-twelve-hex-key-and-keeps-a-stored-one`, `rest-platform-config-validates-the-remote-access-block-and-no-project-config-can-set-it`, `rest-project-config-bounds-every-orchestration-and-memory-number`, `rest-web-shell-is-served-with-an-spa-fallback-and-api-misses-stay-json`, `rest-daemon-without-a-web-dist-still-serves-its-api`, `rest-project-patch-edits-the-vault-path-and-refuses-a-vault-only-unbind-a-blank-name-and-a-non-string`, `rest-project-create-validation`, `rest-project-lifecycle`, `rest-project-config-override`, `rest-project-paths-expand-a-leading-tilde-against-the-daemons-home`.
17 of the 19 older ones create projects with POST (the two `rest-web-shell…`/`rest-daemon-without-a-web-dist…` ones do not); 5 of them use PATCH. The tilde scenario uses POST, PATCH and GET.

The 13 failures are blocked by routes other cards own: `setup-home-templates-and-init`, `released-skills-views`, the four `db-*-home-marker` / `db-setup-home-*` scenarios, `rest-sessionenv-is-masked-on-the-platform-and-setup-home-reads`, `rest-project-create-validates-config-and-normalises-what-it-stores`, `rest-project-repos-registry-round-trips-and-refuses-bad-entries-on-create-update-and-init` (setup home and project-init), and `rest-agent-create-refuses-colliding-and-reserved-names-and-writes-nothing`, `rest-agent-create-and-rename-leave-a-legacy-same-slug-pair-usable`, `rest-agent-rename-checks-names-and-keeps-built-in-agents-pinned`, `rest-agent-crud` (agents).

## Windows (GitHub runner, Lead merge object `ee51fd5de` = rust-port `dcec65d60` + `5119eba04`)

Collected with `judge/ci/collect.mjs`; both ran the PRE-fix-round code, so a run of the final tip is still owed.
- `win-cargo/` (run 47567641389): loom-gateway lib 402 passed, 2 failed (`fleet::tests::a_frame_over_the_payload_ceiling_ends_the_connection`, `token_sockets::tests::a_rotation_in_the_same_millisecond_as_the_verified_one_is_still_seen`: the known mainline reds of card `c605b94c`, not this card's); both Windows-only expectTests ran.
- `win-scenarios/` (run 47567641242): the 19 must-pass ids, 19/19 green on Windows.
Named Windows gaps that stay: the `trusted_toplevel` junction and case-fold stop, and RealProbe's 15 s timeout and `GIT_DIR` scrub.
