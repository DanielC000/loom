# 647839e6 — the project path validators match Node on Windows, in string and in what they reach

Follow-up to `2bac6209`: string parity with Node is not filesystem parity.

## Measured (Windows, `base\repo` exists, `base\repo.` and `base\repo ` do not)

- Node: `statSync` and `realpathSync.native` of `repo.` / `repo ` are ENOENT; `path.win32.resolve` keeps the dot and the space.
- Rust `std`: `std::path::absolute` strips them, `metadata` says directory and `canonicalize` answers `...\repo`.

So a repoPath `X\repo.` was accepted by Rust when `repo` is a git repository, where TS answers "not an existing git repository". The stored path was realpath's `X\repo`, so no data split came of it; the defect was accepting what TS refuses.

## What changed

- New L0 crate `loom-fspath` (std only) holds the std-only part of `loom-engine`'s `fspath.rs`: `resolve`, `anchored`, `canonical_or_resolved`, `real_path`, the verbatim-prefix strip, `project_key`, `slash_key`. `join_normalized` and its two helpers stay in `loom-engine` (they take `EnvPlatform`), and engine's `fspath` module re-exports `loom_fspath::*`, so every existing caller compiles unchanged. `loom-setup-host` depends on `loom-fspath`; `paths::resolve(&str)` is a one-line adapter over `loom_fspath::resolve` (the copy with `std::path::absolute` is gone). `judge/runs/647839e6/cargo-tree-{before,after}.txt` (box `cargo tree`, through gated-run) show setup-host gaining `loom-fspath` and still having no `loom-pty` or `loom-engine`.
- Ruling of the Lead (gen 571), kept here because it shaped the design. (A) `loom-setup-host` to `loom-engine` (and moving setup-host to L2) was REJECTED: setup-host is a std-only leaf (`docs/architecture.md` section 2) and the edge would pull `loom-pty`, `loom-keys`, `windows-sys` into it; `xtask` also refuses an upward edge. (B) a local copy of the fold in setup-host was REJECTED as the first choice: two implementations. (C) a shared lower crate was approved, in the form (C'): the file was not std-only (`EnvPlatform`, the engine's test `Tmp`), so it was split, not moved byte-for-byte.
- `aliases_on_windows(raw)`: the RESOLVED path has a Normal segment AFTER its prefix ending in `.` or a space (so `a\..\b` and `x.\..\repo` fold away and pass), and never under a `\\.\` device prefix. Round 2 (RPR 0aa8e826): the first version split the whole resolved string, so the `.` of `\\.\C:\…` counted and every device repoPath was refused, which TS accepts. Node was measured per prefix kind (`judge/runs/647839e6/node-prefix-kinds-measurement.txt`, script `measure-node-prefix-kinds.mjs`): `existsSync` is true for the device alias and false for plain, `\\?\`, `\\?\UNC\` and UNC aliases; Rust `std` on the same (`measure-rust-prefix-kinds.txt`) finds the plain, UNC and device aliases and not the `\\?\` ones. So the rule refuses plain and UNC (and `\\?\`, where it agrees with `std` anyway) and exempts the device path. `has_win32_unsafe_trailing_segment` stays `pub` for `canonicalize_for_containment`, which counts every raw segment as the TS vault check does. Always false off Windows.
- `RealProbe` treats such a path as missing in every walk: `is_dir`, `is_git_repo` (so no git child), `git_toplevel`, `realpath`, `trusted_toplevel`. Every repoPath create/update, repos[].path, referenceRepos, rebind, vault-dir and MCP setup writer already asks that probe, so the refusal sits in one place and no route has its own check.
- Refusal text is the existing one. TS has no separate message at these points.

## Verdicts

| Record | Verdict |
| --- | --- |
| `5ba4412d` refuse a win32 segment ending in `.`/space | KEEP; now also at the probe |
| `3a5c5d4a` canonical git | KEEP |
| `2bac6209` "setup-host copies are another crate's code" | CLOSED by this card |

## 6a7ca130 — a `\\?\` path that folds is probed folded

Node folds `.` and `..` lexically before it calls Win32, for every prefix; Rust `std` does not for `\\?\` and `\\?\UNC\`. Measured (`judge/runs/6a7ca130/verbatim-measurement.txt`): Node finds all 12 spellings; Rust's `metadata` and `canonicalize` fail on `x.\..\repo`, `repo\.` and `repo\.\` under both verbatim kinds. So `probe.rs`'s `reachable` hands `std::fs` the `loom_fspath::resolve`d path for a VERBATIM path only (`Prefix::Verbatim | VerbatimDisk | VerbatimUNC`; `existing_dir`, which is also the precheck of `is_dir`, `is_git_repo` and `git_toplevel`, and `realpath`).

- Every other path goes raw. Plain, UNC and device paths: Win32 already folds them, and resolving them would route a plain path through `loom_fspath::resolve`'s `PathBuf::push` quirk (`C:\x\D:\repo` becomes the drive-relative `D:repo`, which exists where Node finds nothing); a Windows test pins it. Off Windows `Prefix` is never parsed, so the raw path is kept: the kernel resolves `link/..` through the link, as Node's `fs` does, and a lexical fold would be a new divergence.
- Named residuals: a verbatim path with a drive in a middle segment (`\\?\C:\x\D:\repo`) still resolves to `D:repo` until card `d19b16a8`; `walk_up_to_git` (`trusted_toplevel`) resolves every path and so has the same quirk for a plain one, from before this card; Node lets `..` climb past a `\\?\UNC` share root and `resolve` does not (accepted difference, cutover-notes); a forward-slash verbatim spelling is found by Node and not measured for Rust.
- Deliberate non-change: the git child still gets the RAW path. `Command::current_dir` succeeded on all 12 measured rows (CreateProcess folds its directory), and the positive `is_git_repo` and `git_toplevel` test rows go through it. It is not a missed site.
- `walk_up_to_git` already canonicalized the resolved path.
- Dependency to re-check by whichever lands second: the probe calls `super::paths::{resolve, aliases_on_windows}`. Card `0227fdcc` moves `aliases_on_windows` into `loom-fspath` and re-exports it from `paths`; the names must stay.

## Not covered

POSIX behaviour is unchanged (a trailing dot or space is an ordinary name). `\\srv\share\..` keeps the engine's string. The `FakeProbe` tests cannot see the refusal; the real-probe tests carry it.

## Do not

- Do not count the prefix as a segment, and do not refuse under a `\\.\` device prefix.
- Do not check the RAW path in the probe: `x.\..\repo` folds to `repo` and must be accepted.
- Do not hand `std::fs` the raw path of a Windows verbatim spelling, and do not resolve a path that is not verbatim (`6a7ca130`).
- Do not add a per-route trailing-dot check; the probe is the one place.
- Do not call `std::path::absolute` on a whole path in the validators.
