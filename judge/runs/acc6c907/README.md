Card acc6c907 (the Rust `POST /api/orchestration/kill`): the box legs, one row per log in this folder.
Every log is a judgebox run through box.sh and legs.sh (git archive of the named commit, --locked, scrubbed by gated-run); EXIT= is the leg's last line.

Code tips: 548b247 (route, fan-out, tests, record), f6c0c55 (rustfmt wrapping fix), 7f01b3c8 (the hard-stop Ctrl-C assertion, box scripts, mutant patches). Final legs are at 7f01b3c8; later commits only add logs and docs.

leg                       commit    EXIT  note
fmt-548b247.txt           548b247   1     RED: two kill_all test statements wrapped differently from rustfmt (fixed by f6c0c55, a new commit)
fmt-f6c0c55.txt           f6c0c55   0
clippy-f6c0c55.txt        f6c0c55   0
test-f6c0c55.txt          f6c0c55   0     cargo test --workspace, LOOM_TEST_NO_SKIP=1
fmt-7f01b3c.txt           7f01b3c   0
clippy-7f01b3c.txt        7f01b3c   0     cargo clippy --workspace --all-targets -- -D warnings
xtask-7f01b3c.txt         7f01b3c   0     cargo xtask ci
test-7f01b3c.txt          7f01b3c   0     cargo test --workspace, LOOM_TEST_NO_SKIP=1; 64 `test result: ok` blocks, no FAILED; the three resume::tests::kill_all tests are listed ok (the control for every mutant)

Mutants (7f01b3c, each patch in mutants/, applied on the box tree, the named tests run, the tree restored: GIT-DIFF-LINES=0 after each). A kill is a test that ran and FAILED, with the assertion text shown.

mutant                                 killed by (assertion text)
m1-pause-after-the-stop                orchestration_routes::tests::the_kill_latches_the_global_pause_...  "the pause was not yet latched when the workers were stopped" left [false] right [true]
m2-a-failed-retirement-ends-the-walk   resume::tests::kill_all::a_failed_retirement_...  "the workers listed after the failed retirement, and the parked one, are still retired" left ["w1"]
m3-a-manager-is-a-worker               loom-store session_lists::tests::the_worker_scan_...  "the worker scan must hold exactly the unarchived workers" left ["exited","live","mgr"]
m4-a-parked-worker-is-not-retired      kill_all::the_kill_stops_and_counts_... "live and parked workers are retired; an exited unparked one is left alone" and kill_all::a_failed_retirement_...
m5-the-count-includes-parked-workers   kill_all::the_kill_stops_and_counts_... "the count is the live workers" left 3 right 2, and a_failed_retirement_... "a failed retirement does not change the count" left 4 right 3
m6-the-route-is-registered-public      the_kill_needs_the_loopback_secret_...: FAILED, but it panics in the gateway builder's own assertion (tier.rs:174, decision 9ccedbee) before the 401/403 assertions run. The kill is the builder's refusal, reached through the refusal test; that test's own 401/403 assertions are not shown red.
m7-the-answer-key-is-renamed           the_kill_latches_the_global_pause_... left (200, {"killed":3}) right (200, {"stopped":3})
m8-a-failed-stop-ends-the-walk         kill_all::a_failed_stop_... "a worker after the failed one is still stopped" left ["w1","w2"]
m9-the-route-latches-a-manager-scope   the_kill_latches_the_global_pause_... "the pause was not yet latched when the workers were stopped" (is_globally_paused false)
m10-the-stop-is-graceful               kill_all::the_kill_stops_and_counts_... panicked in the test's wait: "never happened: both live workers were killed" (stop.rs:19)

Logs: mutant-m1.txt, mutant-m2-rerun.txt, mutant-m3.txt ... mutant-m10.txt. mutant-m2.txt is the INCOMPLETE first M2 run: the batch was reaped by Claude Code under host memory pressure and the file holds only the RAM-gate line. It is kept as that record.

Box residue after the reap (checked in the round's own dir ~/loom-judge/r-acc6c907-r3/tree before the rerun): YES. `git diff --stat` showed crates/loom/src/session_stop.rs, 1 insertion: the M2 patch was still applied. `git checkout -- .` there gave diff-lines=0 and tree-hash-1 83feed4d... / tree-hash-2 14aa3461..., equal to the TREE BEFORE hashes of mutant-m1.txt. No process of that round was left running.

Not run: the judge scenarios orchestration-pause-resume-kill and worker-kill-route-retires-a-parked-worker-... against the Rust binary. They are P8-7 scenarios (they mount the orchestration MCP and spawn workers, which Rust does not have yet): a named gap.

Windows: windows-cargo-request.json (6 expectTests, packages loom and loom-gateway, validated with judge/ci/request.mjs validateRequest and checked that each test is selected by a filter and is a real fn). The Lead pushes it; no Windows result exists yet.

ROUND 2 (review fixes; code tip 0c3d483). The round-1 logs above are of the round-1 source (`kill_workers_with` took a stop closure, stops first); m5 and m8 of
round 1 are retired with that source (the stop seam is gone: the stop cannot fail). Every log named `*-r2-*` is a judgebox run (round dir r4) at 0c3d483,
foreground, one leg at a time, EXIT= last line.

leg                                   EXIT  note
fmt-r2-0c3d483.txt                    0
clippy-r2-0c3d483.txt                 0     cargo clippy --workspace --all-targets -- -D warnings
xtask-r2-0c3d483.txt                  0     cargo xtask ci
test-r2-0c3d483.txt                   0     cargo test --workspace, LOOM_TEST_NO_SKIP=1; 64 `test result: ok` blocks, no FAILED
tests-loom-kill-r2-0c3d483.txt        0     the 4 resume::tests::kill_all tests ok
tests-gateway-kill-r2-0c3d483.txt     0     orchestration_routes: 13 ok, including the 5 kill tests

Mutants at 0c3d483 (patches in mutants/, tree restored after each: GIT-DIFF-LINES=0). Logs mutant-r2-*.txt; each shows the named test FAILED with its assertion text.

mutant                                       killed by
m1-pause-after-the-stop                      the_kill_latches_the_global_pause_...  "the pause was not yet latched when the workers were stopped"
m2-a-failed-retirement-ends-the-walk         a_failed_retirement_is_logged_the_worker_is_still_stopped_...  timeline stops at "retire:w2:err"
m3-a-manager-is-a-worker                     loom-store the_worker_scan_...  "the worker scan must hold exactly the unarchived workers"
m4-a-parked-worker-is-not-retired            kill_all selection, a_failed_retirement_..., a_failed_park_check_... (three tests)
m5-the-count-includes-non-live-workers       "the count is the live workers" left 4 right 2; "a failed park check must not fail the kill, and the count is still the live workers"
m6-the-route-is-registered-public            the gateway builder's own assertion (tier.rs:174) before the test's 401/403 assertions run, as in round 1: an indirect kill
m7-the-answer-key-is-renamed                 the_kill_latches_... left {"killed":3} right {"stopped":3}
m9-the-route-latches-a-manager-scope         the_kill_latches_... "the pause was not yet latched when the workers were stopped"
m10-the-stop-is-graceful                     kill_all selection: "never happened: both live workers were killed"
m11-a-failed-retirement-skips-the-stop       a_failed_retirement_is_logged_the_worker_is_still_stopped_...  timeline lacks "stop:w2"
m12-the-stop-is-requested-before-the-retirement   a_live_worker_is_retired_before_its_stop_is_requested  "a wake that fires after a stop must find the retirement already filed..."
m13-a-failed-park-check-aborts-the-walk      a_failed_park_check_is_logged_...  "a failed park check must not fail the kill ..." left None right Some(2)
m14-a-refused-body-still-pauses              a_kill_with_a_body_the_reference_refuses_...  "a refused body paused nothing"
m15-the-body-is-never-checked                a_kill_with_a_body_the_reference_refuses_...  body "{not json": {"stopped":1} left 200 right 400
m16-no-session-layer-answers-an-empty-kill   a_gateway_with_no_session_layer_...  "a kill that cannot stop anything must not answer a success" left 200 right 500

The first m14 attempt did not apply (git apply: a hunk with fewer trailing than leading context); its log was overwritten by the rerun with the corrected patch. Windows r2: windows-cargo-request-r2.json (tag acc6c907-cargo-2, 9 expectTests, validated as above).

WINDOWS RESULTS (hosted runs, collected with judge/ci/collect.mjs --snapshot, scrubbed):
- windows-r2/ is the CERTIFYING run: run 49745554051, snapshot 0c67b29b0e2240945906859ee0e8e897bc0c5fcf (a merge of rust-port 3a26391b3 and tip 29d0a942). windows-cargo and linux-cargo both EXIT=0, 9 passed, 0 failed, 0 ignored.
- windows-r1/ covers the ROUND-1 code only: run 49740062454, snapshot 9e6b0778510382701257a98bce4e3efc68cc2223. Both jobs EXIT=0, 6 passed, 0 failed. It is not evidence for the round-2 fixes.
