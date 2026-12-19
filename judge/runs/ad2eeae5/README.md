# Card ad2eeae5: an unpinned skill-store root does not compile

Record: `docs/decisions/ad2eeae5-an-unpinned-skill-store-root-does-not-compile.md`. Code commit `b0ccdc1c6` plus the format fix `e5a5362a1` (the crates tree is the tip's from `e5a5362a1` on; later commits touch only `judge/runs/ad2eeae5/`). Legs ran through `judge/tools/gated-run.mjs --remote judgebox` via `leg.sh` (Linux only); the first `EXIT=` line of each log is the verdict. Before each leg the script prints `DISK-FREE-KB` (about 106 GB) and `MemAvailable` (about 9.9 GB). This host ran only `cargo check -j 2 -p loom-skills -p loom-gateway -p loom-mcp -p loom --all-targets`, clean. **Windows is NOT run here**: `windows/cargo.json` is the request for the Lead to push.

| Leg | Log | Exit | Result |
| --- | --- | --- | --- |
| fmt | `box-1-fmt` | 1 | red: one formatting diff in `paths.rs` (fixed in `e5a5362a1`) |
| fmt | `box-2-fmt` | 0 | |
| clippy `--workspace --all-targets -D warnings` | `box-5-clippy` | 0 | |
| test loom-skills (whole package, lib + doc) | `box-3-test-skills` | 0 | 293 lib tests and 4 doctests passed |
| test loom-gateway | `box-6-test-gateway` | 0 | 734 + 17 passed |
| test loom-mcp | `box-7-test-mcp` | 0 | 250 passed |
| test loom lib `boot::` | `box-8-test-loom-lib-boot` | 0 | 85 passed |
| test loom lib `--skip boot::` | `box-9-test-loom-lib-rest` | 0 | 1295 passed |
| test loom integration targets | `box-10-test-loom-int` | 0 | 19 binaries, all ok |
| `cargo xtask check` | `box-11-xtask` | 0 | |
| mutants | `box-4-mutants` | 101 | both killed (the script's exit for "no survivors") |

## Doctests (`box-3-test-skills`, lines 399-407)

```
test crates/loom-skills/src/fs_guard.rs - fs_guard::AssetRoot (line 166) - compile ... ok     (positive twin, no_run)
test crates/loom-skills/src/fs_guard.rs - fs_guard::AssetRoot (line 161) - compile fail ... ok  (&store.skills_dir())
test crates/loom-skills/src/fs_guard.rs - fs_guard::AssetRoot (line 157) - compile fail ... ok  (&PathBuf)
test crates/loom-skills/src/fs_guard.rs - fs_guard::AssetRoot (line 153) - compile fail ... ok  (&Path)
test result: ok. 4 passed
```

`loom-skills` has no `doctest = false`; doctests run in the default `cargo test -p loom-skills`.

## Mutants (m8811, m8812; m8813 unused)

| Mutant | Mutation | Killed by |
| --- | --- | --- |
| m8811 | `impl Root for PathBuf` re-added | doctests at `fs_guard.rs` lines 157 and 161 go FAILED (the `&Path` one at 153 stays ok: only `PathBuf` was re-added) |
| m8812 | `AssetRoot::admit` refuses | 15 `loom-skills` lib tests, among them `fs_guard::tests::*`, `home_root_tests::a_publish_into_a_shut_home_is_refused_and_the_bundled_asset_is_not_written` and `store::tests::publishing_writes_the_store_text_over_the_asset_only_and_makes_it_the_base` |

## Bypass grep (`grep-1-bypass.txt`)

The `7619ce82` pattern over `crates/loom-skills/src` outside `fs_guard.rs` and tests hits only `inject/target.rs:79` (the session's working directory; the `e908902c` family). Controls: `fs_guard.rs` 15 hits, `inject/target.rs` 1 (the old place.rs control now reads 0 by design). Sections 4 to 4e: no `impl Root for Path/PathBuf` anywhere, control (the three real impls) 3, `AssetRoot::new(` outside tests only in `paths.rs:84` (and one doc line), and every `fs_guard` write whose root is not `self.home()` listed.

## Not run

Windows (`windows/cargo.json`). The would-place probe contents stay a `UserRoot` (named residual in the record).

## Round 2 (RPR 2c529cc8 findings): `HomeRoot::new` crate-private, `Root` sealed

Code commit `83bc5dfcc` (the crates tree is final from there; later commits touch only `judge/runs/ad2eeae5/`). Round 1's logs and mutants above stay as evidence; round 1's m8811 and m8812 patches no longer apply to the sealed trait. Mutant ids m8819 to m8821.

| Leg | Log | Exit | Result |
| --- | --- | --- | --- |
| fmt | `box-r2-1-fmt` | 0 | |
| clippy `--workspace --all-targets -D warnings` | `box-r2-2-clippy` | 0 | |
| test loom-skills (lib + doc) | `box-r2-3-test-skills` | 0 | 293 lib tests and 6 doctests (5 `compile fail`, 1 `compile`) |
| mutants, with the control first | `box-r2-4-mutants` | 101 | control rc=0; all three killed (101 is the script's "no survivors") |
| test loom-gateway | `box-r2-5-test-gateway` | 0 | 734 + 17 |
| test loom-mcp | `box-r2-6-test-mcp` | 0 | 250 |
| test loom lib `boot::` | `box-r2-7-test-loom-lib-boot` | 0 | 85 |
| test loom lib `--skip boot::` | `box-r2-8-test-loom-lib-rest` | 0 | 1295 |
| test loom integration targets | `box-r2-9-test-loom-int` | 0 | 19 binaries ok |
| `cargo xtask check` | `box-r2-10-xtask` | see log | |

| Mutant | Mutation | Killed by (doctest at `fs_guard.rs`) |
| --- | --- | --- |
| m8819 | `HomeRoot::new` back to `pub` | `Root (line 163)`, `HomeRoot::new(store.skills_dir())` |
| m8820 | `Root` without the `sealed::Sealed` supertrait | `Root (line 139)`, a local type implementing `Root` |
| m8821 | `impl Root for Path` (with its `Sealed` impl) | `Root (line 150)`, `&Path` as a write root |

Bypass grep re-run: `grep-2-bypass.txt` (round 1's `grep-1-bypass.txt` is kept). Section 3 now has `--include=*.rs` before the excludes, so test files drop out: it lists only `claude_config.rs:346` (an unrelated `dirs.home()`) and `db_thread.rs:140` (the DB lock's home). New sections: 4f no `pub fn new` in `fs_guard.rs`, control 4g 2 crate-private constructors, 4h the supertrait and the three `Sealed` impls.

`windows/cargo.json`: valid under `judge/ci/request.mjs` (`validateRequest` returns no problem). The doctests cannot be named in `expectTests` (names are `[\w:]` only, doctest names carry spaces and a line number); they run in the whole-package `cargo test -p loom-skills` and show in the log as `Doc-tests loom_skills`.

Named residuals added to the record: `UserRoot(pub PathBuf)` (inherent; probe card `683a5dd2`, placement under a home cwd card `e908902c`), and `SkillStore::new` returning an unguarded store.
