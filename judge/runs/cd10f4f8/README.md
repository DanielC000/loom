# cd10f4f8: the a6-shaped mutants request keeps a scoped identity control

Host: Windows, node only (no cargo, no judge run).

- `selftest-green-head.txt`: `node judge/ci/selftest.mjs` on HEAD, exit 0, includes the four new a6 checks.
- `old-planner-a6-m00.txt`: b5c0df642's own `request.mjs`, unmodified, planning the a6 request (m4171 to m4192 plus m4199): its `m00-control-identity` carries no `controlFilter`, so it runs the whole judge.
- `selftest-red-unscoped-control.txt`: the log as `node judge/tools/gated-run.mjs` wrote it, unedited, from `node judge/ci/selftest.mjs` in a complete `git archive` of tip aa872a985f315d165a08c7e4484c6b6f5e7e08fe, with exactly one line changed in `judge/ci/request.mjs`: `const filter = req.wholeControl ? null : controlFilter(scored.length ? scored : others);` became `const filter = null;`, which is b5c0df642's behaviour (m00 always the whole judge). Seven checks go red: the two new a6 checks that pin the scoped control, the four older control checks that pin it, and `shape: --whole-control plans a whole-judge control`. b5c0df642's `request.mjs` cannot be loaded whole by this selftest (it lacks later exports such as `SCENARIO_ID_SOURCE`), hence the one-line revert.

Not covered: a real a6 re-run on a tree containing 397170ab0.
